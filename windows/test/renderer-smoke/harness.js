import { H264GlPlayer } from '../../src/renderer/src/h264Player'

const ipc = window.require('electron').ipcRenderer
const finish = (result) => ipc.send('done', result)
const sendLog = (msg, extra) => ipc.send('log', msg + (extra === undefined ? '' : ' ' + JSON.stringify(extra)))

function readPixel(gl, x, y) {
  const pixel = new Uint8Array(4)
  gl.readPixels(x, y, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixel)
  return { r: pixel[0], g: pixel[1], b: pixel[2], a: pixel[3] }
}

async function main() {
  const result = {
    ok: false,
    hasVideoEncoder: typeof VideoEncoder !== 'undefined',
    hasVideoDecoder: typeof VideoDecoder !== 'undefined'
  }
  if (!result.hasVideoEncoder || !result.hasVideoDecoder) {
    result.reason = 'WebCodecs unavailable'
    finish(result)
    return
  }

  // 1) 用 Chromium WebCodecs 生成一段 H.264 Annex-B 测试码流
  const encCanvas = document.createElement('canvas')
  encCanvas.width = 320
  encCanvas.height = 180
  const ctx = encCanvas.getContext('2d')
  const encoderConfig = {
    codec: 'avc1.42001f',
    width: 320,
    height: 180,
    bitrate: 800000,
    framerate: 30,
    latencyMode: 'realtime',
    avc: { format: 'annexb' }
  }
  try {
    const support = await VideoEncoder.isConfigSupported(encoderConfig)
    if (!support.supported) {
      result.reason = 'H.264 WebCodecs encoder unsupported'
      finish(result)
      return
    }
  } catch (e) {
    result.reason = 'encoder support check failed: ' + String(e)
    finish(result)
    return
  }
  const chunks = []
  let encodeError = ''
  const encoder = new VideoEncoder({
    output: (chunk) => {
      const data = new Uint8Array(chunk.byteLength)
      chunk.copyTo(data)
      chunks.push({ type: chunk.type, data })
    },
    error: (e) => {
      encodeError = String(e)
    }
  })
  encoder.configure(encoderConfig)
  for (let i = 0; i < 8; i += 1) {
    ctx.fillStyle = '#101010'
    ctx.fillRect(0, 0, 320, 180)
    ctx.fillStyle = '#ff2020'
    ctx.fillRect(0, 0, 320, 40) // 画面顶部：红
    ctx.fillStyle = '#20ff20'
    ctx.fillRect(0, 140, 320, 40) // 画面底部：绿
    ctx.fillStyle = '#2040ff'
    ctx.fillRect(120, 60, 80, 60) // 画面中央：蓝
    ctx.fillStyle = '#ffffff'
    ctx.fillRect(20 + i * 15, 80, 20, 20)
    const frame = new VideoFrame(encCanvas, { timestamp: i * 33333 })
    encoder.encode(frame, { keyFrame: i === 0 })
    frame.close()
    await new Promise((r) => setTimeout(r, 15))
  }
  await encoder.flush()
  encoder.close()
  result.encodeError = encodeError
  result.chunks = chunks.map((c) => ({ type: c.type, bytes: c.data.length }))
  if (chunks.length === 0) {
    result.reason = 'no encoded chunks'
    finish(result)
    return
  }

  // 2) 交给生产用的 H264GlPlayer：WebCodecs 解码 + WebGL2 GPU 渲染
  const view = document.getElementById('view')
  let firstFrame = false
  let playerError = ''
  let statsWithSize = null
  const player = new H264GlPlayer({
    canvas: view,
    castId: 'renderer-smoke',
    onKeyframeRequest: () => sendLog('keyframe requested'),
    onFirstFrame: () => {
      firstFrame = true
    },
    onStats: (stats) => {
      if (!statsWithSize && stats.width > 0) statsWithSize = stats
    },
    onError: (message) => {
      playerError = message
    }
  })
  player.init()
  let frameId = 0
  for (const c of chunks) {
    player.feed({ frameId: frameId++, keyframe: c.type === 'key', rtpTimestamp: 0, data: c.data })
  }

  const deadline = performance.now() + 9000
  while ((!firstFrame || !statsWithSize) && !playerError && performance.now() < deadline) {
    await new Promise((r) => setTimeout(r, 50))
  }
  result.firstFrame = firstFrame
  result.playerError = playerError
  result.canvas = { width: view.width, height: view.height }
  result.playerStats = statsWithSize
  const gl = view.getContext('webgl2')
  if (gl && view.width === 320 && view.height === 180) {
    // 纹理坐标原点在左下，这里显式映射画面像素坐标 (x,y) -> GL 坐标 (x, height-1-y)
    const px = (x, y) => readPixel(gl, x, view.height - 1 - y)
    const top = px(10, 15)
    const bottom = px(10, 165)
    const blue = px(130, 70)
    result.pixels = { top, bottom, blue }
    result.orientationOk = top.r > 150 && top.g < 130 && top.b < 130 && bottom.g > 150 && bottom.r < 130 && bottom.b < 130
    result.centerBlueOk = blue.b > 150 && blue.r < 130 && blue.g < 140
    result.glError = gl.getError()
  } else {
    result.glError = -1
  }
  const p = result.playerStats
  result.ok =
    result.firstFrame === true &&
    !result.playerError &&
    result.glError === 0 &&
    result.orientationOk === true &&
    result.centerBlueOk === true &&
    !!p &&
    p.width === 320 &&
    p.height === 180 &&
    p.decodeErrors === 0
  player.destroy()
  finish(result)
}

main().catch((e) => finish({ ok: false, reason: 'exception', detail: String((e && e.stack) || e) }))
