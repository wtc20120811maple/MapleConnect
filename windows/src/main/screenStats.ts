/**
 * screen.stats 载荷组装（纯函数，便于单测）。
 *
 * 约定：无法测量的指标一律显式 `null`，接收端显示「不可用」，绝不用 0 代替。
 * 字段与 docs/protocol.md「screen.stats」一致；新增字段对旧客户端是可忽略的 JSON 字段。
 */
export interface ScreenStatsContext {
  /** 首帧时间 − TCP 接入时间；首帧前为 null */
  connectMs: number | null
  /** 同一设备累计重连次数；未知为 null */
  reconnects: number | null
  /** lan|tailscale|zerotier|easytier|wireguard|routed|unknown */
  netType: string
  /** 对端子网 a.b.c.0/24 */
  subnet: string | null
  /** 网络诊断结论（8 类之一） */
  diagCode: string | null
}

export interface ScreenStatsInput {
  castId: string
  width: number
  height: number
  fps: number
  kbps: number
  rttMs: number
  decodeMs?: number
  renderMs?: number
  jitterMs?: number
  bufferMs?: number
  lossPermille?: number
  nack?: number
  fragRecv?: number
  context?: ScreenStatsContext
}

const round1 = (v: number): number => Math.round(v * 10) / 10

export function buildScreenStatsPayload(p: ScreenStatsInput): Record<string, unknown> {
  const ctx = p.context
  return {
    t: 'screen.stats',
    castId: p.castId,
    width: p.width,
    height: p.height,
    fps: p.fps,
    kbps: p.kbps,
    // 0 表示未测到（旧链路固定上报 0），按不可用处理
    rttMs: p.rttMs > 0 ? p.rttMs : null,
    decodeMs: p.decodeMs ?? null,
    renderMs: p.renderMs ?? null,
    connectMs: ctx?.connectMs ?? null,
    reconnects: ctx?.reconnects ?? null,
    fragRecv: p.fragRecv ?? null,
    netType: ctx?.netType ?? 'unknown',
    subnet: ctx?.subnet ?? null,
    diagCode: ctx?.diagCode ?? null,
    ...(p.jitterMs !== undefined ? { jitterMs: round1(p.jitterMs) } : {}),
    ...(p.bufferMs !== undefined ? { bufferMs: p.bufferMs } : {}),
    ...(p.lossPermille !== undefined ? { lossPermille: p.lossPermille } : {}),
    ...(p.nack !== undefined ? { nack: p.nack } : {})
  }
}
