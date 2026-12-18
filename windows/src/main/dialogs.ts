import crypto from 'node:crypto'
import type { BrowserWindow } from 'electron'
import type {
  CastDialogData,
  DialogRequest,
  DialogResponse,
  ErrorDialogData,
  PairDialogData,
  ReceiveFilesDialogData
} from '@shared/types'

interface Pending {
  resolve: (res: DialogResponse) => void
  timer: NodeJS.Timeout
}

export class DialogService {
  private pending = new Map<string, Pending>()
  private getWindow: () => BrowserWindow | null
  private showWindow: () => void

  constructor(getWindow: () => BrowserWindow | null, showWindow: () => void) {
    this.getWindow = getWindow
    this.showWindow = showWindow
  }

  private ask(req: Omit<DialogRequest, 'id'>, timeoutMs: number): Promise<DialogResponse> {
    return new Promise((resolve) => {
      const win = this.getWindow()
      if (!win || win.isDestroyed()) {
        resolve({ id: '', allow: false })
        return
      }
      this.showWindow()
      const id = crypto.randomUUID()
      const timer = setTimeout(() => {
        this.pending.delete(id)
        resolve({ id, allow: false, cancel: true })
      }, timeoutMs)
      this.pending.set(id, { resolve, timer })
      win.webContents.send('dialog:request', { ...req, id })
    })
  }

  respond(res: DialogResponse): void {
    const p = this.pending.get(res.id)
    if (!p) return
    clearTimeout(p.timer)
    this.pending.delete(res.id)
    p.resolve(res)
  }

  askPair(data: PairDialogData): Promise<DialogResponse> {
    return this.ask({ kind: 'pair', pair: data }, 90_000)
  }

  askReceive(data: ReceiveFilesDialogData): Promise<DialogResponse> {
    return this.ask({ kind: 'receiveFiles', receive: data }, 120_000)
  }

  askCast(data: CastDialogData): Promise<DialogResponse> {
    return this.ask({ kind: 'cast', cast: data }, 90_000)
  }

  notifyError(data: ErrorDialogData): void {
    const win = this.getWindow()
    if (!win || win.isDestroyed()) return
    this.showWindow()
    win.webContents.send('dialog:request', { id: crypto.randomUUID(), kind: 'error', error: data } as DialogRequest)
  }

  cancelAll(): void {
    for (const [id, p] of this.pending) {
      clearTimeout(p.timer)
      p.resolve({ id, allow: false, cancel: true })
    }
    this.pending.clear()
  }
}
