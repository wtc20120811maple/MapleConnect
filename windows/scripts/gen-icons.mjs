// 从 resources/logo.png 生成 Windows 应用图标与托盘图标。
// 仅依赖 Node 内置模块（fs / path / zlib），无第三方依赖。
//
//   node scripts/gen-icons.mjs
//
// 产物：
//   resources/icon.png  512x512 RGBA  白底圆角方形 + 完整插画（2% inset、23% 圆角、淡描边 #DEEAF2）
//   resources/tray.png  32x32   RGBA  白底圆角方形 + 原图红枫叶裁剪（3% inset、25% 圆角、1px 淡描边）
import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const SOURCE_FILE = path.join(root, 'resources/logo.png')
const ICON_FILE = path.join(root, 'resources/icon.png')
const TRAY_FILE = path.join(root, 'resources/tray.png')

const WHITE = [255, 255, 255]
const BORDER_COLOR = [222, 234, 242] // #DEEAF2，与应用图标统一的淡描边

const ICON_SPEC = { size: 512, insetFrac: 0.02, radiusFrac: 0.23, borderFrac: 0.012, illFrac: 1 }
const TRAY_SPEC = { size: 32, insetFrac: 0.03, radiusFrac: 0.25, borderFrac: 0.012, illFrac: 0.94 }

/* ------------------------------ PNG 编码 ------------------------------ */

const CRC_TABLE = (() => {
  const t = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    t[n] = c >>> 0
  }
  return t
})()

function crc32(buf) {
  let c = 0xffffffff
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4)
  len.writeUInt32BE(data.length)
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data])
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(body))
  return Buffer.concat([len, body, crc])
}

function encodePng(width, height, rgba) {
  const raw = Buffer.alloc((width * 4 + 1) * height)
  for (let y = 0; y < height; y++) {
    raw[y * (width * 4 + 1)] = 0 // filter: None
    rgba.copy(raw, y * (width * 4 + 1) + 1, y * width * 4, (y + 1) * width * 4)
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8 // bit depth
  ihdr[9] = 6 // color type: RGBA
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    pngChunk('IEND', Buffer.alloc(0))
  ])
}

/* ------------------------------ PNG 解码 ------------------------------ */

function paeth(a, b, c) {
  const p = a + b - c
  const pa = Math.abs(p - a)
  const pb = Math.abs(p - b)
  const pc = Math.abs(p - c)
  if (pa <= pb && pa <= pc) return a
  if (pb <= pc) return b
  return c
}

function decodePng(file) {
  const buf = fs.readFileSync(file)
  if (buf.length < 8 || buf.readUInt32BE(0) !== 0x89504e47 || buf.readUInt32BE(4) !== 0x0d0a1a0a) {
    throw new Error('不是有效的 PNG 文件: ' + file)
  }
  let pos = 8
  let width = 0
  let height = 0
  let bitDepth = 0
  let colorType = -1
  let interlace = 0
  let palette = null
  let trns = null
  const idat = []
  while (pos + 8 <= buf.length) {
    const len = buf.readUInt32BE(pos)
    const type = buf.toString('ascii', pos + 4, pos + 8)
    const data = buf.subarray(pos + 8, pos + 8 + len)
    pos += 12 + len
    if (type === 'IHDR') {
      width = data.readUInt32BE(0)
      height = data.readUInt32BE(4)
      bitDepth = data[8]
      colorType = data[9]
      interlace = data[12]
    } else if (type === 'PLTE') {
      palette = data
    } else if (type === 'tRNS') {
      trns = data
    } else if (type === 'IDAT') {
      idat.push(data)
    } else if (type === 'IEND') {
      break
    }
  }
  if (width <= 0 || height <= 0) throw new Error('PNG 缺少有效的 IHDR')
  if (bitDepth !== 8) throw new Error('仅支持 8 位深度的 PNG，实际为 ' + bitDepth)
  if (interlace !== 0) throw new Error('不支持隔行扫描 PNG')
  const channelsByType = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }
  const channels = channelsByType[colorType]
  if (!channels) throw new Error('不支持的 PNG 颜色类型: ' + colorType)

  const raw = zlib.inflateSync(Buffer.concat(idat))
  const stride = width * channels
  if (raw.length < (stride + 1) * height) throw new Error('PNG 数据不完整')
  const rgba = Buffer.alloc(width * height * 4)
  let prev = Buffer.alloc(stride)
  let rp = 0
  for (let y = 0; y < height; y++) {
    const filter = raw[rp++]
    const line = raw.subarray(rp, rp + stride)
    rp += stride
    const cur = Buffer.alloc(stride)
    for (let i = 0; i < stride; i++) {
      const a = i >= channels ? cur[i - channels] : 0
      const b = prev[i]
      const c = i >= channels ? prev[i - channels] : 0
      let v = line[i]
      if (filter === 1) v += a
      else if (filter === 2) v += b
      else if (filter === 3) v += (a + b) >> 1
      else if (filter === 4) v += paeth(a, b, c)
      else if (filter !== 0) throw new Error('未知 PNG 过滤器: ' + filter)
      cur[i] = v & 0xff
    }
    for (let x = 0; x < width; x++) {
      const o = (y * width + x) * 4
      if (colorType === 2) {
        const k = x * 3
        rgba[o] = cur[k]
        rgba[o + 1] = cur[k + 1]
        rgba[o + 2] = cur[k + 2]
        rgba[o + 3] = 255
      } else if (colorType === 6) {
        const k = x * 4
        rgba[o] = cur[k]
        rgba[o + 1] = cur[k + 1]
        rgba[o + 2] = cur[k + 2]
        rgba[o + 3] = cur[k + 3]
      } else if (colorType === 0) {
        const g = cur[x]
        rgba[o] = g
        rgba[o + 1] = g
        rgba[o + 2] = g
        rgba[o + 3] = 255
      } else if (colorType === 3) {
        if (!palette) throw new Error('索引色 PNG 缺少调色板')
        const idx = cur[x]
        rgba[o] = palette[idx * 3]
        rgba[o + 1] = palette[idx * 3 + 1]
        rgba[o + 2] = palette[idx * 3 + 2]
        rgba[o + 3] = idx < (trns ? trns.length : 0) ? trns[idx] : 255
      } else {
        const g = cur[x * 2]
        rgba[o] = g
        rgba[o + 1] = g
        rgba[o + 2] = g
        rgba[o + 3] = cur[x * 2 + 1]
      }
    }
    prev = cur
  }
  return { width, height, rgba }
}

/* ------------------------------ 重采样（Lanczos-3） ------------------------------ */

function lanczos3(x) {
  if (x === 0) return 1
  if (x <= -3 || x >= 3) return 0
  const px = Math.PI * x
  return (Math.sin(px) / px) * (Math.sin(px / 3) / (px / 3))
}

const clampByte = (v) => Math.max(0, Math.min(255, Math.round(v)))
const clamp01 = (v) => Math.max(0, Math.min(1, v))

// 可分离 Lanczos-3 缩放；缩小图像时按缩放倍率扩大滤波支撑，避免锯齿。
function resizeRgba(src, sw, sh, dw, dh) {
  const tmp = new Float32Array(dw * sh * 4)
  const scaleX = sw / dw
  const filterX = Math.max(1, scaleX)
  const radiusX = 3 * filterX
  for (let y = 0; y < sh; y++) {
    const rowBase = y * sw * 4
    for (let dx = 0; dx < dw; dx++) {
      const center = (dx + 0.5) * scaleX - 0.5
      const j0 = Math.ceil(center - radiusX)
      const j1 = Math.floor(center + radiusX)
      let r = 0
      let g = 0
      let b = 0
      let a = 0
      let wsum = 0
      for (let j = j0; j <= j1; j++) {
        const w = lanczos3((j - center) / filterX)
        if (w === 0) continue
        const cj = j < 0 ? 0 : j >= sw ? sw - 1 : j
        const k = rowBase + cj * 4
        r += src[k] * w
        g += src[k + 1] * w
        b += src[k + 2] * w
        a += src[k + 3] * w
        wsum += w
      }
      if (wsum === 0) wsum = 1
      const o = (y * dw + dx) * 4
      tmp[o] = r / wsum
      tmp[o + 1] = g / wsum
      tmp[o + 2] = b / wsum
      tmp[o + 3] = a / wsum
    }
  }

  const out = new Uint8Array(dw * dh * 4)
  const scaleY = sh / dh
  const filterY = Math.max(1, scaleY)
  const radiusY = 3 * filterY
  for (let dy = 0; dy < dh; dy++) {
    const center = (dy + 0.5) * scaleY - 0.5
    const j0 = Math.ceil(center - radiusY)
    const j1 = Math.floor(center + radiusY)
    const taps = []
    let wsum = 0
    for (let j = j0; j <= j1; j++) {
      const w = lanczos3((j - center) / filterY)
      if (w === 0) continue
      const cj = j < 0 ? 0 : j >= sh ? sh - 1 : j
      taps.push([cj, w])
      wsum += w
    }
    if (wsum === 0) wsum = 1
    for (let dx = 0; dx < dw; dx++) {
      let r = 0
      let g = 0
      let b = 0
      let a = 0
      for (const [j, w] of taps) {
        const k = (j * dw + dx) * 4
        r += tmp[k] * w
        g += tmp[k + 1] * w
        b += tmp[k + 2] * w
        a += tmp[k + 3] * w
      }
      const o = (dy * dw + dx) * 4
      out[o] = clampByte(r / wsum)
      out[o + 1] = clampByte(g / wsum)
      out[o + 2] = clampByte(b / wsum)
      out[o + 3] = clampByte(a / wsum)
    }
  }
  return out
}

/* ------------------------------ 枫叶裁剪 ------------------------------ */

// 在源图中定位红色枫叶（与原设计稿 1280 坐标下 x≈186..509, y≈624..980 的裁剪一致），
// 按尺寸比例外扩 25/1280 的留白后返回裁剪区域。
function detectLeafCrop(src) {
  let minX = src.width
  let minY = src.height
  let maxX = -1
  let maxY = -1
  for (let y = 0; y < src.height; y++) {
    for (let x = 0; x < src.width; x++) {
      const k = (y * src.width + x) * 4
      const r = src.rgba[k]
      const g = src.rgba[k + 1]
      const b = src.rgba[k + 2]
      if (r > 150 && r - b > 50 && r - g > 20) {
        if (x < minX) minX = x
        if (x > maxX) maxX = x
        if (y < minY) minY = y
        if (y > maxY) maxY = y
      }
    }
  }
  if (maxX < 0) throw new Error('未能从 logo.png 中定位红色枫叶区域')
  const pad = Math.round((Math.min(src.width, src.height) * 25) / 1280)
  const x0 = Math.max(0, minX - pad)
  const y0 = Math.max(0, minY - pad)
  const x1 = Math.min(src.width, maxX + pad + 1)
  const y1 = Math.min(src.height, maxY + pad + 1)
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 }
}

function cropRgba(src, rect) {
  const out = new Uint8Array(rect.w * rect.h * 4)
  for (let y = 0; y < rect.h; y++) {
    const start = ((rect.y + y) * src.width + rect.x) * 4
    out.set(src.rgba.subarray(start, start + rect.w * 4), y * rect.w * 4)
  }
  return out
}

/* ------------------------------ 圆角方块合成 ------------------------------ */

// 圆角矩形有符号距离场：内部为负、边界为 0、外部为正。
function roundedBoxSdf(px, py, cx, cy, half, radius) {
  const qx = Math.abs(px - cx) - (half - radius)
  const qy = Math.abs(py - cy) - (half - radius)
  const ax = Math.max(qx, 0)
  const ay = Math.max(qy, 0)
  return Math.hypot(ax, ay) + Math.min(Math.max(qx, qy), 0) - radius
}

// 由 SDF 近似像素覆盖率，得到平滑的圆角抗锯齿边缘。
const coverage = (sd) => clamp01(0.5 - sd)

function composeTile({ size, insetFrac, radiusFrac, borderFrac, illFrac, source, crop }) {
  const inset = Math.round(size * insetFrac)
  const radius = Math.round(size * radiusFrac)
  const borderWidth = Math.max(1, Math.round(size * borderFrac))
  const box = size - inset * 2
  const inner = Math.round(box * illFrac)
  const off = Math.floor((size - inner) / 2)

  const cropRect = crop ? { x: crop.x, y: crop.y, w: crop.w, h: crop.h } : { x: 0, y: 0, w: source.width, h: source.height }
  const ill = resizeRgba(cropRgba(source, cropRect), cropRect.w, cropRect.h, inner, inner)

  const cx = size / 2
  const cy = size / 2
  const half = box / 2
  const innerHalf = half - borderWidth
  const innerRadius = Math.max(0, radius - borderWidth)

  const out = Buffer.alloc(size * size * 4)
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const px = x + 0.5
      const py = y + 0.5
      const covOuter = coverage(roundedBoxSdf(px, py, cx, cy, half, radius))
      const covInner = borderWidth > 0 ? coverage(roundedBoxSdf(px, py, cx, cy, innerHalf, innerRadius)) : covOuter

      let r = WHITE[0]
      let g = WHITE[1]
      let b = WHITE[2]
      const ix = x - off
      const iy = y - off
      if (ix >= 0 && ix < inner && iy >= 0 && iy < inner) {
        const k = (iy * inner + ix) * 4
        r = ill[k]
        g = ill[k + 1]
        b = ill[k + 2]
      }

      // 淡描边绘制在圆角方块内侧最外圈（白色底/插画之上）。
      const t = covOuter > 1e-6 ? clamp01((covOuter - covInner) / covOuter) : 0
      const o = (y * size + x) * 4
      out[o] = clampByte(r * (1 - t) + BORDER_COLOR[0] * t)
      out[o + 1] = clampByte(g * (1 - t) + BORDER_COLOR[1] * t)
      out[o + 2] = clampByte(b * (1 - t) + BORDER_COLOR[2] * t)
      out[o + 3] = Math.round(covOuter * 255)
    }
  }
  return { rgba: out, inner, off, inset, radius, borderWidth }
}

/* ------------------------------ 主流程 ------------------------------ */

const source = decodePng(SOURCE_FILE)
if (source.width < 512 || source.height < 512) {
  throw new Error(`resources/logo.png 尺寸过小（${source.width}x${source.height}），至少需要 512x512`)
}

function writePng(file, size, rgba) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, encodePng(size, size, rgba))
  console.log('wrote', path.relative(root, file).replace(/\\/g, '/'), `(${size}x${size} RGBA)`)
}

const icon = composeTile({ ...ICON_SPEC, source, crop: null })
writePng(ICON_FILE, ICON_SPEC.size, icon.rgba)

const leafCrop = detectLeafCrop(source)
console.log(
  'leaf crop',
  `x=${leafCrop.x}..${leafCrop.x + leafCrop.w - 1} y=${leafCrop.y}..${leafCrop.y + leafCrop.h - 1}`,
  `(${leafCrop.w}x${leafCrop.h})`
)
const tray = composeTile({ ...TRAY_SPEC, source, crop: leafCrop })
writePng(TRAY_FILE, TRAY_SPEC.size, tray.rgba)
