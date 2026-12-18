import type { CastSignalPayload } from '@shared/types'
import type { TurnIceServer } from '@shared/turn'

const api = window.desktop.api

interface StartOptions {
  castId: string
  sourceId: string
  sourceName: string
  fps: number
  maxWidth: number
  codec: 'h264' | 'h265'
  bitrateMode: 'auto' | 'manual'
  bitrateKbps: number
  /** 用户自备 TURN；空数组表示不启用中继（仅直连/打洞） */
  iceServers: TurnIceServer[]
}

let pc: RTCPeerConnection | null = null
let stream: MediaStream | null = null
let statsTimer = 0
let motionTimer = 0
let watchdogTimer = 0
let missedHeartbeats = 0
let released = false
let samplerVideo: HTMLVideoElement | null = null
let samplerCanvas: HTMLCanvasElement | null = null
let samplerCtx: CanvasRenderingContext2D | null = null
let lastGray: Float32Array | null = null
let motion = 0
let targetKbps = 0
let lastApplyAt = 0
let senderRef: RTCRtpSender | null = null
// 真实采集帧回调时间统计（不直接使用 track.getSettings().frameRate）
const CAPTURE_FPS_WINDOW_MS = 3000
const CAPTURE_CONSTRAINED_RATIO = 0.7
const CAPTURE_CONSTRAINED_STREAK = 3
let frameCallbackTimes: number[] = []
let lastFrameCallbackAt = 0
let captureStartedAt = 0
let lowCaptureFpsStreak = 0
let rvfcHandle = 0
let rafFallbackHandle = 0
let lastFallbackFrames = 0
// 网络不良时优先降低编码分辨率，而不是只压码率
let resolutionScale = 1
const MAX_RESOLUTION_SCALE = 2
const RESOLUTION_STEP = 1.25

const castId = api.getCastId()
if (castId) {
  api.captureReady({ castId })
}

api.onCaptureStart((p) => {
  void start(p).catch((e) => {
    api.captureError({ castId: p.castId, message: (e as Error).message })
  })
})

/** 按偏好重排视频 payload：h264/h265 优先，缺失时自然回落 */
function preferCodec(sdp: string, codec: 'h264' | 'h265'): string {
  const lines = sdp.split('\r\n')
  const target = codec === 'h265' ? /H26[5]|HEVC/i : /H264/i
  const pts = new Set<string>()
  for (const line of lines) {
    const m = /^a=rtpmap:(\d+) ([^/]+)/i.exec(line)
    if (m && target.test(m[2])) pts.add(m[1])
  }
  if (pts.size === 0) return sdp
  const idx = lines.findIndex((l) => l.startsWith('m=video '))
  if (idx < 0) return sdp
  const parts = lines[idx].split(' ')
  const head = parts.slice(0, 3)
  const payloads = parts.slice(3)
  const preferred = payloads.filter((p) => pts.has(p))
  const rest = payloads.filter((p) => !pts.has(p))
  lines[idx] = [...head, ...preferred, ...rest].join(' ')
  return lines.join('\r\n')
}

/**
 * 给本地 offer 的视频 m= 段写入带宽提示：
 * - x-google-start-bitrate：避免从默认低码率缓慢爬升；
 * - x-google-min/max-bitrate：为 ABR 设定合理范围；
 * - b=AS / b=TIAS：声明媒体级带宽上限。
 */
function applyBandwidthHints(
  sdp: string,
  startKbps: number,
  maxKbps: number,
  minKbps: number
): string {
  const lines = sdp.split('\r\n')
  const videoIdx = lines.findIndex((l) => l.startsWith('m=video '))
  if (videoIdx < 0) return sdp
  const header = lines[videoIdx].split(' ')
  if (header.length < 4) return sdp
  // preferCodec 之后，m= 行第一个 payload 就是将要使用的编码
  const payload = header[3]
  const hints =
    `x-google-start-bitrate=${startKbps};x-google-max-bitrate=${maxKbps};x-google-min-bitrate=${minKbps}`
  let sectionEnd = lines.length
  for (let i = videoIdx + 1; i < lines.length; i++) {
    if (lines[i].startsWith('m=')) {
      sectionEnd = i
      break
    }
  }
  let fmtpAt = -1
  for (let i = videoIdx + 1; i < sectionEnd; i++) {
    if (lines[i].startsWith(`a=fmtp:${payload} `)) {
      fmtpAt = i
      break
    }
  }
  if (fmtpAt >= 0) {
    if (!lines[fmtpAt].toLowerCase().includes('x-google-start-bitrate')) {
      lines[fmtpAt] = `${lines[fmtpAt]};${hints}`
    }
  } else {
    let rtpmapAt = videoIdx + 1
    for (let i = videoIdx + 1; i < sectionEnd; i++) {
      if (lines[i].startsWith(`a=rtpmap:${payload} `)) {
        rtpmapAt = i + 1
        break
      }
    }
    lines.splice(rtpmapAt, 0, `a=fmtp:${payload} ${hints}`)
  }
  // 移除媒体段已有 b= 行，再插到 c= 之后（没有 c= 时放在第一个 a= 前）
  let i = videoIdx + 1
  while (i < lines.length) {
    if (lines[i].startsWith('m=')) break
    if (lines[i].startsWith('b=AS:') || lines[i].startsWith('b=TIAS:')) lines.splice(i, 1)
    else i++
  }
  let end = lines.length
  for (let j = videoIdx + 1; j < lines.length; j++) {
    if (lines[j].startsWith('m=')) {
      end = j
      break
    }
  }
  let bwAt = videoIdx + 1
  for (let j = videoIdx + 1; j < end; j++) {
    if (lines[j].startsWith('c=')) {
      bwAt = j + 1
      break
    }
    if (lines[j].startsWith('a=')) break
  }
  lines.splice(bwAt, 0, `b=AS:${maxKbps}`, `b=TIAS:${maxKbps * 1000}`)
  return lines.join('\r\n')
}

function recordFrameTimestamp(now: number): void {
  lastFrameCallbackAt = now
  frameCallbackTimes.push(now)
  const cutoff = now - CAPTURE_FPS_WINDOW_MS
  while (frameCallbackTimes.length > 0 && frameCallbackTimes[0] < cutoff) {
    frameCallbackTimes.shift()
  }
}

/** 基于真实帧回调时间窗口计算实际平均采集帧率 */
function measureActualCaptureFps(now = performance.now()): number {
  if (now - captureStartedAt < 1000) return 0
  if (now - lastFrameCallbackAt > 1500) return 0
  const cutoff = now - CAPTURE_FPS_WINDOW_MS
  while (frameCallbackTimes.length > 0 && frameCallbackTimes[0] < cutoff) {
    frameCallbackTimes.shift()
  }
  if (frameCallbackTimes.length < 2) return 0
  const spanMs = frameCallbackTimes[frameCallbackTimes.length - 1] - frameCallbackTimes[0]
  if (spanMs < 200) return 0
  const avgIntervalMs = spanMs / (frameCallbackTimes.length - 1)
  return Math.round((1000 / avgIntervalMs) * 10) / 10
}

function startCaptureFpsTracker(video: HTMLVideoElement): void {
  frameCallbackTimes = []
  lastFrameCallbackAt = 0
  captureStartedAt = performance.now()
  lowCaptureFpsStreak = 0
  lastFallbackFrames = 0
  const v = video as HTMLVideoElement & {
    requestVideoFrameCallback?: (cb: (now: number) => void) => number
    cancelVideoFrameCallback?: (id: number) => void
  }
  if (typeof v.requestVideoFrameCallback === 'function') {
    const onFrame = (now: number): void => {
      if (samplerVideo !== video) return
      recordFrameTimestamp(now)
      rvfcHandle = v.requestVideoFrameCallback!(onFrame)
    }
    rvfcHandle = v.requestVideoFrameCallback(onFrame)
    return
  }
  const onTick = (now: number): void => {
    if (samplerVideo !== video) return
    const total = video.getVideoPlaybackQuality?.().totalVideoFrames ?? 0
    if (total > lastFallbackFrames) {
      lastFallbackFrames = total
      recordFrameTimestamp(now)
    }
    rafFallbackHandle = window.requestAnimationFrame(onTick)
  }
  rafFallbackHandle = window.requestAnimationFrame(onTick)
}

function startMotionSampler(): void {
  if (!stream) return
  const video = document.createElement('video')
  video.muted = true
  video.playsInline = true
  video.srcObject = stream
  video.style.cssText = 'position:fixed;left:-9999px;top:-9999px;width:1px;height:1px;'
  document.body.appendChild(video)
  void video.play().catch(() => undefined)
  const canvas = document.createElement('canvas')
  canvas.width = 64
  canvas.height = 36
  const ctx = canvas.getContext('2d', { willReadFrequently: true })
  samplerVideo = video
  samplerCanvas = canvas
  samplerCtx = ctx
  startCaptureFpsTracker(video)
  motionTimer = window.setInterval(() => {
    if (!samplerVideo || !samplerCtx) return
    try {
      samplerCtx.drawImage(samplerVideo, 0, 0, 64, 36)
    } catch {
      return
    }
    const data = samplerCtx.getImageData(0, 0, 64, 36).data
    const gray = new Float32Array(64 * 36)
    for (let i = 0; i < gray.length; i++) {
      const o = i * 4
      gray[i] = (data[o] * 0.299 + data[o + 1] * 0.587 + data[o + 2] * 0.114) / 255
    }
    if (lastGray) {
      let sum = 0
      for (let i = 0; i < gray.length; i++) sum += Math.abs(gray[i] - lastGray[i])
      motion = sum / gray.length
    }
    lastGray = gray
  }, 500)
}

async function applySenderParams(fps: number, requestKeyFrame = false): Promise<void> {
  if (!pc) return
  const sender = senderRef ?? pc.getSenders().find((s) => s.track?.kind === 'video') ?? null
  if (!sender) return
  const now = Date.now()
  if (now - lastApplyAt < 900) return
  lastApplyAt = now
  try {
    const params = sender.getParameters()
    if (!params.encodings || params.encodings.length === 0) return
    // ABR：码率上限跟随网络/内容变化；网络不良时优先通过 scaleResolutionDownBy
    // 降低编码分辨率，而不是一直压低码率导致画面糊。
    params.degradationPreference = 'maintain-framerate'
    for (const enc of params.encodings) {
      enc.maxFramerate = fps
      enc.maxBitrate = Math.max(600, Math.round(targetKbps * 1000))
      enc.scaleResolutionDownBy = resolutionScale
    }
    // Chromium 122+：setParameters 的第二参数可请求关键帧。
    // 统计循环每秒调用一次，等价于 1 秒一个关键帧，方便弱网恢复、降低首帧延迟。
    try {
      const withOptions = sender.setParameters as unknown as (
        p: RTCRtpSendParameters,
        o?: { encodingOptions?: { keyFrame?: boolean }[] }
      ) => Promise<void>
      if (requestKeyFrame) {
        await withOptions.call(sender, params, {
          encodingOptions: params.encodings.map(() => ({ keyFrame: true }))
        })
      } else {
        await sender.setParameters(params)
      }
    } catch {
      // 旧内核不认识第二参数：回退到普通 setParameters
      await sender.setParameters(params)
    }
  } catch {
    /* ignore */
  }
}

async function start(opts: StartOptions): Promise<void> {
  if (pc) return
  released = false
  resolutionScale = 1
  targetKbps = 0
  lastApplyAt = 0
  const fps = opts.fps || 60
  const maxWidth = opts.maxWidth || 1920
  const constraints = {
    audio: false,
    video: {
      mandatory: {
        chromeMediaSource: 'desktop',
        chromeMediaSourceId: opts.sourceId,
        maxWidth,
        maxHeight: Math.round((maxWidth * 9) / 16),
        maxFrameRate: fps
      }
    }
  } as unknown as MediaStreamConstraints
  stream = await navigator.mediaDevices.getUserMedia(constraints)
  // [TURN] 未填写 TURN 时 iceServers 为空数组：只使用主机/反射候选进行直连或打洞；
  // 只有用户自行填入并校验通过才使用自备 TURN 中继，不内置任何官方中继。
  const iceServers = opts.iceServers ?? []
  pc = new RTCPeerConnection({ iceServers: iceServers as RTCIceServer[] })
  const pendingIce: RTCIceCandidateInit[] = []
  const applyIce = async (candidate: RTCIceCandidateInit): Promise<void> => {
    if (!pc) return
    if (pc.remoteDescription) await pc.addIceCandidate(candidate)
    else pendingIce.push(candidate)
  }
  const flushIce = async (): Promise<void> => {
    if (!pc) return
    while (pendingIce.length > 0) {
      const c = pendingIce.shift()
      if (c) await pc.addIceCandidate(c)
    }
  }
  for (const track of stream.getVideoTracks()) {
    track.contentHint = 'detail'
    pc.addTrack(track, stream)
  }
  senderRef = pc.getSenders().find((s) => s.track?.kind === 'video') ?? null
  startMotionSampler()

  let p2pFailureReported = false
  const reportP2pFailure = (): void => {
    if (p2pFailureReported) return
    p2pFailureReported = true
    // [TURN] 打洞失败：由主进程弹出固定提示并通知手机端
    api.captureP2pFailed({ castId: opts.castId })
  }
  pc.onicecandidate = (e) => {
    if (e.candidate) {
      api.castSignal({
        castId: opts.castId,
        kind: 'ice',
        candidate: e.candidate.toJSON() as unknown as Record<string, unknown>
      })
    }
  }
  pc.onconnectionstatechange = () => {
    if (pc?.connectionState === 'failed') reportP2pFailure()
  }
  pc.oniceconnectionstatechange = () => {
    if (pc?.iceConnectionState === 'failed') reportP2pFailure()
  }
  api.onCastSignal((p: CastSignalPayload) => {
    if (p.castId !== opts.castId || !pc) return
    void (async () => {
      try {
        if (p.kind === 'answer' && p.sdp) {
          await pc.setRemoteDescription({ type: 'answer', sdp: p.sdp })
          await flushIce()
        } else if (p.kind === 'ice' && p.candidate) {
          await applyIce(p.candidate as RTCIceCandidateInit)
        }
      } catch (e) {
        api.captureError({ castId: opts.castId, message: `信令处理失败：${(e as Error).message}` })
      }
    })()
  })

  const offer = await pc.createOffer()
  const preferred = preferCodec(offer.sdp ?? '', opts.codec)
  // 初始码率：手动=设定值；自动=基准 2Mbps
  const initialKbps = opts.bitrateMode === 'manual' ? Math.max(600, opts.bitrateKbps) : 2000
  const maxKbps = Math.max(initialKbps, opts.bitrateKbps || 2000)
  const munged = applyBandwidthHints(
    preferred,
    initialKbps,
    maxKbps,
    Math.min(initialKbps, 1000)
  )
  let localSdp = munged
  try {
    await pc.setLocalDescription({ type: 'offer', sdp: munged })
  } catch {
    localSdp = offer.sdp ?? ''
    await pc.setLocalDescription(offer)
  }
  api.castSignal({ castId: opts.castId, kind: 'offer', sdp: localSdp })

  targetKbps = initialKbps
  // 首帧即关键帧，之后由统计循环每秒请求一次关键帧
  void applySenderParams(fps, true)
  startMainWatchdog(opts.castId)

  let lastBytes = 0
  let lastAt = Date.now()
  statsTimer = window.setInterval(() => {
    void (async () => {
      if (!pc) return
      const report = await pc.getStats()
      let width = 0
      let height = 0
      let fpsOut = 0
      let rtt = 0
      let loss = 0
      let bytesNow = -1
      let encoderImpl = ''
      let encodeMs = 0
      report.forEach((r: Record<string, unknown>) => {
        if (r.type === 'outbound-rtp' && r.kind === 'video') {
          width = Number(r.frameWidth ?? width)
          height = Number(r.frameHeight ?? height)
          fpsOut = Math.round(Number(r.framesPerSecond ?? 0))
          bytesNow = Number(r.bytesSent ?? 0)
          if (typeof r.encoderImplementation === 'string') encoderImpl = r.encoderImplementation
          // 编码耗时 = totalEncodeTime(秒) / framesEncoded
          const encodeSec = Number(r.totalEncodeTime ?? 0)
          const encoded = Number(r.framesEncoded ?? 0)
          if (encodeSec > 0 && encoded > 0) encodeMs = Math.round((encodeSec / encoded) * 1000)
        }
        if (r.type === 'remote-inbound-rtp' && r.kind === 'video') {
          loss = Number(r.fractionLost ?? loss)
          rtt = Math.round(Number(r.roundTripTime ?? 0) * 1000)
        }
        if (r.type === 'candidate-pair' && r.state === 'succeeded' && rtt === 0) {
          rtt = Math.round(Number(r.currentRoundTripTime ?? 0) * 1000)
        }
      })
      let kbps = 0
      const now = Date.now()
      if (bytesNow >= 0) {
        const dt = (now - lastAt) / 1000
        if (dt > 0.2) {
          kbps = Math.max(0, Math.round(((bytesNow - lastBytes) * 8) / 1000 / dt))
          lastBytes = bytesNow
          lastAt = now
        }
      }

      // ABR 自适应：码率上限随内容向峰值靠拢；网络不良时优先降低编码分辨率，
      // 只有分辨率已经降到最低才压下码率，避免一直锁在低码率、画面糊。
      if (opts.bitrateMode === 'manual') {
        targetKbps = Math.max(600, opts.bitrateKbps)
        resolutionScale = 1
      } else {
        const base = 2000
        const peak = Math.max(base, opts.bitrateKbps || 8000)
        const badNetwork = loss > 0.05 || rtt > 100
        const desired =
          motion > 0.06
            ? Math.min(peak, Math.round(base + (peak - base) * Math.min(1, motion * 4)))
            : Math.max(1500, Math.round(base * 0.75))
        targetKbps =
          targetKbps <= 0 ? desired : Math.round(targetKbps + (desired - targetKbps) * 0.3)
        if (badNetwork) {
          if (resolutionScale < MAX_RESOLUTION_SCALE - 0.001) {
            resolutionScale = Math.min(MAX_RESOLUTION_SCALE, resolutionScale * RESOLUTION_STEP)
          } else {
            targetKbps = Math.max(1500, Math.round(targetKbps * 0.85))
          }
        } else if (resolutionScale > 1.0001) {
          resolutionScale = Math.max(1, resolutionScale / RESOLUTION_STEP)
        }
      }
      void applySenderParams(fps, true)

      const captureFps = measureActualCaptureFps()
      const thresholdFps = fps * CAPTURE_CONSTRAINED_RATIO
      if (captureFps > 0 && captureFps < thresholdFps) {
        lowCaptureFpsStreak += 1
      } else {
        lowCaptureFpsStreak = 0
      }
      const captureConstrained = lowCaptureFpsStreak >= CAPTURE_CONSTRAINED_STREAK

      api.castStats({ castId: opts.castId, width, height, fps: fpsOut, kbps, rttMs: rtt })
      api.castTelemetry({
        castId: opts.castId,
        encoderImplementation: encoderImpl || undefined,
        softwareEncoder: encoderImpl
          ? /openh264|libvpx|x264|vp8|vp9|software/i.test(encoderImpl)
          : undefined,
        loss,
        rttMs: rtt,
        kbps,
        targetKbps,
        fps: fpsOut,
        captureFps: captureFps > 0 ? captureFps : undefined,
        captureConstrained: captureConstrained || undefined,
        encodeMs,
        scale: resolutionScale
      })
    })()
  }, 1000)
}

function releaseCaptureResources(): void {
  if (released) return
  released = true
  window.clearInterval(statsTimer)
  window.clearInterval(motionTimer)
  window.clearInterval(watchdogTimer)
  statsTimer = 0
  motionTimer = 0
  watchdogTimer = 0
  if (rvfcHandle && samplerVideo) {
    const v = samplerVideo as HTMLVideoElement & { cancelVideoFrameCallback?: (id: number) => void }
    v.cancelVideoFrameCallback?.(rvfcHandle)
    rvfcHandle = 0
  }
  if (rafFallbackHandle) {
    window.cancelAnimationFrame(rafFallbackHandle)
    rafFallbackHandle = 0
  }
  frameCallbackTimes = []
  lowCaptureFpsStreak = 0
  if (samplerVideo) {
    samplerVideo.srcObject = null
    samplerVideo.remove()
    samplerVideo = null
  }
  samplerCanvas = null
  samplerCtx = null
  lastGray = null
  stream?.getTracks().forEach((t) => {
    try {
      t.stop()
    } catch {
      /* ignore */
    }
  })
  stream = null
  try {
    pc?.close()
  } catch {
    /* ignore */
  }
  pc = null
  senderRef = null
}

function startMainWatchdog(activeCastId: string): void {
  window.clearInterval(watchdogTimer)
  missedHeartbeats = 0
  released = false
  watchdogTimer = window.setInterval(() => {
    if (released || !pc) return
    const ping = Promise.race([
      api.captureHeartbeat({ castId: activeCastId }),
      new Promise<boolean>((resolve) => window.setTimeout(() => resolve(false), 2500))
    ])
    void ping
      .then((alive) => {
        if (released) return
        if (alive) {
          missedHeartbeats = 0
          return
        }
        missedHeartbeats += 1
        if (missedHeartbeats >= 3) {
          releaseCaptureResources()
          try {
            window.close()
          } catch {
            /* ignore */
          }
        }
      })
      .catch(() => {
        if (released) return
        missedHeartbeats += 1
        if (missedHeartbeats >= 3) {
          releaseCaptureResources()
          try {
            window.close()
          } catch {
            /* ignore */
          }
        }
      })
  }, 2000)
}

window.addEventListener('beforeunload', () => {
  releaseCaptureResources()
})
