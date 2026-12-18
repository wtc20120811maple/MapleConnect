import crypto from 'node:crypto'
import dgram from 'node:dgram'
import { EventEmitter } from 'node:events'
import { CAST_UDP_PORT, parseProbePacket, parseRtpMediaPacket } from './rtpProtocol'
import { RtpReceiverCore, type ReceivedFrame, type ReceiverStats } from './rtpReceiverCore'

export interface CastUdpReceiverOptions {
  port?: number
  minDelayMs?: number
  maxDelayMs?: number
  /** 单次 RTP 会话的随机令牌（8 字节），由信令明文/加密控制通道下发给手机 */
  token?: bigint
}

/**
 * UDP 网络壳：只负责绑定端口、校验来源令牌、驱动 RtpReceiverCore 定时器。
 * 网络协议细节全部在 rtpProtocol.ts / rtpReceiverCore.ts，便于单测。
 */
export class CastUdpReceiver extends EventEmitter {
  /** 绑定成功后为实际端口（构造时传 0 可用于测试临时端口） */
  port: number
  readonly token: bigint
  private socket: dgram.Socket | null = null
  private peer: { address: string; port: number } | null = null
  private tickTimer: NodeJS.Timeout | null = null
  private core: RtpReceiverCore
  private started = false
  private closed = false

  constructor(options: CastUdpReceiverOptions = {}) {
    super()
    this.port = options.port ?? CAST_UDP_PORT
    let token = options.token ?? crypto.randomBytes(8).readBigUInt64BE(0)
    if (token === 0n) token = 1n
    this.token = token
    this.core = new RtpReceiverCore({
      token,
      minDelayMs: options.minDelayMs,
      maxDelayMs: options.maxDelayMs,
      onFrame: (frame) => this.emit('frame', frame),
      sendFeedback: (packet) => this.sendFeedback(packet),
      onRecovery: (reason) => this.emit('recovery', reason)
    })
  }

  get tokenHex(): string {
    return this.token.toString(16).padStart(16, '0')
  }

  async start(): Promise<void> {
    if (this.started) return
    const socket = dgram.createSocket({ type: 'udp4', reuseAddr: false })
    this.socket = socket
    socket.on('message', (msg, rinfo) => this.onMessage(msg, rinfo.address, rinfo.port))
    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error): void => reject(err)
      socket.once('error', onError)
      socket.bind(this.port, () => {
        socket.off('error', onError)
        const address = socket.address()
        if (address && typeof address === 'object') this.port = address.port
        resolve()
      })
    })
    socket.on('error', (err) => this.emit('socket-error', err))
    this.started = true
    this.tickTimer = setInterval(() => {
      if (!this.closed) this.core.tick()
    }, 4)
  }

  private onMessage(msg: Buffer, address: string, port: number): void {
    if (this.closed) return
    // 只把来源令牌正确的数据报当作发送端，避免无关 UDP 流量改变反馈目的地
    const rtp = parseRtpMediaPacket(msg)
    const validRtp = rtp !== null && rtp.token === this.token
    const validProbe = !validRtp && parseProbePacket(msg, this.token) !== null
    if (!validRtp && !validProbe) return
    this.peer = { address, port }
    this.core.handleDatagram(msg)
  }

  private sendFeedback(packet: Buffer): void {
    const socket = this.socket
    const peer = this.peer
    if (!socket || !peer || this.closed) return
    socket.send(packet, peer.port, peer.address, () => {
      /* UDP 发送失败由对端重传/关键帧恢复兜底 */
    })
  }

  requestKeyframe(): void {
    if (!this.closed) this.core.requestKeyframe()
  }

  getStats(): ReceiverStats {
    return this.core.getStats()
  }

  stop(): void {
    if (this.closed) return
    this.closed = true
    if (this.tickTimer) clearInterval(this.tickTimer)
    this.tickTimer = null
    const socket = this.socket
    this.socket = null
    this.peer = null
    if (socket) {
      try {
        socket.close()
      } catch {
        /* ignore */
      }
    }
  }
}

export type { ReceivedFrame, ReceiverStats }
