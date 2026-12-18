import { Buffer } from 'node:buffer'

/**
 * 枫连自研投屏 RTP/反馈协议（UDP 47655）。
 * 所有多字节整数均为大端。
 *
 * RTP 媒体包：
 *   [12B RTP 固定头][18B 枫连负载头][0..1200B 分片数据]
 *   负载头：token(8) frameId(4) fragIndex(2) fragCount(2) flags(1) reserved(1)
 *   flags：bit0 KEYFRAME；bit1 CONFIG（保留）；bit2 LAST_FRAG
 *   编码数据为 Annex-B H.264；关键帧自动携带 SPS/PPS。
 *
 * 发送端探针（FLPB）：用于测量 RTT。
 * 接收端反馈（FLFB）：REPORT / NACK / KEYFRAME_REQ / ECHO。
 */

export const CAST_UDP_PORT = 47655
export const CAST_PROTOCOL = 'fengli-rtp'
export const CAST_PROTOCOL_VERSION = 1

export const RTP_VERSION = 2
export const RTP_PAYLOAD_TYPE = 96
export const RTP_FIXED_HEADER_BYTES = 12
export const RTP_MEDIA_HEADER_BYTES = 18
export const RTP_HEADER_BYTES = RTP_FIXED_HEADER_BYTES + RTP_MEDIA_HEADER_BYTES
export const RTP_MAX_FRAGMENT_BYTES = 1200

export const FLAG_KEYFRAME = 0x01
export const FLAG_CONFIG = 0x02
export const FLAG_LAST_FRAG = 0x04

const RTP_MAGIC_FEEDBACK = Buffer.from('FLFB', 'ascii')
const RTP_MAGIC_PROBE = Buffer.from('FLPB', 'ascii')
export const FEEDBACK_VERSION = 1

export const FEEDBACK_REPORT = 1
export const FEEDBACK_NACK = 2
export const FEEDBACK_KEYFRAME = 3
export const FEEDBACK_ECHO = 4

export const FEEDBACK_HEADER_BYTES = 16
export const FEEDBACK_REPORT_BYTES = 56
export const NACK_MAX_SEQUENCES = 64
export const PROBE_BYTES = 28

export interface RtpMediaPacket {
  sequence: number
  timestamp: number
  ssrc: number
  marker: boolean
  payloadType: number
  token: bigint
  frameId: number
  fragIndex: number
  fragCount: number
  flags: number
  keyframe: boolean
  lastFragment: boolean
  payload: Buffer
}

export interface ProbePacket {
  token: bigint
  probeId: number
  senderTimeUs: bigint
}

export interface FeedbackReport {
  type: 'report'
  intervalMs: number
  highestSeq: number
  packetsReceived: number
  packetsLost: number
  nackSent: number
  framesCompleted: number
  framesDropped: number
  recvKbps: number
  jitterUs: number
  bufferDelayMs: number
}

export interface NackFeedback {
  type: 'nack'
  sequences: number[]
}

export interface KeyframeFeedback {
  type: 'keyframe'
}

export interface EchoFeedback {
  type: 'echo'
  probeId: number
  senderTimeUs: bigint
}

export type FeedbackMessage = FeedbackReport | NackFeedback | KeyframeFeedback | EchoFeedback

export function toSeq16(value: number): number {
  return value & 0xffff
}

/** 把 16 位序列号展开到 32 位（处理回绕）。ref 为最近一次扩展序列号。 */
export function unwrapSeq16(seq: number, ref: number): number {
  const base = ref & 0xffff
  let diff = (seq - base) & 0xffff
  if (diff > 0x7fff) diff -= 0x10000
  return ref + diff
}

export function encodeRtpMediaPacket(input: {
  sequence: number
  timestamp: number
  ssrc: number
  token: bigint
  frameId: number
  fragIndex: number
  fragCount: number
  flags: number
  payload: Buffer
}): Buffer {
  if (input.fragIndex < 0 || input.fragIndex >= input.fragCount || input.fragCount <= 0) {
    throw new RangeError('invalid fragment index/count')
  }
  if (input.fragCount > 0xffff || input.frameId < 0 || input.frameId > 0xffffffff) {
    throw new RangeError('frameId/fragCount out of range')
  }
  const out = Buffer.allocUnsafe(RTP_HEADER_BYTES + input.payload.length)
  out[0] = 0x80 // V=2, P=0, X=0, CC=0
  const marker = (input.flags & FLAG_LAST_FRAG) !== 0
  out[1] = (marker ? 0x80 : 0) | RTP_PAYLOAD_TYPE
  out.writeUInt16BE(input.sequence & 0xffff, 2)
  out.writeUInt32BE(input.timestamp >>> 0, 4)
  out.writeUInt32BE(input.ssrc >>> 0, 8)
  out.writeBigUInt64BE(input.token & 0xffffffffffffffffn, 12)
  out.writeUInt32BE(input.frameId >>> 0, 20)
  out.writeUInt16BE(input.fragIndex & 0xffff, 24)
  out.writeUInt16BE(input.fragCount & 0xffff, 26)
  out[28] = input.flags & 0xff
  out[29] = 0
  input.payload.copy(out, RTP_HEADER_BYTES)
  return out
}

export function parseRtpMediaPacket(buf: Buffer): RtpMediaPacket | null {
  if (buf.length < RTP_HEADER_BYTES) return null
  const version = buf[0] >> 6
  if (version !== RTP_VERSION) return null
  if ((buf[0] & 0x20) !== 0 || (buf[0] & 0x0f) !== 0) return null // 不支持 CSRC/扩展
  const payloadType = buf[1] & 0x7f
  if (payloadType !== RTP_PAYLOAD_TYPE) return null
  const fragCount = buf.readUInt16BE(26)
  const fragIndex = buf.readUInt16BE(24)
  if (fragCount === 0 || fragIndex >= fragCount) return null
  const flags = buf[28]
  if ((flags & FLAG_LAST_FRAG) !== 0 && fragIndex !== fragCount - 1) return null
  return {
    sequence: buf.readUInt16BE(2),
    timestamp: buf.readUInt32BE(4),
    ssrc: buf.readUInt32BE(8),
    marker: (buf[1] & 0x80) !== 0,
    payloadType,
    token: buf.readBigUInt64BE(12),
    frameId: buf.readUInt32BE(20),
    fragIndex,
    fragCount,
    flags,
    keyframe: (flags & FLAG_KEYFRAME) !== 0,
    lastFragment: (flags & FLAG_LAST_FRAG) !== 0,
    payload: buf.subarray(RTP_HEADER_BYTES)
  }
}

function feedbackHeader(type: number, token: bigint, totalBytes: number): Buffer {
  const out = Buffer.alloc(totalBytes)
  RTP_MAGIC_FEEDBACK.copy(out, 0)
  out[4] = FEEDBACK_VERSION
  out[5] = type
  out[6] = 0
  out[7] = 0
  out.writeBigUInt64BE(token & 0xffffffffffffffffn, 8)
  return out
}

export function encodeFeedbackReport(token: bigint, report: Omit<FeedbackReport, 'type'>): Buffer {
  const out = feedbackHeader(FEEDBACK_REPORT, token, FEEDBACK_REPORT_BYTES)
  out.writeUInt32BE(report.intervalMs >>> 0, 16)
  out.writeUInt32BE(report.highestSeq >>> 0, 20)
  out.writeUInt32BE(report.packetsReceived >>> 0, 24)
  out.writeUInt32BE(report.packetsLost >>> 0, 28)
  out.writeUInt32BE(report.nackSent >>> 0, 32)
  out.writeUInt32BE(report.framesCompleted >>> 0, 36)
  out.writeUInt32BE(report.framesDropped >>> 0, 40)
  out.writeUInt32BE(report.recvKbps >>> 0, 44)
  out.writeUInt32BE(report.jitterUs >>> 0, 48)
  out.writeUInt32BE(report.bufferDelayMs >>> 0, 52)
  return out
}

export function encodeNack(token: bigint, sequences: number[]): Buffer {
  const count = Math.min(sequences.length, NACK_MAX_SEQUENCES)
  const out = feedbackHeader(FEEDBACK_NACK, token, 20 + count * 2)
  out.writeUInt16BE(count, 16)
  out.writeUInt16BE(0, 18)
  for (let i = 0; i < count; i += 1) out.writeUInt16BE(sequences[i] & 0xffff, 20 + i * 2)
  return out
}

export function encodeKeyframeFeedback(token: bigint): Buffer {
  return feedbackHeader(FEEDBACK_KEYFRAME, token, FEEDBACK_HEADER_BYTES)
}

export function encodeEchoFeedback(token: bigint, probeId: number, senderTimeUs: bigint): Buffer {
  const out = feedbackHeader(FEEDBACK_ECHO, token, PROBE_BYTES)
  out.writeUInt32BE(probeId >>> 0, 16)
  out.writeBigUInt64BE(senderTimeUs & 0xffffffffffffffffn, 20)
  return out
}

export function encodeProbePacket(token: bigint, probeId: number, senderTimeUs: bigint): Buffer {
  const out = Buffer.allocUnsafe(PROBE_BYTES)
  RTP_MAGIC_PROBE.copy(out, 0)
  out[4] = FEEDBACK_VERSION
  out[5] = 1
  out[6] = 0
  out[7] = 0
  out.writeBigUInt64BE(token & 0xffffffffffffffffn, 8)
  out.writeUInt32BE(probeId >>> 0, 16)
  out.writeBigUInt64BE(senderTimeUs & 0xffffffffffffffffn, 20)
  return out
}

export function parseProbePacket(buf: Buffer, expectedToken: bigint): ProbePacket | null {
  if (buf.length < PROBE_BYTES) return null
  if (!buf.subarray(0, 4).equals(RTP_MAGIC_PROBE)) return null
  if (buf[4] !== FEEDBACK_VERSION) return null
  const token = buf.readBigUInt64BE(8)
  if (token !== expectedToken) return null
  return {
    token,
    probeId: buf.readUInt32BE(16),
    senderTimeUs: buf.readBigUInt64BE(20)
  }
}

export function parseFeedback(buf: Buffer, expectedToken: bigint): FeedbackMessage | null {
  if (buf.length < FEEDBACK_HEADER_BYTES) return null
  if (!buf.subarray(0, 4).equals(RTP_MAGIC_FEEDBACK)) return null
  if (buf[4] !== FEEDBACK_VERSION) return null
  if (buf.readBigUInt64BE(8) !== expectedToken) return null
  const type = buf[5]
  switch (type) {
    case FEEDBACK_REPORT: {
      if (buf.length < FEEDBACK_REPORT_BYTES) return null
      return {
        type: 'report',
        intervalMs: buf.readUInt32BE(16),
        highestSeq: buf.readUInt32BE(20),
        packetsReceived: buf.readUInt32BE(24),
        packetsLost: buf.readUInt32BE(28),
        nackSent: buf.readUInt32BE(32),
        framesCompleted: buf.readUInt32BE(36),
        framesDropped: buf.readUInt32BE(40),
        recvKbps: buf.readUInt32BE(44),
        jitterUs: buf.readUInt32BE(48),
        bufferDelayMs: buf.readUInt32BE(52)
      }
    }
    case FEEDBACK_NACK: {
      if (buf.length < 20) return null
      const count = buf.readUInt16BE(16)
      if (count > NACK_MAX_SEQUENCES || buf.length < 20 + count * 2) return null
      const sequences: number[] = []
      for (let i = 0; i < count; i += 1) sequences.push(buf.readUInt16BE(20 + i * 2))
      return { type: 'nack', sequences }
    }
    case FEEDBACK_KEYFRAME:
      return { type: 'keyframe' }
    case FEEDBACK_ECHO: {
      if (buf.length < PROBE_BYTES) return null
      return {
        type: 'echo',
        probeId: buf.readUInt32BE(16),
        senderTimeUs: buf.readBigUInt64BE(20)
      }
    }
    default:
      return null
  }
}

/** 从 Annex-B 字节流中查找 NAL 起始码位置。 */
export function findAnnexBStartCode(buf: Buffer, from = 0): { offset: number; length: number } | null {
  for (let i = from; i + 3 <= buf.length; i += 1) {
    if (buf[i] === 0 && buf[i + 1] === 0) {
      if (buf[i + 2] === 1) return { offset: i, length: 3 }
      if (i + 3 < buf.length && buf[i + 2] === 0 && buf[i + 3] === 1) return { offset: i, length: 4 }
    }
  }
  return null
}
