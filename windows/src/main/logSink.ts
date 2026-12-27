import fs from 'node:fs'
import path from 'node:path'
import { scrubText } from './redact'

export type LogStream = 'app' | 'cast-stats' | 'cast-sdp'

interface StreamConfig {
  file: string
  maxBytes: number
  maxFiles: number
}

const CONFIG: Record<LogStream, StreamConfig> = {
  app: { file: 'app.log', maxBytes: 8 * 1024 * 1024, maxFiles: 5 },
  'cast-stats': { file: 'cast-stats.log', maxBytes: 8 * 1024 * 1024, maxFiles: 5 },
  'cast-sdp': { file: 'cast-sdp.log', maxBytes: 4 * 1024 * 1024, maxFiles: 2 }
}

/** 设置页可调：单个日志文件上限（MB），1–64 */
export const LOG_MAX_MB_RANGE = { min: 1, max: 64 } as const

/**
 * 带轮转的日志写入器。
 * - 写入前按 key/正则脱敏（完整连接码、token、私钥、公钥原文、用户目录）；
 * - 单文件超限时 `.1`…`.n` 顺延并删除最旧；
 * - 不改变既有 emitLog / logPerf 调用点签名，只在落盘处替换。
 */
export class LogSink {
  readonly dir: string
  private readonly sizes = new Map<string, number>()

  constructor(userDataDir: string, maxMb = 8) {
    this.dir = path.join(userDataDir, 'logs')
    this.setMaxMb(maxMb)
    try {
      fs.mkdirSync(this.dir, { recursive: true })
    } catch {
      /* ignore */
    }
  }

  private cfg(stream: LogStream): StreamConfig {
    return CONFIG[stream]
  }

  /** 应用设置页的日志大小上限（只影响 app / cast-stats；SDP 固定 4MB 上限） */
  setMaxMb(mb: number): void {
    const bytes = Math.min(LOG_MAX_MB_RANGE.max, Math.max(LOG_MAX_MB_RANGE.min, Math.round(mb))) * 1024 * 1024
    CONFIG.app.maxBytes = bytes
    CONFIG['cast-stats'].maxBytes = bytes
  }

  private fileOf(stream: LogStream): string {
    return path.join(this.dir, this.cfg(stream).file)
  }

  private sizeOf(stream: LogStream): number {
    const cached = this.sizes.get(stream)
    if (cached !== undefined) return cached
    try {
      const size = fs.statSync(this.fileOf(stream)).size
      this.sizes.set(stream, size)
      return size
    } catch {
      this.sizes.set(stream, 0)
      return 0
    }
  }

  /** 供设置页展示 */
  sizeBytes(): number {
    let total = 0
    for (const stream of Object.keys(CONFIG) as LogStream[]) {
      total += this.sizeOf(stream)
      const cfg = this.cfg(stream)
      for (let i = 1; i <= cfg.maxFiles; i++) {
        try {
          total += fs.statSync(`${this.fileOf(stream)}.${i}`).size
        } catch {
          /* ignore */
        }
      }
    }
    return total
  }

  write(stream: LogStream, line: string, opts: { maskIps?: boolean } = {}): void {
    const cfg = this.cfg(stream)
    const body = scrubText(line.replace(/\r?\n$/, ''), opts)
    const buf = Buffer.from(`${body}\n`, 'utf8')
    try {
      fs.mkdirSync(this.dir, { recursive: true })
      if (this.sizeOf(stream) + buf.length > cfg.maxBytes) this.rotate(stream)
      fs.appendFileSync(this.fileOf(stream), buf)
      this.sizes.set(stream, this.sizeOf(stream) + buf.length)
    } catch {
      /* 日志失败不影响主流程 */
    }
  }

  private rotate(stream: LogStream): void {
    const cfg = this.cfg(stream)
    const base = this.fileOf(stream)
    try {
      fs.rmSync(`${base}.${cfg.maxFiles}`, { force: true })
      for (let i = cfg.maxFiles - 1; i >= 1; i--) {
        try {
          fs.renameSync(`${base}.${i}`, `${base}.${i + 1}`)
        } catch {
          /* 该序号文件不存在 */
        }
      }
      fs.renameSync(base, `${base}.1`)
    } catch {
      /* base 不存在时忽略 */
    }
    this.sizes.set(stream, 0)
  }

  /** 诊断包用：当前文件 + 轮转历史，按总上限截断（取尾部） */
  collect(stream: LogStream, maxBytes = 4 * 1024 * 1024): { name: string; data: Buffer }[] {
    const cfg = this.cfg(stream)
    const result: { name: string; data: Buffer }[] = []
    let budget = maxBytes
    const files: string[] = [this.fileOf(stream)]
    for (let i = 1; i <= cfg.maxFiles; i++) files.push(`${this.fileOf(stream)}.${i}`)
    for (const file of files) {
      if (budget <= 0) break
      try {
        const size = fs.statSync(file).size
        const start = Math.max(0, size - budget)
        const fd = fs.openSync(file, 'r')
        const length = size - start
        const buf = Buffer.alloc(length)
        fs.readSync(fd, buf, 0, length, start)
        fs.closeSync(fd)
        budget -= buf.length
        result.push({ name: path.basename(file), data: buf })
      } catch {
        /* 文件不存在 */
      }
    }
    return result
  }

  clear(): void {
    for (const stream of Object.keys(CONFIG) as LogStream[]) {
      const cfg = this.cfg(stream)
      fs.rmSync(this.fileOf(stream), { force: true })
      for (let i = 1; i <= cfg.maxFiles; i++) fs.rmSync(`${this.fileOf(stream)}.${i}`, { force: true })
      this.sizes.set(stream, 0)
    }
  }

  describe(): { stream: LogStream; file: string; size: number; maxBytes: number }[] {
    return (Object.keys(CONFIG) as LogStream[]).map((stream) => ({
      stream,
      file: this.fileOf(stream),
      size: this.sizeOf(stream),
      maxBytes: this.cfg(stream).maxBytes
    }))
  }
}
