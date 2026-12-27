import crypto from 'node:crypto'

/**
 * 诊断包与日志落盘前的脱敏工具。
 *
 * 原则：
 * - 结构化数据按 key 白名单处理，避免正则误伤；
 * - 自由文本用正则兜底（连接码、token、私钥、公钥原文、Bearer、用户目录）；
 * - IP 默认掩码，公钥替换为指纹（指纹不是公钥原文，保留可比对性）。
 */

const SENSITIVE_KEY =
  /^(password|passwd|pwd|secret|credential|credentialsecret|token|nonce|privatekey|private_key|sessionkey|session_key|filekey|file_key|datakey|data_key|pairingcode|pairing_code|code|codecipher|code_cipher|clipboard|turncredential|turn_credential|turnusername)$/i

const PATH_KEY = /(dir|path|folder|filename|savepath|receivedir|fullpath)$/i
const IP_KEY = /(^ip$|sourceip|peerip|remoteip|address|egress)/i

export function maskIp(ip: string | undefined, keepFull = false): string {
  if (!ip) return ''
  if (keepFull) return ip
  if (ip.includes(':')) {
    const parts = ip.split(':').filter(Boolean)
    return `${parts.slice(0, 3).join(':')}::/48`
  }
  const parts = ip.split('.')
  if (parts.length !== 4) return ip
  return `${parts[0]}.${parts[1]}.*.*`
}

export function maskCidr(cidr: string | undefined, keepFull = false): string {
  if (!cidr) return ''
  if (keepFull) return cidr
  const [addr, prefix] = cidr.split('/')
  const parts = addr.split('.')
  if (parts.length !== 4) return cidr
  return `${parts[0]}.${parts[1]}.0.0/${prefix ?? '24'}`
}

export function maskDeviceName(name: string | undefined): string {
  if (!name) return ''
  const chars = [...name]
  if (chars.length <= 1) return '*'
  return `${chars[0]}*${chars.length > 2 ? '…' : ''}`
}

/** 文件路径只保留 <dir>/文件名.扩展名，去掉盘符与用户名 */
export function redactPath(p: string | undefined): string {
  if (!p) return ''
  const base = p.split(/[\\/]/).filter(Boolean).pop() ?? ''
  const dot = base.lastIndexOf('.')
  if (dot > 0 && dot < base.length - 1) {
    return `<dir>/${base.slice(0, dot)}.<ext>`
  }
  return base ? `<dir>/${base}` : '<redacted:path>'
}

export function fingerprintOf(publicKeyBase64: string | undefined): string {
  if (!publicKeyBase64) return ''
  try {
    return crypto.createHash('sha256').update(Buffer.from(publicKeyBase64, 'base64')).digest('hex')
  } catch {
    return ''
  }
}

const SCRUB_RULES: { re: RegExp; to: string }[] = [
  { re: /fengli:\/\/pair\?[^\s"']+/gi, to: 'fengli://pair?<redacted>' },
  { re: /([?&]c=)\d{6}/g, to: '$1<redacted>' },
  { re: /连接码[\s:：]*\d{3}[\s-]?\d{3}/g, to: '连接码 <redacted>' },
  { re: /Bearer\s+[A-Za-z0-9._~+/=-]+/gi, to: 'Bearer <redacted>' },
  {
    re: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
    to: '<redacted:private-key>'
  },
  { re: /MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcD[A-Za-z0-9+/=]{20,}/g, to: '<redacted:public-key>' },
  { re: /\b[0-9a-f]{32,}\b/gi, to: '<redacted:hex>' },
  { re: /\b[A-Fa-f0-9]{2}(?::[A-Fa-f0-9]{2}){5,}\b/g, to: '<redacted:mac>' }
]

const IPV4_RE = /\b(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\b/g

/**
 * 自由文本兜底脱敏。
 * `maskIps=true` 用于诊断包导出；本地日志保留 IP 便于排查。
 */
export function scrubText(text: string, opts: { maskIps?: boolean } = {}): string {
  // 超大块（例如轮转日志被整体读入）分段处理，避免正则在大字符串上栈溢出
  if (text.length > 1_000_000) {
    const parts: string[] = []
    for (let i = 0; i < text.length; i += 1_000_000) {
      parts.push(scrubSmall(text.slice(i, i + 1_000_000), opts))
    }
    return parts.join('')
  }
  return scrubSmall(text, opts)
}

function scrubSmall(text: string, opts: { maskIps?: boolean }): string {
  let out = text
  for (const rule of SCRUB_RULES) out = out.replace(rule.re, rule.to)
  out = out
    .replace(/([A-Za-z]:\\Users\\)[^\\/\s]+/g, '$1<user>')
    .replace(/(\/(?:home|Users)\/)[^/\s]+/g, '$1<user>')
  if (opts.maskIps) {
    out = out.replace(IPV4_RE, (m, a: string, b: string) => {
      // 端口/版本号等四段数字也按 IP 处理，宁可多掩码
      return `${a}.${b}.*.*`
    })
  }
  return out
}

export interface RedactOptions {
  keepFullIp?: boolean
  maskDeviceNames?: boolean
  depth?: number
}

/**
 * 结构化数据脱敏：按 key 处理敏感值、路径、IP、公钥。
 * 返回新对象，不修改入参（诊断包构建时原数据仍需在本机使用）。
 */
export function redactObject<T>(value: T, opts: RedactOptions = {}): T {
  const depth = opts.depth ?? 0
  if (depth > 8) return '<redacted:deep>' as unknown as T
  if (value === null || value === undefined) return value
  if (Array.isArray(value)) {
    return value.map((item) => redactObject(item, { ...opts, depth: depth + 1 })) as unknown as T
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
      if (SENSITIVE_KEY.test(key)) {
        out[key] = '<redacted>'
        continue
      }
      if (key === 'publicKey' || key === 'pub') {
        out.pubKeyFingerprint = fingerprintOf(String(val ?? ''))
        continue
      }
      if (typeof val === 'string') {
        if (PATH_KEY.test(key)) {
          out[key] = redactPath(val)
          continue
        }
        if (IP_KEY.test(key) || key.endsWith('Ip') || key.endsWith('ip')) {
          out[key] = maskIp(val, opts.keepFullIp)
          continue
        }
        if (/subnet/i.test(key)) {
          out[key] = maskCidr(val, opts.keepFullIp)
          continue
        }
        if (key === 'deviceName' && opts.maskDeviceNames !== false) {
          out[key] = maskDeviceName(val)
          continue
        }
        out[key] = scrubText(val, { maskIps: !opts.keepFullIp })
        continue
      }
      out[key] = redactObject(val, { ...opts, depth: depth + 1 })
    }
    return out as unknown as T
  }
  return value
}

/** 配置摘要白名单：只保留可公开的设置项，TURN 凭证等一律剔除 */
export function redactSettings(settings: Record<string, unknown>, keepFullIp = false): Record<string, unknown> {
  const allowed = [
    'deviceName',
    'castFps',
    'castWidth',
    'castCodec',
    'castBitrateMode',
    'castBitrateKbps',
    'castShareMode',
    'autoAcceptFile',
    'autoAcceptCast',
    'blackoutProtection',
    'classIslandEnabled',
    'minimizeToTray',
    'autoStart',
    'receiveDir',
    'turnUrl',
    'diagUploadUrl',
    'codeDefaultTtl'
  ]
  const out: Record<string, unknown> = {}
  for (const key of allowed) {
    if (!(key in settings)) continue
    const value = settings[key]
    if (key === 'receiveDir') out[key] = redactPath(String(value ?? ''))
    else if (key === 'deviceName') out[key] = maskDeviceName(String(value ?? ''))
    else if (key === 'turnUrl') out[key] = value ? String(value) : ''
    else out[key] = value
  }
  out.turnCredentialConfigured = Boolean(settings.turnCredential)
  out.turnUsernameConfigured = Boolean(settings.turnUsername)
  out.ipMasked = !keepFullIp
  return out
}
