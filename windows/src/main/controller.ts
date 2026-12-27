import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import {
  app,
  BrowserWindow,
  clipboard,
  desktopCapturer,
  dialog,
  globalShortcut,
  ipcMain,
  Notification,
  safeStorage,
  screen,
  shell,
  Tray,
  Menu,
  nativeImage
} from 'electron'
import type { AppState, CastSignalPayload, DialogResponse, Settings, SnackbarMessage } from '@shared/types'
import type {
  AccessRecord,
  BindingRule,
  BridgeCodeState,
  Capability,
  CodeTtlMode,
  CodeView,
  PermissionPreset
} from '@shared/accessTypes'
import type { QualitySample } from '@shared/qualityTypes'
import { validateTurnConfig } from '@shared/turn'
import { AccessStore } from './accessStore'
import { CastManager } from './cast'
import { ClassService } from './classService'
import { ControlServer } from './controlServer'
import { identityFromPrivate, generateIdentity, type IdentityKeyPair } from './crypto'
import {
  buildDiagnostics,
  classifyNetwork,
  diagFileName,
  uploadDiagnostics,
  type DiagSession,
  type DiagnosisInput,
  type DiagnosticsResult
} from './diagnostics'
import { DialogService } from './dialogs'
import { inputInjector } from './inputInjector'
import { LocalBridge } from './localBridge'
import { LogSink } from './logSink'
import { MdnsPublisher } from './mdns'
import { listInterfaces, peerSubnet, resolveRoute } from './netInfo'
import { PairingCodeManager } from './pairing'
import { effectiveCapabilities, normalizeRequested } from './permissions'
import { buildQualitySample, QualityStore } from './quality'
import { SenderTelemetry } from './senderTelemetry'
import { redactPath, maskDeviceName } from './redact'
import { SessionGuard, type LocalAction, type LocalContext, type SecurityAlert } from './sessionGuard'
import { Store } from './store'
import { TransferManager } from './transferManager'
import { createMainWindow } from './windows'

function lanAddresses(): string[] {
  const nets = os.networkInterfaces()
  const scored: { score: number; address: string }[] = []
  for (const name of Object.keys(nets)) {
    for (const net of nets[name] ?? []) {
      if (net.family !== 'IPv4' || net.internal) continue
      if (net.address.startsWith('169.254.')) continue
      const n = name.toLowerCase()
      let score = 0
      if (/wi-?fi|wlan|无线/.test(n)) score += 3
      else if (/ethernet|以太网|^eth\d|^en\d/.test(n)) score += 2
      if (/vethernet|hyper-v|vmware|virtualbox|vbox|wsl|docker|tailscale|zerotier|vpn|tap|tun|npcap|loopback/i.test(n)) {
        score -= 5
      }
      scored.push({ score, address: net.address })
    }
  }
  scored.sort((a, b) => b.score - a.score)
  // 存在真实 LAN 地址时剔除 172.16/12 虚拟网卡（Hyper-V/WSL 常见），避免手机选到不可达地址
  const isVirtual172 = (ip: string): boolean => /^172\.(1[6-9]|2\d|3[01])\./.test(ip)
  const nonVirtual = scored.filter((s) => !isVirtual172(s.address))
  const chosen = nonVirtual.length > 0 ? nonVirtual : scored
  return chosen.map((s) => s.address)
}

export class Controller {
  store: Store
  identity: IdentityKeyPair
  pairing: PairingCodeManager
  control: ControlServer
  transfers: TransferManager
  cast: CastManager
  /** 会话指令统一鉴权中间层：任务绑定表 + 归属校验 + 能力校验 + 安全告警 */
  guard: SessionGuard
  bridge: LocalBridge
  mdns: MdnsPublisher
  classService: ClassService
  dialogs: DialogService
  /** 访问控制持久化（连接码 / 授权 / 审计记录） */
  access: AccessStore
  /** 质量样本环形缓冲 + 最近 3 次会话摘要 */
  quality: QualityStore
  /** 带轮转与脱敏的日志写入器 */
  logs: LogSink
  mainWindow: BrowserWindow | null = null
  tray: Tray | null = null
  quitting = false
  lans = lanAddresses()
  lan = this.lans[0] ?? '127.0.0.1'
  private snackbarSeq = 0
  private telemetryCastId = ''
  private encoderClass = ''
  private netWarnAt = 0
  private captureWarnAt = 0
  private captureLowTicks = 0
  /** 每设备会话统计（连接耗时 / 重连 / 断开原因） */
  private sessionStats = new Map<
    string,
    {
      connectAt: number
      reconnects: number
      connectMs: number | null
      firstFrameAt: number | null
      disconnectReason?: string
      name: string
      platform: string
    }
  >()
  private lastQuality: QualitySample | null = null
  /** 发送端遥测按 castId 隔离；会话结束即清空，避免串到下一次投屏 */
  private senderStats = new SenderTelemetry()
  /** 最近一次主动断开（session.kick.code），供 LocalBridge/插件展示 */
  private lastKick: { code: string; reason: string; at: number; deviceId: string } | null = null
  private lastDiagSummary = ''
  private lastDiagZip: Buffer | null = null

  constructor() {
    this.store = new Store(app.getPath('userData'))
    this.logs = new LogSink(app.getPath('userData'), this.store.settings.logMaxMb)
    const canEncrypt = safeStorage.isEncryptionAvailable()
    this.access = new AccessStore(
      app.getPath('userData'),
      canEncrypt
        ? {
            encrypt: (plain) => safeStorage.encryptString(plain).toString('base64'),
            decrypt: (cipher) => safeStorage.decryptString(Buffer.from(cipher, 'base64'))
          }
        : {}
    )
    this.quality = new QualityStore(app.getPath('userData'))
    this.identity = this.loadIdentity()
    this.pairing = new PairingCodeManager(this.access, { defaultTtlMode: this.store.settings.codeDefaultTtl })
    this.bridge = new LocalBridge()
    this.mdns = new MdnsPublisher()
    this.classService = new ClassService(
      app.getPath('userData'),
      this.identity.deviceId,
      () => this.store.settings.deviceName
    )
    this.dialogs = new DialogService(
      () => this.mainWindow,
      () => this.showMainWindow()
    )
    this.control = new ControlServer(this.identity, this.pairing, this.store, this.access)
    // 【安全校验点】鉴权中间层必须先于两个任务管理器创建，任务建立时就要写入绑定
    this.guard = new SessionGuard(this.control)
    this.transfers = new TransferManager(this.control, this.store, this.guard)
    this.cast = new CastManager(this.control, this.dialogs, this.store, this.guard, this.logs)
    // screen.stats 的会话/网络/诊断上下文（媒体核心不持有这些数据）
    this.cast.setStatsContextProvider((deviceId, p) => {
      const peer = this.control.findPeerByDevice(deviceId)
      const st = this.sessionStats.get(deviceId)
      const route = peer ? resolveRoute(peer.ip) : null
      const diag = classifyNetwork({
        lossPermille: p.lossPermille ?? null,
        jitterMs: p.jitterMs ?? null,
        rttMs: p.rttMs ?? null,
        fps: p.fps,
        virtualEgress: Boolean(route?.virtual),
        hasFrames: p.fps > 0,
        controlOk: Boolean(peer)
      }).code
      return {
        connectMs: st?.connectMs ?? null,
        reconnects: st?.reconnects ?? null,
        netType: route?.kind ?? 'unknown',
        subnet: peer && route ? peerSubnet(peer.ip, route) : route?.subnet ?? null,
        diagCode: diag
      }
    })
  }

  private loadIdentity(): IdentityKeyPair {
    const file = path.join(app.getPath('userData'), 'identity.json')
    try {
      if (fs.existsSync(file)) {
        const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as { enc?: string; plain?: string }
        const json = raw.enc
          ? safeStorage.decryptString(Buffer.from(raw.enc, 'base64'))
          : raw.plain ?? ''
        const data = JSON.parse(json) as { privateKey: string }
        return identityFromPrivate(data.privateKey)
      }
    } catch {
      /* 重新生成 */
    }
    const id = generateIdentity()
    try {
      const json = JSON.stringify({ privateKey: id.privateKey })
      const payload = safeStorage.isEncryptionAvailable()
        ? { enc: safeStorage.encryptString(json).toString('base64') }
        : { plain: json }
      fs.mkdirSync(path.dirname(file), { recursive: true })
      fs.writeFileSync(file, JSON.stringify(payload), { mode: 0o600 })
    } catch {
      /* ignore */
    }
    return id
  }

  async init(): Promise<void> {
    this.mainWindow = createMainWindow()
    this.mainWindow.on('close', (e) => {
      if (this.quitting) return
      if (this.store.settings.minimizeToTray) {
        e.preventDefault()
        this.mainWindow?.hide()
      }
    })
    this.mainWindow.on('closed', () => {
      this.mainWindow = null
    })

    this.wireIpc()
    this.wireServices()

    this.control.setPairAsker(async (info) => {
      const res = await this.dialogs.askPair({
        requestId: '',
        deviceId: info.deviceId,
        deviceName: info.name,
        platform: info.platform,
        ip: info.ip
      })
      return { allow: res.allow, trust: Boolean(res.trust) }
    })
    this.transfers.setAskReceive(async (data) => (await this.dialogs.askReceive(data)).allow)

    try {
      await this.control.start()
    } catch (e) {
      this.dialogs.notifyError({
        title: '启动失败',
        message: '控制服务端口 47651 被占用，枫连无法接受手机连接。请关闭占用该端口的程序后重启。',
        detail: (e as Error).message
      })
    }
    try {
      await this.transfers.start()
    } catch (e) {
      this.dialogs.notifyError({
        title: '文件服务启动失败',
        message: '文件传输端口 47653 被占用，文件互传不可用。',
        detail: (e as Error).message
      })
    }

    this.mdns.start(this.store.settings.deviceName)

    for (const notice of this.access.notices) this.emitLog('warn', notice)

    try {
      await this.bridge.start({
        getStatus: () => this.bridgeStatus(),
        refreshCode: () => this.pairing.rotate(),
        getRecords: (limit) =>
          this.access.listRecords(limit).map((r) => ({
            auditId: r.auditId,
            codeId: r.codeId,
            deviceNameMasked: maskDeviceName(r.deviceName),
            platform: r.platform,
            netType: r.netType,
            result: r.result,
            failReason: r.failReason,
            at: r.finishedAt ?? r.startedAt
          }))
      })
      this.emitLog('info', `LocalBridge 已启动于 127.0.0.1:${this.bridgeConfigPort()}`)
    } catch (e) {
      this.emitLog('error', `LocalBridge 启动失败: ${(e as Error).message}`)
    }

    this.setupTray()
    globalShortcut.register('CommandOrControl+Shift+F12', () => {
      if (this.cast.active) this.cast.stop('安全键停止投屏', true)
    })
    app.setLoginItemSettings({ openAtLogin: this.store.settings.autoStart })

    this.transfers.on('transfer', () => this.broadcastState())
    this.cast.on('cast', () => this.broadcastState())

    this.broadcastState()
  }

  private bridgeConfigPort(): number {
    try {
      const file = this.bridge.configFile()
      const cfg = JSON.parse(fs.readFileSync(file, 'utf8')) as { port: number }
      return cfg.port
    } catch {
      return 47672
    }
  }

  /** LocalBridge v2 状态：六态 + 权限摘要 + 最近失败，供 ClassIsland 插件只读消费 */
  private bridgeStatus(): import('./localBridge').BridgeStatus {
    const enabled = this.store.settings.classIslandEnabled
    const primary = this.pairing.list(1)[0]
    const last = this.pairing.lastAttempt()
    const state = this.deriveCodeState(primary, last)
    const info = enabled ? this.pairing.current() : { code: '', expiresAt: 0 }
    const ready = this.control.peersReady()[0]
    return {
      clientRunning: true,
      componentEnabled: enabled,
      connectedDevices: this.control.peersReady().length,
      pairingCode:
        enabled && (state === 'pending' || state === 'binding_mismatch' || state === 'failed')
          ? info.code
          : null,
      expiresAt: enabled ? new Date(info.expiresAt).toISOString() : null,
      deviceName: this.store.settings.deviceName,
      bridgeVersion: 2,
      codeState: enabled ? state : 'disabled',
      codeHint: '••••••',
      codeExpiresAt: enabled ? new Date(info.expiresAt).toISOString() : null,
      activeCodes: this.pairing.activeCount(),
      lastPairResult: last
        ? {
            result: last.result,
            at: new Date(last.at).toISOString(),
            deviceNameMasked: maskDeviceName(last.deviceName),
            failReason: last.failReason
          }
        : null,
      permSummary: ready?.perm ? [...ready.perm] : primary?.permEffective ?? [],
      lastKick: this.lastKick
        ? {
            code: this.lastKick.code,
            reason: this.lastKick.reason,
            at: new Date(this.lastKick.at).toISOString(),
            deviceNameMasked: maskDeviceName(this.store.findDevice(this.lastKick.deviceId)?.name)
          }
        : null
    }
  }

  private deriveCodeState(
    primary: CodeView | undefined,
    last: { result: string; at: number } | null
  ): BridgeCodeState {
    // 只把操作员可处理的失败提升为状态，普通输错码不隐藏当前可用码
    const actionable =
      last?.result === 'binding_mismatch' || last?.result === 'rate_limited' || last?.result === 'locked'
    if (actionable && last && Date.now() - last.at < 5 * 60_000) {
      if (last.result === 'binding_mismatch') return 'binding_mismatch'
      if (!primary || primary.state === 'pending' || primary.state === 'claiming') return 'failed'
    }
    if (!primary) return 'none'
    switch (primary.state) {
      case 'pending':
      case 'claiming':
        return 'pending'
      case 'used':
        return 'used'
      case 'expired':
        return 'expired'
      case 'revoked':
        return 'revoked'
      default:
        return 'none'
    }
  }

  private wireServices(): void {
    this.pairing.on('rotated', () => {
      this.broadcastState()
      this.bridge.pushStatus()
    })
    this.pairing.on('codes-changed', () => {
      this.broadcastState()
      this.bridge.pushStatus()
    })
    this.control.on('log', (level: string, message: string) => this.emitLog(level, message))
    this.classService.on('changed', (s) => {
      if (this.mainWindow && !this.mainWindow.isDestroyed()) {
        this.mainWindow.webContents.send('class:state', s)
      }
    })
    this.classService.on('notice', (message: string, tone: string) => {
      this.snackbar(message, tone as 'info' | 'warn' | 'error' | 'success')
    })
    this.control.on('kicked', ({ deviceId, reason, code, at }) => {
      this.lastKick = { code, reason, at, deviceId }
      this.emitLog('warn', `[安全] 已断开设备 ${deviceId}：${reason}（${code}）`)
      this.bridge.pushStatus()
    })
    this.control.on('peer-ready', (peer) => {
      if (peer.deviceId) {
        const prev = this.sessionStats.get(peer.deviceId)
        this.sessionStats.set(peer.deviceId, {
          connectAt: peer.connectAt,
          reconnects: prev ? prev.reconnects + 1 : 0,
          connectMs: null,
          firstFrameAt: null,
          name: peer.name ?? '手机',
          platform: peer.platform ?? 'android'
        })
      }
      this.broadcastState()
      this.bridge.pushStatus()
      this.refreshTrayMenu()
      if (!this.cast.active) {
        this.notify(`${peer.name ?? '手机'} 已连接`, '可以开始投屏或传输文件。')
      }
    })
    this.control.on('peer-disconnected', ({ deviceId }) => {
      if (deviceId) {
        const st = this.sessionStats.get(deviceId)
        if (st && !st.disconnectReason) st.disconnectReason = 'peer_closed'
        this.quality.finalize(deviceId)
        this.cast.onDeviceDisconnected(deviceId)
        this.transfers.failByDevice(deviceId)
        this.senderStats.clear()
      }
      this.broadcastState()
      this.bridge.pushStatus()
      this.refreshTrayMenu()
    })
    this.control.on('control', (peer, msg) => {
      void this.dispatchControl(peer, msg as Record<string, unknown>)
    })
    this.cast.on('stopped', (reason: string) => {
      this.senderStats.clear()
      this.refreshTrayMenu()
      this.snackbar(`投屏已停止：${reason}`, 'info')
    })
    this.cast.on('log', (level: string, message: string) => this.emitLog(level, message))
    this.cast.on('stats', (p: import('./cast').CastStatsEvent) => this.handleCastStats(p))
    this.transfers.on('log', (level: string, message: string) => this.emitLog(level, message))
    // 【安全校验点】鉴权失败的安全告警统一落到日志；达到阈值时 guard 内部已断开来源连接
    this.guard.on('security-alert', (alert: SecurityAlert) => {
      const who = alert.fromDeviceId || alert.fromIp || '未知来源'
      this.emitLog(
        alert.level,
        `[安全] 拒绝指令 ${alert.command || '(空)'}：来源 ${who}，任务 ${alert.taskKind ?? '-'}:${
          alert.taskId || '-'
        }，原因 ${alert.reason}，任务绑定设备 ${alert.expectedDeviceId || '无'}，违规计数 ${
          alert.strikes
        }${alert.kicked ? '，已断开该连接' : ''}`
      )
    })
  }

  private async dispatchControl(peer: import('./controlServer').Peer, msg: Record<string, unknown>): Promise<void> {
    // 【安全校验点】统一鉴权：取出该连接对应的 peer.deviceId，与任务绑定的 deviceId 比对；
    // 不一致 / 任务未绑定 / 未知指令一律在此丢弃，不进入任何业务处理（告警已在 guard 内记录）。
    const verdict = this.guard.authorize(peer, msg)
    if (!verdict.ok) return

    switch (msg.t) {
      case 'device.update':
        if (peer.deviceId && msg.name) this.store.touchDevice(peer.deviceId, { name: String(msg.name) })
        this.broadcastState()
        break
      case 'screen.start':
      case 'screen.stop':
      case 'screen.state':
      case 'rtc.offer':
      case 'rtc.answer':
      case 'rtc.ice':
      // 手机侧输入注入 / 批注：原先漏配路由，指令永远到不了 CastManager；
      // 现已接入，来源鉴权由上方 SessionGuard.authorize() 统一保证（强绑定 + 必须携带 castId）
      case 'input.event':
      case 'annotate.stroke':
      case 'annotate.clear':
        await this.cast.onControl(peer, msg)
        break
      case 'file.offer':
        await this.transfers.handleOffer(peer, msg)
        break
      case 'file.accept':
        this.transfers.handleAccept(peer, msg)
        break
      case 'file.finish':
        await this.transfers.handleFinish(peer, msg)
        break
      case 'file.verified':
        this.transfers.handleVerified(peer, msg)
        break
      case 'file.progress':
        this.transfers.handleProgress(peer, msg)
        break
      case 'file.cancel':
        this.transfers.handleCancel(peer, msg)
        break
      case 'session.kick':
        break
      case 'sender.stats': {
        // 只接受当前投屏会话所属设备的遥测，按 castId 隔离
        this.senderStats.accept(this.cast.active, peer.deviceId, msg)
        break
      }
      default:
        break
    }
  }

  buildState(): AppState {
    const lans = lanAddresses()
    if (lans.length > 0) {
      this.lans = lans
      this.lan = lans[0]
    }
    const connected = this.control.peersReady().map((p) => ({
      deviceId: p.deviceId ?? '',
      name: p.name ?? '手机',
      platform: p.platform ?? 'android',
      connectedAt: p.connectAt,
      ip: p.ip,
      latencyMs: p.rttMs
    }))
    return {
      version: app.getVersion(),
      deviceName: this.store.settings.deviceName,
      deviceId: this.identity.deviceId,
      pairingCode: this.pairing.current(),
      lanAddress: this.lan,
      lanAddresses: this.lans,
      localBridge: { port: this.bridgeConfigPort(), running: true },
      devices: this.store.devices,
      connected,
      cast: this.cast.active,
      transfers: this.store.transfers.slice(0, 30),
      settings: this.store.settings,
      mdnsRunning: this.mdns.isRunning(),
      pairingCodes: this.pairing.list(20),
      accessRecords: this.access.listRecords(30),
      quality: this.cast.active ? this.lastQuality : null
    }
  }

  broadcastState(): void {
    if (this.mainWindow && !this.mainWindow.isDestroyed()) {
      this.mainWindow.webContents.send('state:changed', this.buildState())
    }
  }

  snackbar(text: string, tone: SnackbarMessage['tone'] = 'info'): void {
    if (!this.mainWindow || this.mainWindow.isDestroyed()) return
    this.mainWindow.webContents.send('snackbar', { id: ++this.snackbarSeq, text, tone })
  }

  notify(title: string, body: string): void {
    if (this.cast.active?.blackout) return
    if (!Notification.isSupported()) return
    new Notification({ title, body }).show()
  }

  showMainWindow(): void {
    if (!this.mainWindow || this.mainWindow.isDestroyed()) {
      this.mainWindow = createMainWindow()
      this.mainWindow.on('close', (e) => {
        if (this.quitting) return
        if (this.store.settings.minimizeToTray) {
          e.preventDefault()
          this.mainWindow?.hide()
        }
      })
      this.mainWindow.on('closed', () => {
        this.mainWindow = null
      })
    }
    if (this.mainWindow.isMinimized()) this.mainWindow.restore()
    this.mainWindow.show()
    this.mainWindow.focus()
    this.broadcastState()
  }

  private setupTray(): void {
    const iconPath = app.isPackaged
      ? path.join(process.resourcesPath, 'resources', 'tray.png')
      : path.join(__dirname, '../../resources/tray.png')
    let image = nativeImage.createEmpty()
    try {
      image = nativeImage.createFromPath(iconPath)
    } catch {
      /* ignore */
    }
    this.tray = new Tray(image)
    this.tray.setToolTip('枫连')
    this.tray.on('double-click', () => this.showMainWindow())
    this.refreshTrayMenu()
  }

  refreshTrayMenu(): void {
    if (!this.tray) return
    const connected = this.control.peersReady()
    const items: Electron.MenuItemConstructorOptions[] = [
      { label: '显示枫连', click: () => this.showMainWindow() },
      { type: 'separator' }
    ]
    if (connected.length > 0) {
      items.push({
        label: '发送文件到手机…',
        click: () => void this.pickAndSend()
      })
    }
    if (this.cast.active) {
      items.push({
        label: this.cast.active.blackout ? '停止投屏并恢复桌面' : '停止投屏',
        click: () => this.cast.stop('托盘停止投屏', true)
      })
    }
    items.push({ type: 'separator' }, { label: '退出枫连', click: () => this.quit() })
    this.tray.setContextMenu(Menu.buildFromTemplate(items))
  }

  private async pickAndSend(): Promise<void> {
    const peers = this.control.peersReady()
    if (peers.length === 0) {
      this.snackbar('尚未连接手机，无法发送文件。', 'warn')
      return
    }
    const res = await dialog.showOpenDialog({
      title: '选择要发送到手机的文件或文件夹',
      properties: ['openFile', 'openDirectory', 'multiSelections']
    })
    if (res.canceled || res.filePaths.length === 0) return
    const result = await this.transfers.sendFiles(peers[0].deviceId!, res.filePaths)
    if (!result.ok) this.snackbar(result.message ?? '发送失败', 'error')
  }

  // ---------------- v0.3：本地鉴权 / 质量 / 诊断 ----------------

  private localContext(e: Electron.IpcMainInvokeEvent): LocalContext {
    const win = this.mainWindow
    const alive = Boolean(win && !win.isDestroyed())
    const isMainWindow = alive && e.sender.id === win!.webContents.id
    const isTopFrame = isMainWindow && e.senderFrame === win!.webContents.mainFrame
    return {
      webContentsId: e.sender.id,
      frameUrl: e.senderFrame?.url ?? '',
      isMainWindow,
      isTopFrame,
      devToolsOpened: alive ? win!.webContents.isDevToolsOpened() : false,
      managed: this.classService.getState().managed
    }
  }

  /**
   * 【安全校验点】所有 v0.3 本地特权 IPC 的统一入口。
   * 未通过鉴权的调用不产生任何副作用；DevTools 打开时敏感操作需二次确认。
   */
  private async guardLocal(
    e: Electron.IpcMainInvokeEvent,
    action: LocalAction
  ): Promise<{ ok: boolean; reason?: string }> {
    const verdict = this.guard.authorizeLocal(action, this.localContext(e))
    if (verdict.ok) return { ok: true }
    if (verdict.reason === 'confirm_required') {
      const opts: Electron.MessageBoxOptions = {
        type: 'warning',
        buttons: ['取消', '继续'],
        defaultId: 0,
        cancelId: 0,
        title: '确认敏感操作',
        message: '开发者工具当前处于打开状态，确定继续执行该操作？',
        detail: `操作：${action}`
      }
      const win = this.mainWindow && !this.mainWindow.isDestroyed() ? this.mainWindow : null
      const res = win ? await dialog.showMessageBox(win, opts) : await dialog.showMessageBox(opts)
      if (res.response === 1) return { ok: true }
      return { ok: false, reason: 'canceled' }
    }
    this.emitLog('warn', `[安全] 本地 IPC 被拒绝：${action}（${verdict.reason ?? 'unknown'}）`)
    return { ok: false, reason: verdict.reason }
  }

  private sanitizeBinding(rule?: BindingRule): BindingRule | undefined {
    if (!rule || typeof rule !== 'object') return undefined
    const out: BindingRule = {}
    const put = (key: keyof BindingRule): void => {
      const value = rule[key]
      if (typeof value === 'string' && value.trim().length > 0) {
        out[key] = value.trim().slice(0, 120)
      }
    }
    put('fingerprint')
    put('name')
    put('platform')
    put('netType')
    put('subnet')
    return Object.keys(out).length > 0 ? out : undefined
  }

  /** 质量面板数据入口：把 CastManager 的每拍指标组装成 QualitySample（null = 不可用） */
  private handleCastStats(p: import('./cast').CastStatsEvent): void {
    const active = this.cast.active
    if (!active || p.castId !== active.castId) return
    const deviceId = active.deviceId
    const peer = this.control.findPeerByDevice(deviceId)
    const prev = this.sessionStats.get(deviceId)
    const st =
      prev ??
      {
        connectAt: peer?.connectAt ?? active.startedAt,
        reconnects: 0,
        connectMs: null,
        firstFrameAt: null,
        name: active.deviceName,
        platform: 'android'
      }
    this.sessionStats.set(deviceId, st)
    if (!st.firstFrameAt && p.fps > 0) {
      st.firstFrameAt = Date.now()
      st.connectMs = Math.max(0, st.firstFrameAt - st.connectAt)
    }
    const route = peer ? resolveRoute(peer.ip) : null
    const sender = this.senderStats.get(active.castId)
    const num = (v: unknown): number | null =>
      typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null
    const sample = buildQualitySample({
      dir: active.dir,
      controlRttMs: peer?.rttMs ?? p.rttMs,
      mediaRttMs: p.rttMs,
      jitterMs: p.jitterMs,
      lossPermille: p.lossPermille,
      recvKbps: p.kbps,
      sentKbps: num(sender.kbps),
      targetKbps: num(sender.targetKbps),
      decodedFps: p.fps,
      encodedFps: num(sender.fps),
      width: p.width,
      height: p.height,
      resolutionSrc: 'sps',
      encodeMs: num(sender.encodeMs),
      decodeMs: p.decodeMs,
      renderMs: p.renderMs,
      nackSent: p.nackSent,
      nacksReceived: num(sender.nacksReceived),
      resends: num(sender.resends),
      framesDropped: p.framesDropped,
      fragSent: num(sender.fragSent),
      fragRecv: p.fragRecv,
      connectMs: st.connectMs,
      reconnects: st.reconnects,
      disconnectReason: st.disconnectReason ?? null,
      net: route
        ? {
            type: route.kind,
            iface: route.iface,
            subnet: peer ? peerSubnet(peer.ip, route) : route.subnet,
            routed: route.routed
          }
        : { type: 'unknown', iface: null, subnet: null, routed: false }
    })
    sample.diagCode = classifyNetwork({
      lossPermille: sample.lossPermille.v,
      jitterMs: sample.jitterMs.v,
      rttMs: sample.latency.controlRttMs.v ?? sample.latency.mediaRttMs.v,
      fps: sample.fps.decoded.v,
      virtualEgress: Boolean(route?.virtual),
      hasFrames: p.fps > 0,
      controlOk: Boolean(peer)
    }).code
    this.quality.ingest(deviceId, sample)
    this.lastQuality = sample
  }

  /** 汇总诊断包（同步读取本机数据；脱敏在 diagnostics/redact 内完成） */
  private collectDiagnostics(): DiagnosticsResult {
    const active = this.cast.active
    const activeDevice = active?.deviceId
    const activePeer = activeDevice ? this.control.findPeerByDevice(activeDevice) : undefined
    const route = activePeer ? resolveRoute(activePeer.ip) : null
    const sessions: DiagSession[] = [...this.sessionStats.entries()].map(([deviceId, st]) => ({
      deviceId,
      deviceName: st.name,
      platform: st.platform,
      connectAt: st.connectAt,
      disconnectAt: st.disconnectReason ? Date.now() : undefined,
      disconnectReason: st.disconnectReason,
      reconnects: st.reconnects,
      ip: this.control.findPeerByDevice(deviceId)?.ip,
      perm: [...(this.control.findPeerByDevice(deviceId)?.perm ?? [])]
    }))
    const samples = activeDevice ? this.quality.history(activeDevice) : []
    const aggregate = activeDevice ? this.quality.aggregate(activeDevice) : null
    const diagnosis = classifyNetwork({
      controlOk: Boolean(activePeer),
      hasFrames: (this.lastQuality?.fps.decoded.v ?? 0) > 0,
      lossPermille: this.lastQuality?.lossPermille.v ?? null,
      jitterMs: this.lastQuality?.jitterMs.v ?? null,
      rttMs: this.lastQuality?.latency.controlRttMs.v ?? null,
      fps: this.lastQuality?.fps.decoded.v ?? null,
      virtualEgress: Boolean(route?.virtual)
    })

    const logs: { name: string; data: Buffer }[] = []
    for (const stream of ['app', 'cast-stats', 'cast-sdp'] as const) {
      for (const file of this.logs.collect(stream, 4 * 1024 * 1024)) {
        logs.push({ name: file.name, data: file.data })
      }
    }

    const crashes: { name: string; size: number; mtime: number; hash: string }[] = []
    try {
      const dir = app.getPath('crashDumps')
      for (const name of fs.readdirSync(dir).slice(0, 20)) {
        const full = path.join(dir, name)
        try {
          const st = fs.statSync(full)
          if (!st.isFile()) continue
          const hash =
            st.size > 20 * 1024 * 1024
              ? '<skipped:large>'
              : crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex').slice(0, 16)
          crashes.push({ name, size: st.size, mtime: st.mtimeMs, hash })
        } catch {
          /* ignore */
        }
      }
    } catch {
      /* 无崩溃目录 */
    }

    const display = screen.getPrimaryDisplay()
    const system = {
      appVersion: app.getVersion(),
      electron: process.versions.electron,
      chrome: process.versions.chrome,
      node: process.versions.node,
      platform: process.platform,
      arch: process.arch,
      osRelease: os.release(),
      cpuCount: os.cpus().length,
      totalMemMb: Math.round(os.totalmem() / (1024 * 1024)),
      freeMemMb: Math.round(os.freemem() / (1024 * 1024)),
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      locale: app.getLocale(),
      primaryDisplay: {
        width: display.size.width,
        height: display.size.height,
        scaleFactor: display.scaleFactor
      }
    }
    const network = {
      interfaces: listInterfaces().map((i) => ({
        name: i.name,
        address: i.address,
        cidr: i.cidr,
        kind: i.kind,
        virtual: i.virtual
      })),
      lanAddresses: this.lans,
      route: route
        ? {
            egress: route.egress,
            iface: route.iface,
            subnet: route.subnet,
            routed: route.routed,
            kind: route.kind,
            virtual: route.virtual
          }
        : null,
      peerIp: activePeer?.ip ?? null
    }

    return buildDiagnostics({
      version: app.getVersion(),
      platform: 'windows',
      keepFullIp: this.store.settings.diagIncludeFullIp,
      system,
      network,
      access: this.access.snapshot(),
      devices: this.store.devices,
      sessions,
      quality: {
        samples,
        aggregate,
        history: this.quality.sessionHistory(),
        diagnosis
      },
      settings: { ...this.store.settings } as unknown as Record<string, unknown>,
      logs,
      crashes
    })
  }

  private async exportDiagnostics(): Promise<{ ok: boolean; path?: string; message?: string }> {
    const win = this.mainWindow && !this.mainWindow.isDestroyed() ? this.mainWindow : null
    const opts: Electron.SaveDialogOptions = {
      title: '导出诊断包',
      defaultPath: path.join(app.getPath('downloads'), diagFileName('windows')),
      filters: [{ name: 'ZIP 压缩包', extensions: ['zip'] }]
    }
    const res = win ? await dialog.showSaveDialog(win, opts) : await dialog.showSaveDialog(opts)
    if (res.canceled || !res.filePath) return { ok: false, message: '已取消导出。' }
    try {
      const diag = this.collectDiagnostics()
      const tmp = `${res.filePath}.tmp`
      fs.writeFileSync(tmp, diag.zip)
      fs.renameSync(tmp, res.filePath)
      this.lastDiagSummary = diag.summary
      this.lastDiagZip = diag.zip
      this.emitLog('info', `诊断包已导出（${diag.zip.length} 字节，${diag.entries.length} 个条目）`)
      return { ok: true, path: res.filePath }
    } catch (e) {
      return { ok: false, message: `导出失败：${(e as Error).message}` }
    }
  }

  private copyDiagnosticsSummary(): { ok: boolean; message?: string } {
    try {
      const diag = this.collectDiagnostics()
      this.lastDiagSummary = diag.summary.slice(0, 8192)
      this.lastDiagZip = diag.zip
      clipboard.writeText(this.lastDiagSummary)
      return { ok: true, message: '诊断摘要已复制到剪贴板。' }
    } catch (e) {
      return { ok: false, message: `生成摘要失败：${(e as Error).message}` }
    }
  }

  private async uploadDiagnosticsPackage(): Promise<{ ok: boolean; message?: string }> {
    const url = this.store.settings.diagUploadUrl.trim()
    if (!url) return { ok: false, message: '尚未配置诊断上传地址。' }
    if (!url.startsWith('https://')) return { ok: false, message: '为保护隐私，仅允许上传到 https 地址。' }
    try {
      const zip = this.lastDiagZip ?? this.collectDiagnostics().zip
      return await uploadDiagnostics(url, zip, diagFileName('windows'))
    } catch (e) {
      return { ok: false, message: `上传失败：${(e as Error).message}` }
    }
  }

  private wireIpc(): void {
    ipcMain.handle('app:getState', () => this.buildState())
    ipcMain.handle('app:version', () => app.getVersion())
    ipcMain.handle('code:refresh', () => {
      this.pairing.rotate()
      return this.pairing.current()
    })
    ipcMain.handle('device:disconnect', (_e, deviceId: string) => {
      this.control.kick(deviceId, '本机主动断开')
      return true
    })
    ipcMain.handle('device:forget', (_e, deviceId: string) => {
      this.control.kick(deviceId, '设备已移除')
      this.store.forgetDevice(deviceId)
      this.broadcastState()
      return true
    })
    ipcMain.handle('device:rename', (_e, deviceId: string, name: string) => {
      this.store.touchDevice(deviceId, { name: name.slice(0, 40) })
      this.broadcastState()
      return true
    })

    // ---- v0.3 连接码 / 授权（全部先经 SessionGuard.authorizeLocal） ----
    ipcMain.handle(
      'access:codeCreate',
      async (
        e,
        opts?: { ttlMode?: CodeTtlMode; binding?: BindingRule; preset?: PermissionPreset; permissions?: Capability[] }
      ) => {
        const guard = await this.guardLocal(e, 'code.create')
        if (!guard.ok) return null
        const allowed: CodeTtlMode[] = ['5m', '10m', '20m', 'today']
        const ttlMode =
          opts?.ttlMode && allowed.includes(opts.ttlMode) ? opts.ttlMode : this.store.settings.codeDefaultTtl
        const code = this.pairing.create({
          ttlMode,
          binding: this.sanitizeBinding(opts?.binding),
          permissions: opts?.permissions ? normalizeRequested(opts.permissions) : undefined,
          preset: opts?.preset,
          createdBy: 'operator'
        })
        this.emitLog('info', `已生成连接码 ${code.codeId}（${ttlMode}）`)
        this.broadcastState()
        this.bridge.pushStatus()
        return this.pairing.viewOf(code.codeId)
      }
    )
    ipcMain.handle('access:codeRevoke', async (e, codeId: string) => {
      const guard = await this.guardLocal(e, 'code.revoke')
      if (!guard.ok) return false
      const ok = this.pairing.revoke(codeId)
      if (ok) this.emitLog('info', `连接码已作废 ${codeId}`)
      this.broadcastState()
      this.bridge.pushStatus()
      return ok
    })
    ipcMain.handle('access:records', async (e, limit?: number) => {
      const guard = await this.guardLocal(e, 'record.list')
      if (!guard.ok) return []
      const n = typeof limit === 'number' && limit > 0 ? Math.min(100, Math.floor(limit)) : 30
      return this.access.listRecords(n)
    })
    ipcMain.handle('access:grantUpdate', async (e, deviceId: string, permIn: Capability[]) => {
      const guard = await this.guardLocal(e, 'grant.update')
      if (!guard.ok) return { ok: false, message: '操作未通过本地鉴权。' }
      const grant = this.access.getGrant(deviceId)
      if (!grant) return { ok: false, message: '该设备没有授权记录，请重新配对。' }
      const perm = effectiveCapabilities(permIn)
      grant.perm = perm
      grant.permRequested = normalizeRequested(permIn)
      grant.source = 'operator'
      grant.revokedAt = undefined
      grant.grantedAt = Date.now()
      this.access.upsertGrant(grant)
      this.store.touchDevice(deviceId, { perm, grantId: grant.grantId, grantSource: 'operator' })
      const peer = this.control.findPeerByDevice(deviceId)
      if (peer) {
        // 被控端立即生效：更新内存权限并通知对端（旧客户端忽略未知消息）
        peer.perm = new Set(perm)
        peer.permRequested = new Set(grant.permRequested)
        this.control.send(peer, {
          t: 'perm.update',
          perm,
          permRequested: grant.permRequested,
          grantId: grant.grantId,
          reason: 'operator_change',
          effectiveAt: Date.now()
        })
      }
      this.emitLog('info', `已更新设备授权 ${deviceId}：${perm.join(',') || '无'}`)
      this.broadcastState()
      return { ok: true }
    })
    ipcMain.handle('access:grantRevoke', async (e, deviceId: string, disconnect: boolean) => {
      const guard = await this.guardLocal(e, 'grant.revoke')
      if (!guard.ok) return { ok: false, message: '操作未通过本地鉴权。' }
      const grant = this.access.revokeGrant(deviceId)
      if (!grant) return { ok: false, message: '该设备没有授权记录。' }
      this.store.touchDevice(deviceId, { perm: [] })
      const peer = this.control.findPeerByDevice(deviceId)
      const st = this.sessionStats.get(deviceId)
      if (st) st.disconnectReason = 'perm_revoked'
      if (peer) {
        peer.perm = new Set()
        if (!disconnect) {
          this.control.send(peer, {
            t: 'perm.update',
            perm: [],
            grantId: grant.grantId,
            reason: 'revoked',
            effectiveAt: Date.now()
          })
        }
      }
      if (disconnect) this.control.kick(deviceId, '临时授权已撤销', 'perm_revoked')
      this.emitLog(
        'warn',
        `已撤销设备授权 ${deviceId}${disconnect ? '，并断开当前会话' : '，保留会话但能力指令被拒绝'}`
      )
      this.broadcastState()
      return {
        ok: true,
        message: disconnect ? '已撤销授权并断开当前会话。' : '已撤销授权，当前会话保留但能力指令被拒绝。'
      }
    })

    // ---- v0.3 质量面板 / 诊断包 ----
    ipcMain.handle('quality:get', async (e) => {
      const guard = await this.guardLocal(e, 'quality.read')
      if (!guard.ok) return null
      return this.lastQuality
    })
    ipcMain.handle('quality:restore', async (e) => {
      const guard = await this.guardLocal(e, 'quality.restore')
      if (!guard.ok) return { ok: false, message: '操作未通过本地鉴权。' }
      if (!this.cast.active) return { ok: false, message: '当前没有进行中的投屏会话。' }
      const ok = this.cast.requestAbrRestore()
      return { ok, message: ok ? '已请求手机端恢复画质。' : '请求发送失败。' }
    })
    ipcMain.handle('diag:export', async (e) => {
      const guard = await this.guardLocal(e, 'diag.export')
      if (!guard.ok) return { ok: false, message: '操作未通过本地鉴权。' }
      const res = await this.exportDiagnostics()
      if (res.ok && res.path) {
        shell.showItemInFolder(res.path)
        this.snackbar('诊断包已导出', 'success')
      } else if (res.message) {
        this.snackbar(res.message, 'warn')
      }
      return res
    })
    ipcMain.handle('diag:copySummary', async (e) => {
      const guard = await this.guardLocal(e, 'diag.export')
      if (!guard.ok) return { ok: false, message: '操作未通过本地鉴权。' }
      const res = this.copyDiagnosticsSummary()
      if (res.message) this.snackbar(res.message, res.ok ? 'success' : 'warn')
      return res
    })
    ipcMain.handle('diag:upload', async (e) => {
      const guard = await this.guardLocal(e, 'diag.upload')
      if (!guard.ok) return { ok: false, message: '操作未通过本地鉴权。' }
      const res = await this.uploadDiagnosticsPackage()
      if (res.message) this.snackbar(res.message, res.ok ? 'success' : 'error')
      return res
    })
    ipcMain.handle('log:info', async (e) => {
      const guard = await this.guardLocal(e, 'quality.read')
      if (!guard.ok) return { totalBytes: 0, files: [] }
      return {
        totalBytes: this.logs.sizeBytes(),
        files: this.logs.describe().map((f) => ({ stream: f.stream, size: f.size, maxBytes: f.maxBytes }))
      }
    })
    ipcMain.handle('log:clear', async (e) => {
      const guard = await this.guardLocal(e, 'log.clear')
      if (!guard.ok) return
      this.logs.clear()
      this.emitLog('info', '日志已清空')
    })
    ipcMain.handle('cast:stop', () => {
      this.cast.stop('本机停止投屏', true)
      return true
    })
    ipcMain.handle('files:pick', async () => {
      await this.pickAndSend()
      return true
    })
    ipcMain.handle('files:sendPaths', async (_e, pathsIn: string[]) => {
      const peers = this.control.peersReady()
      if (peers.length === 0) return { ok: false, message: '尚未连接手机。' }
      return this.transfers.sendFiles(peers[0].deviceId!, pathsIn)
    })
    ipcMain.handle('files:cancel', (_e, taskId: string) => {
      this.transfers.cancelTask(taskId)
      return true
    })
    ipcMain.handle('files:retry', async (_e, taskId: string) => {
      const res = await this.transfers.retryTask(taskId)
      if (!res.ok && res.message) this.snackbar(res.message, 'warn')
      return res
    })
    ipcMain.handle('path:open', (_e, p: string) => {
      try {
        const st = fs.statSync(p)
        if (st.isDirectory()) void shell.openPath(p)
        else shell.showItemInFolder(p)
      } catch {
        /* ignore */
      }
      return true
    })
    ipcMain.handle('settings:chooseReceiveDir', async () => {
      const res = await dialog.showOpenDialog({ properties: ['openDirectory', 'createDirectory'] })
      if (res.canceled || !res.filePaths[0]) return this.store.settings
      this.store.saveSettings({ receiveDir: res.filePaths[0] })
      this.broadcastState()
      return this.store.settings
    })
    ipcMain.handle('settings:update', (_e, patch: Partial<Settings>) => {
      const before = this.store.settings
      // [TURN] 主进程兜底校验：不完整/非法的 TURN 配置不得落盘；空值表示禁用中继
      const touchesTurn =
        patch.turnUrl !== undefined ||
        patch.turnUsername !== undefined ||
        patch.turnCredential !== undefined
      let applied = patch
      if (touchesTurn) {
        const merged = { ...before, ...patch }
        const turn = validateTurnConfig(merged)
        if (turn.status === 'invalid') {
          this.snackbar(turn.message, 'warn')
          this.broadcastState()
          return before
        }
        applied = {
          ...patch,
          turnUrl: merged.turnUrl.trim(),
          turnUsername: merged.turnUsername.trim(),
          turnCredential: merged.turnCredential.trim()
        }
      }
      // 诊断上传仅允许 https；http 地址直接拒绝保存（隐私红线）
      if (patch.diagUploadUrl !== undefined) {
        const url = String(patch.diagUploadUrl).trim()
        if (url && !url.startsWith('https://')) {
          this.snackbar('诊断上传地址必须以 https:// 开头，已拒绝保存。', 'warn')
          this.broadcastState()
          return before
        }
        applied = { ...applied, diagUploadUrl: url }
      }
      if (patch.logMaxMb !== undefined) {
        const mb = Math.round(Number(patch.logMaxMb))
        applied = { ...applied, logMaxMb: Number.isFinite(mb) ? Math.min(64, Math.max(1, mb)) : 8 }
      }
      const next = this.store.saveSettings(applied)
      if (applied.codeDefaultTtl) this.pairing.defaultTtlMode = next.codeDefaultTtl
      if (next.logMaxMb) this.logs.setMaxMb(next.logMaxMb)
      if (applied.deviceName && applied.deviceName !== before.deviceName) {
        this.mdns.rename(next.deviceName)
        for (const peer of this.control.peersReady()) {
          this.control.send(peer, { t: 'device.update', name: next.deviceName })
        }
      }
      if (applied.autoStart !== undefined) app.setLoginItemSettings({ openAtLogin: next.autoStart })
      if (applied.classIslandEnabled !== undefined) this.bridge.pushStatus()
      this.broadcastState()
      return next
    })
    ipcMain.handle('app:quit', () => {
      this.quit()
      return true
    })
    ipcMain.on('dialog:respond', (_e, res: DialogResponse) => {
      this.dialogs.respond(res)
    })
    ipcMain.on('window:fullscreen', (e, on: boolean) => {
      BrowserWindow.fromWebContents(e.sender)?.setFullScreen(on)
    })
    ipcMain.on('cast:signal', (_e, payload: CastSignalPayload) => {
      this.cast.handleRendererSignal(payload)
    })
    ipcMain.on('cast:ready', (_e, p: { castId: string }) => {
      this.cast.onProjectionReady(p.castId)
    })
    ipcMain.on('cast:keyframe-request', (_e, p: { castId: string }) => {
      this.cast.requestKeyframe(p.castId)
    })
    ipcMain.on('cast:player-error', (_e, p: { castId: string; message: string }) => {
      this.cast.onPlayerError(p.castId, p.message)
    })
    ipcMain.on('cast:input', (_e, p: Record<string, unknown> & { castId: string }) => {
      this.cast.handleRendererInput(p)
    })
    ipcMain.on(
      'cast:annotate',
      (_e, p: Record<string, unknown>) => this.cast.handleAnnotation(p)
    )
    ipcMain.handle('cast:saveAnnotated', async () => {
      const win = this.cast.projectionWindow()
      if (!win || win.isDestroyed()) return false
      try {
        const image = await win.webContents.capturePage()
        const res = await dialog.showSaveDialog(win, {
          title: '保存带批注的截图',
          defaultPath: `枫连批注-${Date.now()}.png`,
          filters: [{ name: 'PNG 图片', extensions: ['png'] }]
        })
        if (res.canceled || !res.filePath) return false
        fs.writeFileSync(res.filePath, image.toPNG())
        this.snackbar('批注截图已保存', 'success')
        return true
      } catch (e) {
        this.snackbar(`保存截图失败：${(e as Error).message}`, 'error')
        return false
      }
    })
    ipcMain.on(
      'cast:telemetry',
      (
        _e,
        p: {
          castId: string
          encoderImplementation?: string
          softwareEncoder?: boolean
          loss?: number
          rttMs?: number
          kbps?: number
          targetKbps?: number
          fps?: number
          captureFps?: number
          captureConstrained?: boolean
          encodeMs?: number
          scale?: number
        }
      ) => this.handleCastTelemetry(p)
    )
    ipcMain.handle('capture:listWindows', async () => {
      try {
        const sources = await desktopCapturer.getSources({
          types: ['window'],
          thumbnailSize: { width: 0, height: 0 }
        })
        return sources.filter((s) => s.name.trim().length > 0).map((s) => ({ id: s.id, name: s.name }))
      } catch {
        return []
      }
    })
    ipcMain.handle('class:get', () => this.classService.getState())
    ipcMain.handle('class:config', (_e, serverUrl: string, org: string) =>
      this.classService.setConfig(serverUrl, org)
    )
    ipcMain.handle('class:beginBind', () => this.classService.beginBind())
    ipcMain.on('class:cancelBind', () => this.classService.cancelBind())
    ipcMain.on('class:unbind', () => this.classService.unbind())
    ipcMain.on('capture:ready', (_e, p: { castId: string }) => {
      this.cast.onCaptureReady(p.castId)
    })
    ipcMain.handle('capture:heartbeat', (_e, p: { castId: string }) => {
      return this.cast.onCaptureHeartbeat(p?.castId ?? '')
    })
    ipcMain.on(
      'cast:stats',
      (
        _e,
        p: {
          castId: string
          width: number
          height: number
          fps: number
          kbps: number
          rttMs: number
          jitterMs?: number
          decodeMs?: number
          renderMs?: number
        }
      ) => {
        this.cast.handleStats(p)
      }
    )
    ipcMain.on('capture:error', (_e, p: { castId: string; message: string }) => {
      if (this.cast.active?.castId === p.castId) {
        this.cast.stop(`屏幕采集失败：${p.message}`, true)
        this.dialogs.notifyError({
          title: '屏幕采集失败',
          message: '无法获取屏幕画面，已自动恢复桌面。',
          detail: p.message
        })
      }
    })
    ipcMain.on('capture:p2p-failed', (_e, p: { castId: string }) => {
      this.cast.onCaptureP2pFailed(p?.castId ?? '')
    })
    ipcMain.on('main:minimize', (e) => BrowserWindow.fromWebContents(e.sender)?.hide())
  }

  private handleCastTelemetry(p: {
    castId: string
    encoderImplementation?: string
    softwareEncoder?: boolean
    loss?: number
    rttMs?: number
    kbps?: number
    targetKbps?: number
    fps?: number
    captureFps?: number
    captureConstrained?: boolean
    encodeMs?: number
    scale?: number
  }): void {
    const cast = this.cast.active
    if (!cast || p.castId !== cast.castId) return
    if (this.telemetryCastId !== p.castId) {
      this.telemetryCastId = p.castId
      this.encoderClass = ''
      this.netWarnAt = 0
      this.captureWarnAt = 0
      this.captureLowTicks = 0
    }
    if (p.encoderImplementation) {
      const impl = p.encoderImplementation.toLowerCase()
      const software = /openh264|libvpx|vp8|vp9|x264|software/.test(impl)
      const cls = software ? 'sw' : 'hw'
      if (cls !== this.encoderClass) {
        this.encoderClass = cls
        this.snackbar(
          software
            ? '当前使用软件编码，帧率/码率会受设备性能限制'
            : `硬件编码已启用：${p.encoderImplementation}`,
          software ? 'warn' : 'info'
        )
      }
    }
    // 每秒输出一条可打印/可落盘的性能日志，便于对比采集、编码、RTT 与码率
    this.cast.logPerf('pc->phone', {
      fps: p.fps,
      captureFps: p.captureFps,
      encodeMs: p.encodeMs,
      scale: p.scale,
      kbps: p.kbps,
      targetKbps: p.targetKbps,
      rttMs: p.rttMs,
      loss: p.loss,
      encoder: p.encoderImplementation
    })
    if (typeof p.loss === 'number' && typeof p.rttMs === 'number') {
      if ((p.loss > 0.05 || p.rttMs > 100) && Date.now() - this.netWarnAt > 15000) {
        this.netWarnAt = Date.now()
        this.snackbar('局域网延迟或丢包偏高，已优先降低画面分辨率以保证流畅', 'warn')
      }
    }
    if (
      typeof p.captureFps === 'number' &&
      p.captureFps > 0 &&
      p.captureFps < this.store.settings.castFps * 0.7
    ) {
      this.captureLowTicks += 1
    } else {
      this.captureLowTicks = 0
    }
    if (
      (p.captureConstrained || this.captureLowTicks >= 3) &&
      typeof p.captureFps === 'number' &&
      p.captureFps > 0 &&
      Date.now() - this.captureWarnAt > 20000
    ) {
      this.captureWarnAt = Date.now()
      this.snackbar(
        `采集帧率受限（约 ${Math.round(p.captureFps)}fps），请降低分辨率或检查窗口是否被遮挡`,
        'warn'
      )
    }
  }

  emitLog(level: string, message: string): void {
    if (level === 'error') console.error('[fengli]', message)
    else if (level === 'warn') console.warn('[fengli]', message)
    else console.log('[fengli]', message)
    this.logs?.write('app', `${new Date().toISOString()} ${level.toUpperCase()} ${message}`)
  }

  quit(): void {
    if (this.quitting) {
      app.quit()
      return
    }
    this.quitting = true
    try {
      this.cast.stop('退出应用', true)
    } catch {
      /* ignore */
    }
    this.transfers.stop()
    this.control.stop()
    this.bridge.stop()
    this.mdns.stop()
    this.pairing.dispose()
    this.dialogs.cancelAll()
    inputInjector.dispose()
    globalShortcut.unregisterAll()
    this.tray?.destroy()
    app.quit()
  }
}
