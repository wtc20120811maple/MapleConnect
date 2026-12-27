import type {
  AccessRecord,
  BindingRule,
  Capability,
  CodeTtlMode,
  CodeView,
  PermissionPreset
} from './accessTypes'
import type { QualitySample } from './qualityTypes'

export const PORTS: {
  control: number
  beacon: number
  data: number
  castUdp: number
  localBridge: number
} = {
  control: 47651,
  beacon: 47652,
  data: 47653,
  castUdp: 47655,
  localBridge: 47672
}

/**
 * 仅开发/测试用的端口偏移（本机双实例联调）。
 * 正式安装包不调用：打包后 `app.isPackaged` 为 true，入口会忽略该参数。
 */
export function applyPortOffset(offset: number): void {
  if (!Number.isFinite(offset) || offset <= 0) return
  PORTS.control += offset
  PORTS.beacon += offset
  PORTS.data += offset
  PORTS.castUdp += offset
  PORTS.localBridge += offset
}

export const PROTO_VERSION = 1
export const CODE_TTL_SECONDS = 300
export const CODE_LOCK_SECONDS = 60
export const CODE_MAX_FAILURES = 5

export interface DeviceRecord {
  deviceId: string
  name: string
  platform: 'android' | 'ios' | 'windows' | 'macos' | string
  publicKey: string
  pairedAt: number
  lastSeenAt: number
  autoAcceptFile?: boolean
  autoAcceptCast?: boolean
  /** 该设备当前生效的能力（缺省视为旧版全权） */
  perm?: Capability[]
  grantId?: string
  grantSource?: 'code' | 'operator' | 'legacy'
}

export interface Settings {
  deviceName: string
  /** 自备 TURN 地址（turn:/turns:）；与账号、凭证三项全空时不启用中继 */
  turnUrl: string
  /** 自备 TURN 账号 */
  turnUsername: string
  /** 自备 TURN 凭证（仅保存在本机设置文件中，不写入日志） */
  turnCredential: string
  receiveDir: string
  autoAcceptFile: boolean
  autoAcceptCast: boolean
  blackoutProtection: boolean
  castFps: number
  castWidth: number
  castCodec: 'h264' | 'h265'
  castBitrateMode: 'auto' | 'manual'
  castBitrateKbps: number
  castShareMode: 'screen' | 'window'
  castWindowId: string
  castWindowName: string
  autoStart: boolean
  classIslandEnabled: boolean
  minimizeToTray: boolean
  /** 最近一次展示过更新日志的版本号，用于只在首次打开新版本时显示更新日志 */
  lastSeenVersion: string
  /** 新建连接码的默认有效期档位 */
  codeDefaultTtl: CodeTtlMode
  /** 可选诊断包上传地址（空 = 关闭上传）；仅接受 https */
  diagUploadUrl: string
  /** 诊断包是否包含完整 IP（默认 false，即掩码） */
  diagIncludeFullIp: boolean
  /** 单个日志文件轮转上限（MB） */
  logMaxMb: number
}

export type ConnState = 'online' | 'idle'
export type CastDir = 'phone_to_pc' | 'pc_to_phone'
export type CastPhase = 'confirming' | 'preparing' | 'streaming' | 'stopping'

export interface CastInfo {
  castId: string
  dir: CastDir
  deviceId: string
  deviceName: string
  phase: CastPhase
  blackout: boolean
  startedAt: number
  stats?: { width: number; height: number; fps: number; kbps: number; rttMs: number }
}

export interface TransferFileMeta {
  idx: number
  name: string
  size: number
  mime?: string
  relPath?: string
}

export interface TransferInfo {
  taskId: string
  direction: 'in' | 'out'
  deviceId: string
  deviceName: string
  files: TransferFileMeta[]
  totalSize: number
  transferred: number
  status: 'waiting' | 'active' | 'done' | 'failed' | 'canceled'
  message?: string
  createdAt: number
  speed?: number
  saveDir?: string
}

export interface PairingCodeInfo {
  code: string
  expiresAt: number
}

export interface LocalBridgeInfo {
  port: number
  running: boolean
}

export interface AppState {
  version: string
  deviceName: string
  deviceId: string
  pairingCode: PairingCodeInfo | null
  lanAddress: string
  lanAddresses: string[]
  localBridge: LocalBridgeInfo
  devices: DeviceRecord[]
  connected: {
    deviceId: string
    name: string
    platform: string
    connectedAt: number
    ip: string
    latencyMs?: number
  }[]
  cast: CastInfo | null
  transfers: TransferInfo[]
  settings: Settings
  mdnsRunning: boolean
  /** 最近的连接码（含状态，最多 20 条） */
  pairingCodes: CodeView[]
  /** 最近的连接尝试记录（本地审计，IP 为全量，导出时掩码） */
  accessRecords: AccessRecord[]
  /** 当前投屏会话的质量样本（无会话时为 null） */
  quality: QualitySample | null
}

export interface ClassUiState {
  serverUrl: string
  org: string
  bound: boolean
  classId: string
  className: string
  boundAt: number
  managed: boolean
  lastError: string
}

export type DialogKind = 'pair' | 'receiveFiles' | 'cast' | 'error'

export interface PairDialogData {
  requestId: string
  deviceId: string
  deviceName: string
  platform: string
  ip: string
}

export interface ReceiveFilesDialogData {
  taskId: string
  deviceId: string
  deviceName: string
  files: TransferFileMeta[]
  totalSize: number
  saveDir: string
  dangerous: string[]
  freeSpace: number
}

export interface CastDialogData {
  castId: string
  deviceId: string
  deviceName: string
  dir: CastDir
}

export interface ErrorDialogData {
  title: string
  message: string
  detail?: string
}

export interface DialogRequest {
  id: string
  kind: DialogKind
  pair?: PairDialogData
  receive?: ReceiveFilesDialogData
  cast?: CastDialogData
  error?: ErrorDialogData
}

export interface DialogResponse {
  id: string
  allow: boolean
  trust?: boolean
  cancel?: boolean
}

export interface CastSignalPayload {
  castId: string
  kind: 'offer' | 'answer' | 'ice'
  sdp?: string
  candidate?: Record<string, unknown>
}

export interface CastTransportInfo {
  proto: 'fengli-rtp'
  version: number
  port: number
  /** 8 字节会话令牌的 16 位十六进制表示，随 RTP/反馈包携带 */
  token: string
}

export interface CastFramePayload {
  castId: string
  frameId: number
  keyframe: boolean
  rtpTimestamp: number
  /** Annex-B H.264 访问单元 */
  data: Uint8Array
}

export interface CastNetStats {
  castId: string
  lossPermille: number
  jitterMs: number
  /** 动态抖动缓冲当前目标延迟（毫秒） */
  bufferMs: number
  recvKbps: number
  nackSent: number
  framesCompleted: number
  framesDropped: number
  keyframeRequests: number
  /** 以下为 v0.3 可选指标；缺失/不可测量时为 undefined，UI 显示「不可用」 */
  decodeMs?: number
  renderMs?: number
  connectMs?: number
  reconnects?: number
  fragRecv?: number
  netType?: string
  subnet?: string
  diagCode?: string
}

export interface CaptureSourceInfo {
  id: string
  name: string
}

export interface SnackbarMessage {
  id: number
  text: string
  tone: 'info' | 'warn' | 'error' | 'success'
}

export interface RendererApi {
  getState(): Promise<AppState>
  onState(cb: (s: AppState) => void): () => void
  onDialog(cb: (d: DialogRequest) => void): () => void
  onSnackbar(cb: (m: SnackbarMessage) => void): () => void
  respondDialog(res: DialogResponse): void
  refreshCode(): Promise<void>
  disconnectDevice(deviceId: string): Promise<void>
  forgetDevice(deviceId: string): Promise<void>
  renameDevice(deviceId: string, name: string): Promise<void>
  stopCast(): Promise<void>
  pickAndSendFiles(): Promise<void>
  sendFiles(paths: string[]): Promise<{ ok: boolean; message?: string }>
  cancelTransfer(taskId: string): Promise<void>
  retryTransfer(taskId: string): Promise<{ ok: boolean; message?: string }>
  openPath(path: string): Promise<void>
  chooseReceiveDir(): Promise<void>
  updateSettings(patch: Partial<Settings>): Promise<void>
  setFullScreen(on: boolean): void
  quit(): void
  getPathForFile(file: File): string

  // 投屏窗口 / 采集窗口
  onCastSignal(cb: (p: CastSignalPayload) => void): () => void
  onCaptureStart(cb: (p: {
    castId: string
    sourceId: string
    sourceName: string
    fps: number
    maxWidth: number
    codec: 'h264' | 'h265'
    bitrateMode: 'auto' | 'manual'
    bitrateKbps: number
    /** 用户自备的 TURN 配置；空数组表示不启用中继 */
    iceServers: { urls: string[]; username?: string; credential?: string }[]
  }) => void): () => void
  castSignal(p: CastSignalPayload): void
  castReady(p: { castId: string }): void
  onCastFrame(cb: (p: CastFramePayload) => void): () => void
  onCastNetStats(cb: (p: CastNetStats) => void): () => void
  castKeyframeRequest(p: { castId: string }): void
  castPlayerError(p: { castId: string; message: string }): void
  captureReady(p: { castId: string }): void
  captureHeartbeat(p: { castId: string }): Promise<boolean>
  castStats(p: {
    castId: string
    width: number
    height: number
    fps: number
    kbps: number
    rttMs: number
    /** 接收端抖动缓冲平均延迟（毫秒，来自 inbound-rtp.jitterBufferDelay） */
    jitterMs?: number
    /** 接收端解码耗时（毫秒，来自 inbound-rtp.totalDecodeTime） */
    decodeMs?: number
    /** 渲染耗时（毫秒，WebGL 上传 + 绘制） */
    renderMs?: number
  }): void
  castInput(p: Record<string, unknown> & { castId: string; kind: string }): void
  castTelemetry(p: {
    castId: string
    encoderImplementation?: string
    softwareEncoder?: boolean
    loss?: number
    rttMs?: number
    kbps?: number
    targetKbps?: number
    fps?: number
    captureFps?: number
    /** 实际采集帧率持续低于目标阈值时标记采集受限 */
    captureConstrained?: boolean
    /** 发送端平均编码耗时（毫秒，来自 outbound-rtp.totalEncodeTime） */
    encodeMs?: number
    /** 发送端分辨率缩放系数（网络不良时优先降低分辨率） */
    scale?: number
  }): void
  annotateEvent(p: Record<string, unknown>): void
  onAnnotate(cb: (p: Record<string, unknown>) => void): () => void
  saveAnnotatedCast(): Promise<boolean>
  listWindows(): Promise<{ id: string; name: string }[]>
  classGet(): Promise<ClassUiState>
  classSetConfig(serverUrl: string, org: string): Promise<ClassUiState>
  classBeginBind(): Promise<{ ok: boolean; payload?: string; message?: string }>
  classCancelBind(): void
  classUnbind(): void
  onClassState(cb: (s: ClassUiState) => void): () => void
  captureError(p: { castId: string; message: string }): void
  /** 采集端 WebRTC 打洞失败（无可用直连候选/中继） */
  captureP2pFailed(p: { castId: string }): void
  getCastId(): string | null

  // ---- v0.3：连接码安全增强 / 连接质量面板 / 诊断包 ----
  codeCreate(opts: {
    ttlMode?: CodeTtlMode
    binding?: BindingRule
    preset?: PermissionPreset
    permissions?: Capability[]
  }): Promise<CodeView | null>
  codeRevoke(codeId: string): Promise<boolean>
  recordsList(limit?: number): Promise<AccessRecord[]>
  grantUpdate(deviceId: string, perm: Capability[]): Promise<{ ok: boolean; message?: string }>
  grantRevoke(deviceId: string, disconnect: boolean): Promise<{ ok: boolean; message?: string }>
  qualityGet(): Promise<QualitySample | null>
  qualityRestore(): Promise<{ ok: boolean; message?: string }>
  diagExport(): Promise<{ ok: boolean; path?: string; message?: string }>
  diagCopySummary(): Promise<{ ok: boolean; message?: string }>
  diagUpload(): Promise<{ ok: boolean; message?: string }>
  logInfo(): Promise<{ totalBytes: number; files: { stream: string; size: number; maxBytes: number }[] }>
  logClear(): Promise<void>
}

export interface DesktopBridge {
  api: RendererApi
  platform: string
}
