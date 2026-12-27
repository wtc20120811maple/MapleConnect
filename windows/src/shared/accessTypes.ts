/**
 * 连接码安全增强（v0.3）共享类型。
 *
 * 主进程与渲染进程都引用本文件；这里只放纯类型与常量，禁止引入 Node/Electron 依赖。
 * 安全边界（ECDSA/ECDH/AES-256-GCM/公钥固定/媒体面）不因本文件改变。
 */

/** 连接码有效期档位 */
export type CodeTtlMode = '5m' | '10m' | '20m' | 'today'

/** 连接码生命周期状态 */
export type CodeState = 'pending' | 'claiming' | 'used' | 'expired' | 'revoked'

/** 会话能力（权限）标识 */
export type Capability =
  | 'status.view'
  | 'screen.cast'
  | 'remote.input'
  | 'file.transfer'
  | 'clipboard'
  | 'cli'

/** 当前版本真正实现的能力；预留能力可勾选但不会生效 */
export const IMPLEMENTED_CAPABILITIES: readonly Capability[] = [
  'status.view',
  'screen.cast',
  'remote.input',
  'file.transfer'
]

/** 预留能力：协议与 UI 保留，但被控端不会因此放行任何指令 */
export const RESERVED_CAPABILITIES: readonly Capability[] = ['clipboard', 'cli']

export const ALL_CAPABILITIES: readonly Capability[] = [
  ...IMPLEMENTED_CAPABILITIES,
  ...RESERVED_CAPABILITIES
]

export const CAPABILITY_LABELS: Record<Capability, string> = {
  'status.view': '查看状态',
  'screen.cast': '投屏',
  'remote.input': '远程控制',
  'file.transfer': '文件传输',
  clipboard: '剪贴板',
  cli: 'CLI'
}

/** 权限预设；custom 表示自定义组合 */
export type PermissionPreset =
  | 'status'
  | 'cast'
  | 'input'
  | 'file'
  | 'clipboard'
  | 'cli'
  | 'full'
  | 'custom'

export const PRESET_LABELS: Record<PermissionPreset, string> = {
  status: '仅查看状态',
  cast: '仅投屏',
  input: '仅远控',
  file: '仅文件',
  clipboard: '仅剪贴板（未实现）',
  cli: '仅 CLI（未实现）',
  full: '完整权限',
  custom: '自定义'
}

/** 设备绑定规则；字段全部可选，组合后按强度从高到低判定 */
export interface BindingRule {
  /** sha256(SPKI) 全量 hex（强约束） */
  fingerprint?: string
  /** 客户端自报名称（弱约束） */
  name?: string
  /** 客户端自报平台（弱约束） */
  platform?: string
  /** 服务端推导的网络类型（中约束） */
  netType?: string
  /** 服务端推导的网段 CIDR（强约束） */
  subnet?: string
}

export interface CodeClaim {
  claimId: string
  deviceId: string
  at: number
  expiresAt: number
}

export interface PairingCode {
  /** 审计主键 */
  codeId: string
  /** HMAC-SHA256(installSalt, code) 前 16 hex，仅用于匹配，不可逆 */
  codeHash: string
  /** 展示占位，永远不包含真实码位 */
  codeHint: string
  /** safeStorage 加密后的码值；不可用时不写 */
  codeCipher?: string
  ttlMode: CodeTtlMode
  createdAt: number
  expiresAt: number
  state: CodeState
  claim?: CodeClaim
  usedAt?: number
  usedByDeviceId?: string
  revokedAt?: number
  revokedBy?: 'operator' | 'auto'
  binding?: BindingRule
  /** 创建时请求的能力（可能包含预留能力） */
  permRequested: Capability[]
  /** 实际生效的能力（与 IMPLEMENTED_CAPABILITIES 求交） */
  permEffective: Capability[]
  auditId: string
  createdBy?: 'operator' | 'auto'
}

/** 连接尝试结果枚举（写入使用记录） */
export type AccessResult =
  | 'success'
  | 'bad_code'
  | 'locked'
  | 'expired'
  | 'revoked'
  | 'used'
  | 'binding_mismatch'
  | 'denied'
  | 'busy'
  | 'rate_limited'
  | 'signature'
  | 'identity'
  | 'proto'
  | 'network'

/** 各阶段耗时（毫秒时间戳或耗时） */
export interface AccessTimings {
  acceptedAt: number
  helloAt?: number
  challengeAt?: number
  pairRequestAt?: number
  validateMs?: number
  operatorMs?: number
  resultAt?: number
  readyAt?: number
  totalMs?: number
  firstFrameMs?: number
}

export interface AccessRecord {
  auditId: string
  codeId?: string
  deviceId?: string
  deviceName?: string
  platform?: string
  /** 公钥指纹（sha256 全量 hex），不是公钥原文 */
  fingerprint?: string
  sourceIp?: string
  netType?: string
  subnet?: string
  result: AccessResult
  failReason?: string
  timings: AccessTimings
  startedAt: number
  finishedAt?: number
}

/** 设备授权（配对成功或旧设备迁移产生） */
export interface Grant {
  grantId: string
  deviceId: string
  perm: Capability[]
  permRequested: Capability[]
  source: 'code' | 'operator' | 'legacy'
  codeId?: string
  grantedAt: number
  revokedAt?: number
  auditId: string
}

/** 渲染进程展示用的连接码视图（不含码值时 code 为 null） */
export interface CodeView {
  codeId: string
  state: CodeState
  /** 仅 pending / claiming 且本机可解码时返回真实 6 位码 */
  code: string | null
  ttlMode: CodeTtlMode
  createdAt: number
  expiresAt: number
  binding?: BindingRule
  permRequested: Capability[]
  permEffective: Capability[]
  usedAt?: number
  usedByDeviceId?: string
  usedByName?: string
  revokedAt?: number
  lastResult?: AccessResult
  lastFailReason?: string
  auditId: string
}

/** LocalBridge / 插件使用的六态（含 disabled/none） */
export type BridgeCodeState =
  | 'pending'
  | 'used'
  | 'expired'
  | 'revoked'
  | 'binding_mismatch'
  | 'failed'
  | 'disabled'
  | 'none'
