import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import crypto from 'node:crypto'
import type { ReceiveFilesDialogData, TransferFileMeta, TransferInfo } from '@shared/types'
import { PORTS } from '@shared/types'
import { deriveFileKey } from './crypto'
import { CHUNK_PLAIN, SealedReader, SealedWriter, readHeaderLine, writeHeaderLine } from './dataChannel'
import {
  MAX_FILE_SIZE,
  formatBytes,
  freeSpaceBytes,
  isDangerousFile,
  sanitizeRelPath,
  uniquePath
} from './fileSecurity'
import type { ControlServer, Peer } from './controlServer'
import type { SessionGuard } from './sessionGuard'
import type { Store } from './store'

interface OutFile {
  idx: number
  path: string
  name: string
  relPath: string
  size: number
}

interface OutTask {
  info: TransferInfo
  files: OutFile[]
  received: Map<number, Set<number>>
  sha?: string[]
  resolveAccept?: (accept: { ok: boolean; reason?: string; message?: string; chunks: Map<number, Set<number>> }) => void
  resolveVerified?: (v: { ok: boolean; message?: string }) => void
  canceled: boolean
  startedAt: number
  lastBytes: number
  lastAt: number
}

interface InFile {
  idx: number
  name: string
  relPath: string
  size: number
  mime?: string
  partPath: string
  chunks: Set<number>
  bytes: number
  fd: number | null
  finalized: boolean
  shaExpected?: string
  finalPath?: string
}

interface InTask {
  info: TransferInfo
  files: InFile[]
  saveDir: string
  socket: net.Socket | null
  canceled: boolean
  startedAt: number
  lastBytes: number
  lastAt: number
  finishRequested: boolean
}

export interface SendResult {
  ok: boolean
  message?: string
}

type AskReceive = (data: ReceiveFilesDialogData) => Promise<boolean>

function mimeOf(name: string): string {
  const ext = path.extname(name).toLowerCase()
  const map: Record<string, string> = {
    '.pdf': 'application/pdf',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.gif': 'image/gif',
    '.webp': 'image/webp',
    '.mp4': 'video/mp4',
    '.mp3': 'audio/mpeg',
    '.zip': 'application/zip',
    '.txt': 'text/plain',
    '.doc': 'application/msword',
    '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    '.xls': 'application/vnd.ms-excel',
    '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    '.ppt': 'application/vnd.ms-powerpoint',
    '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    '.apk': 'application/vnd.android.package-archive'
  }
  return map[ext] ?? 'application/octet-stream'
}

export class TransferManager extends EventEmitter {
  private dataServer: net.Server | null = null
  private out = new Map<string, OutTask>()
  private incoming = new Map<string, InTask>()
  private askReceive: AskReceive | null = null
  private emitTimer: NodeJS.Timeout | null = null

  constructor(
    private control: ControlServer,
    private store: Store,
    private guard: SessionGuard
  ) {
    super()
  }

  setAskReceive(fn: AskReceive): void {
    this.askReceive = fn
  }

  start(): Promise<void> {
    return new Promise((resolve, reject) => {
      const server = net.createServer((socket) => this.onDataSocket(socket))
      server.on('error', (err) => reject(err))
      server.listen(PORTS.data, '0.0.0.0', () => {
        this.dataServer = server
        resolve()
      })
    })
  }

  stop(): void {
    this.dataServer?.close()
    this.dataServer = null
    for (const t of this.out.values()) t.canceled = true
    for (const t of this.incoming.values()) {
      t.socket?.destroy()
      for (const f of t.files) {
        if (f.fd !== null) {
          try {
            fs.closeSync(f.fd)
          } catch {
            /* ignore */
          }
        }
      }
    }
    if (this.emitTimer) clearInterval(this.emitTimer)
  }

  listTransfers(): TransferInfo[] {
    return this.store.transfers
  }

  private partDir(saveDir: string): string {
    const dir = path.join(saveDir, '.fengli-part')
    fs.mkdirSync(dir, { recursive: true })
    return dir
  }

  /* ------------------------------ 接收 ------------------------------ */

  /**
   * 手机发起接收任务（file.offer）。
   * 【安全校验点】file.offer 属建任务指令：中间层已校验 taskId 未被其他设备占用，
   * 本方法在任务真正建立时完成 taskId ↔ peer.deviceId 的强制绑定。
   */
  async handleOffer(peer: Peer, msg: Record<string, unknown>): Promise<void> {
    const deviceId = peer.deviceId ?? ''
    const deviceName = peer.name ?? '手机'
    const taskId = String(msg.taskId ?? '')
    const rawFiles = Array.isArray(msg.files) ? (msg.files as TransferFileMeta[]) : []
    if (!taskId || rawFiles.length === 0) return
    const totalSize = Number(msg.totalSize ?? rawFiles.reduce((a, f) => a + Number(f.size ?? 0), 0))
    const saveDir = this.store.settings.receiveDir
    fs.mkdirSync(saveDir, { recursive: true })

    const prepared: {
      meta: TransferFileMeta
      relPath: string
      resume?: { partPath: string; receivedChunks: number[] }
    }[] = []
    const dangerous: string[] = []
    for (const f of rawFiles) {
      const name = String(f.name ?? 'file')
      const size = Number(f.size ?? 0)
      if (size > MAX_FILE_SIZE) {
        this.emit('log', 'warn', `拒绝超限文件 ${name}`)
        this.control.sendToDevice(deviceId, {
          t: 'file.accept',
          taskId,
          ok: false,
          reason: 'too_large',
          message: `文件「${name}」超过 20 GB 上限，建议分卷后发送。`
        })
        return
      }
      const rel = sanitizeRelPath(f.relPath, name)
      if (!rel) {
        this.control.sendToDevice(deviceId, {
          t: 'file.accept',
          taskId,
          ok: false,
          reason: 'bad_name',
          message: '文件名包含不安全路径，已被拒绝。'
        })
        return
      }
      if (isDangerousFile(name)) dangerous.push(name)
      const resume = this.store.findResumeFile(deviceId, name, size)
      prepared.push({ meta: { idx: Number(f.idx ?? prepared.length), name, size, mime: f.mime }, relPath: rel, resume })
    }

    const free = freeSpaceBytes(saveDir)
    if (free > 0 && free < totalSize + 256 * 1024 * 1024) {
      this.control.sendToDevice(deviceId, {
        t: 'file.accept',
        taskId,
        ok: false,
        reason: 'no_space',
        message: `接收目录空间不足：还需 ${formatBytes(totalSize)}，当前剩余 ${formatBytes(free)}。`
      })
      return
    }

    const trusted = this.store.findDevice(deviceId)
    const auto = this.store.settings.autoAcceptFile && !!trusted && dangerous.length === 0
    let allow = auto
    if (!allow) {
      const dialog: ReceiveFilesDialogData = {
        taskId,
        deviceId,
        deviceName,
        files: prepared.map((p) => ({ ...p.meta, relPath: p.relPath })),
        totalSize,
        saveDir,
        dangerous,
        freeSpace: free
      }
      allow = this.askReceive ? await this.askReceive(dialog) : false
    }
    if (!allow) {
      this.control.sendToDevice(deviceId, {
        t: 'file.accept',
        taskId,
        ok: false,
        reason: 'denied',
        message: '对方拒绝了本次文件接收。'
      })
      return
    }

    const task: InTask = {
      info: {
        taskId,
        direction: 'in',
        deviceId,
        deviceName,
        files: prepared.map((p) => ({ ...p.meta, relPath: p.relPath })),
        totalSize,
        transferred: 0,
        status: 'active',
        createdAt: Date.now(),
        saveDir
      },
      files: prepared.map((p) => {
        const partPath = p.resume?.partPath ?? path.join(this.partDir(saveDir), `${taskId}-${p.meta.idx}.part`)
        if (!fs.existsSync(partPath)) fs.writeFileSync(partPath, Buffer.alloc(0))
        const totalChunks = Math.ceil(p.meta.size / CHUNK_PLAIN)
        const chunks = new Set((p.resume?.receivedChunks ?? []).filter((c) => c >= 0 && c < totalChunks))
        let bytes = 0
        for (const c of chunks) {
          bytes += c === totalChunks - 1 ? p.meta.size - c * CHUNK_PLAIN : CHUNK_PLAIN
        }
        return {
          idx: p.meta.idx,
          name: p.meta.name,
          relPath: p.relPath,
          size: p.meta.size,
          mime: p.meta.mime,
          partPath,
          chunks,
          bytes,
          fd: null,
          finalized: false
        }
      }),
      saveDir,
      socket: null,
      canceled: false,
      startedAt: Date.now(),
      lastBytes: 0,
      lastAt: Date.now(),
      finishRequested: false
    }
    // 【安全校验点】接收任务建立即强制绑定 taskId ↔ 发起方 peer.deviceId。
    // 绑定失败说明该 taskId 已被另一台设备占用，直接拒绝，防止任务被抢占 / 覆盖。
    if (!this.guard.bind('transfer', taskId, deviceId)) {
      this.control.sendToDevice(deviceId, {
        t: 'file.accept',
        taskId,
        ok: false,
        reason: 'denied',
        message: '该传输任务已被其他设备占用。'
      })
      return
    }

    this.incoming.set(taskId, task)
    this.store.upsertTransfer(task.info)
    this.emit('transfer', task.info)
    this.control.sendToDevice(deviceId, {
      t: 'file.accept',
      taskId,
      ok: true,
      files: prepared.map((p, i) => ({ idx: p.meta.idx, chunks: [...task.files[i].chunks].sort((a, b) => a - b) }))
    })
  }

  private onDataSocket(socket: net.Socket): void {
    socket.on('error', () => socket.destroy())
    ;(async () => {
      const header = await readHeaderLine(socket)
      if (header.t !== 'file.data') {
        socket.destroy()
        return
      }
      const taskId = String(header.taskId ?? '')
      const deviceId = String(header.deviceId ?? '')
      const task = this.incoming.get(taskId)
      const session = this.control.sessionOf(deviceId)
      if (!task || !session || task.info.deviceId !== deviceId) {
        socket.destroy()
        return
      }
      // TODO(安全，待办)：数据通道的 deviceId 来自未认证的 header，属于自报身份。
      // 攻击者只要知道 taskId + 属主 deviceId，就能连上本端口占位 task.socket，
      // 断开时触发 markIncomingFailed，中断他人传输（DoS）。
      // 计划修复：增加 socket.remoteAddress 与 control.sessionOf(deviceId).ip 的比对
      // （注意去掉 ::ffff: 前缀），不一致直接 destroy 并记录安全告警。
      // 未改动原因：需先确认手机侧数据连接与控制连接的源 IP 在多网卡场景下始终一致。
      task.socket = socket
      socket.on('close', () => {
        if (!task.finishRequested && task.info.status === 'active' && !task.canceled) {
          this.markIncomingFailed(task, '网络中断，文件已保留，可重新发送续传。')
        }
      })
      const key = deriveFileKey(session.key, session.sessionId, taskId)
      const reader = new SealedReader(socket, key)
      for await (const payload of reader.frames()) {
        await this.onChunkFrame(task, payload)
        if (task.canceled) break
      }
    })().catch(() => socket.destroy())
  }

  private markIncomingFailed(task: InTask, message: string): void {
    if (task.info.status !== 'active') return
    for (const f of task.files) {
      if (f.fd !== null) {
        try {
          fs.closeSync(f.fd)
        } catch {
          /* ignore */
        }
        f.fd = null
      }
    }
    task.info.status = 'failed'
    task.info.message = message
    task.socket?.destroy()
    this.store.upsertTransfer(task.info)
    this.emit('transfer', task.info)
    const remaining = task.files.filter((f) => !f.finalized && fs.existsSync(f.partPath))
    if (remaining.length > 0) {
      this.store.putResumeTask({
        taskId: task.info.taskId,
        direction: 'in',
        deviceId: task.info.deviceId,
        files: remaining.map((f) => ({
          idx: f.idx,
          name: f.name,
          relPath: f.relPath,
          size: f.size,
          partPath: f.partPath,
          receivedChunks: [...f.chunks]
        })),
        updatedAt: Date.now()
      })
    }
  }

  private async onChunkFrame(task: InTask, payload: Buffer): Promise<void> {
    if (payload.length < 12) return
    const idx = payload.readUInt32BE(0)
    const offset = Number(payload.readBigUInt64BE(4))
    const data = payload.subarray(12)
    const file = task.files.find((f) => f.idx === idx)
    if (!file) return
    // 校验帧确实属于该文件：密钥解出的数据由 GCM 保证，若密钥不匹配 open 会失败；
    // 这里读到的是已解密数据，因此仅校验偏移与大小。
    if (offset + data.length > file.size) return
    if (file.fd === null) {
      if (!fs.existsSync(file.partPath)) fs.writeFileSync(file.partPath, Buffer.alloc(0))
      file.fd = fs.openSync(file.partPath, 'r+')
    }
    fs.writeSync(file.fd, data, 0, data.length, offset)
    const chunkIdx = Math.floor(offset / CHUNK_PLAIN)
    if (!file.chunks.has(chunkIdx)) {
      file.chunks.add(chunkIdx)
      file.bytes += data.length
      task.info.transferred = task.files.reduce((a, f) => a + f.bytes, 0)
    }
    const now = Date.now()
    if (now - task.lastAt >= 500) {
      task.info.speed = Math.round(((task.info.transferred - task.lastBytes) * 1000) / (now - task.lastAt))
      task.lastBytes = task.info.transferred
      task.lastAt = now
      this.control.sendToDevice(task.info.deviceId, {
        t: 'file.progress',
        taskId: task.info.taskId,
        received: task.info.transferred,
        total: task.info.totalSize,
        speed: task.info.speed
      })
      this.emit('transfer', task.info)
      this.persistProgress()
    }
  }

  private persistProgress(): void {
    for (const task of this.incoming.values()) {
      if (task.info.status !== 'active') continue
      this.store.upsertTransfer(task.info)
    }
  }

  /**
   * 校验并落盘（file.finish）。
   * 【安全校验点】file.finish 属强绑定指令：只有任务绑定的发起方 deviceId 才能触发落盘，
   * 其他设备伪造 taskId 的指令已在分发中间层被丢弃，不会进入本方法。
   */
  async handleFinish(peer: Peer, msg: Record<string, unknown>): Promise<void> {
    const taskId = String(msg.taskId ?? '')
    const task = this.incoming.get(taskId)
    if (!task) return
    task.finishRequested = true
    const shas = new Map<number, string>()
    if (Array.isArray(msg.shas)) {
      for (const s of msg.shas as { idx: number; sha256: string }[]) shas.set(Number(s.idx), String(s.sha256))
    }
    // 等待数据全部到达（最多 20 秒）
    const deadline = Date.now() + 20_000
    while (Date.now() < deadline) {
      const allBytes = task.files.every((f) => f.bytes >= f.size || f.size === 0)
      if (allBytes) break
      await new Promise((r) => setTimeout(r, 150))
    }
    let ok = true
    let message = ''
    for (const f of task.files) {
      const hasher = crypto.createHash('sha256')
      const stream = fs.createReadStream(f.partPath)
      try {
        await new Promise<void>((resolve, reject) => {
          stream.on('data', (d) => hasher.update(d))
          stream.on('end', () => resolve())
          stream.on('error', (e) => reject(e))
        })
        const sha = hasher.digest('hex')
        const expected = shas.get(f.idx)
        if (expected && sha !== expected) {
          ok = false
          message = `文件「${f.name}」校验失败，已保留临时文件，可重新发送。`
          break
        }
        if (f.bytes < f.size) {
          ok = false
          message = `文件「${f.name}」传输不完整。`
          break
        }
      } catch {
        ok = false
        message = `文件「${f.name}」写入失败。`
        break
      }
    }
    if (ok) {
      for (const f of task.files) {
        if (f.fd !== null) {
          try {
            fs.closeSync(f.fd)
          } catch {
            /* ignore */
          }
          f.fd = null
        }
        const finalPath = uniquePath(task.saveDir, f.relPath)
        try {
          fs.renameSync(f.partPath, finalPath)
          f.finalPath = finalPath
          f.finalized = true
        } catch {
          ok = false
          message = `文件「${f.name}」保存失败。`
          break
        }
      }
    }
    this.control.sendToDevice(task.info.deviceId, { t: 'file.verified', taskId, ok, message })
    if (ok) {
      task.info.status = 'done'
      task.info.transferred = task.info.totalSize
      task.info.message = undefined
      this.store.upsertTransfer(task.info)
      this.emit('transfer', task.info)
      this.store.removeResumeByPartPaths(task.files.map((f) => f.partPath))
    } else {
      this.markIncomingFailed(task, message)
    }
    // 【安全校验点】任务进入终态即解除绑定：后续携带该 taskId 的指令一律被中间层拒绝，
    // 同一设备若要续传需重新 file.offer 并重新绑定。
    this.guard.unbind('transfer', taskId)
  }

  /**
   * 取消任务（file.cancel）。
   * 【安全校验点】file.cancel 属强绑定指令：来源鉴权由分发中间层统一完成，
   * 本方法内不再做身份判断；本机主动取消（cancelTask）不经过中间层，不受影响。
   */
  handleCancel(peer: Peer, msg: Record<string, unknown>): void {
    const taskId = String(msg.taskId ?? '')
    const inTask = this.incoming.get(taskId)
    if (inTask) {
      inTask.canceled = true
      inTask.socket?.destroy()
      for (const f of inTask.files) {
        if (f.fd !== null) {
          try {
            fs.closeSync(f.fd)
          } catch {
            /* ignore */
          }
          f.fd = null
        }
        try {
          fs.rmSync(f.partPath, { force: true })
        } catch {
          /* ignore */
        }
      }
      inTask.info.status = 'canceled'
      inTask.info.message = String(msg.reason ?? '已取消')
      this.store.upsertTransfer(inTask.info)
      this.emit('transfer', inTask.info)
      this.store.removeResumeByPartPaths(inTask.files.map((f) => f.partPath))
      this.incoming.delete(taskId)
      // 【安全校验点】任务被移除即解除绑定，避免残留绑定继续放行后续指令
      this.guard.unbind('transfer', taskId)
    }
    const outTask = this.out.get(taskId)
    if (outTask) {
      outTask.canceled = true
      outTask.info.status = 'canceled'
      outTask.info.message = String(msg.reason ?? '对方取消')
      this.store.upsertTransfer(outTask.info)
      this.emit('transfer', outTask.info)
      outTask.resolveVerified?.({ ok: false, message: '对方取消' })
    }
  }

  /**
   * 手机应答接收（file.accept）。
   * 【安全校验点】强绑定指令：只有 sendFiles 时绑定的目标 deviceId 才能应答，
   * 其他设备的伪造应答（可诱导跳过数据块 / 伪造拒绝）在中间层即被丢弃。
   */
  handleAccept(peer: Peer, msg: Record<string, unknown>): void {
    const taskId = String(msg.taskId ?? '')
    const task = this.out.get(taskId)
    if (!task) return
    if (!msg.ok) {
      task.resolveAccept?.({
        ok: false,
        reason: String(msg.reason ?? 'denied'),
        message: String(msg.message ?? '对方拒绝了接收。'),
        chunks: new Map()
      })
      return
    }
    const chunks = new Map<number, Set<number>>()
    if (Array.isArray(msg.files)) {
      for (const f of msg.files as { idx: number; chunks?: number[] }[]) {
        chunks.set(Number(f.idx), new Set((f.chunks ?? []).map(Number)))
      }
    }
    task.resolveAccept?.({ ok: true, chunks })
  }

  /**
   * 手机回传校验结果（file.verified）。
   * 【安全校验点】强绑定指令：伪造的「校验通过」会让发送端误判文件已完整送达，
   * 因此只有任务绑定的 deviceId 才能回传。
   */
  handleVerified(peer: Peer, msg: Record<string, unknown>): void {
    const taskId = String(msg.taskId ?? '')
    const task = this.out.get(taskId)
    if (!task) return
    task.resolveVerified?.({
      ok: Boolean(msg.ok),
      message: msg.message ? String(msg.message) : undefined
    })
  }

  /**
   * 手机上报接收进度（file.progress）。
   * 【安全校验点】强绑定指令：其他设备伪造进度会污染发送端统计与持久化记录。
   */
  handleProgress(peer: Peer, msg: Record<string, unknown>): void {
    const taskId = String(msg.taskId ?? '')
    const task = this.out.get(taskId)
    if (!task) return
    task.info.transferred = Number(msg.received ?? 0)
    task.info.speed = Number(msg.speed ?? 0)
    this.store.upsertTransfer(task.info)
    this.emit('transfer', task.info)
  }

  /* ------------------------------ 发送 ------------------------------ */

  private collectFiles(pathsIn: string[]): OutFile[] {
    const files: OutFile[] = []
    let idx = 0
    const pushFile = (abs: string, name: string, rel: string): void => {
      try {
        const st = fs.statSync(abs)
        if (!st.isFile() || st.size > MAX_FILE_SIZE) return
        files.push({ idx: idx++, path: abs, name, relPath: rel, size: st.size })
      } catch {
        /* ignore */
      }
    }
    for (const p of pathsIn) {
      const st = fs.statSync(p)
      if (st.isDirectory()) {
        const baseName = path.basename(p)
        const walk = (dir: string, relDir: string): void => {
          for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
            if (ent.isSymbolicLink()) continue
            const abs = path.join(dir, ent.name)
            const rel = relDir ? `${relDir}/${ent.name}` : ent.name
            if (ent.isDirectory()) walk(abs, rel)
            else if (ent.isFile()) pushFile(abs, ent.name, `${baseName}/${rel}`)
          }
        }
        walk(p, '')
      } else if (st.isFile()) {
        pushFile(p, path.basename(p), path.basename(p))
      }
    }
    return files
  }

  async sendFiles(deviceId: string, pathsIn: string[]): Promise<SendResult> {
    const peer = this.control.findPeerByDevice(deviceId)
    const session = this.control.sessionOf(deviceId)
    if (!peer || !session) return { ok: false, message: '手机尚未连接。' }
    const files = this.collectFiles(pathsIn)
    if (files.length === 0) return { ok: false, message: '没有可发送的文件。' }
    const totalSize = files.reduce((a, f) => a + f.size, 0)
    const taskId = crypto.randomUUID()
    // 【安全校验点】发送任务建立即强制绑定 taskId ↔ 目标 deviceId：
    // 之后手机侧回传的 file.accept / file.verified / file.progress / file.cancel 必须来自该设备。
    this.guard.bind('transfer', taskId, deviceId)
    const deviceName = this.store.findDevice(deviceId)?.name ?? peer.name ?? '手机'
    const info: TransferInfo = {
      taskId,
      direction: 'out',
      deviceId,
      deviceName,
      files: files.map((f) => ({ idx: f.idx, name: f.name, size: f.size, relPath: f.relPath, mime: mimeOf(f.name) })),
      totalSize,
      transferred: 0,
      status: 'waiting',
      createdAt: Date.now()
    }
    const task: OutTask = {
      info,
      files,
      received: new Map(),
      canceled: false,
      startedAt: Date.now(),
      lastBytes: 0,
      lastAt: Date.now()
    }
    this.out.set(taskId, task)
    this.store.upsertTransfer(info)
    this.emit('transfer', info)
    return this.runOutTask(task)
  }

  async retryTask(taskId: string): Promise<SendResult> {
    const task = this.out.get(taskId)
    if (!task) return { ok: false, message: '该任务已结束，请重新选择文件发送。' }
    if (task.info.status === 'active' || task.info.status === 'waiting') {
      return { ok: false, message: '任务仍在进行中。' }
    }
    task.info.status = 'waiting'
    task.info.message = undefined
    task.info.transferred = 0
    task.info.speed = 0
    task.received.clear()
    this.store.upsertTransfer(task.info)
    this.emit('transfer', task.info)
    return this.runOutTask(task)
  }

  private async runOutTask(task: OutTask): Promise<SendResult> {
    const { info } = task
    const session = this.control.sessionOf(info.deviceId)
    const peer = this.control.findPeerByDevice(info.deviceId)
    if (!session || !peer) {
      info.status = 'failed'
      info.message = '手机尚未连接。'
      this.store.upsertTransfer(info)
      this.emit('transfer', info)
      return { ok: false, message: info.message }
    }
    task.canceled = false
    task.lastBytes = 0
    task.lastAt = Date.now()

    const accept = await new Promise<{ ok: boolean; reason?: string; message?: string; chunks: Map<number, Set<number>> }>(
      (resolve) => {
        const timer = setTimeout(() => {
          resolve({ ok: false, reason: 'timeout', message: '对方未响应接收请求。', chunks: new Map() })
        }, 60_000)
        task.resolveAccept = (v) => {
          clearTimeout(timer)
          resolve(v)
        }
        this.control.sendToDevice(info.deviceId, {
          t: 'file.offer',
          taskId: info.taskId,
          files: info.files,
          totalSize: info.totalSize
        })
      }
    )
    if (!accept.ok) {
      info.status = 'failed'
      info.message = accept.message ?? '对方拒绝接收。'
      this.store.upsertTransfer(info)
      this.emit('transfer', info)
      return { ok: false, message: info.message }
    }
    info.status = 'active'
    this.emit('transfer', info)

    const socket = net.createConnection({ host: session.ip, port: session.dataPort ?? PORTS.data })
    const connected = await new Promise<boolean>((resolve) => {
      socket.once('connect', () => resolve(true))
      socket.once('error', () => resolve(false))
      setTimeout(() => resolve(false), 10_000)
    })
    if (!connected) {
      info.status = 'failed'
      info.message = '无法建立数据传输连接，请检查网络。'
      this.store.upsertTransfer(info)
      this.emit('transfer', info)
      return { ok: false, message: info.message }
    }
    try {
      await writeHeaderLine(socket, { t: 'file.data', taskId: info.taskId, deviceId: 'pc', proto: 1 })
      const hashes: { idx: number; sha256: string }[] = []
      const dataKey = deriveFileKey(session.key, session.sessionId, info.taskId)
      const writer = new SealedWriter(socket, dataKey)
      for (const file of task.files) {
        if (task.canceled) throw new Error('已取消')
        const skip = accept.chunks.get(file.idx) ?? new Set<number>()
        const hasher = crypto.createHash('sha256')
        const fd = fs.openSync(file.path, 'r')
        try {
          let offset = 0
          const buf = Buffer.alloc(CHUNK_PLAIN)
          while (offset < file.size) {
            const len = Math.min(CHUNK_PLAIN, file.size - offset)
            const read = fs.readSync(fd, buf, 0, len, offset)
            if (read <= 0) break
            const data = buf.subarray(0, read)
            hasher.update(data)
            const chunkIdx = Math.floor(offset / CHUNK_PLAIN)
            if (!skip.has(chunkIdx)) {
              const header = Buffer.alloc(12)
              header.writeUInt32BE(file.idx, 0)
              header.writeBigUInt64BE(BigInt(offset), 4)
              await writer.write(Buffer.concat([header, data]))
              info.transferred += read
              const now = Date.now()
              if (now - task.lastAt >= 400) {
                info.speed = Math.round(((info.transferred - task.lastBytes) * 1000) / (now - task.lastAt))
                task.lastBytes = info.transferred
                task.lastAt = now
                this.emit('transfer', info)
              }
            } else {
              info.transferred += read
            }
            offset += read
          }
        } finally {
          fs.closeSync(fd)
        }
        hashes.push({ idx: file.idx, sha256: hasher.digest('hex') })
      }
      await new Promise<void>((resolve) => socket.end(() => resolve()))
      const verified = await new Promise<{ ok: boolean; message?: string }>((resolve) => {
        const timer = setTimeout(() => resolve({ ok: false, message: '等待校验结果超时。' }), 60_000)
        task.resolveVerified = (v) => {
          clearTimeout(timer)
          resolve(v)
        }
        this.control.sendToDevice(info.deviceId, { t: 'file.finish', taskId: info.taskId, shas: hashes })
      })
      info.transferred = info.totalSize
      info.status = verified.ok ? 'done' : 'failed'
      info.message = verified.message
      this.store.upsertTransfer(info)
      this.emit('transfer', info)
      return { ok: verified.ok, message: verified.message }
    } catch (e) {
      if (task.canceled) {
        info.status = 'canceled'
        info.message = '已取消'
      } else {
        info.status = 'failed'
        info.message = (e as Error).message || '传输失败，可点击重试续传。'
        // 不断开接收端临时文件：让接收端保留分片以便重试续传
      }
      this.store.upsertTransfer(info)
      this.emit('transfer', info)
      return { ok: false, message: info.message }
    } finally {
      socket.destroy()
      if (info.status === 'done' || info.status === 'canceled') {
        this.out.delete(info.taskId)
        // 【安全校验点】发送任务移除即解除绑定；failed 状态保留绑定以便 retryTask 续传
        this.guard.unbind('transfer', info.taskId)
      }
    }
  }

  cancelTask(taskId: string, reason = '本机取消传输'): void {
    const inTask = this.incoming.get(taskId)
    const outTask = this.out.get(taskId)
    const deviceId = inTask?.info.deviceId ?? outTask?.info.deviceId
    if (deviceId) {
      this.control.sendToDevice(deviceId, { t: 'file.cancel', taskId, reason })
    }
    this.handleCancel({} as Peer, { taskId, reason })
  }

  failByDevice(deviceId: string): void {
    for (const task of this.incoming.values()) {
      if (task.info.deviceId !== deviceId || task.info.status !== 'active') continue
      task.info.status = 'failed'
      task.info.message = '连接已断开，任务已暂停。'
      this.store.upsertTransfer(task.info)
      this.emit('transfer', task.info)
    }
    for (const task of this.out.values()) {
      if (task.info.deviceId !== deviceId) continue
      task.canceled = true
      task.resolveVerified?.({ ok: false, message: '连接已断开' })
      task.resolveAccept?.({ ok: false, reason: 'disconnected', message: '连接已断开', chunks: new Map() })
    }
  }
}
