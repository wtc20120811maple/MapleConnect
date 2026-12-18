const { app, BrowserWindow, ipcMain } = require('electron')
const path = require('path')
const fs = require('fs')

const resultPath = path.join(__dirname, 'result.json')
let finished = false

function finish(result) {
  if (finished) return
  finished = true
  try {
    fs.writeFileSync(resultPath, JSON.stringify(result))
  } catch {
    /* ignore */
  }
  console.log('RENDERER_SMOKE_RESULT ' + JSON.stringify(result))
  app.exit(result && result.ok ? 0 : 1)
}

app.whenReady().then(() => {
  const win = new BrowserWindow({
    show: false,
    width: 640,
    height: 360,
    webPreferences: {
      nodeIntegration: true,
      contextIsolation: false,
      backgroundThrottling: false
    }
  })
  ipcMain.on('done', (_event, result) => finish(result))
  win.webContents.on('render-process-gone', (_event, details) => {
    finish({ ok: false, reason: 'render-process-gone', details })
  })
  win.webContents.on('console-message', (_event, level, message) => {
    if (level >= 2) console.log('[renderer] ' + message)
  })
  win.loadFile(path.join(__dirname, 'index.html'))
  setTimeout(() => finish({ ok: false, reason: 'timeout' }), 30000)
})
