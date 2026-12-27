import crypto from 'node:crypto'
import zlib from 'node:zlib'

/** 最小 ZIP 写入/校验实现，仅依赖 node:zlib，避免新增原生依赖 */

export interface ZipEntry {
  name: string
  data: Buffer | string
}

export interface ZipFileEntry {
  name: string
  size: number
  compressedSize: number
  crc: number
  method: number
  offset: number
  data?: Buffer
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let i = 0; i < 256; i++) {
    let c = i
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    table[i] = c >>> 0
  }
  return table
})()

export function crc32(buf: Buffer): number {
  let c = 0xffffffff
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

function dosDateTime(date: Date): { time: number; date: number } {
  const time = ((date.getHours() & 0x1f) << 11) | ((date.getMinutes() & 0x3f) << 5) | ((date.getSeconds() >> 1) & 0x1f)
  const d =
    (((date.getFullYear() - 1980) & 0x7f) << 9) | (((date.getMonth() + 1) & 0x0f) << 5) | (date.getDate() & 0x1f)
  return { time, date: d }
}

/** 生成 ZIP（deflate 优先，压缩无收益时用 store） */
export function createZip(entries: ZipEntry[], now = new Date()): Buffer {
  const { time, date } = dosDateTime(now)
  const locals: Buffer[] = []
  const centrals: Buffer[] = []
  let offset = 0

  for (const entry of entries) {
    const raw = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data, 'utf8')
    const name = Buffer.from(entry.name, 'utf8')
    const crc = crc32(raw)
    let method = 8
    let body: Buffer = zlib.deflateRawSync(raw, { level: 6 })
    if (body.length >= raw.length) {
      method = 0
      body = raw
    }

    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(0x0800, 6) // UTF-8 文件名
    local.writeUInt16LE(method, 8)
    local.writeUInt16LE(time, 10)
    local.writeUInt16LE(date, 12)
    local.writeUInt32LE(crc, 14)
    local.writeUInt32LE(body.length, 18)
    local.writeUInt32LE(raw.length, 22)
    local.writeUInt16LE(name.length, 26)
    local.writeUInt16LE(0, 28)
    locals.push(local, name, body)

    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE(20, 4)
    central.writeUInt16LE(20, 6)
    central.writeUInt16LE(0x0800, 8)
    central.writeUInt16LE(method, 10)
    central.writeUInt16LE(time, 12)
    central.writeUInt16LE(date, 14)
    central.writeUInt32LE(crc, 16)
    central.writeUInt32LE(body.length, 20)
    central.writeUInt32LE(raw.length, 24)
    central.writeUInt16LE(name.length, 28)
    central.writeUInt16LE(0, 30)
    central.writeUInt16LE(0, 32)
    central.writeUInt16LE(0, 34)
    central.writeUInt16LE(0, 36)
    central.writeUInt32LE(0, 38)
    central.writeUInt32LE(offset, 42)
    centrals.push(central, name)

    offset += local.length + name.length + body.length
  }

  const centralBuf = Buffer.concat(centrals)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(0, 4)
  eocd.writeUInt16LE(0, 6)
  eocd.writeUInt16LE(entries.length, 8)
  eocd.writeUInt16LE(entries.length, 10)
  eocd.writeUInt32LE(centralBuf.length, 12)
  eocd.writeUInt32LE(offset, 16)
  eocd.writeUInt16LE(0, 20)
  return Buffer.concat([...locals, centralBuf, eocd])
}

/** 回读校验：解析中央目录并逐个校验 CRC/大小（诊断包生成后必须调用） */
export function readZip(buf: Buffer, decompress = false): ZipFileEntry[] {
  const eocdOffset = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]))
  if (eocdOffset < 0) throw new Error('ZIP 结构无效：缺少 EOCD')
  const count = buf.readUInt16LE(eocdOffset + 10)
  const cdOffset = buf.readUInt32LE(eocdOffset + 16)
  const entries: ZipFileEntry[] = []
  let cursor = cdOffset
  for (let i = 0; i < count; i++) {
    if (buf.readUInt32LE(cursor) !== 0x02014b50) throw new Error('ZIP 中央目录损坏')
    const method = buf.readUInt16LE(cursor + 10)
    const crc = buf.readUInt32LE(cursor + 16)
    const compressedSize = buf.readUInt32LE(cursor + 20)
    const size = buf.readUInt32LE(cursor + 24)
    const nameLen = buf.readUInt16LE(cursor + 28)
    const extraLen = buf.readUInt16LE(cursor + 30)
    const commentLen = buf.readUInt16LE(cursor + 32)
    const offset = buf.readUInt32LE(cursor + 42)
    const name = buf.toString('utf8', cursor + 46, cursor + 46 + nameLen)
    const entry: ZipFileEntry = { name, size, compressedSize, crc, method, offset }
    if (decompress) {
      const localNameLen = buf.readUInt16LE(offset + 26)
      const localExtraLen = buf.readUInt16LE(offset + 28)
      const start = offset + 30 + localNameLen + localExtraLen
      const body = buf.subarray(start, start + compressedSize)
      const data = method === 8 ? zlib.inflateRawSync(body) : Buffer.from(body)
      if (data.length !== size) throw new Error(`ZIP 条目大小不一致：${name}`)
      if (crc32(data) !== crc) throw new Error(`ZIP 条目 CRC 不一致：${name}`)
      entry.data = data
    }
    entries.push(entry)
    cursor += 46 + nameLen + extraLen + commentLen
  }
  return entries
}

/** 生成 checksums.sha256 内容 */
export function checksumsOf(entries: { name: string; data: Buffer }[]): string {
  return entries
    .map((e) => `${crypto.createHash('sha256').update(e.data).digest('hex')}  ${e.name}`)
    .join('\n')
}
