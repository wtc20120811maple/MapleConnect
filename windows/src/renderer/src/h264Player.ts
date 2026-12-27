import { readAvcStreamInfo, type AvcStreamInfo } from '@shared/avc'

/**
 * 枫连接收端播放器：WebCodecs 解码 H.264（Annex-B）+ WebGL2 GPU 纹理渲染。
 * 全程不创建 WebRTC 连接/SurfaceTexture，避免移动端纹理引用计数问题。
 *
 * 线程模型：全部运行在投影窗口渲染进程主线程。UDP 接收在 Electron 主进程完成，
 * jitter buffer 后的完整帧经 IPC 送到这里；解码输出直接上传 GPU，不再排队。
 */

export interface PlayerFrame {
  frameId: number
  keyframe: boolean
  rtpTimestamp: number
  data: Uint8Array
}

export interface PlayerStats {
  width: number
  height: number
  fps: number
  /** 到达渲染进程 → 解码输出 的平均耗时（毫秒），包含解码排队 */
  decodeMs: number
  /** WebGL 纹理上传 + 绘制的平均耗时（毫秒）；未采样时为 null（不可用） */
  renderMs: number | null
  codec: string
  hardwareAcceleration: string
  decodeErrors: number
  droppedFrames: number
  pixelFormat: string
}

export interface H264PlayerOptions {
  canvas: HTMLCanvasElement
  castId: string
  onKeyframeRequest: () => void
  onStats?: (stats: PlayerStats) => void
  onError?: (message: string) => void
  onFirstFrame?: () => void
}

const MIN_BACKLOG_LIMIT = 12
const MAX_DECODE_QUEUE = 24
const KEYFRAME_REQUEST_INTERVAL_MS = 250

type HwMode = 'prefer-hardware' | 'no-preference' | 'prefer-software'
const HW_MODES: HwMode[] = ['prefer-hardware', 'no-preference', 'prefer-software']

function nowMs(): number {
  return performance.now()
}

export class H264GlPlayer {
  private readonly canvas: HTMLCanvasElement
  private readonly castId: string
  private readonly onKeyframeRequest: () => void
  private readonly onStats?: (stats: PlayerStats) => void
  private readonly onError?: (message: string) => void
  private readonly onFirstFrame?: () => void
  private firstFrameReported = false

  private readonly handleContextLost = (event: Event): void => {
    event.preventDefault()
    if (!this.destroyed) this.onError?.('WebGL 上下文丢失，无法继续渲染。')
  }

  private gl: WebGL2RenderingContext | null = null
  private program: WebGLProgram | null = null
  private texture: WebGLTexture | null = null
  private viewportLoc: WebGLUniformLocation | null = null

  private decoder: VideoDecoder | null = null
  private generation = 0
  private configuring = false
  private desiredInfo: AvcStreamInfo | null = null
  private desiredHw: HwMode = 'prefer-hardware'
  private activeCodec = ''
  private activeWidth = 0
  private activeHeight = 0
  private activeHw: HwMode | 'unknown' = 'unknown'

  private pendingKeyframe: PlayerFrame | null = null
  private backlog: PlayerFrame[] = []
  private backlogOverflow = false
  private waitingForKeyframe = true

  private paused = false
  private destroyed = false
  private latestInfo: AvcStreamInfo | null = null
  private lastKeyframeRequestAt = -Infinity

  private width = 0
  private height = 0
  private pixelFormat = '—'
  private decodedInWindow = 0
  private decodeLatencySumMs = 0
  private decodeLatencySamples = 0
  private renderLatencySumMs = 0
  private renderLatencySamples = 0
  private decodeErrors = 0
  private droppedFrames = 0
  private statsTimer = 0

  private stats: PlayerStats = {
    width: 0,
    height: 0,
    fps: 0,
    decodeMs: 0,
    renderMs: null,
    codec: '',
    hardwareAcceleration: '—',
    decodeErrors: 0,
    droppedFrames: 0,
    pixelFormat: '—'
  }

  constructor(options: H264PlayerOptions) {
    this.canvas = options.canvas
    this.castId = options.castId
    this.onKeyframeRequest = options.onKeyframeRequest
    this.onStats = options.onStats
    this.onError = options.onError
    this.onFirstFrame = options.onFirstFrame
  }

  /** 初始化 WebGL 与 WebCodecs 定时统计。必须在收到第一帧之前调用。 */
  init(): void {
    if (typeof VideoDecoder === 'undefined') {
      throw new Error('当前 Chromium 内核不支持 WebCodecs，无法解码 H.264')
    }
    this.initGl()
    this.canvas.addEventListener('webglcontextlost', this.handleContextLost, false)
    this.statsTimer = window.setInterval(() => this.emitStats(), 1000)
  }

  private initGl(): void {
    const gl = this.canvas.getContext('webgl2', {
      alpha: false,
      antialias: false,
      depth: false,
      stencil: false,
      desynchronized: true,
      powerPreference: 'high-performance',
      preserveDrawingBuffer: true
    })
    if (!gl) throw new Error('WebGL2 不可用，无法启用 GPU 渲染')
    this.gl = gl
    const vertexSrc = `#version 300 es
      in vec2 aPos;
      in vec2 aUv;
      out vec2 vUv;
      void main() {
        vUv = aUv;
        gl_Position = vec4(aPos, 0.0, 1.0);
      }`
    const fragmentSrc = `#version 300 es
      precision mediump float;
      uniform sampler2D uTex;
      in vec2 vUv;
      out vec4 outColor;
      void main() {
        outColor = texture(uTex, vUv);
      }`
    const compile = (type: number, source: string): WebGLShader => {
      const shader = gl.createShader(type)
      if (!shader) throw new Error('创建 WebGL shader 失败')
      gl.shaderSource(shader, source)
      gl.compileShader(shader)
      if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
        const log = gl.getShaderInfoLog(shader) ?? '未知着色器错误'
        gl.deleteShader(shader)
        throw new Error(`WebGL shader 编译失败：${log}`)
      }
      return shader
    }
    const vs = compile(gl.VERTEX_SHADER, vertexSrc)
    const fs = compile(gl.FRAGMENT_SHADER, fragmentSrc)
    const program = gl.createProgram()
    if (!program) throw new Error('创建 WebGL 程序失败')
    gl.attachShader(program, vs)
    gl.attachShader(program, fs)
    gl.linkProgram(program)
    gl.deleteShader(vs)
    gl.deleteShader(fs)
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      throw new Error(`WebGL 程序链接失败：${gl.getProgramInfoLog(program) ?? ''}`)
    }
    this.program = program
    gl.useProgram(program)

    // 顶点位置 + 纹理坐标（上下翻转：WebGL 纹理原点在左下）
    const vertices = new Float32Array([
      -1, -1, 0, 1,
      1, -1, 1, 1,
      -1, 1, 0, 0,
      1, 1, 1, 0
    ])
    const buffer = gl.createBuffer()
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer)
    gl.bufferData(gl.ARRAY_BUFFER, vertices, gl.STATIC_DRAW)
    const posLoc = gl.getAttribLocation(program, 'aPos')
    const uvLoc = gl.getAttribLocation(program, 'aUv')
    gl.enableVertexAttribArray(posLoc)
    gl.vertexAttribPointer(posLoc, 2, gl.FLOAT, false, 16, 0)
    gl.enableVertexAttribArray(uvLoc)
    gl.vertexAttribPointer(uvLoc, 2, gl.FLOAT, false, 16, 8)

    const texture = gl.createTexture()
    if (!texture) throw new Error('创建 WebGL 纹理失败')
    this.texture = texture
    gl.bindTexture(gl.TEXTURE_2D, texture)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1)
    gl.disable(gl.DEPTH_TEST)
    gl.disable(gl.BLEND)
    this.viewportLoc = gl.getUniformLocation(program, 'uTex')
    gl.uniform1i(this.viewportLoc, 0)
  }

  setPaused(paused: boolean): void {
    this.paused = paused
    // 冻结时继续解码但不覆盖最后一帧；解冻后下一帧自然覆盖画面
  }

  requestKeyframe(force = false): void {
    const now = nowMs()
    if (!force && now - this.lastKeyframeRequestAt < KEYFRAME_REQUEST_INTERVAL_MS) return
    this.lastKeyframeRequestAt = now
    this.onKeyframeRequest()
  }

  /** 接收一帧重组完成的 Annex-B H.264 访问单元。 */
  feed(frame: PlayerFrame): void {
    if (this.destroyed) return
    const info = frame.keyframe ? readAvcStreamInfo(frame.data) : null
    if (info) this.latestInfo = info

    if (this.decoder) {
      if (info && (info.codec !== this.activeCodec || info.width !== this.activeWidth || info.height !== this.activeHeight)) {
        this.beginConfigure(frame, info)
        return
      }
      if (this.waitingForKeyframe) {
        if (!frame.keyframe) {
          this.requestKeyframe()
          return
        }
        this.waitingForKeyframe = false
      }
      if (this.decoder.decodeQueueSize > MAX_DECODE_QUEUE) {
        // 解码器积压：丢弃旧引用链，等下一个 IDR 再恢复，保证低延迟
        this.failAndWaitForKeyframe('decode_queue_overflow')
        return
      }
      this.decodeChunk(frame)
      return
    }

    if (this.configuring) {
      if (frame.keyframe) {
        const target = info ?? this.latestInfo ?? fallbackInfo()
        if (
          !this.desiredInfo ||
          target.codec !== this.desiredInfo.codec ||
          target.width !== this.desiredInfo.width ||
          target.height !== this.desiredInfo.height
        ) {
          this.beginConfigure(frame, target)
        } else {
          // 同一配置期间又来了更新的关键帧：只保留最新关键帧及之后的分片
          this.pendingKeyframe = frame
          this.backlog = []
          this.backlogOverflow = false
        }
      } else if (this.pendingKeyframe) {
        if (this.backlog.length >= MIN_BACKLOG_LIMIT) this.backlogOverflow = true
        else this.backlog.push(frame)
      }
      return
    }

    if (!frame.keyframe) {
      this.requestKeyframe()
      return
    }
    this.beginConfigure(frame, info ?? this.latestInfo ?? fallbackInfo())
  }

  private beginConfigure(frame: PlayerFrame, info: AvcStreamInfo): void {
    this.generation += 1
    const gen = this.generation
    const old = this.decoder
    this.decoder = null
    if (old) {
      try {
        old.close()
      } catch {
        /* ignore */
      }
    }
    this.configuring = true
    this.desiredInfo = info
    this.desiredHw = 'prefer-hardware'
    this.pendingKeyframe = frame
    this.backlog = []
    this.backlogOverflow = false
    this.waitingForKeyframe = false
    void this.configureDecoder(gen, info, 0)
  }

  private async configureDecoder(gen: number, info: AvcStreamInfo, modeIndex: number): Promise<void> {
    const mode = HW_MODES[modeIndex]
    // 按 W3C AVC WebCodecs 注册：不提供 description 时，码流按 Annex B 解析；
    // 关键帧必须自带 SPS/PPS（Android 发送端已保证）。
    const config: VideoDecoderConfig = {
      codec: info.codec,
      optimizeForLatency: true,
      hardwareAcceleration: mode
    }
    if (info.width > 0 && info.height > 0) {
      config.codedWidth = info.width
      config.codedHeight = info.height
    }
    let supported = false
    try {
      const support = await VideoDecoder.isConfigSupported(config)
      supported = support.supported === true
    } catch {
      supported = false
    }
    if (this.destroyed || gen !== this.generation) return
    if (!supported) {
      if (modeIndex + 1 < HW_MODES.length) {
        await this.configureDecoder(gen, info, modeIndex + 1)
      } else {
        this.configuring = false
        this.desiredInfo = null
        this.pendingKeyframe = null
        this.waitingForKeyframe = true
        this.onError?.('当前系统不支持 H.264 WebCodecs 解码（SPS: ' + info.codec + '）')
        this.requestKeyframe(true)
      }
      return
    }

    let decoder: VideoDecoder | null = null
    try {
      decoder = new VideoDecoder({
        output: (frame) => this.handleOutput(gen, frame),
        error: (error) => this.handleDecoderError(gen, error)
      })
      decoder.configure(config)
    } catch (e) {
      // 某些显卡驱动会“宣称支持但 configure 失败”：清理后继续尝试下一档
      try {
        decoder?.close()
      } catch {
        /* ignore */
      }
      if (modeIndex + 1 < HW_MODES.length) {
        await this.configureDecoder(gen, info, modeIndex + 1)
      } else {
        this.configuring = false
        this.desiredInfo = null
        this.waitingForKeyframe = true
        this.onError?.(`解码器初始化失败：${(e as Error).message}`)
      }
      return
    }
    if (!decoder) return
    this.decoder = decoder
    this.configuring = false
    this.desiredHw = mode
    this.desiredInfo = info
    this.activeCodec = info.codec
    this.activeWidth = info.width
    this.activeHeight = info.height
    this.activeHw = mode
    this.stats.codec = info.codec
    this.stats.hardwareAcceleration = mode

    if (this.backlogOverflow) {
      // 配置耗时过长导致后续帧已不连续：丢弃，等新的关键帧
      this.pendingKeyframe = null
      this.backlog = []
      this.backlogOverflow = false
      this.waitingForKeyframe = true
      this.requestKeyframe(true)
      return
    }
    const keyFrame = this.pendingKeyframe
    this.pendingKeyframe = null
    const backlog = this.backlog
    this.backlog = []
    this.waitingForKeyframe = false
    if (keyFrame) this.decodeChunk(keyFrame)
    for (const frame of backlog) {
      if (this.destroyed || gen !== this.generation || !this.decoder) break
      this.decodeChunk(frame)
    }
  }

  private decodeChunk(frame: PlayerFrame): void {
    const decoder = this.decoder
    if (!decoder || decoder.state !== 'configured') return
    try {
      const chunk = new EncodedVideoChunk({
        type: frame.keyframe ? 'key' : 'delta',
        timestamp: Math.round(nowMs() * 1000),
        data: frame.data
      })
      decoder.decode(chunk)
    } catch {
      this.failAndWaitForKeyframe('decode_throw')
    }
  }

  private handleOutput(gen: number, frame: VideoFrame): void {
    if (gen !== this.generation) {
      frame.close()
      return
    }
    try {
      const latency = Math.max(0, nowMs() - frame.timestamp / 1000)
      this.decodedInWindow += 1
      this.decodeLatencySumMs += latency
      this.decodeLatencySamples += 1
      this.width = frame.displayWidth
      this.height = frame.displayHeight
      this.pixelFormat = String(frame.format ?? '—')
      if (!this.paused) {
        this.renderFrame(frame)
        if (!this.firstFrameReported) {
          this.firstFrameReported = true
          this.onFirstFrame?.()
        }
      }
    } catch (e) {
      this.onError?.(`GPU 渲染失败：${(e as Error).message}`)
    } finally {
      frame.close()
    }
  }

  private renderFrame(frame: VideoFrame): void {
    const gl = this.gl
    const program = this.program
    const texture = this.texture
    if (!gl || !program || !texture) return
    const w = frame.displayWidth
    const h = frame.displayHeight
    if (w <= 0 || h <= 0) return
    if (this.canvas.width !== w || this.canvas.height !== h) {
      this.canvas.width = w
      this.canvas.height = h
    }
    gl.viewport(0, 0, w, h)
    gl.useProgram(program)
    gl.activeTexture(gl.TEXTURE0)
    gl.bindTexture(gl.TEXTURE_2D, texture)
    // VideoFrame 由 Chromium GPU 解码输出，上传到 WebGL 纹理后直接合成显示
    const renderStart = nowMs()
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, frame)
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4)
    // 渲染耗时采样：包含纹理上传与绘制调用（GPU 异步完成，属于下界估计）
    this.renderLatencySumMs += nowMs() - renderStart
    this.renderLatencySamples += 1
  }

  private handleDecoderError(gen: number, error: DOMException): void {
    if (gen !== this.generation || this.destroyed) return
    this.decodeErrors += 1
    this.failAndWaitForKeyframe(`decoder_error:${error.name}`)
  }

  private failAndWaitForKeyframe(_reason: string): void {
    this.generation += 1
    const old = this.decoder
    this.decoder = null
    if (old) {
      try {
        old.close()
      } catch {
        /* ignore */
      }
    }
    this.configuring = false
    this.desiredInfo = null
    this.activeCodec = ''
    this.activeWidth = 0
    this.activeHeight = 0
    this.pendingKeyframe = null
    this.backlog = []
    this.backlogOverflow = false
    this.waitingForKeyframe = true
    this.requestKeyframe(true)
  }

  private emitStats(): void {
    if (this.destroyed) return
    const fps = this.decodedInWindow
    const decodeMs = this.decodeLatencySamples > 0 ? this.decodeLatencySumMs / this.decodeLatencySamples : 0
    const renderMs =
      this.renderLatencySamples > 0 ? this.renderLatencySumMs / this.renderLatencySamples : null
    this.decodedInWindow = 0
    this.decodeLatencySumMs = 0
    this.decodeLatencySamples = 0
    this.renderLatencySumMs = 0
    this.renderLatencySamples = 0
    this.stats = {
      width: this.width,
      height: this.height,
      fps,
      decodeMs,
      renderMs,
      codec: this.activeCodec || this.stats.codec,
      hardwareAcceleration: String(this.activeHw),
      decodeErrors: this.decodeErrors,
      droppedFrames: this.droppedFrames,
      pixelFormat: this.pixelFormat
    }
    this.onStats?.({ ...this.stats })
  }

  getStats(): PlayerStats {
    return { ...this.stats }
  }

  destroy(): void {
    if (this.destroyed) return
    this.destroyed = true
    this.canvas.removeEventListener('webglcontextlost', this.handleContextLost, false)
    window.clearInterval(this.statsTimer)
    this.generation += 1
    try {
      this.decoder?.close()
    } catch {
      /* ignore */
    }
    this.decoder = null
    const gl = this.gl
    if (gl) {
      try {
        if (this.texture) gl.deleteTexture(this.texture)
        if (this.program) gl.deleteProgram(this.program)
        gl.getExtension('WEBGL_lose_context')?.loseContext()
      } catch {
        /* ignore */
      }
    }
    this.gl = null
    this.program = null
    this.texture = null
  }
}

function fallbackInfo(): AvcStreamInfo {
  return { codec: 'avc1.42e01f', width: 0, height: 0, profileIdc: 66, levelIdc: 31 }
}
