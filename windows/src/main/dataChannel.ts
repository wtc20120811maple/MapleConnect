import crypto from 'node:crypto'
import type { Socket } from 'node:net'

export const CHUNK_PLAIN = 1024 * 1024 // 1 MiB / 帧
export const CHUNK_GROUP = 4 // 4 MiB 断点粒度

/**
 * 数据通道密封帧：32 位大端长度 + 12B nonce + AES-256-GCM 密文。
 * nonce = 4B 随机前缀 + 8B 递增计数。
 */
export class SealedWriter {
  private counter = 0
  private prefix = crypto.randomBytes(4)

  constructor(
    private socket: Socket,
    private key: Buffer,
    private aad = 'fengli-data'
  ) {}

  private nonce(): Buffer {
    const buf = Buffer.alloc(12)
    this.prefix.copy(buf, 0)
    buf.writeBigUInt64BE(BigInt(this.counter++), 4)
    return buf
  }

  encode(plain: Buffer): Buffer {
    const nonce = this.nonce()
    const cipher = crypto.createCipheriv('aes-256-gcm', this.key, nonce)
    cipher.setAAD(Buffer.from(this.aad, 'utf8'))
    const enc = Buffer.concat([cipher.update(plain), cipher.final(), cipher.getAuthTag()])
    const head = Buffer.alloc(4)
    head.writeUInt32BE(enc.length, 0)
    return Buffer.concat([head, nonce, enc])
  }

  async write(plain: Buffer): Promise<void> {
    const frame = this.encode(plain)
    if (!this.socket.write(frame)) {
      await new Promise<void>((resolve, reject) => {
        const onDrain = (): void => {
          cleanup()
          resolve()
        }
        const onErr = (err: Error): void => {
          cleanup()
          reject(err)
        }
        const cleanup = (): void => {
          this.socket.off('drain', onDrain)
          this.socket.off('error', onErr)
        }
        this.socket.once('drain', onDrain)
        this.socket.once('error', onErr)
      })
    }
  }
}

export interface SealedReaderOptions {
  /** 队列最大缓存帧数上限（默认 32） */
  maxQueueFrames?: number
  /** 队列最大缓存字节数上限（默认 16 MiB） */
  maxQueueBytes?: number
  /** 触发背压暂停 socket 的高水位字节数（默认 maxQueueBytes / 2） */
  highWaterMarkBytes?: number
  /** 恢复 socket 读取的低水位字节数（默认 highWaterMarkBytes / 2） */
  lowWaterMarkBytes?: number
  /** 原始未成帧缓冲区字节上限（默认 16 MiB），防止异常分片导致 OOM */
  maxRawBufferBytes?: number
  /** 队列过载时的丢弃策略：drop-oldest（丢弃最旧帧）或 drop-newest（丢弃最新帧） */
  overloadPolicy?: 'drop-oldest' | 'drop-newest'
  /** 过载丢帧回调 */
  onDrop?: (droppedCount: number) => void
}

const DEFAULT_MAX_QUEUE_FRAMES = 32
const DEFAULT_MAX_QUEUE_BYTES = 16 * 1024 * 1024
const DEFAULT_MAX_RAW_BUFFER_BYTES = 16 * 1024 * 1024

export class SealedReader {
  private buffer: Buffer = Buffer.alloc(0)
  private rawChunks: Buffer[] = []
  private rawBytes = 0
  private droppedFrames = 0
  private readonly maxQueueFrames: number
  private readonly maxQueueBytes: number
  private readonly highWaterMarkFrames: number
  private readonly lowWaterMarkFrames: number
  private readonly highWaterMarkBytes: number
  private readonly lowWaterMarkBytes: number
  private readonly maxRawBufferBytes: number
  private readonly overloadPolicy: 'drop-oldest' | 'drop-newest'
  private readonly onDrop?: (droppedCount: number) => void

  constructor(
    private socket: Socket,
    private key: Buffer,
    private aad = 'fengli-data',
    options: SealedReaderOptions = {}
  ) {
    this.maxQueueFrames = Math.max(1, options.maxQueueFrames ?? DEFAULT_MAX_QUEUE_FRAMES)
    this.maxQueueBytes = Math.max(1024, options.maxQueueBytes ?? DEFAULT_MAX_QUEUE_BYTES)
    this.highWaterMarkBytes = Math.max(
      1024,
      Math.min(this.maxQueueBytes, options.highWaterMarkBytes ?? Math.floor(this.maxQueueBytes / 2))
    )
    this.lowWaterMarkBytes = Math.max(
      0,
      Math.min(this.highWaterMarkBytes, options.lowWaterMarkBytes ?? Math.floor(this.highWaterMarkBytes / 2))
    )
    this.highWaterMarkFrames = Math.max(1, Math.ceil(this.maxQueueFrames / 2))
    this.lowWaterMarkFrames = Math.max(0, Math.floor(this.highWaterMarkFrames / 2))
    this.maxRawBufferBytes = Math.max(8 * 1024 * 1024 + 64, options.maxRawBufferBytes ?? DEFAULT_MAX_RAW_BUFFER_BYTES)
    this.overloadPolicy = options.overloadPolicy ?? 'drop-oldest'
    this.onDrop = options.onDrop
  }

  get droppedCount(): number {
    return this.droppedFrames
  }

  private compactRawBuffer(): void {
    if (this.rawChunks.length === 0) return
    if (this.buffer.length === 0) {
      this.buffer = this.rawChunks.length === 1 ? this.rawChunks[0] : Buffer.concat(this.rawChunks)
    } else {
      this.buffer = Buffer.concat([this.buffer, ...this.rawChunks])
    }
    this.rawChunks = []
  }

  private tryDecode(): Buffer | null {
    if (this.rawBytes < 4) return null
    this.compactRawBuffer()
    if (this.buffer.length < 4) return null
    const len = this.buffer.readUInt32BE(0)
    if (len > 8 * 1024 * 1024 || len < 17) throw new Error('数据帧长度异常')
    const totalLen = 4 + 12 + len
    if (this.buffer.length < totalLen) return null
    const nonce = this.buffer.subarray(4, 16)
    const body = this.buffer.subarray(16, totalLen)
    const remaining = this.buffer.subarray(totalLen)
    // 释放已消费的旧 Buffer slab，防止长期驻留大块内存
    if (remaining.length === 0) {
      this.buffer = Buffer.alloc(0)
    } else if (remaining.buffer.byteLength > remaining.length * 2) {
      this.buffer = Buffer.from(remaining)
    } else {
      this.buffer = remaining
    }
    this.rawBytes = this.buffer.length
    const decipher = crypto.createDecipheriv('aes-256-gcm', this.key, nonce)
    decipher.setAAD(Buffer.from(this.aad, 'utf8'))
    decipher.setAuthTag(body.subarray(body.length - 16))
    return Buffer.concat([decipher.update(body.subarray(0, body.length - 16)), decipher.final()])
  }

  async *frames(): AsyncGenerator<Buffer> {
    const queue: Buffer[] = []
    let queuedBytes = 0
    let paused = false
    let ended = false
    let error: Error | null = null
    let notify: (() => void) | null = null

    const wake = (): void => {
      if (notify) {
        notify()
        notify = null
      }
    }
    const pauseSocket = (): void => {
      if (paused || ended) return
      if (typeof this.socket.pause === 'function') {
        this.socket.pause()
        paused = true
      }
    }
    const maybeResumeSocket = (): void => {
      if (!paused || ended) return
      if (
        queue.length <= this.lowWaterMarkFrames &&
        queuedBytes <= this.lowWaterMarkBytes &&
        this.rawBytes < this.lowWaterMarkBytes
      ) {
        if (typeof this.socket.resume === 'function') {
          this.socket.resume()
        }
        paused = false
      }
    }
    const enqueueFrame = (frame: Buffer): void => {
      const overloaded =
        queue.length >= this.maxQueueFrames || queuedBytes + frame.length > this.maxQueueBytes
      if (overloaded) {
        pauseSocket()
        if (this.overloadPolicy === 'drop-newest') {
          this.droppedFrames += 1
          this.onDrop?.(1)
          return
        }
        let droppedNow = 0
        while (
          queue.length > 0 &&
          (queue.length >= this.maxQueueFrames || queuedBytes + frame.length > this.maxQueueBytes)
        ) {
          const dropped = queue.shift()!
          queuedBytes -= dropped.length
          this.droppedFrames += 1
          droppedNow += 1
        }
        if (frame.length > this.maxQueueBytes || queue.length >= this.maxQueueFrames) {
          this.droppedFrames += 1
          droppedNow += 1
          this.onDrop?.(droppedNow)
          return
        }
        if (droppedNow > 0) this.onDrop?.(droppedNow)
      }
      queue.push(frame)
      queuedBytes += frame.length
    }

    const onData = (chunk: Buffer): void => {
      if (chunk.length === 0 || error) return
      if (this.rawBytes + chunk.length > this.maxRawBufferBytes) {
        pauseSocket()
        this.rawChunks = []
        this.buffer = Buffer.alloc(0)
        this.rawBytes = 0
        error = new Error('数据通道接收缓冲区溢出')
        ended = true
        wake()
        return
      }
      this.rawChunks.push(chunk)
      this.rawBytes += chunk.length
      try {
        let frame: Buffer | null = null
        while ((frame = this.tryDecode()) !== null) {
          enqueueFrame(frame)
        }
      } catch (e) {
        error = e as Error
        ended = true
        wake()
        return
      }
      if (
        queue.length >= this.highWaterMarkFrames ||
        queuedBytes >= this.highWaterMarkBytes ||
        this.rawBytes >= this.highWaterMarkBytes
      ) {
        pauseSocket()
      }
      wake()
    }
    const onEnd = (): void => {
      ended = true
      wake()
    }
    const onError = (err: Error): void => {
      error = err
      ended = true
      wake()
    }
    this.socket.on('data', onData)
    this.socket.on('end', onEnd)
    this.socket.on('close', onEnd)
    this.socket.on('error', onError)
    try {
      while (true) {
        while (queue.length > 0) {
          const frame = queue.shift()!
          queuedBytes -= frame.length
          maybeResumeSocket()
          yield frame
        }
        if (error) throw error
        if (ended && this.rawBytes === 0) return
        if (ended && this.rawBytes > 0) throw new Error('数据通道提前关闭')
        maybeResumeSocket()
        await new Promise<void>((resolve) => {
          notify = resolve
        })
      }
    } finally {
      this.socket.off('data', onData)
      this.socket.off('end', onEnd)
      this.socket.off('close', onEnd)
      this.socket.off('error', onError)
      queue.length = 0
      queuedBytes = 0
      this.rawChunks = []
      this.buffer = Buffer.alloc(0)
      this.rawBytes = 0
      if (paused && !ended && typeof this.socket.resume === 'function') {
        this.socket.resume()
        paused = false
      }
    }
  }
}

/** 单行 JSON 头（明文，携带 taskId/fileIdx，后续数据均密封） */
export async function writeHeaderLine(socket: Socket, obj: unknown): Promise<void> {
  socket.write(JSON.stringify(obj) + '\n')
}

export function readHeaderLine(socket: Socket, timeoutMs = 10_000): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    let buf = ''
    const timer = setTimeout(() => {
      cleanup()
      reject(new Error('等待数据通道握手超时'))
    }, timeoutMs)
    const onData = (chunk: Buffer): void => {
      buf += chunk.toString('utf8')
      const idx = buf.indexOf('\n')
      if (idx >= 0) {
        cleanup()
        try {
          resolve(JSON.parse(buf.slice(0, idx)) as Record<string, unknown>)
        } catch (e) {
          reject(e as Error)
        }
      }
    }
    const onError = (err: Error): void => {
      cleanup()
      reject(err)
    }
    const cleanup = (): void => {
      clearTimeout(timer)
      socket.off('data', onData)
      socket.off('error', onError)
    }
    socket.on('data', onData)
    socket.on('error', onError)
  })
}
