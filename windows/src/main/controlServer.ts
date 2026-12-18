import { EventEmitter } from 'node:events'
import type { AddressInfo } from 'node:net'
import type { KeyObject } from 'node:crypto'
import { WebSocketServer, WebSocket, type RawData } from 'ws'
import type { DeviceRecord } from '@shared/types'
import { PORTS, PROTO_VERSION } from '@shared/types'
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
    private store: Store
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
      connectAt: Date.now()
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

  kick(deviceId: string, reason: string): void {
    const peer = this.findPeerByDevice(deviceId)
    if (!peer) return
    this.send(peer, { t: 'session.kick', reason })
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

  private async onHello(peer: Peer, msg: Record<string, unknown>): Promise<void> {
    const deviceId = String(msg.deviceId ?? '')
    const pub = String(msg.pub ?? '')
    const eph = String(msg.eph ?? '')
    const ts = Number(msg.ts ?? 0)
    const sig = String(msg.sig ?? '')
    const name = String(msg.name ?? '手机').slice(0, 40)
    const platform = String(msg.platform ?? 'unknown')
    if (Number(msg.proto) !== PROTO_VERSION) {
      this.sendPlain(peer, { t: 'reject', reason: 'proto', message: '协议版本不兼容，请升级应用。' })
      peer.ws.terminate()
      return
    }
    if (!deviceId || !pub || !eph || Math.abs(Date.now() - ts) > 5 * 60_000) {
      this.sendPlain(peer, { t: 'reject', reason: 'bad_hello', message: '设备信息无效。' })
      peer.ws.terminate()
      return
    }
    if (makeDeviceId(pub) !== deviceId) {
      this.sendPlain(peer, { t: 'reject', reason: 'identity', message: '设备身份校验失败。' })
      peer.ws.terminate()
      return
    }
    if (!verify(pub, `fengli-hello|${deviceId}|${eph}|${ts}`, sig)) {
      this.sendPlain(peer, { t: 'reject', reason: 'signature', message: '设备身份签名无效。' })
      peer.ws.terminate()
      return
    }
    peer.deviceId = deviceId
    peer.name = name
    peer.platform = platform
    peer.publicKey = pub
    peer.dataPort = typeof msg.dataPort === 'number' ? msg.dataPort : undefined
    const ephPair = generateEphemeral()
    peer.ephPriv = ephPair.privateKey
    peer.ephPub = ephPair.publicKey
    peer.helloEph = eph
    peer.sessionId = generateSessionId()

    const known = this.store.findDevice(deviceId)
    if (known && known.publicKey === pub) {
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
        sig: sign(this.identity.privateKey, `fengli-ok|${peer.sessionId}|${ephPair.publicKey}|${eph}`)
      })
      this.store.touchDevice(deviceId, { name })
      return // 等待 session.ready 后再宣布在线
    }
    peer.challenge = generateSessionId() // 32 hex chars，作为一次性挑战
    peer.state = 'code_required'
    this.sendPlain(peer, { t: 'need_code', challenge: peer.challenge })
  }

  private async onPairRequest(peer: Peer, msg: Record<string, unknown>): Promise<void> {
    if (peer.state !== 'code_required' || !peer.challenge || !peer.ephPriv || !peer.sessionId) {
      this.sendPlain(peer, { t: 'pair.result', ok: false, reason: 'bad_state', message: '协议状态异常，请重试。' })
      return
    }
    const code = String(msg.code ?? '')
    const sig = String(msg.sig ?? '')
    if (!peer.deviceId || !peer.publicKey || !peer.helloEph) {
      peer.ws.terminate()
      return
    }
    if (!verify(peer.publicKey, `fengli-pair|${peer.challenge}|${peer.helloEph}`, sig)) {
      this.sendPlain(peer, { t: 'pair.result', ok: false, reason: 'signature', message: '配对请求签名无效。' })
      return
    }
    const verdict = this.pairing.validate(peer.ip, code)
    if (!verdict.ok) {
      this.sendPlain(peer, { t: 'pair.result', ok: false, reason: verdict.reason, message: verdict.message })
      return
    }
    const askResult = this.askPair
      ? await this.askPair({
          deviceId: peer.deviceId,
          name: peer.name ?? '手机',
          platform: peer.platform ?? 'android',
          ip: peer.ip,
          known: false
        })
      : { allow: false, trust: false }
    if (!askResult.allow) {
      this.sendPlain(peer, {
        t: 'pair.result',
        ok: false,
        reason: 'denied',
        message: '对方拒绝了本次连接，请重试。'
      })
      return
    }
    const shared = ecdh(peer.ephPriv, peer.helloEph)
    peer.sessionKey = deriveControlKey(shared, peer.sessionId)
    peer.state = 'ready'
    peer.trusted = askResult.trust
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
      sig: sign(this.identity.privateKey, `fengli-ok|${peer.sessionId}|${peer.ephPub}|${peer.helloEph}`)
    })
    const record: DeviceRecord = {
      deviceId: peer.deviceId,
      name: peer.name ?? '手机',
      platform: peer.platform ?? 'android',
      publicKey: peer.publicKey,
      pairedAt: Date.now(),
      lastSeenAt: Date.now()
    }
    this.store.upsertDevice(record)
  }
}
