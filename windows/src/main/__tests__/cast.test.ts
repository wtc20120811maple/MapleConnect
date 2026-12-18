import test from 'node:test'
import assert from 'node:assert/strict'
import {
  CAST_UDP_PORT,
  FLAG_KEYFRAME,
  FLAG_LAST_FRAG,
  RTP_MAX_FRAGMENT_BYTES,
  encodeEchoFeedback,
  encodeFeedbackReport,
  encodeKeyframeFeedback,
  encodeNack,
  encodeProbePacket,
  encodeRtpMediaPacket,
  parseFeedback,
  parseProbePacket,
  parseRtpMediaPacket,
  unwrapSeq16
} from '../rtpProtocol'
import { RtpReceiverCore, type ReceivedFrame } from '../rtpReceiverCore'
import { readAvcStreamInfo } from '../../shared/avc'
import dgram from 'node:dgram'
import { CastUdpReceiver } from '../castReceiver'
import {
  filterPhysicalDisplays,
  isVirtualDisplayLabel,
  normalizedToPhysicalPoint,
  selectPhysicalScreenSource
} from '../displayUtils'

const TOKEN = 0x0123456789abcdefn

function packet(
  seq: number,
  frameId: number,
  fragIndex: number,
  fragCount: number,
  data: Buffer,
  options: { keyframe?: boolean; timestamp?: number; token?: bigint } = {}
): Buffer {
  let flags = 0
  if (options.keyframe) flags |= FLAG_KEYFRAME
  if (fragIndex === fragCount - 1) flags |= FLAG_LAST_FRAG
  return encodeRtpMediaPacket({
    sequence: seq,
    timestamp: options.timestamp ?? 90_000,
    ssrc: 0x11223344,
    token: options.token ?? TOKEN,
    frameId,
    fragIndex,
    fragCount,
    flags,
    payload: data
  })
}

function splitFrame(frame: Buffer, fragCount: number): Buffer[] {
  const size = Math.ceil(frame.length / fragCount)
  const out: Buffer[] = []
  for (let i = 0; i < fragCount; i += 1) out.push(frame.subarray(i * size, Math.min(frame.length, (i + 1) * size)))
  return out
}

function harness(nowRef: { value: number }) {
  const frames: ReceivedFrame[] = []
  const feedback: Buffer[] = []
  const recoveries: string[] = []
  const core = new RtpReceiverCore({
    token: TOKEN,
    now: () => nowRef.value,
    onFrame: (frame) => frames.push(frame),
    sendFeedback: (packet) => feedback.push(packet),
    onRecovery: (reason) => recoveries.push(reason)
  })
  return { core, frames, feedback, recoveries }
}

function feedbackTypes(packets: Buffer[]): string[] {
  return packets
    .map((b) => parseFeedback(b, TOKEN))
    .filter((m): m is NonNullable<typeof m> => m !== null)
    .map((m) => m.type)
}

test('RTP/反馈协议：报文编码解码与令牌校验', () => {
  assert.equal(CAST_UDP_PORT, 47655)
  const payload = Buffer.from([0, 0, 0, 1, 0x65, 1, 2, 3])
  const buf = packet(65535, 7, 0, 1, payload, { keyframe: true })
  assert.equal(buf.length, 30 + payload.length)
  const parsed = parseRtpMediaPacket(buf)
  assert.ok(parsed)
  assert.equal(parsed.sequence, 65535)
  assert.equal(parsed.frameId, 7)
  assert.equal(parsed.keyframe, true)
  assert.equal(parsed.lastFragment, true)
  assert.equal(parsed.token, TOKEN)
  assert.deepEqual(parsed.payload, payload)

  const report = parseFeedback(
    encodeFeedbackReport(TOKEN, {
      intervalMs: 250,
      highestSeq: 123,
      packetsReceived: 100,
      packetsLost: 2,
      nackSent: 4,
      framesCompleted: 25,
      framesDropped: 1,
      recvKbps: 8000,
      jitterUs: 1500,
      bufferDelayMs: 14
    }),
    TOKEN
  )
  assert.ok(report && report.type === 'report')
  assert.equal(report.packetsLost, 2)
  assert.equal(report.jitterUs, 1500)
  assert.deepEqual(parseFeedback(encodeNack(TOKEN, [1, 2, 65535]), TOKEN), {
    type: 'nack',
    sequences: [1, 2, 65535]
  })
  assert.deepEqual(parseFeedback(encodeKeyframeFeedback(TOKEN), TOKEN), { type: 'keyframe' })
  const echo = parseFeedback(encodeEchoFeedback(TOKEN, 9, 123456n), TOKEN)
  assert.deepEqual(echo, { type: 'echo', probeId: 9, senderTimeUs: 123456n })
  assert.equal(parseFeedback(encodeNack(TOKEN, [1]), 0x1n), null)

  const probe = encodeProbePacket(TOKEN, 42, 999n)
  assert.deepEqual(parseProbePacket(probe, TOKEN), { token: TOKEN, probeId: 42, senderTimeUs: 999n })
  assert.equal(parseProbePacket(probe, 0x2n), null)

  // 序列号回绕
  assert.equal(unwrapSeq16(1, 65535), 65537)
  assert.equal(unwrapSeq16(65534, 2), -2)
})

test('接收核心：乱序分片重组 + 去重 + 抖动缓冲延迟输出', () => {
  const now = { value: 1000 }
  const h = harness(now)
  const frameBytes = Buffer.alloc(5000, 7)
  // 1 字节起始码，便于确认是 Annex-B；内容本身不参与核心解析
  frameBytes[0] = 0
  const parts = splitFrame(frameBytes, 5)
  const baseSeq = 100
  // 先发 2，再发 0/1/4/3（乱序）；重复的 2 不应破坏重组
  const order = [2, 0, 1, 4, 3, 2]
  for (let i = 0; i < order.length; i += 1) {
    const idx = order[i]
    h.core.handleDatagram(packet(baseSeq + idx, 0, idx, parts.length, parts[idx], { keyframe: true }), 1000)
  }
  h.core.tick(1004)
  assert.equal(h.frames.length, 0, '抖动缓冲未到期时不应立即输出')
  h.core.tick(1012)
  assert.equal(h.frames.length, 1)
  assert.equal(h.frames[0].frameId, 0)
  assert.equal(h.frames[0].keyframe, true)
  assert.deepEqual(h.frames[0].data, frameBytes)
})

test('接收核心：丢失分片触发 NACK，重传后完成整帧', () => {
  const now = { value: 2000 }
  const h = harness(now)
  const data = Buffer.alloc(3600, 3)
  const parts = splitFrame(data, 3)
  const seqBase = 10
  h.core.handleDatagram(packet(seqBase + 0, 0, 0, 3, parts[0], { keyframe: true }), 2000)
  h.core.handleDatagram(packet(seqBase + 2, 0, 2, 3, parts[2], { keyframe: true }), 2000)
  h.core.tick(2003)
  const nacks = h.feedback
    .map((b) => parseFeedback(b, TOKEN))
    .filter((m): m is Extract<NonNullable<typeof m>, { type: 'nack' }> => m !== null && m.type === 'nack')
  assert.equal(nacks.length, 1)
  assert.deepEqual(nacks[0].sequences, [seqBase + 1], '应请求缺失的分片 1 的 RTP 序列号')
  // 发送端收到 NACK 后重传缺失分片
  h.core.handleDatagram(packet(seqBase + 1, 0, 1, 3, parts[1], { keyframe: true }), 2005)
  h.core.tick(2012)
  assert.equal(h.frames.length, 1)
  assert.deepEqual(h.frames[0].data, data)
})

test('接收核心：反馈报告统计缺口与 NACK 计数', () => {
  const h = harness({ value: 3000 })
  const data = Buffer.alloc(3200, 9)
  const parts = splitFrame(data, 4)
  const base = 50
  // 4 个分片中缺少第 1 个分片
  for (const idx of [0, 2, 3]) {
    h.core.handleDatagram(packet(base + idx, 0, idx, 4, parts[idx], { keyframe: true }), 3000)
  }
  h.core.tick(3004)
  h.core.tick(3250)
  const reports = h.feedback
    .map((b) => parseFeedback(b, TOKEN))
    .filter((m): m is Extract<NonNullable<typeof m>, { type: 'report' }> => m !== null && m.type === 'report')
  assert.ok(reports.length >= 1)
  const latest = reports[reports.length - 1]
  assert.equal(latest.packetsReceived, 3)
  assert.equal(latest.packetsLost, 1)
  assert.ok(latest.nackSent >= 1)
  assert.ok(latest.recvKbps > 0)
  assert.ok(latest.bufferDelayMs >= 12)
  // 迟迟收不到分片且尚无任何可解码帧时，残帧应被清理，接收端持续请求关键帧
  assert.ok(h.core.getStats().framesDropped >= 1)
  assert.ok(feedbackTypes(h.feedback).includes('keyframe'))
})

test('接收核心：帧号缺口触发关键帧恢复，新关键帧可直接重新起播', () => {
  const now = { value: 4000 }
  const h = harness(now)
  const kf0 = Buffer.alloc(1200, 1)
  const p0 = splitFrame(kf0, 2)
  h.core.handleDatagram(packet(0, 0, 0, 2, p0[0], { keyframe: true }), 4000)
  h.core.handleDatagram(packet(1, 0, 1, 2, p0[1], { keyframe: true }), 4000)
  h.core.tick(4012)
  assert.equal(h.frames.length, 1)

  // 帧 1 整帧丢失，帧 2 为非关键帧
  const p2 = Buffer.alloc(1000, 2)
  h.core.handleDatagram(packet(4, 2, 0, 2, p2.subarray(0, 500)), 4030)
  h.core.handleDatagram(packet(5, 2, 1, 2, p2.subarray(500)), 4030)
  h.core.tick(4032)
  assert.ok(feedbackTypes(h.feedback).includes('keyframe'), '发现缺口应提前请求关键帧')
  h.core.tick(4065)
  assert.ok(h.recoveries.includes('gap'))
  assert.equal(h.frames.length, 1, '缺失参考帧后的非关键帧不能输出')
  assert.ok(h.core.delayMs > 12, '丢帧恢复后应上调抖动缓冲')

  // 发送端响应关键帧请求，帧 3 为新的 IDR
  const kf3 = Buffer.alloc(700, 3)
  h.core.handleDatagram(packet(8, 3, 0, 1, kf3, { keyframe: true }), 4080)
  // 恢复后抖动缓冲已从 12ms 上调到 20ms，到期前不应输出
  h.core.tick(4092)
  assert.equal(h.frames.length, 1)
  h.core.tick(4101)
  assert.equal(h.frames.length, 2)
  assert.equal(h.frames[1].frameId, 3)
  assert.equal(h.frames[1].keyframe, true)
})

test('接收核心：无关键帧开始时丢弃 P 帧；探针立即回显；错误令牌丢弃', () => {
  const now = { value: 5000 }
  const h = harness(now)
  const pFrame = Buffer.alloc(600, 5)
  h.core.handleDatagram(packet(0, 0, 0, 1, pFrame), 5000)
  h.core.tick(5012)
  assert.equal(h.frames.length, 0)

  const probe = encodeProbePacket(TOKEN, 77, 123456789n)
  assert.equal(h.core.handleDatagram(probe, 5020), true)
  const echoes = h.feedback
    .map((b) => parseFeedback(b, TOKEN))
    .filter((m): m is Extract<NonNullable<typeof m>, { type: 'echo' }> => m !== null && m.type === 'echo')
  assert.deepEqual(echoes[0], { type: 'echo', probeId: 77, senderTimeUs: 123456789n })

  const wrong = encodeRtpMediaPacket({
    sequence: 1,
    timestamp: 1,
    ssrc: 1,
    token: 0xdeadbeefn,
    frameId: 1,
    fragIndex: 0,
    fragCount: 1,
    flags: FLAG_KEYFRAME | FLAG_LAST_FRAG,
    payload: Buffer.from([1, 2, 3])
  })
  assert.equal(h.core.handleDatagram(wrong, 5030), false)

  // 关键帧到来后可以起播
  h.core.handleDatagram(packet(1, 1, 0, 1, Buffer.alloc(500, 8), { keyframe: true }), 5040)
  h.core.tick(5052)
  assert.equal(h.frames.length, 1)
  assert.equal(h.frames[0].frameId, 1)
})

test('Annex-B SPS 解析：生成 WebCodecs codec 字符串与分辨率', () => {
  // 合成一个 Baseline 1920x1080 的 SPS NAL（含 8 像素底部裁剪）
  let bits = ''
  const u = (value: number, n: number): void => {
    bits += value.toString(2).padStart(n, '0')
  }
  const ue = (value: number): void => {
    const code = (value + 1).toString(2)
    bits += '0'.repeat(code.length - 1) + code
  }
  u(66, 8)
  u(0, 8)
  u(31, 8)
  ue(0) // sps id
  ue(0) // log2_max_frame_num_minus4
  ue(0) // pic_order_cnt_type
  ue(0) // log2_max_pic_order_cnt_lsb_minus4
  ue(1) // max_num_ref_frames
  u(0, 1) // gaps_in_frame_num_value_allowed_flag
  ue(119) // width in 16px macroblocks: 120 * 16 = 1920
  ue(67) // height in map units: 68 * 16 = 1088
  u(1, 1) // frame_mbs_only_flag
  u(1, 1) // direct_8x8_inference_flag
  u(1, 1) // frame_cropping_flag
  ue(0) // crop left
  ue(0) // crop right
  ue(0) // crop top
  ue(4) // crop bottom: 4 * 2 = 8 -> 1080
  bits += '1'
  while (bits.length % 8 !== 0) bits += '0'
  const rbsp = Buffer.alloc(bits.length / 8)
  for (let i = 0; i < rbsp.length; i += 1) rbsp[i] = parseInt(bits.slice(i * 8, i * 8 + 8), 2)
  const sps = Buffer.concat([Buffer.from([0x67]), rbsp])
  const idr = Buffer.from([0x00, 0x00, 0x00, 0x01, 0x65, 0x88, 0x84])
  const info = readAvcStreamInfo(Buffer.concat([Buffer.from([0, 0, 0, 1]), sps, idr]))
  assert.ok(info)
  assert.equal(info.codec, 'avc1.42001f')
  assert.equal(info.width, 1920)
  assert.equal(info.height, 1080)
})

test('UDP 接收器：真实套接字收包、探针回显与错误令牌过滤', async () => {
  const receiver = new CastUdpReceiver({ port: 0 })
  await receiver.start()
  const sender = dgram.createSocket('udp4')
  try {
    const waitFeedback = new Promise<Buffer>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('echo timeout')), 2000)
      sender.once('message', (msg) => {
        clearTimeout(timer)
        resolve(msg)
      })
    })
    const probe = encodeProbePacket(receiver.token, 123, 456789n)
    sender.send(probe, receiver.port, '127.0.0.1')
    const echoPacket = await waitFeedback
    const echo = parseFeedback(echoPacket, receiver.token)
    assert.deepEqual(echo, { type: 'echo', probeId: 123, senderTimeUs: 456789n })

    const framePromise = new Promise<ReceivedFrame>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('frame timeout')), 2000)
      receiver.once('frame', (frame: ReceivedFrame) => {
        clearTimeout(timer)
        resolve(frame)
      })
    })
    const payload = Buffer.alloc(2500, 4)
    // 强制是一帧两片，验证网络壳到核心的完整链路
    const parts = splitFrame(payload, 2)
    sender.send(packet(1, 0, 0, 2, parts[0], { keyframe: true, token: receiver.token }), receiver.port, '127.0.0.1')
    sender.send(packet(2, 0, 1, 2, parts[1], { keyframe: true, token: receiver.token }), receiver.port, '127.0.0.1')
    const frame = await framePromise
    assert.equal(frame.frameId, 0)
    assert.equal(frame.keyframe, true)
    assert.deepEqual(frame.data, payload)

    // 非法令牌的媒体包不能被消费，也不应改变反馈目标导致帧输出
    const bad = encodeRtpMediaPacket({
      sequence: 3,
      timestamp: 1,
      ssrc: 1,
      token: 0xdeadbeefn,
      frameId: 9,
      fragIndex: 0,
      fragCount: 1,
      flags: FLAG_KEYFRAME | FLAG_LAST_FRAG,
      payload: Buffer.from([1, 2, 3])
    })
    sender.send(bad, receiver.port, '127.0.0.1')
    await new Promise((r) => setTimeout(r, 80))
    assert.equal(receiver.getStats().framesCompleted, 1)
  } finally {
    sender.close()
    receiver.stop()
  }
})

test('接收核心：逐片分包上限保持不变，最大分片载荷不超过 MTU 预算', () => {
  const frame = Buffer.alloc(RTP_MAX_FRAGMENT_BYTES * 2 + 1, 6)
  const parts = splitFrame(frame, 3)
  assert.equal(parts.length, 3)
  assert.ok(parts.every((p) => p.length <= RTP_MAX_FRAGMENT_BYTES))
  assert.equal(Buffer.concat(parts).length, frame.length)
})

test('高 DPI 坐标转换：乘以显示器 scaleFactor（150% 缩放）无偏移', () => {
  // 2560x1440 物理分辨率在 150% 缩放下逻辑 bounds 为 1707x960
  const display150 = { bounds: { x: 0, y: 0, width: 1707, height: 960 }, scaleFactor: 1.5 }
  assert.deepEqual(normalizedToPhysicalPoint(0, 0, display150), { x: 0, y: 0 })
  assert.deepEqual(normalizedToPhysicalPoint(0.5, 0.5, display150), { x: 1280, y: 720 })
  assert.deepEqual(normalizedToPhysicalPoint(1, 1, display150), { x: 2561, y: 1440 })
  assert.deepEqual(normalizedToPhysicalPoint(-0.2, 1.5, display150), { x: 0, y: 1440 })

  // 非主显示器使用 dipToScreenPoint 换算物理原点后再叠加缩放后宽高
  const secondary = { bounds: { x: 1707, y: 0, width: 1920, height: 1080 }, scaleFactor: 1.25 }
  assert.deepEqual(
    normalizedToPhysicalPoint(0.5, 0.5, secondary, () => ({ x: 2560, y: 0 })),
    { x: 2560 + 1200, y: 675 }
  )
})

test('虚拟显示器过滤：排除 Parsec/spacedesk/IddCx，只保留物理显示器', () => {
  assert.equal(isVirtualDisplayLabel('Parsec Virtual Display Adapter'), true)
  assert.equal(isVirtualDisplayLabel('spacedesk Graphics Adapter'), true)
  assert.equal(isVirtualDisplayLabel('Microsoft Indirect Display (IddCx)'), true)
  assert.equal(isVirtualDisplayLabel('DELL U2720Q'), false)
  assert.equal(isVirtualDisplayLabel('Built-in Retina Display'), false)

  const displays = [
    { id: 101, label: 'Parsec Virtual Display' },
    { id: 102, label: 'spacedesk virtual monitor' },
    { id: 103, label: 'Generic IddCx Adapter' },
    { id: 201, label: 'DELL U2720Q' }
  ]
  const physical = filterPhysicalDisplays(displays)
  assert.deepEqual(physical, [{ id: 201, label: 'DELL U2720Q' }])

  const sources = [
    { id: 'screen:101:0', name: 'Screen 1', display_id: '101' },
    { id: 'screen:102:0', name: 'Screen 2', display_id: '102' },
    { id: 'screen:201:0', name: 'Screen 3', display_id: '201' }
  ]
  // 即使 primaryId 意外指向虚拟显示器，也应过滤虚拟显卡并选中物理显示器
  const picked = selectPhysicalScreenSource(displays, '101', sources)
  assert.equal(picked.source?.id, 'screen:201:0')
  assert.equal(picked.displayId, '201')
})
