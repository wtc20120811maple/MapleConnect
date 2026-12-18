import { EventEmitter } from 'node:events'
import type { ControlServer, Peer } from './controlServer'

/**
 * 会话指令统一鉴权中间层（M2 安全修复）
 *
 * 背景：cast.ts / transferManager.ts 处理 input.event、rtc.*、file.finish 等会话指令时，
 * 只校验 castId / taskId 是否命中当前任务，没有校验「这条指令是不是任务发起方发的」。
 * 结果是：任何已配对的其他设备都可以伪造 castId / taskId 注入鼠标事件、干扰投屏或文件任务。
 *
 * 修复思路：
 *  1. 任务建立时（CastManager.onScreenStart / TransferManager.handleOffer / sendFiles）
 *     强制把 taskId / castId 与发起方 peer.deviceId 绑定，未绑定的任务不存在；
 *  2. 指令分发中间层（Controller.dispatchControl）统一调用 authorize()：
 *     取出「这条连接对应的 peer.deviceId」与「任务绑定的 deviceId」比对，
 *     不一致直接丢弃指令 + 记录安全告警 + 可选断开连接；
 *  3. 白名单区分：广播通知类指令单独放行，控制 / 输入 / 文件 / RTC 控制指令必须强绑定；
 *  4. 默认拒绝（fail-closed）：未绑定任务、未知指令、来源不明一律丢弃。
 *
 * 注意：本模块只做归属鉴权，不触碰 rtp、编码、渲染、加密原语等既有逻辑。
 */

export type SessionTaskKind = 'cast' | 'transfer'

/** 安全告警事件内容，供上层写日志 / 弹窗 / 审计 */
export interface SecurityAlert {
  level: 'warn' | 'error'
  /** 被拒绝的指令名（msg.t） */
  command: string
  /** 指令来源连接的 deviceId（攻击者 / 误发方） */
  fromDeviceId: string
  fromIp: string
  /** 指令声称操作的任务类型 */
  taskKind: SessionTaskKind | null
  /** 指令声称操作的 castId / taskId */
  taskId: string
  /** 任务真实绑定的 deviceId；任务不存在时为空串 */
  expectedDeviceId: string
  reason: string
  /** 该设备累计违规次数（仅计入可判定为攻击的行为） */
  strikes: number
  /** 本次是否已断开该连接 */
  kicked: boolean
}

export interface AuthVerdict {
  ok: boolean
  reason?: string
}

export interface SessionGuardOptions {
  /** 累计多少次违规后断开连接；0 表示不断开 */
  maxStrikes?: number
  /** 是否允许在违规达到阈值时断开来源连接 */
  kickOnViolation?: boolean
  /** 违规计数的统计窗口，超出后重新计数 */
  strikeWindowMs?: number
}

/**
 * 【安全校验点 A】强绑定指令白名单
 * 这些指令会驱动本机鼠标键盘、改写会话状态、影响文件落盘，必须来自任务发起方。
 */
const STRICT_COMMANDS: ReadonlySet<string> = new Set([
  // 投屏会话控制
  'screen.stop',
  'screen.state',
  // RTC 信令控制
  'rtc.offer',
  'rtc.answer',
  'rtc.ice',
  // 输入注入 / 批注叠加（会真实驱动本机指针或改写画面叠加层）
  'input.event',
  'annotate.stroke',
  'annotate.clear',
  // 文件传输会话
  'file.accept',
  'file.finish',
  'file.verified',
  'file.progress',
  'file.cancel'
])

/**
 * 【安全校验点 B】建任务指令
 * 本身没有「已有任务」可校验，但 castId / taskId 不得被其他设备抢占，
 * 否则后到的设备可以覆盖别人的会话。真正的绑定在管理器内完成。
 */
const CREATE_COMMANDS: ReadonlySet<string> = new Set(['screen.start', 'file.offer'])

/**
 * 【安全校验点 C】广播通知类指令白名单
 * 业务上允许多设备接收，且不携带会话控制语义，单独放行。
 * 新增此类指令必须显式登记到这里，默认一律拒绝。
 */
const BROADCAST_COMMANDS: ReadonlySet<string> = new Set([
  'device.update',
  'session.ready',
  'session.kick',
  'ping',
  'pong'
])

interface Binding {
  owner: string
  kind: SessionTaskKind
  boundAt: number
}

interface StrikeRecord {
  count: number
  firstAt: number
}

export class SessionGuard extends EventEmitter {
  private bindings = new Map<string, Binding>()
  private strikes = new Map<string, StrikeRecord>()
  private readonly maxStrikes: number
  private readonly kickOnViolation: boolean
  private readonly strikeWindowMs: number

  constructor(
    private control: ControlServer,
    options: SessionGuardOptions = {}
  ) {
    super()
    this.maxStrikes = options.maxStrikes ?? 3
    this.kickOnViolation = options.kickOnViolation ?? true
    this.strikeWindowMs = options.strikeWindowMs ?? 5 * 60_000
  }

  private keyOf(kind: SessionTaskKind, id: string): string {
    return `${kind}:${id}`
  }

  /**
   * 【安全校验点 1】任务建立时强制绑定 taskId / castId ↔ 发起方 deviceId。
   * 已被其他设备占用时返回 false，调用方必须拒绝本次任务建立。
   * 同一设备重复绑定（重试 / 续传）视为幂等。
   */
  bind(kind: SessionTaskKind, id: string, deviceId: string): boolean {
    if (!id || !deviceId) return false
    const key = this.keyOf(kind, id)
    const current = this.bindings.get(key)
    if (current && current.owner !== deviceId) return false
    this.bindings.set(key, { owner: deviceId, kind, boundAt: current?.boundAt ?? Date.now() })
    return true
  }

  /** 任务结束（完成 / 失败 / 取消 / 停止）时解除绑定，避免表无限增长 */
  unbind(kind: SessionTaskKind, id: string): void {
    if (!id) return
    this.bindings.delete(this.keyOf(kind, id))
  }

  ownerOf(kind: SessionTaskKind, id: string): string | null {
    if (!id) return null
    return this.bindings.get(this.keyOf(kind, id))?.owner ?? null
  }

  /** file.* 归传输任务，其余会话指令归投屏任务 */
  private taskKindOf(command: string): SessionTaskKind {
    return command.startsWith('file.') ? 'transfer' : 'cast'
  }

  private taskIdOf(kind: SessionTaskKind, msg: Record<string, unknown>): string {
    return String((kind === 'transfer' ? msg.taskId : msg.castId) ?? '')
  }

  /**
   * 【安全校验点 2】指令分发中间层统一鉴权入口。
   * 返回 ok=false 时，调用方必须直接丢弃该指令，不得进入业务处理。
   */
  authorize(peer: Peer, msg: Record<string, unknown>): AuthVerdict {
    const command = String(msg.t ?? '')
    const from = peer.deviceId ?? ''

    // 来源连接必须已完成握手并带有设备身份，否则任何会话指令都不可信
    if (peer.state !== 'ready' || !from) {
      this.alarm(peer, command, null, '', '', 'unauthenticated', false)
      return { ok: false, reason: 'unauthenticated' }
    }

    // 广播通知类：业务允许多设备接收，单独放行
    if (BROADCAST_COMMANDS.has(command)) return { ok: true }

    const kind = this.taskKindOf(command)
    const taskId = this.taskIdOf(kind, msg)

    if (CREATE_COMMANDS.has(command)) {
      if (!taskId) {
        this.alarm(peer, command, kind, '', '', 'missing_task_id', false)
        return { ok: false, reason: 'missing_task_id' }
      }
      const owner = this.ownerOf(kind, taskId)
      if (owner && owner !== from) {
        // 试图用别人的 castId / taskId 抢占或覆盖会话
        this.alarm(peer, command, kind, taskId, owner, 'task_id_taken', true)
        return { ok: false, reason: 'task_id_taken' }
      }
      return { ok: true }
    }

    if (STRICT_COMMANDS.has(command)) {
      if (!taskId) {
        this.alarm(peer, command, kind, '', '', 'missing_task_id', false)
        return { ok: false, reason: 'missing_task_id' }
      }
      const owner = this.ownerOf(kind, taskId)
      // fail-closed：任务不存在或未绑定时一律拒绝，不给「先发指令再补绑定」留口子
      if (!owner) {
        this.alarm(peer, command, kind, taskId, '', 'unbound_task', false)
        return { ok: false, reason: 'unbound_task' }
      }
      if (owner !== from) {
        // 核心漏洞：其他已配对设备伪造 castId / taskId 注入指令
        this.alarm(peer, command, kind, taskId, owner, 'owner_mismatch', true)
        return { ok: false, reason: 'owner_mismatch' }
      }
      return { ok: true }
    }

    // 未知指令默认拒绝；不计入违规次数，避免协议版本差异导致误踢
    this.alarm(peer, command, null, '', '', 'unknown_command', false)
    return { ok: false, reason: 'unknown_command' }
  }

  /**
   * 【安全校验点 3】记录安全告警，并在达到阈值时断开来源连接（可选策略）。
   * countable=false 的拒绝只记录不计数，用于协议差异 / 状态不同步等非攻击场景。
   */
  private alarm(
    peer: Peer,
    command: string,
    taskKind: SessionTaskKind | null,
    taskId: string,
    expectedDeviceId: string,
    reason: string,
    countable: boolean
  ): void {
    const from = peer.deviceId ?? ''
    let strikes = 0
    if (countable && from) strikes = this.addStrike(from)

    const shouldKick =
      countable && this.kickOnViolation && this.maxStrikes > 0 && strikes >= this.maxStrikes

    const alert: SecurityAlert = {
      level: countable ? 'error' : 'warn',
      command,
      fromDeviceId: from,
      fromIp: peer.ip,
      taskKind,
      taskId,
      expectedDeviceId,
      reason,
      strikes,
      kicked: shouldKick
    }
    this.emit('security-alert', alert)

    if (shouldKick) {
      this.strikes.delete(from)
      this.control.kick(from, 'security_violation')
    }
  }

  private addStrike(deviceId: string): number {
    const now = Date.now()
    const rec = this.strikes.get(deviceId)
    if (!rec || now - rec.firstAt > this.strikeWindowMs) {
      this.strikes.set(deviceId, { count: 1, firstAt: now })
      return 1
    }
    rec.count += 1
    return rec.count
  }
}
