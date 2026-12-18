import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  app,
  BrowserWindow,
  desktopCapturer,
  dialog,
  globalShortcut,
  ipcMain,
  Notification,
  safeStorage,
  shell,
  Tray,
  Menu,
  nativeImage
} from 'electron'
import type { AppState, CastSignalPayload, DialogResponse, Settings, SnackbarMessage } from '@shared/types'
import { validateTurnConfig } from '@shared/turn'
import { CastManager } from './cast'
import { ClassService } from './classService'
import { ControlServer } from './controlServer'
import { identityFromPrivate, generateIdentity, type IdentityKeyPair } from './crypto'
import { DialogService } from './dialogs'
import { inputInjector } from './inputInjector'
import { LocalBridge } from './localBridge'
import { MdnsPublisher } from './mdns'
import { PairingCodeManager } from './pairing'
import { SessionGuard, type SecurityAlert } from './sessionGuard'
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
  /** 会话指令统一鉴权中间层：任务绑定表 + 归属校验 + 安全告警 */
  guard: SessionGuard
  bridge: LocalBridge
  mdns: MdnsPublisher
  classService: ClassService
  dialogs: DialogService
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

  constructor() {
    this.store = new Store(app.getPath('userData'))
    this.identity = this.loadIdentity()
    this.pairing = new PairingCodeManager()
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
    this.control = new ControlServer(this.identity, this.pairing, this.store)
    // 【安全校验点】鉴权中间层必须先于两个任务管理器创建，任务建立时就要写入绑定
    this.guard = new SessionGuard(this.control)
    this.transfers = new TransferManager(this.control, this.store, this.guard)
    this.cast = new CastManager(this.control, this.dialogs, this.store, this.guard)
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

    try {
      await this.bridge.start({
        getStatus: () => ({
          clientRunning: true,
          componentEnabled: this.store.settings.classIslandEnabled,
          connectedDevices: this.control.peersReady().length,
          pairingCode: this.store.settings.classIslandEnabled ? this.pairing.current().code : null,
          expiresAt: this.store.settings.classIslandEnabled
            ? new Date(this.pairing.current().expiresAt).toISOString()
            : null,
          deviceName: this.store.settings.deviceName
        }),
        refreshCode: () => this.pairing.rotate()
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

  private wireServices(): void {
    this.pairing.on('rotated', () => {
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
    this.control.on('peer-ready', (peer) => {
      this.broadcastState()
      this.bridge.pushStatus()
      this.refreshTrayMenu()
      if (!this.cast.active) {
        this.notify(`${peer.name ?? '手机'} 已连接`, '可以开始投屏或传输文件。')
      }
    })
    this.control.on('peer-disconnected', ({ deviceId }) => {
      if (deviceId) {
        this.cast.onDeviceDisconnected(deviceId)
        this.transfers.failByDevice(deviceId)
      }
      this.broadcastState()
      this.bridge.pushStatus()
      this.refreshTrayMenu()
    })
    this.control.on('control', (peer, msg) => {
      void this.dispatchControl(peer, msg as Record<string, unknown>)
    })
    this.cast.on('stopped', (reason: string) => {
      this.refreshTrayMenu()
      this.snackbar(`投屏已停止：${reason}`, 'info')
    })
    this.cast.on('log', (level: string, message: string) => this.emitLog(level, message))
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
      mdnsRunning: this.mdns.isRunning()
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
      const next = this.store.saveSettings(applied)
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

  emitLog(level: string, message: string): void {    if (level === 'error') console.error('[fengli]', message)
    else if (level === 'warn') console.warn('[fengli]', message)
    else console.log('[fengli]', message)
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
