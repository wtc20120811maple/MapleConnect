import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import type { DeviceRecord, Settings, TransferInfo } from '@shared/types'

interface ResumeFileState {
  idx: number
  name: string
  relPath?: string
  size: number
  partPath: string
  receivedChunks: number[]
}

interface ResumeTask {
  taskId: string
  direction: 'in' | 'out'
  deviceId: string
  files: ResumeFileState[]
  updatedAt: number
}

export function defaultSettings(): Settings {
  const downloads = path.join(os.homedir(), 'Downloads')
  return {
    deviceName: os.hostname() || '我的电脑',
    // 默认空 = 不启用中继；用户自行填写 TURN 后才启用
    turnUrl: '',
    turnUsername: '',
    turnCredential: '',
    receiveDir: path.join(downloads, '枫连接收'),
    autoAcceptFile: false,
    autoAcceptCast: false,
    blackoutProtection: true,
    castFps: 60,
    castWidth: 1920,
    castCodec: 'h264',
    castBitrateMode: 'auto',
    castBitrateKbps: 8000,
    castShareMode: 'screen',
    castWindowId: '',
    castWindowName: '',
    autoStart: false,
    classIslandEnabled: true,
    minimizeToTray: true,
    lastSeenVersion: '',
    codeDefaultTtl: '5m',
    diagUploadUrl: '',
    diagIncludeFullIp: false,
    logMaxMb: 8
  }
}

function readJson<T>(file: string, fallback: T): T {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as T
  } catch {
    return fallback
  }
}

function writeJsonAtomic(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2), 'utf8')
  fs.renameSync(tmp, file)
}

export class Store {
  private baseDir: string
  settings: Settings
  devices: DeviceRecord[] = []
  transfers: TransferInfo[] = []
  private resumeTasks: ResumeTask[] = []

  constructor(userDataDir: string) {
    this.baseDir = userDataDir
    const loaded = readJson<Partial<Settings>>(this.file('settings.json'), {})
    const settings = { ...defaultSettings(), ...loaded }
    // TURN 配置必须是字符串；缺失/损坏时回退为空，保持“默认不启用中继”
    settings.turnUrl = typeof settings.turnUrl === 'string' ? settings.turnUrl : ''
    settings.turnUsername = typeof settings.turnUsername === 'string' ? settings.turnUsername : ''
    settings.turnCredential = typeof settings.turnCredential === 'string' ? settings.turnCredential : ''
    if (!['5m', '10m', '20m', 'today'].includes(settings.codeDefaultTtl)) settings.codeDefaultTtl = '5m'
    settings.diagUploadUrl = typeof settings.diagUploadUrl === 'string' ? settings.diagUploadUrl : ''
    settings.diagIncludeFullIp = Boolean(settings.diagIncludeFullIp)
    settings.logMaxMb =
      typeof settings.logMaxMb === 'number' && settings.logMaxMb >= 1 && settings.logMaxMb <= 64
        ? settings.logMaxMb
        : 8
    this.settings = settings
    this.devices = readJson<DeviceRecord[]>(this.file('devices.json'), [])
    this.transfers = readJson<TransferInfo[]>(this.file('transfers.json'), [])
    this.resumeTasks = readJson<ResumeTask[]>(this.file('resume-tasks.json'), [])
    this.pruneTransfers()
  }

  private file(name: string): string {
    return path.join(this.baseDir, name)
  }

  saveSettings(patch: Partial<Settings>): Settings {
    this.settings = { ...this.settings, ...patch }
    writeJsonAtomic(this.file('settings.json'), this.settings)
    return this.settings
  }

  saveDevices(): void {
    writeJsonAtomic(this.file('devices.json'), this.devices)
  }

  upsertDevice(rec: DeviceRecord): void {
    const idx = this.devices.findIndex((d) => d.deviceId === rec.deviceId)
    if (idx >= 0) this.devices[idx] = { ...this.devices[idx], ...rec }
    else this.devices.push(rec)
    this.saveDevices()
  }

  touchDevice(deviceId: string, patch: Partial<DeviceRecord> = {}): void {
    const dev = this.devices.find((d) => d.deviceId === deviceId)
    if (!dev) return
    Object.assign(dev, patch, { lastSeenAt: Date.now() })
    this.saveDevices()
  }

  forgetDevice(deviceId: string): void {
    this.devices = this.devices.filter((d) => d.deviceId !== deviceId)
    this.saveDevices()
  }

  findDevice(deviceId: string): DeviceRecord | undefined {
    return this.devices.find((d) => d.deviceId === deviceId)
  }

  saveTransfers(): void {
    writeJsonAtomic(this.file('transfers.json'), this.transfers)
  }

  upsertTransfer(info: TransferInfo): void {
    const idx = this.transfers.findIndex((t) => t.taskId === info.taskId)
    if (idx >= 0) this.transfers[idx] = info
    else this.transfers.unshift(info)
    if (this.transfers.length > 100) this.transfers.length = 100
    this.saveTransfers()
  }

  private pruneTransfers(): void {
    const cutoff = Date.now() - 30 * 24 * 3600 * 1000
    const kept = this.transfers.filter((t) => t.createdAt >= cutoff)
    if (kept.length !== this.transfers.length) {
      this.transfers = kept
      this.saveTransfers()
    }
    const resumeCutoff = Date.now() - 7 * 24 * 3600 * 1000
    const keptTasks = this.resumeTasks.filter((t) => t.updatedAt >= resumeCutoff)
    if (keptTasks.length !== this.resumeTasks.length) {
      for (const t of this.resumeTasks) {
        if (!keptTasks.includes(t)) {
          for (const f of t.files) {
            try {
              fs.rmSync(f.partPath, { force: true })
            } catch {
              /* ignore */
            }
          }
        }
      }
      this.resumeTasks = keptTasks
      this.saveResume()
    }
  }

  private saveResume(): void {
    writeJsonAtomic(this.file('resume-tasks.json'), this.resumeTasks)
  }

  getResumeTask(taskId: string): ResumeTask | undefined {
    return this.resumeTasks.find((t) => t.taskId === taskId)
  }

  findResumeFile(deviceId: string, name: string, size: number): { partPath: string; receivedChunks: number[] } | undefined {
    for (const t of this.resumeTasks) {
      if (t.deviceId !== deviceId) continue
      const f = t.files.find((x) => x.name === name && x.size === size && fs.existsSync(x.partPath))
      if (f) return { partPath: f.partPath, receivedChunks: f.receivedChunks }
    }
    return undefined
  }

  putResumeTask(task: ResumeTask): void {
    task.updatedAt = Date.now()
    const idx = this.resumeTasks.findIndex((t) => t.taskId === task.taskId)
    if (idx >= 0) this.resumeTasks[idx] = task
    else this.resumeTasks.push(task)
    this.saveResume()
  }

  removeResumeByPartPaths(partPaths: string[]): void {
    const set = new Set(partPaths)
    this.resumeTasks = this.resumeTasks.filter((t) => !t.files.some((f) => set.has(f.partPath)))
    this.saveResume()
  }

  removeResumeTask(taskId: string, deleteParts = false): void {
    const task = this.resumeTasks.find((t) => t.taskId === taskId)
    this.resumeTasks = this.resumeTasks.filter((t) => t.taskId !== taskId)
    if (deleteParts && task) {
      for (const f of task.files) {
        try {
          fs.rmSync(f.partPath, { force: true })
        } catch {
          /* ignore */
        }
      }
    }
    this.saveResume()
  }
}
