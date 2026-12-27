import { EventEmitter } from 'node:events'
import { IMPLEMENTED_CAPABILITIES, type Capability } from '@shared/accessTypes'
import type { ControlServer, Peer } from './controlServer'
import { hasCapability, requiredCapability } from './permissions'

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
 *  4. 默认拒绝（fail-closed）：未绑定任务、未知指令、来源不明一律丢弃；
 *  5. 【v0.3】能力维度：在归属校验之后，按连接码/授权下发的 perm 再校验指令所需能力
 *     （status.view / screen.cast / remote.input / file.transfer），权限不足只拒绝、不踢连接；
 *     本地特权 IPC 通过 authorizeLocal() 校验来源窗口、集控模式与 DevTools 二次确认。
 *
 * 注意：本模块只做归属与能力鉴权，不触碰 rtp、编码、渲染、加密原语等既有逻辑。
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
  /** 被拒绝指令所需的能力（仅 perm_denied 时有值） */
  capability?: Capability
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

/** 发送端遥测：不绑定任务，但需要投屏能力（旧客户端不会发送） */
const TELEMETRY_COMMANDS: ReadonlySet<string> = new Set(['sender.stats'])

/** 本地特权 IPC 动作 */
export type LocalAction =
  | 'code.create'
  | 'code.revoke'
  | 'code.list'
  | 'record.list'
  | 'grant.update'
  | 'grant.revoke'
  | 'diag.export'
  | 'diag.upload'
  | 'log.clear'
  | 'quality.read'
  | 'quality.restore'

export interface LocalContext {
  webContentsId: number
  frameUrl: string
  isMainWindow: boolean
  isTopFrame: boolean
  devToolsOpened: boolean
  /** 集控模式（ClassIsland / 集控服务已绑定） */
  managed: boolean
}

/** 集控模式允许的只读/导出动作，其余需本地操作员 */
const MANAGED_LOCAL_ACTIONS: ReadonlySet<LocalAction> = new Set([
  'code.list',
  'record.list',
  'diag.export',
  'quality.read'
])

/** DevTools 打开时需要二次确认的敏感动作 */
const SENSITIVE_LOCAL_ACTIONS: ReadonlySet<LocalAction> = new Set([
  'code.revoke',
  'grant.update',
  'grant.revoke',
  'diag.export',
  'diag.upload',
  'log.clear'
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

  /** 该连接当前生效的能力；旧客户端（peer.perm 未设置）视为完整权限，与 v0.2.1 行为一致 */
  private capabilityOf(peer: Peer): Capability[] {
    return peer.perm ? [...peer.perm] : [...IMPLEMENTED_CAPABILITIES]
  }

  private allowsCapability(peer: Peer, command: string): boolean {
    const cap = requiredCapability(command)
    if (!cap) return true
    return hasCapability(this.capabilityOf(peer), cap)
  }

  /** 能力不足：只记录、不计数、不踢连接（旧客户端可能因 UI 未同步而重试） */
  private denyByCapability(
    peer: Peer,
    command: string,
    kind: SessionTaskKind | null,
    taskId: string,
    owner: string
  ): AuthVerdict {
    const cap = requiredCapability(command)
    this.alarm(peer, command, kind, taskId, owner, 'perm_denied', false, cap ?? undefined)
    return { ok: false, reason: 'perm_denied' }
  }

  /**
   * 【安全校验点 2】指令分发中间层统一鉴权入口。
   * 顺序：身份 → 任务归属 → 能力（不可颠倒，避免把越权探测误判为权限不足）。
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

    // 广播通知类：业务允许多设备接收，但仍需基线能力
    if (BROADCAST_COMMANDS.has(command)) {
      if (!this.allowsCapability(peer, command)) return this.denyByCapability(peer, command, null, '', '')
      return { ok: true }
    }

    // 发送端遥测：不绑定任务，但必须持有投屏能力
    if (TELEMETRY_COMMANDS.has(command)) {
      if (!this.allowsCapability(peer, command)) return this.denyByCapability(peer, command, 'cast', '', '')
      return { ok: true }
    }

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
      if (!this.allowsCapability(peer, command)) return this.denyByCapability(peer, command, kind, taskId, owner ?? '')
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
      // 能力判定：screen.stop 作为收尾例外，避免"权限被撤后无法停止投屏"死锁
      if (command !== 'screen.stop' && !this.allowsCapability(peer, command)) {
        return this.denyByCapability(peer, command, kind, taskId, owner)
      }
      return { ok: true }
    }

    // 未知指令默认拒绝；不计入违规次数，避免协议版本差异导致误踢
    this.alarm(peer, command, null, '', '', 'unknown_command', false)
    return { ok: false, reason: 'unknown_command' }
  }

  /**
   * 【安全校验点 4】本地特权操作鉴权（IPC）。
   * 只允许主窗口顶层 frame 调用；DevTools 打开时敏感操作需二次确认；
   * 集控模式下按服务器下发的能力收敛。
   */
  authorizeLocal(action: LocalAction, ctx: LocalContext): AuthVerdict {
    if (!ctx.isMainWindow || !ctx.isTopFrame) return { ok: false, reason: 'not_privileged_frame' }
    if (!/^(file:\/\/|http:\/\/localhost[:/]|http:\/\/127\.0\.0\.1[:/])/.test(ctx.frameUrl)) {
      return { ok: false, reason: 'bad_origin' }
    }
    if (ctx.managed && !MANAGED_LOCAL_ACTIONS.has(action)) {
      return { ok: false, reason: 'operator_capability' }
    }
    if (ctx.devToolsOpened && SENSITIVE_LOCAL_ACTIONS.has(action)) {
      return { ok: false, reason: 'confirm_required' }
    }
    return { ok: true }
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
    countable: boolean,
    capability?: Capability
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
      capability,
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
