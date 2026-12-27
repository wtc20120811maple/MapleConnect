import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import path from 'node:path'
import { app, BrowserWindow, desktopCapturer, screen, type DesktopCapturerSource } from 'electron'
import type { CastFramePayload, CastInfo, CastNetStats, CastSignalPayload, CastTransportInfo } from '@shared/types'
import { TURN_FALLBACK_HINT, validateTurnConfig, type TurnValidation } from '@shared/turn'
import { CastUdpReceiver, type ReceivedFrame, type ReceiverStats } from './castReceiver'
import { CAST_PROTOCOL, CAST_PROTOCOL_VERSION } from './rtpProtocol'
import type { ControlServer, Peer } from './controlServer'
import type { DialogService } from './dialogs'
import type { SessionGuard } from './sessionGuard'
import type { Store } from './store'
import type { LogSink } from './logSink'
import { createCaptureWindow, createProjectionWindow } from './windows'
import { inputInjector } from './inputInjector'
import { buildScreenStatsPayload, type ScreenStatsContext } from './screenStats'
import { monitorPower } from './monitorPower'
import {
  filterPhysicalDisplays,
  isVirtualDisplayLabel,
  selectPhysicalScreenSource,
  type DisplayLike
} from './displayUtils'

export { filterPhysicalDisplays, isVirtualDisplayLabel, selectPhysicalScreenSource, type DisplayLike }

/** 每 1s 上报一次的质量原始数据（供 Controller 组装 QualitySample） */
export interface CastStatsEvent {
  castId: string
  deviceId: string
  dir: 'phone_to_pc' | 'pc_to_phone'
  width: number
  height: number
  fps: number
  kbps: number
  rttMs: number
  jitterMs?: number
  decodeMs?: number
  renderMs?: number
  lossPermille?: number
  nackSent?: number
  framesDropped?: number
  fragRecv?: number
}

export class CastManager extends EventEmitter {
  active: CastInfo | null = null
  private blackoutZeroTicks = 0

  /** 将投屏信令 SDP 记录到 userData/cast-sdp.log，便于排查互通问题 */
  private logSdp(direction: string, kind: string, sdp: string): void {
    const head = `\n===== ${new Date().toISOString()} ${direction} ${kind} len=${sdp.length} bundle=${sdp.includes('a=group:BUNDLE')} =====\n`
    try {
      if (this.logs) {
        this.logs.write('cast-sdp', head + sdp)
      } else {
        const file = path.join(app.getPath('userData'), 'cast-sdp.log')
        fs.appendFileSync(file, head + sdp + '\n')
      }
    } catch {
      /* ignore */
    }
  }
  /** 输出一条性能日志：控制台 + logs/cast-stats.log，便于离线排查延迟/码率问题 */
  logPerf(tag: string, fields: Record<string, unknown>): void {
    const parts: string[] = []
    for (const [k, v] of Object.entries(fields)) {
      if (v === undefined) continue
      const text =
        typeof v === 'number'
          ? Number.isFinite(v)
            ? String(Math.round(v * 100) / 100)
            : String(v)
          : String(v)
      parts.push(`${k}=${text}`)
    }
    const body = parts.join(' ')
    console.log(`[fengli][perf] ${tag} ${body}`)
    try {
      const line = `${new Date().toISOString()} ${tag} ${body}`
      if (this.logs) {
        this.logs.write('cast-stats', line)
      } else {
        const file = path.join(app.getPath('userData'), 'cast-stats.log')
        fs.appendFileSync(file, `${line}\n`)
      }
    } catch {
      /* ignore */
    }
  }
  private projectionWin: BrowserWindow | null = null
  private captureWin: BrowserWindow | null = null
  private readyResolver: ((ok: boolean) => void) | null = null
  private captureResolver: ((ok: boolean) => void) | null = null
  private lastStatsSent = 0
  private stopping = false
  private captureWatchdogTimer: NodeJS.Timeout | null = null
  private lastCaptureHeartbeatAt = 0
  /** 手机→电脑：自研 RTP/UDP 接收器 */
  private receiver: CastUdpReceiver | null = null
  private receiverStats: ReceiverStats | null = null
  /** 投影窗口播放器初始化失败时的错误信息 */
  private projectionStartError = ''
  /**
   * 质量/会话上下文提供者（由 Controller 注入）：
   * screen.stats 需要 connectMs/reconnects/netType/subnet/diagCode，这些数据不在媒体接收核心里。
   */
  private statsContext:
    | ((
        deviceId: string,
        p: { fps: number; lossPermille?: number; jitterMs?: number; rttMs?: number }
      ) => ScreenStatsContext)
    | null = null

  setStatsContextProvider(
    fn: (deviceId: string, p: { fps: number; lossPermille?: number; jitterMs?: number; rttMs?: number }) => ScreenStatsContext
  ): void {
    this.statsContext = fn
  }

  constructor(
    private control: ControlServer,
    private dialogs: DialogService,
    private store: Store,
    private guard: SessionGuard,
    private logs?: LogSink
  ) {
    super()
  }

  private broadcast(): void {
    this.emit('cast', this.active)
  }

  private failStart(deviceId: string, castId: string, reason: string, message: string): void {
    // 【安全校验点】会话未能建立，解除 castId ↔ deviceId 绑定，避免残留绑定被后续指令命中
    this.guard.unbind('cast', castId)
    this.control.sendToDevice(deviceId, {
      t: 'screen.start_result',
      castId,
      ok: false,
      reason,
      message
    })
    this.cleanupWindows()
    this.active = null
    this.broadcast()
  }

  /**
   * 投屏会话指令入口。
   *
   * 【安全校验点】指令来源鉴权已由分发中间层 SessionGuard.authorize() 统一完成：
   * screen.stop / screen.state / rtc.* / input.event / annotate.* 均属强绑定指令，
   * 必须来自本会话发起方 peer.deviceId，否则在进入本方法前已被丢弃并记录告警。
   * 这里只保留 castId 命中判断，不再承担身份校验职责。
   */
  async onControl(peer: Peer, msg: Record<string, unknown>): Promise<void> {
    switch (msg.t) {
      case 'screen.start':
        await this.onScreenStart(peer, msg)
        break
      case 'screen.stop':
        if (this.active && msg.castId === this.active.castId) this.stop('对方已停止投屏', false)
        break
      case 'screen.state':
        if (this.active && msg.castId === this.active.castId && msg.state === 'streaming') {
          this.active.phase = 'streaming'
          this.broadcast()
        }
        break
      case 'rtc.offer':
        // 手机→电脑已切换为自研 RTP/UDP 内核，不再接受 WebRTC offer；仅保留日志便于发现旧客户端
        if (this.active && msg.castId === this.active.castId) {
          this.emit('log', 'warn', '收到旧版 WebRTC offer，手机→电脑投屏已改用自研 RTP 内核')
        }
        break
      case 'rtc.answer':
        // 仅电脑→手机（实验性 WebRTC 发送链路）还需要把手机 answer 转给采集窗口
        if (this.active && msg.castId === this.active.castId && this.active.dir === 'pc_to_phone') {
          this.logSdp('from-device', 'answer', String(msg.sdp ?? ''))
          const target = this.captureWin
          if (target && !target.isDestroyed()) {
            target.webContents.send('cast:signal', {
              kind: 'answer',
              sdp: String(msg.sdp ?? ''),
              castId: msg.castId
            } satisfies CastSignalPayload)
          }
        }
        break
      case 'rtc.ice':
        if (this.active && msg.castId === this.active.castId) {
          const target = this.active.dir === 'pc_to_phone' ? this.captureWin : this.projectionWin
          if (target && !target.isDestroyed()) {
            target.webContents.send('cast:signal', {
              kind: 'ice',
              candidate: msg.candidate as Record<string, unknown>,
              castId: msg.castId
            } satisfies CastSignalPayload)
          }
        }
        break
      case 'input.event':
        // 手机操控电脑（电脑画面投到手机时）
        // 【安全校验点】纵深防御：除中间层的归属鉴权外，这里再要求 castId 命中当前会话，
        // 避免本方法被其他调用路径复用时绕过校验而注入指针事件
        if (this.active && msg.castId === this.active.castId && this.active.dir === 'pc_to_phone') {
          this.handleRemoteInput(msg)
        }
        break
      case 'annotate.stroke':
      case 'annotate.clear':
        // 【安全校验点】同上：批注会改写投影画面叠加层，必须命中当前会话
        if (
          this.active &&
          msg.castId === this.active.castId &&
          this.projectionWin &&
          !this.projectionWin.isDestroyed()
        ) {
          this.projectionWin.webContents.send('annotate:event', msg)
        }
        break
      default:
        break
    }
  }

  private async onScreenStart(peer: Peer, msg: Record<string, unknown>): Promise<void> {
    const castId = String(msg.castId ?? '')
    const dir = msg.dir === 'pc_to_phone' ? 'pc_to_phone' : 'phone_to_pc'
    const deviceId = peer.deviceId ?? ''
    const deviceName = peer.name ?? '手机'
    if (!castId || !deviceId) return
    if (this.active) {
      this.control.sendToDevice(deviceId, {
        t: 'screen.start_result',
        castId,
        ok: false,
        reason: 'busy',
        message: '电脑正在进行其他投屏会话，请稍后再试。'
      })
      return
    }
    const trusted = this.store.findDevice(deviceId)
    const auto = this.store.settings.autoAcceptCast && !!trusted
    let allow = auto
    if (!allow) {
      const res = await this.dialogs.askCast({ castId, deviceId, deviceName, dir })
      allow = res.allow
    }
    if (!allow) {
      this.control.sendToDevice(deviceId, {
        t: 'screen.start_result',
        castId,
        ok: false,
        reason: 'denied',
        message: '电脑拒绝了本次投屏。'
      })
      return
    }

    // [TURN] 电脑投手机前的参数校验：
    // - 三项全空 = 不配置中继，跳过 TURN 分支；
    // - 只填部分或地址非法 = 直接拒绝，不启动采集，也不下发控制信令。
    let pcToPhoneTurn: TurnValidation | null = null
    if (dir === 'pc_to_phone') {
      pcToPhoneTurn = validateTurnConfig(this.store.settings)
      if (pcToPhoneTurn.status === 'invalid') {
        this.emit('log', 'warn', `TURN 配置无效，已拒绝电脑投手机投屏：${pcToPhoneTurn.message}`)
        this.control.sendToDevice(deviceId, {
          t: 'screen.start_result',
          castId,
          ok: false,
          reason: 'turn_config',
          message: pcToPhoneTurn.message
        })
        this.dialogs.notifyError({
          title: 'TURN 配置无效',
          message: pcToPhoneTurn.message,
          detail: '请在“设置 → TURN 中继”中完整填写地址、账号、凭证，或全部清空以禁用中继。'
        })
        return
      }
    }

    // 【安全校验点】任务建立即强制绑定 castId ↔ 发起方 peer.deviceId。
    // 绑定失败说明该 castId 已被另一台设备占用，直接拒绝，防止会话被抢占 / 覆盖。
    if (!this.guard.bind('cast', castId, deviceId)) {
      this.control.sendToDevice(deviceId, {
        t: 'screen.start_result',
        castId,
        ok: false,
        reason: 'busy',
        message: '该投屏会话已被其他设备占用。'
      })
      return
    }

    this.active = {
      castId,
      dir,
      deviceId,
      deviceName,
      phase: 'preparing',
      blackout: false,
      startedAt: Date.now()
    }
    this.broadcast()

    if (dir === 'phone_to_pc') {
      try {
        this.projectionStartError = ''
        this.projectionWin = createProjectionWindow(castId)
        this.projectionWin.on('closed', () => {
          this.projectionWin = null
          if (this.active && this.active.castId === castId && !this.stopping) this.stop('投屏窗口已关闭', true)
        })
        this.projectionWin.webContents.on('render-process-gone', (_e, details) => {
          this.emit('log', 'error', `投屏窗口渲染进程异常退出：${details.reason}`)
          if (this.active && this.active.castId === castId && !this.stopping) {
            this.stop('投屏窗口异常退出', true)
          }
        })
        // 渲染进程必须先完成 WebGL/WebCodecs 订阅并回调 cast:ready，主进程再绑定 UDP
        const ready = await this.waitProjectionReady(10_000)
        if (!this.active || this.active.castId !== castId) return
        if (!ready) {
          this.failStart(
            deviceId,
            castId,
            'window_failed',
            this.projectionStartError
              ? `投屏播放器初始化失败：${this.projectionStartError}`
              : '无法创建投屏窗口，请重试。'
          )
          return
        }
        const receiver = new CastUdpReceiver()
        receiver.on('frame', (frame: ReceivedFrame) => this.onReceiverFrame(castId, frame))
        receiver.on('recovery', (reason: string) =>
          this.emit('log', 'warn', `接收端关键帧恢复：${reason}`)
        )
        receiver.on('socket-error', (err: Error) => {
          if (!this.active || this.active.castId !== castId) return
          this.emit('log', 'error', `UDP 接收异常：${err.message}`)
          this.stop('UDP 接收异常，投屏已停止', true)
        })
        try {
          await receiver.start()
        } catch (err) {
          receiver.stop()
          this.failStart(
            deviceId,
            castId,
            'udp_bind_failed',
            `无法绑定 UDP ${receiver.port} 端口：${(err as Error).message}`
          )
          return
        }
        if (!this.active || this.active.castId !== castId) {
          receiver.stop()
          return
        }
        this.receiver = receiver
        this.receiverStats = receiver.getStats()
        const transport: CastTransportInfo = {
          proto: CAST_PROTOCOL,
          version: CAST_PROTOCOL_VERSION,
          port: receiver.port,
          token: receiver.tokenHex
        }
        this.control.sendToDevice(deviceId, {
          t: 'screen.start_result',
          castId,
          ok: true,
          transport
        })
        this.emit(
          'log',
          'info',
          `自研 RTP/UDP 接收已就绪：UDP ${receiver.port}，初始抖动缓冲 ${receiver.getStats().delayMs}ms，等待手机 H.264 关键帧`
        )
      } catch (e) {
        this.failStart(deviceId, castId, 'window_failed', `无法创建投屏窗口：${(e as Error).message}`)
      }
      return
    }

    // PC 投手机：采集与物理显示输出分离
    try {
      this.captureWin = createCaptureWindow(castId)
      this.captureWin.on('closed', () => {
        this.captureWin = null
        if (this.active && this.active.castId === castId && !this.stopping) this.stop('采集窗口已关闭', true)
      })
      this.captureWin.webContents.on('render-process-gone', (_e, details) => {
        this.emit('log', 'error', `采集渲染进程异常退出：${details.reason}`)
        if (this.active && this.active.castId === castId && !this.stopping) {
          this.stop('采集进程异常退出，已恢复显示', true)
        }
      })
      this.startCaptureWatchdog(castId)
      const ready = await this.waitCaptureReady(10_000)
      if (!this.active || this.active.castId !== castId) return
      if (!ready) {
        this.stop('采集窗口初始化失败', true)
        return
      }
      const primary = screen.getPrimaryDisplay()
      const shareWindowId = this.store.settings.castShareMode === 'window' ? this.store.settings.castWindowId : ''
      let source: DesktopCapturerSource | null = null
      let windowMode = false
      if (shareWindowId) {
        const windows = await desktopCapturer.getSources({
          types: ['window'],
          thumbnailSize: { width: 0, height: 0 }
        })
        source = windows.find((s) => s.id === shareWindowId) ?? null
        windowMode = source !== null
        if (!source) {
          this.dialogs.notifyError({
            title: '共享窗口不可用',
            message: '所选窗口已关闭或无法捕获，本次将共享整个屏幕。',
            detail: shareWindowId
          })
        }
      }
      if (!source) {
        const allDisplays = screen.getAllDisplays() as unknown as DisplayLike[]
        const screens = await desktopCapturer.getSources({
          types: ['screen'],
          thumbnailSize: { width: 0, height: 0 }
        })
        const picked = selectPhysicalScreenSource(allDisplays, String(primary.id), screens)
        source = picked.source
        inputInjector.setTargetDisplay(picked.displayId)
      } else {
        inputInjector.setTargetDisplay(null)
      }
      if (!source) {
        this.stop('未找到可采集的画面源', true)
        return
      }
      this.captureWin.webContents.send('capture:start', {
        castId,
        sourceId: source.id,
        sourceName: source.name,
        fps: this.store.settings.castFps,
        maxWidth: this.store.settings.castWidth,
        codec: this.store.settings.castCodec,
        bitrateMode: this.store.settings.castBitrateMode,
        bitrateKbps: this.store.settings.castBitrateKbps,
        // [TURN] 默认空数组 = 不启用中继；只有用户填写且校验通过才下发自备 TURN
        iceServers: pcToPhoneTurn?.status === 'enabled' ? pcToPhoneTurn.iceServers : []
      })
      this.emit('log', 'info', `开始采集 ${source.name}${windowMode ? '（单窗口）' : ''}`)
      this.emit(
        'log',
        'info',
        pcToPhoneTurn?.status === 'enabled'
          ? '电脑投手机：已启用用户自备 TURN 中继'
          : '电脑投手机：未配置 TURN，仅直连/打洞'
      )

      let blackout = false
      if (!windowMode && this.store.settings.blackoutProtection) {
        // 让采集先稳定出帧，再关闭物理显示器输出；采集继续读取桌面合成，不随显示器熄灭变黑
        await new Promise((r) => setTimeout(r, 400))
        const ok = await monitorPower.off()
        if (ok) {
          blackout = true
          this.emit('log', 'info', '物理显示器输出已关闭（隐私黑屏兼容模式）')
        } else {
          this.dialogs.notifyError({
            title: '隐私黑屏不可用',
            message:
              '当前系统不支持关闭物理显示器输出，已自动禁用隐私黑屏保护，投屏继续进行。',
            detail: 'IddCx 虚拟显示器驱动未安装；可在设置中手动关闭黑屏保护。'
          })
          this.emit('log', 'warn', '关闭显示器失败，已自动禁用隐私黑屏')
        }
      } else {
        this.emit('log', 'info', windowMode ? '单窗口共享模式：不启用隐私黑屏' : '已按设置关闭隐私黑屏保护')
      }
      this.active.blackout = blackout

      this.control.sendToDevice(deviceId, {
        t: 'screen.start_result',
        castId,
        ok: true,
        ...(blackout ? { blackout: 'active' } : {})
      })
      if (blackout) {
        this.control.sendToDevice(deviceId, { t: 'screen.blackout', castId, state: 'active' })
      }
    } catch (e) {
      this.dialogs.notifyError({
        title: '投屏启动失败',
        message: '屏幕采集初始化失败，已恢复桌面。',
        detail: (e as Error).message
      })
      this.stop('采集初始化失败', true)
    }
  }

  private waitProjectionReady(timeoutMs: number): Promise<boolean> {
    return new Promise((resolve) => {
      let settled = false
      let timer: NodeJS.Timeout | null = null
      // 旧的超时回调不得清掉后续新会话的 resolver，因此用函数身份判断归属
      const finish = (ok: boolean): void => {
        if (settled) return
        settled = true
        if (timer) clearTimeout(timer)
        if (this.readyResolver === finish) this.readyResolver = null
        resolve(ok)
      }
      timer = setTimeout(() => finish(false), timeoutMs)
      this.readyResolver = finish
    })
  }

  private waitCaptureReady(timeoutMs: number): Promise<boolean> {
    return new Promise((resolve) => {
      let settled = false
      let timer: NodeJS.Timeout | null = null
      const finish = (ok: boolean): void => {
        if (settled) return
        settled = true
        if (timer) clearTimeout(timer)
        if (this.captureResolver === finish) this.captureResolver = null
        resolve(ok)
      }
      timer = setTimeout(() => finish(false), timeoutMs)
      this.captureResolver = finish
    })
  }

  onProjectionReady(castId: string): void {
    if (this.active?.castId === castId) this.readyResolver?.(true)
  }

  /** 投影播放器（WebGL/WebCodecs）初始化失败：启动阶段直接拒绝本次投屏 */
  onPlayerError(castId: string, message: string): void {
    if (!this.active || this.active.castId !== castId) return
    this.emit('log', 'error', `投屏播放器错误：${message}`)
    if (this.readyResolver) {
      this.projectionStartError = message
      this.readyResolver(false)
    } else {
      this.stop(`投屏播放器错误：${message}`, true)
    }
  }

  onCaptureReady(castId: string): void {
    if (this.active?.castId === castId) {
      this.lastCaptureHeartbeatAt = Date.now()
      this.captureResolver?.(true)
    }
  }

  /** [TURN] 采集端 WebRTC 打洞失败：停止本次投屏并给出固定提示 */
  onCaptureP2pFailed(castId: string): void {
    if (!this.active || this.active.castId !== castId || this.active.dir !== 'pc_to_phone') return
    this.emit('log', 'warn', `电脑投手机 WebRTC 打洞失败：${TURN_FALLBACK_HINT}`)
    this.stop(TURN_FALLBACK_HINT, true)
    this.dialogs.notifyError({
      title: '视频连接失败',
      message: TURN_FALLBACK_HINT,
      detail:
        '电脑投屏到手机依赖 WebRTC 打洞。若双方不在同一局域网且无法直连，可改用异地组网、自建 TURN（如 Coturn，在“设置 → TURN 中继”中填写地址、账号、凭证）或 IPv6 直连。'
    })
  }

  onCaptureHeartbeat(castId: string): boolean {
    if (!this.active || this.active.castId !== castId || this.active.dir !== 'pc_to_phone') {
      return false
    }
    this.lastCaptureHeartbeatAt = Date.now()
    return true
  }

  private startCaptureWatchdog(castId: string): void {
    this.stopCaptureWatchdog()
    this.lastCaptureHeartbeatAt = Date.now()
    this.captureWatchdogTimer = setInterval(() => {
      const cast = this.active
      if (!cast || cast.castId !== castId || cast.dir !== 'pc_to_phone' || this.stopping) {
        this.stopCaptureWatchdog()
        return
      }
      const winGone = !this.captureWin || this.captureWin.isDestroyed()
      const timedOut = Date.now() - this.lastCaptureHeartbeatAt > 10_000
      if (winGone || timedOut) {
        this.emit('log', 'warn', `采集看门狗触发（${winGone ? '窗口销毁' : '心跳超时'}），释放采集资源并恢复显示`)
        this.stop('采集进程失联，已自动恢复显示', true)
      }
    }, 2000)
    this.captureWatchdogTimer.unref()
  }

  private stopCaptureWatchdog(): void {
    if (this.captureWatchdogTimer) {
      clearInterval(this.captureWatchdogTimer)
      this.captureWatchdogTimer = null
    }
  }

  /** 渲染进程请求立即出 IDR（解码失败/积压/首帧超时） */
  requestKeyframe(castId: string): void {
    if (!this.active || this.active.castId !== castId) return
    this.receiver?.requestKeyframe()
  }

  /** jitter buffer 输出的一帧交给投影窗口渲染进程解码 */
  private onReceiverFrame(castId: string, frame: ReceivedFrame): void {
    if (!this.active || this.active.castId !== castId) return
    const win = this.projectionWin
    if (!win || win.isDestroyed()) return
    if (this.active.phase !== 'streaming') {
      this.active.phase = 'streaming'
      this.broadcast()
    }
    const payload: CastFramePayload = {
      castId,
      frameId: frame.frameId,
      keyframe: frame.keyframe,
      rtpTimestamp: frame.rtpTimestamp,
      data: frame.data
    }
    try {
      win.webContents.send('cast:frame', payload)
    } catch {
      /* 窗口正在销毁时忽略 */
    }
  }

  handleRendererSignal(payload: CastSignalPayload): void {
    if (!this.active || payload.castId !== this.active.castId) return
    switch (payload.kind) {
      case 'offer':
        this.logSdp('to-device', 'offer', payload.sdp ?? '')
        this.control.sendToDevice(this.active.deviceId, {
          t: 'rtc.offer',
          castId: this.active.castId,
          sdp: payload.sdp
        })
        break
      case 'answer':
        this.logSdp('to-device', 'answer', payload.sdp ?? '')
        this.control.sendToDevice(this.active.deviceId, {
          t: 'rtc.answer',
          castId: this.active.castId,
          sdp: payload.sdp
        })
        break
      case 'ice':
        this.control.sendToDevice(this.active.deviceId, {
          t: 'rtc.ice',
          castId: this.active.castId,
          candidate: payload.candidate
        })
        break
    }
  }

  projectionWindow(): BrowserWindow | null {
    return this.projectionWin
  }

  /** 批注事件：投影窗口本地绘制 → 转发给手机；双方叠加层独立于视频流 */
  handleAnnotation(payload: Record<string, unknown>): void {
    if (!this.active) return
    if (payload.kind === 'clear') {
      this.control.sendToDevice(this.active.deviceId, {
        t: 'annotate.clear',
        castId: this.active.castId
      })
      return
    }
    if (payload.kind === 'stroke') {
      this.control.sendToDevice(this.active.deviceId, {
        t: 'annotate.stroke',
        castId: this.active.castId,
        points: payload.points,
        color: payload.color,
        width: payload.width,
        erase: Boolean(payload.erase)
      })
    }
  }

  /** 电脑操控手机：把投影窗口采集的指针事件转发给手机（无障碍注入） */
  handleRendererInput(payload: Record<string, unknown>): void {    if (!this.active || payload.castId !== this.active.castId) return
    const kind = String(payload.kind ?? '')
    if (!kind) return
    if (this.active.dir !== 'phone_to_pc') return
    this.control.sendToDevice(this.active.deviceId, { t: 'input.event', ...payload })
  }

  private handleRemoteInput(msg: Record<string, unknown>): void {
    const kind = String(msg.kind ?? '')
    const num = (v: unknown, d: number): number =>
      typeof v === 'number' && Number.isFinite(v) ? v : d
    if (kind === 'tap') {
      inputInjector.tap(num(msg.x, 0.5), num(msg.y, 0.5))
    } else if (kind === 'swipe') {
      inputInjector.swipe(
        num(msg.x1, 0.5),
        num(msg.y1, 0.5),
        num(msg.x2, 0.5),
        num(msg.y2, 0.5),
        num(msg.duration, 240)
      )
    } else if (kind === 'scroll') {
      inputInjector.scroll(num(msg.x, 0.5), num(msg.y, 0.5), num(msg.dy, 0))
    }
    // 输入可能唤醒显示器，黑屏保护期间保持关闭
    if (this.active?.blackout && kind !== '') {
      inputInjector.keepDisplayOff()
    }
  }

  /** 关闭显示器后若采集停止出帧，自动恢复并禁用黑屏，保证手机画面可用 */
  private recoverBlackout(): void {
    const cast = this.active
    if (!cast || !cast.blackout) return
    cast.blackout = false
    this.blackoutZeroTicks = 0
    void monitorPower.on()
    this.emit('log', 'warn', '关闭显示器后采集停止，已自动恢复显示并禁用黑屏保护')
    this.control.sendToDevice(cast.deviceId, {
      t: 'screen.blackout',
      castId: cast.castId,
      state: ''
    })
    this.broadcast()
    this.dialogs.notifyError({
      title: '隐私黑屏已自动关闭',
      message:
        '当前系统在关闭物理显示器后停止了画面采集。已自动恢复显示输出并禁用黑屏保护，投屏继续进行。',
      detail: '兼容模式限制；如需完整的虚拟显示器方案需安装 IddCx 驱动。'
    })
  }

  handleStats(p: {
    castId: string
    width: number
    height: number
    fps: number
    kbps: number
    rttMs: number
    jitterMs?: number
    decodeMs?: number
    renderMs?: number
  }): void {
    if (!this.active || p.castId !== this.active.castId) return
    const recv = this.active.dir === 'phone_to_pc' && this.receiver ? this.receiver.getStats() : null
    if (recv) {
      this.receiverStats = recv
      const net: CastNetStats = {
        castId: this.active.castId,
        lossPermille: recv.lossPermille,
        jitterMs: recv.jitterMs,
        bufferMs: recv.delayMs,
        recvKbps: recv.recvKbps,
        nackSent: recv.nackSent,
        framesCompleted: recv.framesCompleted,
        framesDropped: recv.framesDropped,
        keyframeRequests: recv.keyframeRequests,
        fragRecv: recv.fragsReceived,
        ...(p.decodeMs !== undefined ? { decodeMs: p.decodeMs } : {}),
        ...(p.renderMs !== undefined ? { renderMs: p.renderMs } : {})
      }
      const win = this.projectionWin
      if (win && !win.isDestroyed()) {
        try {
          win.webContents.send('cast:netstats', net)
        } catch {
          /* ignore */
        }
      }
    }
    const kbps = recv ? recv.recvKbps || p.kbps : p.kbps
    this.logPerf('phone->pc', {
      width: p.width,
      height: p.height,
      fps: p.fps,
      kbps,
      rttMs: p.rttMs > 0 ? p.rttMs : undefined,
      decodeMs: p.decodeMs,
      renderMs: p.renderMs,
      jitterMs: recv ? recv.jitterMs : p.jitterMs,
      bufferMs: recv?.delayMs,
      lossPermille: recv?.lossPermille,
      nack: recv?.nackSent,
      recvFrames: recv?.framesCompleted,
      frags: recv?.fragsReceived,
      drops: recv?.framesDropped
    })
    if (this.active.dir === 'pc_to_phone' && this.active.blackout) {
      if (p.fps <= 0 && p.kbps <= 0) {
        this.blackoutZeroTicks += 1
        if (this.blackoutZeroTicks >= 3) this.recoverBlackout()
      } else {
        this.blackoutZeroTicks = 0
      }
    }
    this.active.stats = { width: p.width, height: p.height, fps: p.fps, kbps, rttMs: p.rttMs }
    // 质量面板数据源：把这一拍的原始指标交给 Controller 组装 QualitySample
    this.emit('stats', {
      castId: this.active.castId,
      deviceId: this.active.deviceId,
      dir: this.active.dir,
      width: p.width,
      height: p.height,
      fps: p.fps,
      kbps,
      rttMs: p.rttMs,
      jitterMs: recv ? recv.jitterMs : p.jitterMs,
      decodeMs: p.decodeMs,
      renderMs: p.renderMs,
      lossPermille: recv?.lossPermille,
      nackSent: recv?.nackSent,
      framesDropped: recv?.framesDropped,
      fragRecv: recv?.fragsReceived
    } satisfies CastStatsEvent)
    const now = Date.now()
    if (now - this.lastStatsSent >= 2000) {
      this.lastStatsSent = now
      const context = this.statsContext?.(this.active.deviceId, {
        fps: p.fps,
        lossPermille: recv?.lossPermille,
        jitterMs: recv ? recv.jitterMs : p.jitterMs,
        rttMs: p.rttMs
      })
      this.control.sendToDevice(
        this.active.deviceId,
        buildScreenStatsPayload({
          castId: this.active.castId,
          width: p.width,
          height: p.height,
          fps: p.fps,
          kbps,
          rttMs: p.rttMs,
          decodeMs: p.decodeMs,
          renderMs: p.renderMs,
          jitterMs: recv ? recv.jitterMs : p.jitterMs,
          bufferMs: recv?.delayMs,
          lossPermille: recv?.lossPermille,
          nack: recv?.nackSent,
          fragRecv: recv?.fragsReceived,
          context
        })
      )
      this.broadcast()
    }
  }

  /**
   * 手动恢复画质：向手机端发送 cast.abr_restore，由手机按既有 ABR 逻辑回到峰值。
   * 本机不改变 ABR 算法参数，也不重建采集/编码会话。
   */
  requestAbrRestore(): boolean {
    if (!this.active) return false
    const ok = this.control.sendToDevice(this.active.deviceId, {
      t: 'cast.abr_restore',
      castId: this.active.castId
    })
    if (ok) this.emit('log', 'info', '已请求手机端恢复画质（分辨率/码率回到峰值）')
    return ok
  }

  private cleanupWindows(): void {
    this.stopping = true
    this.stopCaptureWatchdog()
    inputInjector.setTargetDisplay(null)
    try {
      this.receiver?.stop()
    } catch {
      /* ignore */
    }
    this.receiver = null
    this.receiverStats = null
    try {
      this.projectionWin?.destroy()
    } catch {
      /* ignore */
    }
    try {
      this.captureWin?.destroy()
    } catch {
      /* ignore */
    }
    this.projectionWin = null
    this.captureWin = null
    // 让仍在 await 的启动流程立刻结束，避免残留 10 秒超时定时器
    const ready = this.readyResolver
    this.readyResolver = null
    ready?.(false)
    const captureReady = this.captureResolver
    this.captureResolver = null
    captureReady?.(false)
    this.stopping = false
  }

  stop(reason: string, notifyPeer: boolean): void {
    if (!this.active) {
      this.cleanupWindows()
      return
    }
    const { deviceId, castId } = this.active
    const wasBlackout = this.active.blackout
    this.stopping = true
    this.active = null
    // 【安全校验点】会话结束即解除绑定，之后任何携带该 castId 的控制指令都会被中间层拒绝
    this.guard.unbind('cast', castId)
    this.cleanupWindows()
    if (wasBlackout) void monitorPower.on()
    if (notifyPeer) {
      this.control.sendToDevice(deviceId, { t: 'screen.stop', castId, reason })
    }
    this.emit('stopped', reason)
    this.broadcast()
  }

  onDeviceDisconnected(deviceId: string): void {
    if (this.active && this.active.deviceId === deviceId) this.stop('连接已断开', false)
  }
}
