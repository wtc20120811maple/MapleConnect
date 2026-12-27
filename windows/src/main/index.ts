import { app } from 'electron'
import { applyPortOffset } from '@shared/types'
import { Controller } from './controller'
import { monitorPower } from './monitorPower'

// Chromium 默认将本机 ICE 候选混淆为 mDNS 主机名（xxx.local），
// 手机端 WebRTC 无法解析，会导致双向投屏始终无法建立连接。
app.commandLine.appendSwitch('disable-features', 'WebRtcHideLocalIpsWithMdns')

// Windows 端投屏发送使用 GPU 硬件编码（Media Foundation，H.264）。
// Chromium 默认不一定为 Constrained Baseline 上报硬件编码能力，开启对应 feature；
// 新旧版本 flag 名称不同，同时传入，无法识别的名称会被忽略。
app.commandLine.appendSwitch(
  'enable-features',
  [
    // H.264 Constrained Baseline 的 GPU 硬件编码能力上报
    'MediaFoundationH264CbpEncoding',
    'PlatformH264CbpEncoding',
    // 允许通过 setParameters(params, { encodingOptions: [{ keyFrame: true }] }) 请求关键帧
    'WebRtcRequestKeyFrameViaSetParameterOptions'
  ].join(',')
)

// 仅开发/测试：允许本机双实例联调（打包后忽略，避免破坏单实例保护）
const devMulti = !app.isPackaged && process.env.FENGLI_DEV_MULTI === '1'
if (devMulti) {
  const arg = process.argv.find((a) => a.startsWith('--port-offset='))
  const offset = arg ? Number(arg.split('=')[1]) : 0
  applyPortOffset(offset)
}

const gotLock = devMulti ? true : app.requestSingleInstanceLock()
if (!gotLock) {
  app.quit()
} else {
  let controller: Controller | null = null

  app.on('second-instance', () => {
    controller?.showMainWindow()
  })

  app.whenReady().then(async () => {
    app.setAppUserModelId('tech.fengli.windows')
    controller = new Controller()
    try {
      await controller.init()
    } catch (e) {
      console.error('[fengli] 初始化失败', e)
    }
  })

  app.on('before-quit', () => {
    // 异常/正常退出时恢复显示器状态，避免停留在熄屏
    monitorPower.restoreSyncIfArmed()
    void monitorPower.on()
    if (controller && !controller.quitting) {
      controller.quitting = true
    }
  })

  app.on('will-quit', () => {
    monitorPower.restoreSyncIfArmed()
  })

  app.on('window-all-closed', () => {
    if (!controller || !controller.store.settings.minimizeToTray) {
      controller?.quit()
    }
  })

  const emergencyRestore = (tag: string, err?: unknown): void => {
    if (err !== undefined) console.error(`[fengli] ${tag}`, err)
    try {
      controller?.cast.stop('进程异常退出，已恢复显示', false)
    } catch {
      /* ignore */
    }
    monitorPower.restoreSyncIfArmed()
    void monitorPower.on()
  }

  process.on('uncaughtException', (err) => {
    emergencyRestore('uncaught', err)
  })

  process.on('unhandledRejection', (reason) => {
    emergencyRestore('unhandledRejection', reason)
  })

  process.on('SIGINT', () => {
    emergencyRestore('SIGINT')
    controller?.quit()
  })

  process.on('SIGTERM', () => {
    emergencyRestore('SIGTERM')
    controller?.quit()
  })
}
