import { contextBridge, ipcRenderer, webUtils } from 'electron'
import type {
  AppState,
  CastFramePayload,
  CastNetStats,
  CastSignalPayload,
  DialogRequest,
  DialogResponse,
  RendererApi,
  Settings,
  SnackbarMessage
} from '@shared/types'
import type { TurnIceServer } from '@shared/turn'

function subscribe<T>(channel: string, cb: (payload: T) => void): () => void {
  const listener = (_e: Electron.IpcRendererEvent, payload: T): void => cb(payload)
  ipcRenderer.on(channel, listener)
  return () => ipcRenderer.removeListener(channel, listener)
}

const api: RendererApi = {
  getState: () => ipcRenderer.invoke('app:getState') as Promise<AppState>,
  onState: (cb) => subscribe<AppState>('state:changed', cb),
  onDialog: (cb) => subscribe<DialogRequest>('dialog:request', cb),
  onSnackbar: (cb) => subscribe<SnackbarMessage>('snackbar', cb),
  respondDialog: (res: DialogResponse) => ipcRenderer.send('dialog:respond', res),
  refreshCode: () => ipcRenderer.invoke('code:refresh'),
  disconnectDevice: (deviceId: string) => ipcRenderer.invoke('device:disconnect', deviceId),
  forgetDevice: (deviceId: string) => ipcRenderer.invoke('device:forget', deviceId),
  renameDevice: (deviceId: string, name: string) => ipcRenderer.invoke('device:rename', deviceId, name),
  stopCast: () => ipcRenderer.invoke('cast:stop'),
  pickAndSendFiles: () => ipcRenderer.invoke('files:pick'),
  sendFiles: (paths: string[]) => ipcRenderer.invoke('files:sendPaths', paths),
  cancelTransfer: (taskId: string) => ipcRenderer.invoke('files:cancel', taskId),
  retryTransfer: (taskId: string) => ipcRenderer.invoke('files:retry', taskId),
  openPath: (p: string) => ipcRenderer.invoke('path:open', p),
  chooseReceiveDir: () => ipcRenderer.invoke('settings:chooseReceiveDir'),
  updateSettings: (patch: Partial<Settings>) => ipcRenderer.invoke('settings:update', patch),
  setFullScreen: (on: boolean) => ipcRenderer.send('window:fullscreen', on),
  quit: () => ipcRenderer.send('app:quit'),
  getPathForFile: (file: File) => {
    try {
      return webUtils.getPathForFile(file)
    } catch {
      return ''
    }
  },
  onCastSignal: (cb) => subscribe<CastSignalPayload>('cast:signal', cb),
  onCaptureStart: (cb) =>
    subscribe<{
      castId: string
      sourceId: string
      sourceName: string
      fps: number
      maxWidth: number
      codec: 'h264' | 'h265'
      bitrateMode: 'auto' | 'manual'
      bitrateKbps: number
      iceServers: TurnIceServer[]
    }>('capture:start', cb),
  castSignal: (p: CastSignalPayload) => ipcRenderer.send('cast:signal', p),
  castReady: (p: { castId: string }) => ipcRenderer.send('cast:ready', p),
  onCastFrame: (cb) => subscribe<CastFramePayload>('cast:frame', cb),
  onCastNetStats: (cb) => subscribe<CastNetStats>('cast:netstats', cb),
  castKeyframeRequest: (p) => ipcRenderer.send('cast:keyframe-request', p),
  castPlayerError: (p) => ipcRenderer.send('cast:player-error', p),
  captureReady: (p: { castId: string }) => ipcRenderer.send('capture:ready', p),
  captureHeartbeat: (p: { castId: string }) => ipcRenderer.invoke('capture:heartbeat', p) as Promise<boolean>,
  castStats: (p: {
    castId: string
    width: number
    height: number
    fps: number
    kbps: number
    rttMs: number
    jitterMs?: number
    decodeMs?: number
    renderMs?: number
  }) => ipcRenderer.send('cast:stats', p),
  castInput: (p: Record<string, unknown> & { castId: string; kind: string }) => ipcRenderer.send('cast:input', p),
  castTelemetry: (p: {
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
  }) => ipcRenderer.send('cast:telemetry', p),
  annotateEvent: (p: Record<string, unknown>) => ipcRenderer.send('cast:annotate', p),
  onAnnotate: (cb) => subscribe<Record<string, unknown>>('annotate:event', cb),
  saveAnnotatedCast: () => ipcRenderer.invoke('cast:saveAnnotated') as Promise<boolean>,
  listWindows: () => ipcRenderer.invoke('capture:listWindows') as Promise<{ id: string; name: string }[]>,
  classGet: () => ipcRenderer.invoke('class:get') as Promise<import('@shared/types').ClassUiState>,
  classSetConfig: (serverUrl: string, org: string) =>
    ipcRenderer.invoke('class:config', serverUrl, org) as Promise<import('@shared/types').ClassUiState>,
  classBeginBind: () =>
    ipcRenderer.invoke('class:beginBind') as Promise<{ ok: boolean; payload?: string; message?: string }>,
  classCancelBind: () => ipcRenderer.send('class:cancelBind'),
  classUnbind: () => ipcRenderer.send('class:unbind'),
  onClassState: (cb) => subscribe<import('@shared/types').ClassUiState>('class:state', cb),
  captureError: (p: { castId: string; message: string }) => ipcRenderer.send('capture:error', p),
  captureP2pFailed: (p: { castId: string }) => ipcRenderer.send('capture:p2p-failed', p),
  getCastId: () => new URLSearchParams(window.location.search).get('castId'),

  // ---- v0.3 ----
  codeCreate: (opts) => ipcRenderer.invoke('access:codeCreate', opts),
  codeRevoke: (codeId: string) => ipcRenderer.invoke('access:codeRevoke', codeId) as Promise<boolean>,
  recordsList: (limit?: number) => ipcRenderer.invoke('access:records', limit),
  grantUpdate: (deviceId: string, perm) => ipcRenderer.invoke('access:grantUpdate', deviceId, perm),
  grantRevoke: (deviceId: string, disconnect: boolean) =>
    ipcRenderer.invoke('access:grantRevoke', deviceId, disconnect),
  qualityGet: () => ipcRenderer.invoke('quality:get'),
  qualityRestore: () => ipcRenderer.invoke('quality:restore'),
  diagExport: () => ipcRenderer.invoke('diag:export'),
  diagCopySummary: () => ipcRenderer.invoke('diag:copySummary'),
  diagUpload: () => ipcRenderer.invoke('diag:upload'),
  logInfo: () => ipcRenderer.invoke('log:info'),
  logClear: () => ipcRenderer.invoke('log:clear') as Promise<void>
}

contextBridge.exposeInMainWorld('desktop', {
  api,
  platform: process.platform
})
