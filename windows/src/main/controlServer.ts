import { EventEmitter } from 'node:events'
import crypto from 'node:crypto'
import type { AddressInfo } from 'node:net'
import type { KeyObject } from 'node:crypto'
import { WebSocketServer, WebSocket, type RawData } from 'ws'
import type { DeviceRecord } from '@shared/types'
import { PORTS, PROTO_VERSION } from '@shared/types'
import {
  IMPLEMENTED_CAPABILITIES,
  type AccessRecord,
  type AccessResult,
  type AccessTimings,
  type Capability,
  type Grant
} from '@shared/accessTypes'
import type { NetKind } from '@shared/netTypes'
import {
  deriveControlKey,
  ecdh,
  generateEphemeral,
  generateSessionId,
  makeDeviceId,
  openJson,
  sealJson,
  sign,
  verify,
  type IdentityKeyPair
} from './crypto'
import type { AccessStore } from './accessStore'
import { peerSubnet, resolveRoute } from './netInfo'
import type { PairingCodeManager } from './pairing'
import type { Store } from './store'

export interface Peer {
  key: string
  ws: WebSocket
  ip: string
  state: 'new' | 'code_required' | 'ready'
  deviceId?: string
  name?: string
  platform?: string
  publicKey?: string
  dataPort?: number
  sessionId?: string
  sessionKey?: Buffer
  ephPriv?: KeyObject
  ephPub?: string
  helloEph?: string
  challenge?: string
  inSeq: number
  outSeq: number
  lastSeen: number
  trusted: boolean
  rttMs: number
  connectAt: number
  /** 客户端声明的能力标签（只增不改，未知值忽略） */
  caps: string[]
  /** 当前会话生效的能力；undefined = 旧客户端（视为完整权限） */
  perm?: Set<Capability>
  permRequested?: Set<Capability>
  grantId?: string
  codeId?: string
  fingerprint: string
  net?: { type: NetKind | 'unknown'; iface: string | null; subnet: string | null; routed: boolean }
  helloAt?: number
  challengeAt?: number
  firstFrameAt?: number
  /** 本次配对成功对应的审计记录 ID（session.ready 时回填耗时） */
  auditId?: string
}

export interface PairAskResult {
  allow: boolean
  trust: boolean
}

type PairAsker = (info: {
  deviceId: string
  name: string
  platform: string
  ip: string
  known: boolean
}) => Promise<PairAskResult>

export class ControlServer extends EventEmitter {
  private wss: WebSocketServer | null = null
  private peers = new Map<string, Peer>()
  private heartbeat: NodeJS.Timeout | null = null
  private askPair: PairAsker | null = null

  constructor(
    private identity: IdentityKeyPair,
    private pairing: PairingCodeManager,
    private store: Store,
    private access: AccessStore
  ) {
    super()
  }

  setPairAsker(fn: PairAsker): void {
    this.askPair = fn
  }

  start(): Promise<void> {
    return new Promise((resolve, reject) => {
      try {
        this.wss = new WebSocketServer({ host: '0.0.0.0', port: PORTS.control, maxPayload: 8 * 1024 * 1024 })
        this.wss.on('listening', () => resolve())
        this.wss.on('error', (err) => reject(err))
        this.wss.on('connection', (ws, req) => this.onConnection(ws, req.socket.remoteAddress ?? ''))
        this.heartbeat = setInterval(() => this.checkHeartbeat(), 5000)
        this.heartbeat.unref()
      } catch (e) {
        reject(e as Error)
      }
    })
  }

  port(): number {
    const addr = this.wss?.address() as AddressInfo | null
    return addr?.port ?? PORTS.control
  }

  stop(): void {
    if (this.heartbeat) clearInterval(this.heartbeat)
    for (const peer of this.peers.values()) peer.ws.terminate()
    this.peers.clear()
    this.wss?.close()
    this.wss = null
  }

  private onConnection(ws: WebSocket, rawIp: string): void {
    const ip = rawIp.replace(/^::ffff:/, '')
    const peer: Peer = {
      key: generateSessionId(),
      ws,
      ip,
      state: 'new',
      inSeq: -1,
      outSeq: -1,
      lastSeen: Date.now(),
      trusted: false,
      rttMs: 0,
      connectAt: Date.now(),
      caps: [],
      fingerprint: ''
    }
    this.peers.set(peer.key, peer)
    ws.on('message', (data) => {
      this.onMessage(peer, data).catch((err) => {
        this.emit('log', 'error', `控制消息处理异常: ${(err as Error).message}`)
      })
    })
    ws.on('close', () => this.dropPeer(peer))
    ws.on('error', () => this.dropPeer(peer))
    ws.on('pong', () => {
      peer.lastSeen = Date.now()
    })
  }

  private dropPeer(peer: Peer): void {
    if (!this.peers.delete(peer.key)) return
    this.emit('peer-disconnected', { deviceId: peer.deviceId, peer })
  }

  private checkHeartbeat(): void {
    const now = Date.now()
    for (const peer of this.peers.values()) {
      if (now - peer.lastSeen > 15_000) {
        peer.ws.terminate()
        continue
      }
      if (peer.state === 'ready') {
        this.send(peer, { t: 'ping', now })
      }
    }
  }

  peersReady(): Peer[] {
    return [...this.peers.values()].filter((p) => p.state === 'ready')
  }

  findPeerByDevice(deviceId: string): Peer | undefined {
    return [...this.peers.values()].find((p) => p.state === 'ready' && p.deviceId === deviceId)
  }

  sessionOf(deviceId: string): { key: Buffer; sessionId: string; ip: string; dataPort?: number } | null {
    const p = this.findPeerByDevice(deviceId)
    if (!p || !p.sessionKey || !p.sessionId) return null
    return { key: p.sessionKey, sessionId: p.sessionId, ip: p.ip, dataPort: p.dataPort }
  }

  send(peer: Peer, msg: Record<string, unknown>): void {
    if (peer.ws.readyState !== WebSocket.OPEN) return
    if (peer.state !== 'ready' || !peer.sessionKey) {
      peer.ws.send(JSON.stringify(msg))
      return
    }
    const payload = { ...msg, seq: ++peer.outSeq }
    peer.ws.send(sealJson(peer.sessionKey, payload))
  }

  sendToDevice(deviceId: string, msg: Record<string, unknown>): boolean {
    const peer = this.findPeerByDevice(deviceId)
    if (!peer) return false
    this.send(peer, msg)
    return true
  }

  sendPlain(peer: Peer, msg: Record<string, unknown>): void {
    if (peer.ws.readyState === WebSocket.OPEN) peer.ws.send(JSON.stringify(msg))
  }

  kick(deviceId: string, reason: string, code?: 'perm_revoked' | 'code_revoked' | 'security_violation'): void {
    const peer = this.findPeerByDevice(deviceId)
    this.emit('kicked', {
      deviceId,
      reason,
      code: code ?? (reason === 'security_violation' ? 'security_violation' : 'unknown'),
      at: Date.now()
    })
    if (!peer) return
    this.send(peer, { t: 'session.kick', reason, ...(code ? { code } : {}) })
    setTimeout(() => peer.ws.terminate(), 200)
  }

  private async onMessage(peer: Peer, data: RawData): Promise<void> {
    peer.lastSeen = Date.now()
    const text = typeof data === 'string' ? data : data.toString()
    if (peer.state !== 'ready') {
      let msg: Record<string, unknown>
      try {
        msg = JSON.parse(text) as Record<string, unknown>
      } catch {
        return
      }
      await this.onHandshakeMessage(peer, msg)
      return
    }
    if (!peer.sessionKey) return
    const msg = openJson<Record<string, unknown>>(peer.sessionKey, text)
    if (!msg) {
      this.emit('log', 'warn', `来自 ${peer.name ?? peer.ip} 的消息解密失败，已断开`)
      peer.ws.terminate()
      return
    }
    const seq = typeof msg.seq === 'number' ? msg.seq : -1
    if (seq <= peer.inSeq) return // 重复或回退消息
    peer.inSeq = seq
    if (msg.t === 'ping') {
      this.send(peer, { t: 'pong', to: seq, now: msg.now })
      return
    }
    if (msg.t === 'pong') {
      if (typeof msg.now === 'number') peer.rttMs = Math.max(0, Date.now() - msg.now)
      return
    }
    if (msg.t === 'session.ready') {
      peer.name = String(msg.name ?? peer.name ?? '手机')
      // 回填阶段耗时：readyAt / totalMs（其余阶段已在配对记录中写入）
      if (peer.auditId) {
        const rec = this.access.getRecord(peer.auditId)
        if (rec) {
          const now = Date.now()
          this.access.updateRecord(peer.auditId, {
            timings: { ...rec.timings, readyAt: now, totalMs: now - peer.connectAt }
          })
        }
      }
      this.emit('peer-ready', peer)
    }
    this.emit('control', peer, msg)
  }

  private async onHandshakeMessage(peer: Peer, msg: Record<string, unknown>): Promise<void> {
    switch (msg.t) {
      case 'hello':
        await this.onHello(peer, msg)
        return
      case 'pair.request':
        await this.onPairRequest(peer, msg)
        return
      default:
        this.sendPlain(peer, { t: 'error', reason: 'bad_state', message: '协议状态异常' })
        peer.ws.terminate()
    }
  }

  private newAudit(): string {
    return `a_${crypto.randomBytes(8).toString('hex')}`
  }

  private fingerprintOf(pub: string): string {
    if (!pub) return ''
    try {
      return crypto.createHash('sha256').update(Buffer.from(pub, 'base64')).digest('hex')
    } catch {
      return ''
    }
  }

  private netContext(ip: string): { type: NetKind | 'unknown'; iface: string | null; subnet: string | null; routed: boolean } {
    const route = resolveRoute(ip)
    return {
      type: route.kind,
      iface: route.iface,
      subnet: peerSubnet(ip, route),
      routed: route.routed
    }
  }

  private timingsOf(peer: Peer, patch: Partial<AccessTimings> = {}): AccessTimings {
    return {
      acceptedAt: peer.connectAt,
      helloAt: peer.helloAt,
      challengeAt: peer.challengeAt,
      totalMs: Date.now() - peer.connectAt,
      ...patch
    }
  }

  /** 失败/拒绝也写审计记录（不含码值、密钥、token） */
  private recordFailure(peer: Peer, result: AccessResult, failReason?: string): void {
    this.access.addRecord({
      auditId: this.newAudit(),
      codeId: peer.codeId,
      deviceId: peer.deviceId,
      deviceName: peer.name,
      platform: peer.platform,
      fingerprint: peer.fingerprint || this.fingerprintOf(peer.publicKey ?? ''),
      sourceIp: peer.ip,
      netType: peer.net?.type,
      subnet: peer.net?.subnet ?? undefined,
      result,
      failReason,
      timings: this.timingsOf(peer, { resultAt: Date.now() }),
      startedAt: peer.connectAt,
      finishedAt: Date.now()
    })
  }

  private async onHello(peer: Peer, msg: Record<string, unknown>): Promise<void> {
    const deviceId = String(msg.deviceId ?? '')
    const pub = String(msg.pub ?? '')
    const eph = String(msg.eph ?? '')
    const ts = Number(msg.ts ?? 0)
    const sig = String(msg.sig ?? '')
    const name = String(msg.name ?? '手机').slice(0, 40)
    const platform = String(msg.platform ?? 'unknown')
    if (Number(msg.proto) !== PROTO_VERSION) {
      this.recordFailure(peer, 'proto', 'proto_mismatch')
      this.sendPlain(peer, { t: 'reject', reason: 'proto', message: '协议版本不兼容，请升级应用。' })
      peer.ws.terminate()
      return
    }
    if (!deviceId || !pub || !eph || Math.abs(Date.now() - ts) > 5 * 60_000) {
      this.recordFailure(peer, 'identity', 'bad_hello')
      this.sendPlain(peer, { t: 'reject', reason: 'bad_hello', message: '设备信息无效。' })
      peer.ws.terminate()
      return
    }
    if (makeDeviceId(pub) !== deviceId) {
      this.recordFailure(peer, 'identity', 'device_id_mismatch')
      this.sendPlain(peer, { t: 'reject', reason: 'identity', message: '设备身份校验失败。' })
      peer.ws.terminate()
      return
    }
    if (!verify(pub, `fengli-hello|${deviceId}|${eph}|${ts}`, sig)) {
      this.recordFailure(peer, 'signature', 'hello_signature')
      this.sendPlain(peer, { t: 'reject', reason: 'signature', message: '设备身份签名无效。' })
      peer.ws.terminate()
      return
    }
    peer.deviceId = deviceId
    peer.name = name
    peer.platform = platform
    peer.publicKey = pub
    peer.fingerprint = this.fingerprintOf(pub)
    peer.caps = Array.isArray(msg.caps)
      ? (msg.caps as unknown[]).filter((c): c is string => typeof c === 'string').slice(0, 16)
      : []
    peer.net = this.netContext(peer.ip)
    peer.helloAt = Date.now()
    peer.dataPort = typeof msg.dataPort === 'number' ? msg.dataPort : undefined
    const ephPair = generateEphemeral()
    peer.ephPriv = ephPair.privateKey
    peer.ephPub = ephPair.publicKey
    peer.helloEph = eph
    peer.sessionId = generateSessionId()

    const known = this.store.findDevice(deviceId)
    if (known && known.publicKey === pub) {
      // 重连：权限来自持久 grant；授权被撤销则明确拒绝（不能"重连即恢复权限"）
      let grant = this.access.getGrant(deviceId)
      if (grant?.revokedAt) {
        this.recordFailure(peer, 'revoked', 'grant_revoked')
        this.sendPlain(peer, {
          t: 'reject',
          reason: 'revoked',
          message: '该设备的授权已被撤销，请在电脑端重新生成连接码并重新配对。'
        })
        peer.ws.terminate()
        return
      }
      if (!grant) {
        // 旧数据迁移：首次见到已配对设备时补建 legacy 授权，保持全权
        grant = this.ensureLegacyGrant(deviceId, name, platform)
      }
      peer.perm = new Set(grant.perm)
      peer.permRequested = new Set(grant.permRequested)
      peer.grantId = grant.grantId
      const shared = ecdh(ephPair.privateKey, eph)
      peer.sessionKey = deriveControlKey(shared, peer.sessionId)
      peer.state = 'ready'
      peer.trusted = true
      this.sendPlain(peer, {
        t: 'hello.ok',
        proto: PROTO_VERSION,
        session: peer.sessionId,
        name: this.store.settings.deviceName,
        platform: 'windows',
        deviceId: this.identity.deviceId,
        pub: this.identity.publicKey,
        eph: ephPair.publicKey,
        dataPort: PORTS.data,
        sig: sign(this.identity.privateKey, `fengli-ok|${peer.sessionId}|${ephPair.publicKey}|${eph}`),
        hostCaps: ['perm-v1', 'quality-v1', 'code-meta-v1', 'diag-v1'],
        sessionInfo: {
          perm: grant.perm,
          permRequested: grant.permRequested,
          grantId: grant.grantId,
          codeId: grant.codeId ?? null,
          expiresAt: null
        }
      })
      this.store.touchDevice(deviceId, { name, perm: grant.perm, grantId: grant.grantId, grantSource: grant.source })
      return // 等待 session.ready 后再宣布在线
    }
    peer.challenge = generateSessionId() // 32 hex chars，作为一次性挑战
    peer.challengeAt = Date.now()
    peer.state = 'code_required'
    this.sendPlain(peer, { t: 'need_code', challenge: peer.challenge })
  }

  private ensureLegacyGrant(deviceId: string, name: string, platform: string): Grant {
    const grant: Grant = {
      grantId: `g_${crypto.randomBytes(8).toString('hex')}`,
      deviceId,
      perm: [...IMPLEMENTED_CAPABILITIES],
      permRequested: [...IMPLEMENTED_CAPABILITIES],
      source: 'legacy',
      grantedAt: Date.now(),
      auditId: this.newAudit()
    }
    this.access.upsertGrant(grant)
    this.store.touchDevice(deviceId, {
      name,
      platform,
      perm: grant.perm,
      grantId: grant.grantId,
      grantSource: 'legacy'
    })
    return grant
  }

  private async onPairRequest(peer: Peer, msg: Record<string, unknown>): Promise<void> {
    if (peer.state !== 'code_required' || !peer.challenge || !peer.ephPriv || !peer.sessionId) {
      this.recordFailure(peer, 'network', 'bad_state')
      this.sendPlain(peer, { t: 'pair.result', ok: false, reason: 'bad_state', message: '协议状态异常，请重试。' })
      return
    }
    const code = String(msg.code ?? '')
    const sig = String(msg.sig ?? '')
    if (!peer.deviceId || !peer.publicKey || !peer.helloEph) {
      peer.ws.terminate()
      return
    }
    const pairRequestAt = Date.now()
    if (!verify(peer.publicKey, `fengli-pair|${peer.challenge}|${peer.helloEph}`, sig)) {
      this.recordFailure(peer, 'signature', 'pair_signature')
      this.sendPlain(peer, { t: 'pair.result', ok: false, reason: 'signature', message: '配对请求签名无效。' })
      return
    }

    // 校验 + 抢占必须在同步临界区内完成：并发第二台设备会得到 busy
    const validateStart = Date.now()
    const claim = this.pairing.validateAndClaim(peer.ip, code, {
      ip: peer.ip,
      deviceId: peer.deviceId,
      fingerprint: peer.fingerprint,
      name: peer.name,
      platform: peer.platform,
      netType: peer.net?.type,
      subnet: peer.net?.subnet ?? undefined
    })
    const validateMs = Date.now() - validateStart
    if (!claim.ok) {
      const result = claim.reason as AccessResult
      this.recordFailure(
        peer,
        result,
        claim.detail ? `${claim.detail.constraint}_mismatch` : claim.reason
      )
      this.sendPlain(peer, {
        t: 'pair.result',
        ok: false,
        reason: claim.reason,
        message: claim.message,
        ...(claim.detail ? { detail: claim.detail } : {})
      })
      return
    }

    peer.codeId = claim.code.codeId
    const askStart = Date.now()
    const askResult = this.askPair
      ? await this.askPair({
          deviceId: peer.deviceId,
          name: peer.name ?? '手机',
          platform: peer.platform ?? 'android',
          ip: peer.ip,
          known: false
        })
      : { allow: false, trust: false }
    const operatorMs = Date.now() - askStart

    if (!askResult.allow) {
      // 操作员拒绝：释放 claim，码回到 pending，不能被"吃掉"
      this.pairing.release(claim.code.codeId, claim.claimId)
      this.recordFailure(peer, 'denied', 'operator_denied')
      this.sendPlain(peer, {
        t: 'pair.result',
        ok: false,
        reason: 'denied',
        message: '对方拒绝了本次连接，请重试。'
      })
      return
    }

    // 单次使用：先原子置为 used，再下发会话密钥；失败则绝不下发
    if (!this.pairing.consume(claim.code.codeId, peer.deviceId)) {
      this.recordFailure(peer, 'expired', 'consume_failed')
      this.sendPlain(peer, {
        t: 'pair.result',
        ok: false,
        reason: 'expired',
        message: '连接码已过期，请刷新后重试。'
      })
      return
    }

    const shared = ecdh(peer.ephPriv, peer.helloEph)
    peer.sessionKey = deriveControlKey(shared, peer.sessionId)
    peer.state = 'ready'
    peer.trusted = askResult.trust

    const perm = [...claim.code.permEffective]
    const permRequested = [...claim.code.permRequested]
    const grant: Grant = {
      grantId: `g_${crypto.randomBytes(8).toString('hex')}`,
      deviceId: peer.deviceId,
      perm,
      permRequested,
      source: 'code',
      codeId: claim.code.codeId,
      grantedAt: Date.now(),
      auditId: claim.code.auditId
    }
    this.access.upsertGrant(grant)
    peer.perm = new Set(perm)
    peer.permRequested = new Set(permRequested)
    peer.grantId = grant.grantId
    const limited = perm.length < permRequested.length

    const resultAt = Date.now()
    this.sendPlain(peer, {
      t: 'pair.result',
      ok: true,
      session: peer.sessionId,
      name: this.store.settings.deviceName,
      platform: 'windows',
      deviceId: this.identity.deviceId,
      pub: this.identity.publicKey,
      eph: peer.ephPub,
      dataPort: PORTS.data,
      sig: sign(this.identity.privateKey, `fengli-ok|${peer.sessionId}|${peer.ephPub}|${peer.helloEph}`),
      hostCaps: ['perm-v1', 'quality-v1', 'code-meta-v1', 'diag-v1'],
      sessionInfo: {
        perm,
        permRequested,
        grantId: grant.grantId,
        codeId: claim.code.codeId,
        expiresAt: claim.code.expiresAt,
        ...(limited
          ? { warn: { reason: 'perm_limited', message: '部分权限当前版本未实现，已按有效权限建立会话。' } }
          : {})
      }
    })

    const record: DeviceRecord = {
      deviceId: peer.deviceId,
      name: peer.name ?? '手机',
      platform: peer.platform ?? 'android',
      publicKey: peer.publicKey,
      pairedAt: Date.now(),
      lastSeenAt: Date.now(),
      perm,
      grantId: grant.grantId,
      grantSource: 'code'
    }
    this.store.upsertDevice(record)

    const auditId = this.newAudit()
    peer.auditId = auditId
    const accessRecord: AccessRecord = {
      auditId,
      codeId: claim.code.codeId,
      deviceId: peer.deviceId,
      deviceName: peer.name,
      platform: peer.platform,
      fingerprint: peer.fingerprint,
      sourceIp: peer.ip,
      netType: peer.net?.type,
      subnet: peer.net?.subnet ?? undefined,
      result: 'success',
      timings: this.timingsOf(peer, { pairRequestAt, validateMs, operatorMs, resultAt }),
      startedAt: peer.connectAt,
      finishedAt: resultAt
    }
    this.access.addRecord(accessRecord)
  }
}
