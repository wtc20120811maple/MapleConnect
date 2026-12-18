/**
 * 轻量 Annex-B H.264 解析：从关键帧中提取 SPS 生成 WebCodecs 的 codec 字符串，
 * 并在分辨率变化时提供 codedWidth/codedHeight 供重新配置解码器。
 */

export interface AvcStreamInfo {
  codec: string
  width: number
  height: number
  profileIdc: number
  levelIdc: number
}

interface NalUnit {
  data: Uint8Array
}

export function extractNalUnits(data: Uint8Array): Uint8Array[] {
  const units: Uint8Array[] = []
  let start = -1
  let i = 0
  while (i + 2 < data.length) {
    if (data[i] === 0 && data[i + 1] === 0) {
      let scLen = 0
      if (data[i + 2] === 1) scLen = 3
      else if (i + 3 < data.length && data[i + 2] === 0 && data[i + 3] === 1) scLen = 4
      if (scLen > 0) {
        if (start >= 0) units.push(data.subarray(start, i))
        i += scLen
        start = i
        continue
      }
    }
    i += 1
  }
  if (start >= 0 && start < data.length) units.push(data.subarray(start))
  return units
}

function removeEmulationPrevention(nal: Uint8Array): Uint8Array {
  const out = new Uint8Array(nal.length)
  let j = 0
  let zeros = 0
  for (let i = 0; i < nal.length; i += 1) {
    const b = nal[i]
    if (zeros >= 2 && b === 3) {
      zeros = 0
      continue
    }
    out[j] = b
    j += 1
    zeros = b === 0 ? zeros + 1 : 0
  }
  return out.subarray(0, j)
}

class BitReader {
  private bit = 0
  constructor(private readonly data: Uint8Array) {}

  u(n: number): number {
    let value = 0
    for (let i = 0; i < n; i += 1) {
      const byteIndex = this.bit >> 3
      if (byteIndex >= this.data.length) throw new RangeError('SPS truncated')
      const b = (this.data[byteIndex] >> (7 - (this.bit & 7))) & 1
      value = (value << 1) | b
      this.bit += 1
    }
    return value >>> 0
  }

  ue(): number {
    let zeros = 0
    while (this.u(1) === 0) {
      zeros += 1
      if (zeros > 31) throw new RangeError('invalid exp-golomb')
    }
    if (zeros === 0) return 0
    return this.u(zeros) + (1 << zeros) - 1
  }

  se(): number {
    const k = this.ue()
    return k & 1 ? (k + 1) >> 1 : -(k >> 1)
  }

  skip(n: number): void {
    this.bit += n
  }
}

function skipScalingList(reader: BitReader, size: number): void {
  let lastScale = 8
  let nextScale = 8
  for (let j = 0; j < size; j += 1) {
    if (nextScale !== 0) {
      const delta = reader.se()
      nextScale = (lastScale + delta + 256) % 256
    }
    lastScale = nextScale === 0 ? lastScale : nextScale
  }
}

const HIGH_PROFILES = new Set([100, 110, 122, 244, 44, 83, 86, 118, 128, 138, 139, 134, 135])

export function parseSps(nal: Uint8Array): AvcStreamInfo | null {
  if (nal.length < 4 || (nal[0] & 0x1f) !== 7) return null
  try {
    const profileIdc = nal[1]
    const constraint = nal[2]
    const levelIdc = nal[3]
    const rbsp = removeEmulationPrevention(nal.subarray(1))
    const reader = new BitReader(rbsp)
    reader.u(8) // profile_idc
    reader.u(8) // constraint flags
    reader.u(8) // level_idc
    reader.ue() // seq_parameter_set_id
    let chromaFormatIdc = 1
    let separateColourPlaneFlag = 0
    if (HIGH_PROFILES.has(profileIdc)) {
      chromaFormatIdc = reader.ue()
      if (chromaFormatIdc === 3) separateColourPlaneFlag = reader.u(1)
      reader.ue() // bit_depth_luma_minus8
      reader.ue() // bit_depth_chroma_minus8
      reader.u(1) // qpprime_y_zero_transform_bypass_flag
      const scalingMatrixPresent = reader.u(1)
      if (scalingMatrixPresent) {
        const count = chromaFormatIdc !== 3 ? 8 : 12
        for (let i = 0; i < count; i += 1) {
          if (reader.u(1)) skipScalingList(reader, i < 6 ? 16 : 64)
        }
      }
    }
    reader.ue() // log2_max_frame_num_minus4
    const pocType = reader.ue()
    if (pocType === 0) {
      reader.ue() // log2_max_pic_order_cnt_lsb_minus4
    } else if (pocType === 1) {
      reader.u(1)
      reader.se()
      reader.se()
      const cycle = reader.ue()
      for (let i = 0; i < cycle; i += 1) reader.se()
    }
    reader.ue() // max_num_ref_frames
    reader.u(1) // gaps_in_frame_num_value_allowed_flag
    const picWidthInMbsMinus1 = reader.ue()
    const picHeightInMapUnitsMinus1 = reader.ue()
    const frameMbsOnlyFlag = reader.u(1)
    if (!frameMbsOnlyFlag) reader.u(1) // mb_adaptive_frame_field_flag
    reader.u(1) // direct_8x8_inference_flag
    let cropLeft = 0
    let cropRight = 0
    let cropTop = 0
    let cropBottom = 0
    if (reader.u(1)) {
      cropLeft = reader.ue()
      cropRight = reader.ue()
      cropTop = reader.ue()
      cropBottom = reader.ue()
    }
    const subWidthC = chromaFormatIdc === 3 || chromaFormatIdc === 0 ? 1 : 2
    const subHeightC = chromaFormatIdc === 1 ? 2 : 1
    const cropUnitX = chromaFormatIdc === 0 ? 1 : subWidthC
    const cropUnitY = chromaFormatIdc === 0 ? 1 : subHeightC * (2 - frameMbsOnlyFlag)
    const codedWidth = (picWidthInMbsMinus1 + 1) * 16
    const codedHeight = (picHeightInMapUnitsMinus1 + 1) * 16 * (2 - frameMbsOnlyFlag)
    const width = codedWidth - cropUnitX * (cropLeft + cropRight)
    const height = codedHeight - cropUnitY * (cropTop + cropBottom)
    if (width <= 0 || height <= 0) return null
    const hex2 = (v: number): string => v.toString(16).padStart(2, '0')
    return {
      codec: `avc1.${hex2(profileIdc)}${hex2(constraint & 0xff)}${hex2(levelIdc)}`,
      width,
      height,
      profileIdc,
      levelIdc
    }
  } catch {
    return null
  }
}

/** 从关键帧 Annex-B 数据中读取 SPS；若不含 SPS 返回 null。 */
export function readAvcStreamInfo(data: Uint8Array): AvcStreamInfo | null {
  for (const nal of extractNalUnits(data)) {
    if ((nal[0] & 0x1f) === 7) {
      const info = parseSps(nal)
      if (info) return info
    }
  }
  return null
}

export function containsVclNal(data: Uint8Array): boolean {
  for (const nal of extractNalUnits(data)) {
    const type = nal[0] & 0x1f
    if (type >= 1 && type <= 5) return true
  }
  return false
}
