/**
 * 手机端 sender.stats 遥测的归属管理（纯逻辑，便于单测）。
 *
 * 规则：
 *  1. 只接受「当前投屏会话所属设备」发来的遥测；
 *  2. 按 castId 隔离，防止上一次投屏的编码耗时/目标码率串到下一次；
 *  3. 会话结束（或设备断开）必须 clear()，避免陈旧数据被诊断包引用。
 */
export interface CastOwnership {
  castId: string
  deviceId: string
}

export class SenderTelemetry {
  private byCast = new Map<string, Record<string, unknown>>()

  /** 返回是否被接受；不接受时不改动已有数据 */
  accept(
    active: CastOwnership | null,
    fromDeviceId: string | undefined,
    msg: Record<string, unknown>
  ): boolean {
    if (!active || !fromDeviceId || active.deviceId !== fromDeviceId) return false
    const castId = typeof msg.castId === 'string' ? msg.castId : active.castId
    if (castId !== active.castId) return false
    this.byCast.set(castId, msg)
    return true
  }

  get(castId: string): Record<string, unknown> {
    return this.byCast.get(castId) ?? {}
  }

  clear(): void {
    this.byCast.clear()
  }
}
