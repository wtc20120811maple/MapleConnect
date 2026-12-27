import crypto from 'node:crypto'
import https from 'node:https'
import type { AccessStoreData } from './accessStore'
import type { DeviceRecord } from '@shared/types'
import {
  maskDeviceName,
  redactObject,
  redactSettings,
  scrubText,
  fingerprintOf
} from './redact'
import { checksumsOf, createZip, readZip } from './zip'
import type { DiagCode, QualityAggregate, QualitySample } from './quality'

/** 网络诊断结论（三端枚举一致） */
export const DIAGNOSIS_TEXT: Record<DiagCode, { title: string; hint: string }> = {
  pairing_invalid: {
    title: '配对失效',
    hint: '连接码已失效或不匹配，请在电脑端刷新连接码后重新配对。'
  },
  auth_failed: {
    title: '鉴权失败',
    hint: '身份或权限校验失败，请检查设备绑定条件与授权是否被撤销。'
  },
  network_unreachable: {
    title: '网络不可达',
    hint: '确认手机与电脑处于同一网络、电脑端枫连已启动，虚拟局域网已登录。'
  },
  port_blocked: {
    title: '端口可能被拦截',
    hint: '请在防火墙放行 TCP 47651/47653/47654 与 UDP 47655，并检查安全软件。'
  },
  virtual_nic_anomaly: {
    title: '虚拟网卡异常',
    hint: '检查 Tailscale / ZeroTier / EasyTier / WireGuard 的连接状态与 MTU 设置。'
  },
  media_negotiation_failed: {
    title: '媒体协商失败',
    hint: '请确认两端版本一致、编码器可用、UDP 端口未被占用。'
  },
  degraded: {
    title: '网络质量差',
    hint: '已按现有 ABR 自动降档，可稍后在质量面板手动恢复。'
  },
  healthy: { title: '网络正常', hint: '当前链路指标正常。' }
}

export interface DiagnosisInput {
  /** pair.result.reason */
  pairFailReason?: string | null
  /** reject.reason */
  rejectReason?: string | null
  /** session.kick.code */
  kickCode?: string | null
  /** TCP 连接错误类型 */
  tcpError?: 'refused' | 'timeout' | 'unreachable' | null
  /** 握手超时且未收到任何字节 */
  handshakeTimedOut?: boolean
  /** mDNS / beacon 能发现电脑，但 TCP 不通 */
  mdnsDiscovered?: boolean
  /** 控制面已就绪 */
  controlOk?: boolean
  /** screen.start_result 已成功但 N 秒无 UDP 数据 */
  mediaStarted?: boolean
  udpSilentMs?: number
  /** transport 校验失败原因 */
  transportError?: string | null
  /** screen.start_result.reason */
  screenStartReason?: string | null
  lossPermille?: number | null
  jitterMs?: number | null
  rttMs?: number | null
  fps?: number | null
  /** 出口网卡为虚拟网卡 */
  virtualEgress?: boolean
  /** 已出帧 */
  hasFrames?: boolean
}

export interface Diagnosis {
  code: DiagCode
  title: string
  hint: string
}

const PAIRING_FAIL = new Set([
  'bad_code',
  'expired',
  'used',
  'revoked',
  'locked',
  'binding_mismatch',
  'rate_limited',
  'bad_state'
])
const AUTH_FAIL = new Set(['signature', 'identity', 'proto', 'perm_denied', 'revoked'])
const MEDIA_FAIL_REASON = new Set(['window_failed', 'turn_config', 'udp_bind_failed', 'codec'])

/**
 * 纯函数：按 §5.5 的判定树给出唯一结论（首个命中即返回）。
 * 不读环境、不写日志，便于单测（T-Q09）。
 */
export function classifyNetwork(input: DiagnosisInput): Diagnosis {
  const decide = (code: DiagCode): Diagnosis => ({ code, ...DIAGNOSIS_TEXT[code] })

  if (input.pairFailReason && PAIRING_FAIL.has(input.pairFailReason)) return decide('pairing_invalid')
  if (input.rejectReason && AUTH_FAIL.has(input.rejectReason)) return decide('auth_failed')
  if (input.kickCode === 'security_violation' || input.kickCode === 'perm_revoked') return decide('auth_failed')

  if (input.tcpError === 'refused' || input.tcpError === 'unreachable') return decide('network_unreachable')
  if (input.handshakeTimedOut && input.tcpError === 'timeout') {
    // 能发现但连不上 → 端口拦截；完全不可达 → 网络不可达
    return decide(input.mdnsDiscovered ? 'port_blocked' : 'network_unreachable')
  }

  if (input.transportError) return decide('media_negotiation_failed')
  if (input.screenStartReason && MEDIA_FAIL_REASON.has(input.screenStartReason)) {
    return decide('media_negotiation_failed')
  }
  if (input.mediaStarted && (input.udpSilentMs ?? 0) > 3000) {
    return decide(input.virtualEgress ? 'virtual_nic_anomaly' : 'port_blocked')
  }

  const loss = input.lossPermille ?? null
  const jitter = input.jitterMs ?? null
  const rtt = input.rttMs ?? null
  const fps = input.fps ?? null
  if (input.virtualEgress && ((loss ?? 0) > 100 || (input.udpSilentMs ?? 0) > 3000)) {
    return decide('virtual_nic_anomaly')
  }
  const degraded =
    (loss !== null && loss > 40) ||
    (jitter !== null && jitter > 40) ||
    (rtt !== null && rtt > 90) ||
    (fps !== null && fps > 0 && fps < 15)
  if (degraded) return decide('degraded')
  if (input.hasFrames || input.controlOk) return decide('healthy')
  return decide('network_unreachable')
}

// ---------------- 诊断包 ----------------

export interface DiagSession {
  deviceId: string
  deviceName: string
  platform: string
  connectAt: number
  disconnectAt?: number
  disconnectReason?: string
  reconnects: number
  ip?: string
  perm?: string[]
}

export interface DiagnosticsInput {
  version: string
  platform: string
  generatedAt?: number
  keepFullIp: boolean
  system: Record<string, unknown>
  network: Record<string, unknown>
  access: AccessStoreData
  devices: DeviceRecord[]
  sessions: DiagSession[]
  quality: {
    samples: QualitySample[]
    aggregate: QualityAggregate | null
    history: Record<string, unknown>[]
    diagnosis: Diagnosis
  }
  settings: Record<string, unknown>
  logs: { name: string; data: Buffer }[]
  crashes: { name: string; size: number; mtime: number; hash: string }[]
}

export interface DiagnosticsResult {
  zip: Buffer
  summary: string
  manifest: Record<string, unknown>
  entries: { name: string; data: Buffer }[]
}

const MAX_PACKAGE_BYTES = 20 * 1024 * 1024

function json(value: unknown): string {
  return JSON.stringify(value, null, 2)
}

function buildSummary(input: DiagnosticsInput, manifest: Record<string, unknown>): string {
  const agg = input.quality.aggregate
  const lastFail = input.access.records.find((r) => r.result !== 'success')
  const audits = input.access.records.slice(0, 5).map((r) => r.auditId)
  const num = (v: number | null | undefined, unit: string): string =>
    v === null || v === undefined ? '不可用' : `${Math.round(v * 10) / 10}${unit}`
  return [
    `枫连诊断摘要（${input.platform}）`,
    `版本：${input.version}`,
    `生成时间：${new Date(input.generatedAt ?? Date.now()).toISOString()}`,
    `会话数：${input.sessions.length}`,
    `最近失败：${lastFail ? `${lastFail.result}${lastFail.failReason ? `（${lastFail.failReason}）` : ''}` : '无'}`,
    `丢包均值：${num(agg?.lossPermille?.avg, '‰')}`,
    `延迟均值：${num(agg?.latencyMs?.avg, 'ms')}`,
    `抖动均值：${num(agg?.jitterMs?.avg, 'ms')}`,
    `解码耗时均值：${num(agg?.decodeMs?.avg, 'ms')}`,
    `渲染耗时均值：${num(agg?.renderMs?.avg, 'ms')}`,
    `重连次数：${agg?.reconnects ?? '不可用'}`,
    `诊断结论：${input.quality.diagnosis.title} - ${input.quality.diagnosis.hint}`,
    `审计 ID：${audits.length > 0 ? audits.join(', ') : '无'}`,
    `文件数：${(manifest.files as unknown[] | undefined)?.length ?? 0}`,
    '',
    '本摘要不含连接码、密钥、token、文件路径与用户内容；IP 默认掩码。'
  ].join('\n')
}

const README = `枫连诊断包说明
================

1. 本包由「枫连」客户端生成，用于排查连接、投屏、文件传输与网络问题。
2. 全部内容在本机生成，仅在你主动保存/分享/上传时离开本机。
3. 已脱敏内容：
   - 完整连接码、二维码内容：从不采集；
   - 私钥、会话密钥、文件密钥：从不采集；
   - 公钥原文：替换为 SHA-256 指纹；
   - token / CSRF nonce / TURN 凭证 / 密码：替换为 <redacted>；
   - 文件路径：仅保留 <dir>/文件名.扩展名；
   - 用户文件内容、剪贴板内容：从不采集；
   - IP 地址：默认掩码（a.b.*.*）。
4. 目录说明：manifest.json（清单+校验和）、summary.txt（可复制的摘要）、
   system.json、network.json、pairing.json、sessions.json、quality.json、
   config.json、logs/、crash/crash-index.json、checksums.sha256。
5. 若需完整 IP 用于定位问题，请在设置中显式开启「诊断包含完整 IP」后重新导出。
`

export function buildDiagnostics(input: DiagnosticsInput): DiagnosticsResult {
  const generatedAt = input.generatedAt ?? Date.now()
  const keepFullIp = input.keepFullIp

  const pairing = {
    codes: input.access.codes.map((c) => ({
      codeId: c.codeId,
      codeHint: c.codeHint,
      codeHash: '<redacted:hash>',
      ttlMode: c.ttlMode,
      state: c.state,
      createdAt: c.createdAt,
      expiresAt: c.expiresAt,
      binding: c.binding
        ? {
            ...redactObject(c.binding, { keepFullIp }),
            ...(c.binding.name ? { name: maskDeviceName(c.binding.name) } : {})
          }
        : undefined,
      permRequested: c.permRequested,
      permEffective: c.permEffective,
      createdBy: c.createdBy
    })),
    grants: input.access.grants.map((g) => ({
      grantId: g.grantId,
      deviceId: g.deviceId,
      perm: g.perm,
      permRequested: g.permRequested,
      source: g.source,
      grantedAt: g.grantedAt,
      revokedAt: g.revokedAt,
      auditId: g.auditId
    })),
    records: redactObject(input.access.records, { keepFullIp }),
    devices: input.devices.map((d) => ({
      deviceId: d.deviceId,
      name: maskDeviceName(d.name),
      platform: d.platform,
      pubKeyFingerprint: fingerprintOf(d.publicKey),
      pairedAt: d.pairedAt,
      lastSeenAt: d.lastSeenAt
    })),
    qr: 'not_collected',
    clipboard: 'not_collected'
  }

  const sessions = input.sessions.map((s) => ({
    deviceId: s.deviceId,
    deviceName: maskDeviceName(s.deviceName),
    platform: s.platform,
    connectAt: s.connectAt,
    disconnectAt: s.disconnectAt,
    disconnectReason: s.disconnectReason,
    reconnects: s.reconnects,
    ip: redactObject({ ip: s.ip ?? '' }, { keepFullIp }).ip,
    perm: s.perm
  }))

  const quality = {
    samples: input.quality.samples.slice(-300).map((s) => redactObject(s, { keepFullIp })),
    aggregate: input.quality.aggregate,
    history: input.quality.history,
    diagnosis: input.quality.diagnosis
  }

  const config = redactSettings(input.settings, keepFullIp)

  const crashIndex = { dumpsIncluded: false, entries: input.crashes }

  const textFiles: { name: string; data: Buffer }[] = [
    { name: 'system.json', data: Buffer.from(json(redactObject(input.system, { keepFullIp }))) },
    { name: 'network.json', data: Buffer.from(json(redactObject(input.network, { keepFullIp }))) },
    { name: 'pairing.json', data: Buffer.from(json(pairing)) },
    { name: 'sessions.json', data: Buffer.from(json({ sessions })) },
    { name: 'quality.json', data: Buffer.from(json(quality)) },
    { name: 'config.json', data: Buffer.from(json(config)) },
    { name: 'crash/crash-index.json', data: Buffer.from(json(crashIndex)) }
  ]

  const logEntries = input.logs.map((l) => {
    // 单文件先截到 4MB（保留尾部），再做脱敏，避免超大日志拖垮正则与内存
    const raw = l.data.length > 4 * 1024 * 1024 ? l.data.subarray(l.data.length - 4 * 1024 * 1024) : l.data
    return {
      name: `logs/${l.name}`,
      data: Buffer.from(scrubText(raw.toString('utf8'), { maskIps: !keepFullIp }))
    }
  })

  // 体积兜底：日志优先截断，仍超限则拒绝生成（不产出半成品）
  let all: { name: string; data: Buffer }[] = [...textFiles, ...logEntries]
  let total = all.reduce((sum, e) => sum + e.data.length, 0)
  if (total > MAX_PACKAGE_BYTES) {
    const budget = MAX_PACKAGE_BYTES - textFiles.reduce((sum, e) => sum + e.data.length, 0) - 64 * 1024
    const trimmed: { name: string; data: Buffer }[] = []
    let used = 0
    for (const log of logEntries) {
      const remain = budget - used
      if (remain <= 0) break
      trimmed.push({ name: log.name, data: log.data.subarray(Math.max(0, log.data.length - remain)) })
      used += Math.min(log.data.length, remain)
    }
    all = [...textFiles, ...trimmed]
    total = all.reduce((sum, e) => sum + e.data.length, 0)
  }
  if (total > MAX_PACKAGE_BYTES) {
    throw new Error('诊断内容超过 20MB 上限，已取消导出')
  }

  const prefix = 'fengli-diag/'
  const withMeta: { name: string; data: Buffer }[] = [
    { name: 'manifest.json', data: Buffer.alloc(0) },
    { name: 'README.txt', data: Buffer.from(README) },
    { name: 'summary.txt', data: Buffer.alloc(0) },
    ...all
  ]
  const files = withMeta
    .filter((e) => e.name !== 'manifest.json' && e.name !== 'summary.txt')
    .map((e) => ({
      name: e.name,
      size: e.data.length,
      sha256: crypto.createHash('sha256').update(e.data).digest('hex')
    }))
  const manifest: Record<string, unknown> = {
    schemaVersion: 1,
    platform: input.platform,
    version: input.version,
    generatedAt: new Date(generatedAt).toISOString(),
    redaction: { fullIp: keepFullIp, deviceNames: true, crashDumps: false },
    qr: 'not_collected',
    clipboard: 'not_collected',
    files
  }
  const summary = buildSummary(input, manifest)
  withMeta[0] = { name: 'manifest.json', data: Buffer.from(json(manifest)) }
  withMeta[2] = { name: 'summary.txt', data: Buffer.from(summary) }
  withMeta.push({ name: 'checksums.sha256', data: Buffer.from(checksumsOf(withMeta)) })

  const zip = createZip(withMeta.map((e) => ({ name: `${prefix}${e.name}`, data: e.data })))

  // 生成后立刻回读校验（大小 + CRC），失败则抛错，不返回半成品
  const parsed = readZip(zip, true)
  if (parsed.length !== withMeta.length) throw new Error('诊断包回读条目数不一致')
  for (const entry of parsed) {
    const expected = withMeta.find((e) => `${prefix}${e.name}` === entry.name)
    if (!expected) throw new Error(`诊断包出现未知条目：${entry.name}`)
    if (entry.data && !entry.data.equals(expected.data)) throw new Error(`诊断包条目内容不一致：${entry.name}`)
  }

  return { zip, summary, manifest, entries: withMeta }
}

/** 可选上传：仅 https、15 秒超时、≤25MB、失败可重试；默认不启用 */
export function uploadDiagnostics(
  url: string,
  zip: Buffer,
  fileName: string
): Promise<{ ok: boolean; message: string }> {
  return new Promise((resolve) => {
    let parsed: URL
    try {
      parsed = new URL(url)
    } catch {
      resolve({ ok: false, message: '上传地址无效。' })
      return
    }
    if (parsed.protocol !== 'https:') {
      resolve({ ok: false, message: '为保护隐私，诊断包仅允许上传到 https 地址。' })
      return
    }
    if (zip.length > 25 * 1024 * 1024) {
      resolve({ ok: false, message: '诊断包超过 25MB，已取消上传。' })
      return
    }
    const boundary = `----fengli${crypto.randomBytes(8).toString('hex')}`
    const head = Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${fileName}"\r\n` +
        `Content-Type: application/zip\r\n\r\n`
    )
    const tail = Buffer.from(`\r\n--${boundary}--\r\n`)
    const body = Buffer.concat([head, zip, tail])

    const req = https.request(
      parsed,
      {
        method: 'POST',
        timeout: 15_000,
        headers: {
          'Content-Type': `multipart/form-data; boundary=${boundary}`,
          'Content-Length': body.length,
          'User-Agent': 'Fengli-Diagnostics/1'
        }
      },
      (res) => {
        res.resume()
        const ok = (res.statusCode ?? 0) >= 200 && (res.statusCode ?? 0) < 300
        resolve({ ok, message: ok ? '诊断包已上传。' : `上传失败：HTTP ${res.statusCode ?? 0}` })
      }
    )
    req.on('timeout', () => {
      req.destroy(new Error('timeout'))
    })
    req.on('error', (err) => resolve({ ok: false, message: `上传失败：${err.message}` }))
    req.end(body)
  })
}

export function diagFileName(platform: string, at = Date.now()): string {
  const d = new Date(at)
  const pad = (n: number): string => String(n).padStart(2, '0')
  const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(
    d.getMinutes()
  )}${pad(d.getSeconds())}`
  return `fengli-diag-${platform}-${stamp}.zip`
}
