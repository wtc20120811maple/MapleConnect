import { app, BrowserWindow, screen } from 'electron'
import path from 'node:path'

const preload = path.join(__dirname, '../preload/index.js')

// 应用图标：开发态取仓库内 windows/resources/icon.png（out/main -> ../../resources）；
// 打包态由 electron-builder 的 extraResources 复制到 process.resourcesPath/resources。
function appIconPath(): string {
  return app.isPackaged
    ? path.join(process.resourcesPath, 'resources', 'icon.png')
    : path.join(__dirname, '../../resources/icon.png')
}

function loadRenderer(win: BrowserWindow, page: string, query = ''): void {
  const devUrl = process.env['ELECTRON_RENDERER_URL']
  if (devUrl) {
    win.loadURL(`${devUrl}/${page}.html${query}`)
  } else {
    win.loadFile(path.join(__dirname, `../renderer/${page}.html`), {
      search: query.startsWith('?') ? query.slice(1) : query || undefined
    })
  }
}

export function createMainWindow(): BrowserWindow {
  const win = new BrowserWindow({
    width: 860,
    height: 600,
    minWidth: 640,
    minHeight: 440,
    title: '枫连',
    icon: appIconPath(),
    autoHideMenuBar: true,
    show: false,
    backgroundColor: '#F7F8F3',
    webPreferences: {
      preload,
      sandbox: false,
      contextIsolation: true,
      nodeIntegration: false
    }
  })
  loadRenderer(win, 'index')
  win.once('ready-to-show', () => win.show())
  return win
}

export function createProjectionWindow(castId: string): BrowserWindow {
  const win = new BrowserWindow({
    width: 460,
    height: 780,
    minWidth: 320,
    minHeight: 260,
    title: '枫连 · 手机画面',
    icon: appIconPath(),
    autoHideMenuBar: true,
    show: true,
    backgroundColor: '#101410',
    webPreferences: {
      preload,
      sandbox: false,
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false
    }
  })
  loadRenderer(win, 'projection', `?castId=${encodeURIComponent(castId)}`)
  return win
}

export function createCaptureWindow(castId: string): BrowserWindow {
  const win = new BrowserWindow({
    width: 960,
    height: 540,
    show: false,
    skipTaskbar: true,
    webPreferences: {
      preload,
      sandbox: false,
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false,
      offscreen: false
    }
  })
  loadRenderer(win, 'capture', `?castId=${encodeURIComponent(castId)}`)
  return win
}

