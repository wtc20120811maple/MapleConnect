import { performance } from 'node:perf_hooks'
import {
  encodeEchoFeedback,
  encodeFeedbackReport,
  encodeKeyframeFeedback,
  encodeNack,
  FEEDBACK_REPORT_BYTES,
  FLAG_KEYFRAME,
  NACK_MAX_SEQUENCES,
  parseProbePacket,
  parseRtpMediaPacket,
  unwrapSeq16
} from './rtpProtocol'

/**
 * 接收端核心（无网络/无 Electron 依赖），便于单测。
 * 负责：RTP 重组、NACK、关键帧恢复、PTO 式动态抖动缓冲、接收端反馈与 RTT 探针应答。
 *
 * 低延迟原则：
 *  - 只有关键帧能启动/重启解码；丢失参考帧后直接丢弃后续帧直到新关键帧。
 *  - 抖动缓冲默认很小；抖动变大或发生丢帧时快速上调，平稳后缓慢回落。
 */

export interface ReceivedFrame {
  frameId: number
  keyframe: boolean
  rtpTimestamp: number
  data: Buffer
  firstAtMs: number
  completedAtMs: number
}

export interface ReceiverStats {
  delayMs: number
  lossPermille: number
  jitterMs: number
  nackSent: number
  recvKbps: number
  framesCompleted: number
  framesDropped: number
  /** 累计接收到的 RTP 分片数（质量面板 UDP 分片指标） */
  fragsReceived: number
  keyframeRequests: number
  highestSeq: number
  lastReportAtMs: number
}

export interface RtpReceiverCoreOptions {
  token: bigint
  /** 完成重组的整帧（Annex-B H.264）交给 jitter buffer 后的回调 */
  onFrame: (frame: ReceivedFrame) => void
  /** 编码后的反馈 UDP 包，应发往回传最近 RTP/探针的发送端地址 */
  sendFeedback: (packet: Buffer) => void
  minDelayMs?: number
  maxDelayMs?: number
  reportIntervalMs?: number
  nackRetries?: number
  now?: () => number
  /** 用于测试或监控：进入关键帧恢复时回调原因 */
  onRecovery?: (reason: string, atMs: number) => void
}

interface FrameAssembly {
  frameId: number
  keyframe: boolean
  rtpTimestamp: number
  fragCount: number
  fragments: (Buffer | undefined)[]
  received: number
  /** 分片 0 的扩展 RTP 序列号 */
  baseSeq: number
  firstAtMs: number
  nackRounds: number
  lastNackAtMs: number
}

const MAX_SEEN = 8192
const MAX_ASSEMBLIES = 96
const MAX_COMPLETED = 90
const KEYFRAME_REQUEST_MIN_INTERVAL_MS = 250
const KEYFRAME_REQUEST_IDLE_RETRY_MS = 700
const GAP_GRACE_MS = 32

export class RtpReceiverCore {
  private readonly token: bigint
  private readonly onFrame: (frame: ReceivedFrame) => void
  private readonly sendFeedback: (packet: Buffer) => void
  private readonly minDelayMs: number
  private readonly maxDelayMs: number
  private readonly reportIntervalMs: number
  private readonly nackRetries: number
  private readonly now: () => number
  private readonly onRecovery?: (reason: string, atMs: number) => void

  private readonly assemblies = new Map<number, FrameAssembly>()
  private readonly completed = new Map<number, ReceivedFrame>()
  private readonly seen = new Map<number, true>()

  private waitingForKeyframe = true
  private nextFrameId: number | null = null
  private currentDelayMs: number
  private lastDelayAdjustAtMs = 0
  private lastStressAtMs = -Infinity
  private lastKeyframeRequestAtMs = -Infinity
  private trafficSeen = false
  private lastGapSeenAtMs = -Infinity
  private lastDropReason = ''

  private highestExtSeq: number | null = null
  private lastReportHighestExt = 0
  private lastReportAtMs = 0
  private uniqueInInterval = 0
  private bytesInInterval = 0
  private framesCompletedInInterval = 0
  private framesDroppedInInterval = 0
  private nackInInterval = 0
  private totalNackSent = 0
  private totalFramesCompleted = 0
  private totalFragsReceived = 0
  private totalFramesDropped = 0
  private totalKeyframeRequests = 0
  private lastLossPermille = 0
  private lastJitterUs = 0
  private lastRecvKbps = 0

  private lastArrivalNs: number | null = null
  private lastRtpTimestamp = 0

  constructor(options: RtpReceiverCoreOptions) {
    this.token = options.token
    this.onFrame = options.onFrame
    this.sendFeedback = options.sendFeedback
    this.minDelayMs = options.minDelayMs ?? 12
    this.maxDelayMs = options.maxDelayMs ?? 160
    this.reportIntervalMs = options.reportIntervalMs ?? 250
    this.nackRetries = options.nackRetries ?? 3
    this.now = options.now ?? (() => performance.now())
    this.onRecovery = options.onRecovery
    this.currentDelayMs = this.minDelayMs
  }

  get delayMs(): number {
    return this.currentDelayMs
  }

  /** 处理来自接收 socket 的一个 UDP 数据报，返回是否被本协议消费。 */
  handleDatagram(data: Buffer, atMs: number = this.now()): boolean {
    const probe = parseProbePacket(data, this.token)
    if (probe) {
      this.sendFeedback(encodeEchoFeedback(this.token, probe.probeId, probe.senderTimeUs))
      return true
    }
    const pkt = parseRtpMediaPacket(data)
    if (!pkt || pkt.token !== this.token) return false
    this.trafficSeen = true
    if (this.highestExtSeq === null) {
      this.highestExtSeq = pkt.sequence
      this.lastReportHighestExt = pkt.sequence - 1
      this.lastReportAtMs = atMs
      this.lastDelayAdjustAtMs = atMs
      this.lastArrivalNs = null
    }
    const ext = unwrapSeq16(pkt.sequence, this.highestExtSeq)
    if (ext > this.highestExtSeq) this.highestExtSeq = ext

    const isNew = !this.seen.has(ext)
    if (isNew) {
      this.seen.set(ext, true)
      this.uniqueInInterval += 1
      this.updateJitter(pkt.timestamp)
      this.pruneSeen()
    }
    this.bytesInInterval += data.length
    this.handleFragment(pkt, ext, atMs)
    return true
  }

  /** 推进定时任务：发出到期帧、NACK、反馈报告，并调整抖动缓冲。 */
  tick(atMs: number = this.now()): void {
    this.adjustDelay(atMs)
    this.emitReadyFrames(atMs)
    this.pruneStaleAssemblies(atMs)
    this.handleGap(atMs)
    this.sendNacks(atMs)
    this.maybeReport(atMs)
    if (this.waitingForKeyframe && this.trafficSeen) {
      if (atMs - this.lastKeyframeRequestAtMs >= KEYFRAME_REQUEST_IDLE_RETRY_MS) {
        this.sendKeyframeRequest(atMs)
      }
    }
  }

  /** 渲染端解码失败时调用：重置解码链并请求发送端立即出 IDR。 */
  requestKeyframe(atMs: number = this.now()): void {
    if (!this.waitingForKeyframe) {
      this.waitingForKeyframe = true
      this.nextFrameId = null
    }
    this.dropEverything('decoder_request')
    this.sendKeyframeRequest(atMs, true)
  }

  getStats(): ReceiverStats {
    return {
      delayMs: Math.round(this.currentDelayMs),
      lossPermille: this.lastLossPermille,
      jitterMs: this.lastJitterUs / 1000,
      nackSent: this.totalNackSent,
      recvKbps: this.lastRecvKbps,
      framesCompleted: this.totalFramesCompleted,
      framesDropped: this.totalFramesDropped,
      fragsReceived: this.totalFragsReceived,
      keyframeRequests: this.totalKeyframeRequests,
      highestSeq: this.highestExtSeq ?? 0,
      lastReportAtMs: this.lastReportAtMs
    }
  }

  get dropReason(): string {
    return this.lastDropReason
  }

  private updateJitter(rtpTimestamp: number): void {
    const arrivalNs = this.now() * 1_000_000
    if (this.lastArrivalNs === null) {
      this.lastArrivalNs = arrivalNs
      this.lastRtpTimestamp = rtpTimestamp
      return
    }
    // 同一帧内多个分片时间戳相同；直接比较到达间隔即可得到突发/排队抖动
    const deltaTicks = (rtpTimestamp - this.lastRtpTimestamp) | 0
    const expectedNs = this.lastArrivalNs + (deltaTicks * 1_000_000) / 90_000
    const deviationUs = Math.abs(arrivalNs - expectedNs) / 1000
    // 忽略不合理的超大间隔（发送暂停、RTP 时间戳重置等）
    if (deviationUs < 2_000_000) {
      this.lastJitterUs += (deviationUs - this.lastJitterUs) / 16
    }
    this.lastArrivalNs = arrivalNs
    this.lastRtpTimestamp = rtpTimestamp
  }

  private pruneSeen(): void {
    if (this.highestExtSeq === null || this.seen.size <= MAX_SEEN) return
    const cutoff = this.highestExtSeq - MAX_SEEN
    for (const key of this.seen.keys()) {
      if (key < cutoff) this.seen.delete(key)
      else break
    }
  }

  private handleFragment(
    pkt: NonNullable<ReturnType<typeof parseRtpMediaPacket>>,
    extSeq: number,
    atMs: number
  ): void {
    let asm = this.assemblies.get(pkt.frameId)
    if (!asm) {
      // 序列号空间独立：同一帧的所有分片连续，可由任意一个分片反推分片 0 的序列号
      asm = {
        frameId: pkt.frameId,
        keyframe: pkt.keyframe,
        rtpTimestamp: pkt.timestamp,
        fragCount: pkt.fragCount,
        fragments: new Array<Buffer | undefined>(pkt.fragCount),
        received: 0,
        baseSeq: extSeq - pkt.fragIndex,
        firstAtMs: atMs,
        nackRounds: 0,
        lastNackAtMs: atMs
      }
      this.assemblies.set(pkt.frameId, asm)
      if (this.assemblies.size > MAX_ASSEMBLIES) {
        const oldest = this.assemblies.keys().next().value as number | undefined
        if (oldest !== undefined && oldest !== pkt.frameId) this.assemblies.delete(oldest)
      }
    }
    if (asm.fragCount !== pkt.fragCount || asm.fragments[pkt.fragIndex] !== undefined) return
    asm.fragments[pkt.fragIndex] = Buffer.from(pkt.payload)
    asm.received += 1
    this.totalFragsReceived += 1
    if (pkt.keyframe) asm.keyframe = true
    if (asm.received === asm.fragCount) this.completeAssembly(asm, atMs)
  }

  private completeAssembly(asm: FrameAssembly, atMs: number): void {
    this.assemblies.delete(asm.frameId)
    const parts: Buffer[] = []
    for (let i = 0; i < asm.fragCount; i += 1) {
      const part = asm.fragments[i]
      if (!part) return
      parts.push(part)
    }
    const frame: ReceivedFrame = {
      frameId: asm.frameId,
      keyframe: asm.keyframe,
      rtpTimestamp: asm.rtpTimestamp,
      data: Buffer.concat(parts),
      firstAtMs: asm.firstAtMs,
      completedAtMs: atMs
    }

    if (this.waitingForKeyframe) {
      if (!frame.keyframe) {
        this.totalFramesDropped += 1
        this.framesDroppedInInterval += 1
        return
      }
      this.waitingForKeyframe = false
      this.nextFrameId = frame.frameId
      this.completed.set(frame.frameId, frame)
      this.trimCompleted()
      return
    }

    const expected = this.nextFrameId
    if (expected === null) {
      this.nextFrameId = frame.frameId
      this.completed.set(frame.frameId, frame)
      return
    }
    if (frame.frameId < expected) return
    if (frame.frameId > expected) {
      if (frame.keyframe) {
        // 新关键帧可直接作为新的起点，丢弃它之前的残缺帧/排队帧
        this.dropOlderThan(frame.frameId)
        this.nextFrameId = frame.frameId
        this.completed.set(frame.frameId, frame)
        this.lastGapSeenAtMs = atMs
      } else {
        this.completed.set(frame.frameId, frame)
        // 发现帧号缺口时先请求关键帧，缺口宽限期后仍无法补齐则正式恢复
        this.markGap(atMs)
      }
    } else {
      this.completed.set(frame.frameId, frame)
    }
    this.trimCompleted()
  }

  private trimCompleted(): void {
    while (this.completed.size > MAX_COMPLETED) {
      const oldest = this.completed.keys().next().value as number | undefined
      if (oldest === undefined) break
      this.completed.delete(oldest)
      this.totalFramesDropped += 1
      this.framesDroppedInInterval += 1
    }
  }

  private markGap(atMs: number): void {
    if (atMs - this.lastGapSeenAtMs > 200) {
      this.lastGapSeenAtMs = atMs
    }
    // 提前请求关键帧，缩短“丢帧 → 新关键帧到达”的等待
    this.sendKeyframeRequest(atMs)
  }

  private emitReadyFrames(atMs: number): void {
    let emitted = 0
    while (!this.waitingForKeyframe && this.nextFrameId !== null) {
      const frame = this.completed.get(this.nextFrameId)
      if (!frame) break
      const dueAt = Math.max(frame.completedAtMs, frame.firstAtMs + this.currentDelayMs)
      if (atMs < dueAt) break
      this.completed.delete(this.nextFrameId)
      this.nextFrameId = (this.nextFrameId + 1) >>> 0
      this.totalFramesCompleted += 1
      this.framesCompletedInInterval += 1
      try {
        this.onFrame(frame)
      } catch {
        // 渲染/webContents 转发失败不应阻塞接收线程
      }
      emitted += 1
      if (emitted >= 8) break
    }
  }

  /** 清理超时且不可能再成为下一帧的残缺组装，防止等待关键帧期间内存与统计滞留。 */
  private pruneStaleAssemblies(atMs: number): void {
    if (this.assemblies.size === 0) return
    const assemblyTimeoutMs = Math.max(60, Math.min(200, this.currentDelayMs + 45))
    for (const [id, asm] of [...this.assemblies.entries()]) {
      if (atMs - asm.firstAtMs <= assemblyTimeoutMs) continue
      // 正常播放中下一帧的残缺组装交给 handleGap 进入恢复流程（会一起清理）
      if (!this.waitingForKeyframe && this.nextFrameId !== null && id === this.nextFrameId) continue
      this.assemblies.delete(id)
      this.totalFramesDropped += 1
      this.framesDroppedInInterval += 1
    }
  }

  private handleGap(atMs: number): void {
    if (this.waitingForKeyframe || this.nextFrameId === null) return
    if (this.completed.has(this.nextFrameId)) return
    const pending = this.assemblies.get(this.nextFrameId)
    const assemblyTimeoutMs = Math.max(60, Math.min(200, this.currentDelayMs + 45))
    if (pending) {
      if (atMs - pending.firstAtMs > assemblyTimeoutMs) {
        this.enterRecovery('incomplete', atMs)
      }
      return
    }
    // 下一帧还未出现，但更高帧号的分片/整帧已经到达 → 中间整帧丢失或严重乱序
    let earliestHigher = Infinity
    for (const frame of this.completed.values()) {
      if (frame.frameId > this.nextFrameId) earliestHigher = Math.min(earliestHigher, frame.firstAtMs)
    }
    for (const asm of this.assemblies.values()) {
      if (asm.frameId > this.nextFrameId) earliestHigher = Math.min(earliestHigher, asm.firstAtMs)
    }
    if (earliestHigher !== Infinity && atMs - earliestHigher > GAP_GRACE_MS) {
      this.enterRecovery('gap', atMs)
    }
  }

  private sendNacks(atMs: number): void {
    const missingSeqs: number[] = []
    for (const asm of this.assemblies.values()) {
      if (asm.received >= asm.fragCount) continue
      if (asm.nackRounds >= this.nackRetries) continue
      const reference = asm.nackRounds === 0 ? asm.firstAtMs : asm.lastNackAtMs
      const waitMs = asm.nackRounds === 0 ? 3 : 8
      if (atMs - reference < waitMs) continue
      let added = 0
      for (let i = 0; i < asm.fragCount; i += 1) {
        if (asm.fragments[i] !== undefined) continue
        // 只对尚未超过反馈窗口（32 位序号差）的分片发 NACK
        missingSeqs.push((asm.baseSeq + i) & 0xffff)
        added += 1
      }
      if (added > 0) {
        asm.nackRounds += 1
        asm.lastNackAtMs = atMs
      }
    }
    if (missingSeqs.length === 0) return
    for (let i = 0; i < missingSeqs.length; i += NACK_MAX_SEQUENCES) {
      const chunk = missingSeqs.slice(i, i + NACK_MAX_SEQUENCES)
      this.sendFeedback(encodeNack(this.token, chunk))
      this.totalNackSent += chunk.length
      this.nackInInterval += chunk.length
    }
  }

  private maybeReport(atMs: number): void {
    if (this.highestExtSeq === null) return
    if (atMs - this.lastReportAtMs < this.reportIntervalMs) return
    const intervalMs = Math.max(1, Math.round(atMs - this.lastReportAtMs))
    const expected = Math.max(0, this.highestExtSeq - this.lastReportHighestExt)
    const lost = Math.max(0, expected - this.uniqueInInterval)
    const received = this.uniqueInInterval
    const lostPermille = expected > 0 ? Math.round((lost * 1000) / expected) : 0
    const recvKbps = Math.round((this.bytesInInterval * 8) / intervalMs)
    this.lastLossPermille = lostPermille
    this.lastRecvKbps = recvKbps
    this.sendFeedback(
      encodeFeedbackReport(this.token, {
        intervalMs,
        highestSeq: this.highestExtSeq >>> 0,
        packetsReceived: received,
        packetsLost: lost,
        nackSent: this.nackInInterval,
        framesCompleted: this.framesCompletedInInterval,
        framesDropped: this.framesDroppedInInterval,
        recvKbps,
        jitterUs: Math.min(0xffffffff, Math.round(this.lastJitterUs)),
        bufferDelayMs: Math.round(this.currentDelayMs)
      })
    )
    this.lastReportHighestExt = this.highestExtSeq
    this.lastReportAtMs = atMs
    this.uniqueInInterval = 0
    this.bytesInInterval = 0
    this.framesCompletedInInterval = 0
    this.framesDroppedInInterval = 0
    this.nackInInterval = 0
  }

  private adjustDelay(atMs: number): void {
    if (atMs - this.lastDelayAdjustAtMs < 250) return
    this.lastDelayAdjustAtMs = atMs
    const jitterMs = this.lastJitterUs / 1000
    const desired = Math.min(this.maxDelayMs, Math.max(this.minDelayMs, 8 + jitterMs * 1.5))
    if (atMs - this.lastStressAtMs < 1500) return
    if (desired > this.currentDelayMs + 2) {
      this.currentDelayMs = Math.min(this.maxDelayMs, this.currentDelayMs + Math.max(1, (desired - this.currentDelayMs) * 0.5))
    } else if (desired < this.currentDelayMs - 0.5) {
      // 平稳后缓慢回落，避免缓冲在“高/低”之间抖动
      this.currentDelayMs = Math.max(this.minDelayMs, this.currentDelayMs - 1)
    }
  }

  private enterRecovery(reason: string, atMs: number): void {
    this.lastDropReason = reason
    this.waitingForKeyframe = true
    this.nextFrameId = null
    this.dropEverything(reason)
    this.currentDelayMs = Math.min(this.maxDelayMs, this.currentDelayMs + 8)
    this.lastStressAtMs = atMs
    this.lastDelayAdjustAtMs = atMs
    this.onRecovery?.(reason, atMs)
    this.sendKeyframeRequest(atMs, true)
  }

  private dropEverything(reason: string): void {
    const droppedCompleted = this.completed.size
    let droppedAssemblies = 0
    for (const asm of this.assemblies.values()) {
      if (asm.received > 0) droppedAssemblies += 1
    }
    this.completed.clear()
    this.assemblies.clear()
    const dropped = droppedCompleted + droppedAssemblies
    if (dropped > 0) {
      this.totalFramesDropped += dropped
      this.framesDroppedInInterval += dropped
    }
    if (reason !== 'decoder_request') this.lastGapSeenAtMs = -Infinity
  }

  private dropOlderThan(frameId: number): void {
    let dropped = 0
    for (const id of [...this.completed.keys()]) {
      if (id < frameId) {
        this.completed.delete(id)
        dropped += 1
      }
    }
    for (const id of [...this.assemblies.keys()]) {
      if (id < frameId) {
        this.assemblies.delete(id)
        dropped += 1
      }
    }
    if (dropped > 0) {
      this.totalFramesDropped += dropped
      this.framesDroppedInInterval += dropped
    }
  }

  private sendKeyframeRequest(atMs: number, force = false): void {
    if (!this.trafficSeen) return
    if (!force && atMs - this.lastKeyframeRequestAtMs < KEYFRAME_REQUEST_MIN_INTERVAL_MS) return
    if (force && atMs - this.lastKeyframeRequestAtMs < 80) return
    this.lastKeyframeRequestAtMs = atMs
    this.totalKeyframeRequests += 1
    this.sendFeedback(encodeKeyframeFeedback(this.token))
  }
}
