import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { EventEmitter } from 'node:events'
import { PORTS, type PairingCodeInfo } from '@shared/types'

export interface BridgeStatus {
  clientRunning: boolean
  componentEnabled: boolean
  connectedDevices: number
  pairingCode: string | null
  expiresAt: string | null
  deviceName: string
  /** v2 只读扩展（插件按字段存在性判断，不硬依赖版本号） */
  bridgeVersion?: number
  codeState?: string
  codeHint?: string
  codeExpiresAt?: string | null
  activeCodes?: number
  lastPairResult?: {
    result: string
    at: string
    deviceNameMasked?: string
    failReason?: string
  } | null
  permSummary?: string[]
  /** 最近一次主动断开（session.kick.code），设备名已掩码 */
  lastKick?: {
    code: string
    reason: string
    at: string
    deviceNameMasked?: string
  } | null
}

export interface BridgeRecord {
  auditId: string
  codeId?: string
  deviceNameMasked?: string
  platform?: string
  netType?: string
  result: string
  failReason?: string
  at: number
}

interface BridgeDeps {
  getStatus: () => BridgeStatus
  refreshCode: () => PairingCodeInfo
  /** 可选：最近连接记录（不含 IP / 指纹 / 码值） */
  getRecords?: (limit: number) => BridgeRecord[]
}

export class LocalBridge extends EventEmitter {
  private server: http.Server | null = null
  private port: number = PORTS.localBridge
  private token = crypto.randomBytes(32).toString('hex')
  private nonce: { value: string; expiresAt: number } | null = null
  private sseClients = new Set<http.ServerResponse>()
  private deps: BridgeDeps | null = null
  private pushTimer: NodeJS.Timeout | null = null

  configFile(): string {
    const base = process.env.LOCALAPPDATA ?? path.join(process.env.USERPROFILE ?? '.', 'AppData', 'Local')
    return path.join(base, 'Fengli', 'localbridge.json')
  }

  start(deps: BridgeDeps): Promise<number> {
    this.deps = deps
    return new Promise((resolve, reject) => {
      const tryPort = (port: number, attempt: number): void => {
        const server = http.createServer((req, res) => this.handle(req, res))
        server.on('error', (err: NodeJS.ErrnoException) => {
          if (err.code === 'EADDRINUSE' && attempt < 4) {
            tryPort(port + 1, attempt + 1)
          } else {
            reject(err)
          }
        })
        server.listen(port, '127.0.0.1', () => {
          this.server = server
          this.port = port
          this.writeConfig()
          this.pushTimer = setInterval(() => this.pushStatus(), 10_000)
          this.pushTimer.unref()
          resolve(port)
        })
      }
      tryPort(PORTS.localBridge, 0)
    })
  }

  private writeConfig(): void {
    const file = this.configFile()
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(
      file,
      JSON.stringify(
        {
          service: 'fengli-localbridge',
          version: 1,
          port: this.port,
          token: this.token,
          pid: process.pid,
          exePath: process.execPath,
          startedAt: new Date().toISOString()
        },
        null,
        2
      ),
      { encoding: 'utf8', mode: 0o600 }
    )
  }

  private removeConfig(): void {
    try {
      fs.rmSync(this.configFile(), { force: true })
    } catch {
      /* ignore */
    }
  }

  stop(): void {
    if (this.pushTimer) clearInterval(this.pushTimer)
    for (const res of this.sseClients) {
      try {
        res.end()
      } catch {
        /* ignore */
      }
    }
    this.sseClients.clear()
    this.server?.close()
    this.server = null
    this.removeConfig()
  }

  statusJson(): Record<string, unknown> {
    const st = this.deps?.getStatus()
    if (!st) return {}
    return {
      service: 'fengli-localbridge',
      version: 2,
      clientRunning: st.clientRunning,
      componentEnabled: st.componentEnabled,
      connectedDevices: st.connectedDevices,
      pairingCode: st.pairingCode,
      expiresAt: st.expiresAt,
      deviceName: st.deviceName,
      bridgeVersion: st.bridgeVersion ?? 2,
      codeState: st.codeState ?? (st.pairingCode ? 'pending' : 'none'),
      codeHint: st.codeHint ?? '••••••',
      codeExpiresAt: st.codeExpiresAt ?? st.expiresAt,
      activeCodes: st.activeCodes ?? (st.pairingCode ? 1 : 0),
      lastPairResult: st.lastPairResult ?? null,
      permSummary: st.permSummary ?? [],
      serverTime: new Date().toISOString()
    }
  }

  pushStatus(): void {
    if (this.sseClients.size === 0) return
    const payload = `event: status\ndata: ${JSON.stringify(this.statusJson())}\n\n`
    for (const res of this.sseClients) {
      try {
        res.write(payload)
      } catch {
        this.sseClients.delete(res)
      }
    }
  }

  private unauthorized(res: http.ServerResponse): void {
    res.writeHead(401, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ error: 'unauthorized' }))
  }

  private checkAuth(req: http.IncomingMessage): boolean {
    // 任何携带 Origin 的请求都拒绝：浏览器页面无法借用本机令牌
    if (req.headers.origin) return false
    const auth = req.headers.authorization ?? ''
    if (!auth.startsWith('Bearer ')) return false
    const given = Buffer.from(auth.slice(7))
    const expected = Buffer.from(this.token)
    return given.length === expected.length && crypto.timingSafeEqual(given, expected)
  }

  private handle(req: http.IncomingMessage, res: http.ServerResponse): void {
    const url = new URL(req.url ?? '/', `http://127.0.0.1:${this.port}`)
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader('X-Content-Type-Options', 'nosniff')

    if (url.pathname === '/v1/component-manifest') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(
        JSON.stringify({
          name: '枫连 · 连接码',
          version: '0.1.2',
          size: { default: [2, 1], min: [1, 1] },
          refresh: 'sse-10s'
        })
      )
      return
    }
    if (!this.checkAuth(req)) {
      this.unauthorized(res)
      return
    }
    const status = this.deps?.getStatus()
    if (!status) {
      res.writeHead(503)
      res.end()
      return
    }

    if (req.method === 'GET' && url.pathname === '/v1/status') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(this.statusJson()))
      return
    }

    // 只读连接记录（不含 IP / 指纹 / 码值），供插件展示"上次连接失败原因"
    if (req.method === 'GET' && url.pathname === '/v1/access/records') {
      const requested = Number(url.searchParams.get('limit') ?? 20)
      const limit = Number.isFinite(requested) ? Math.min(50, Math.max(1, Math.floor(requested))) : 20
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ records: this.deps?.getRecords?.(limit) ?? [] }))
      return
    }

    if (req.method === 'GET' && url.pathname === '/v1/pairing-code') {
      if (!status.componentEnabled) {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ enabled: false, code: null }))
        return
      }
      this.nonce = {
        value: crypto.randomBytes(16).toString('hex'),
        expiresAt: Date.now() + 30_000
      }
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(
        JSON.stringify({
          enabled: true,
          code: status.pairingCode,
          expiresAt: status.expiresAt,
          serverTime: new Date().toISOString(),
          refreshNonce: this.nonce.value
        })
      )
      return
    }

    if (req.method === 'POST' && url.pathname === '/v1/pairing-code/refresh') {
      const ct = (req.headers['content-type'] ?? '').split(';')[0].trim()
      const csrf = String(req.headers['x-fengli-csrf'] ?? '')
      if (ct !== 'application/json' || !this.nonce || csrf !== this.nonce.value || Date.now() > this.nonce.expiresAt) {
        res.writeHead(403, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'csrf' }))
        return
      }
      this.nonce = null
      const info = this.deps!.refreshCode()
      this.pushStatus()
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(
        JSON.stringify({
          enabled: true,
          code: info.code,
          expiresAt: new Date(info.expiresAt).toISOString(),
          serverTime: new Date().toISOString()
        })
      )
      return
    }

    if (req.method === 'GET' && url.pathname === '/v1/events') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        Connection: 'keep-alive',
        'Cache-Control': 'no-store'
      })
      res.write(`event: status\ndata: ${JSON.stringify(this.statusJson())}\n\n`)
      this.sseClients.add(res)
      const keepalive = setInterval(() => {
        try {
          res.write(': ping\n\n')
        } catch {
          clearInterval(keepalive)
        }
      }, 15_000)
      keepalive.unref()
      req.on('close', () => {
        clearInterval(keepalive)
        this.sseClients.delete(res)
      })
      return
    }

    res.writeHead(404, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ error: 'not_found' }))
  }
}
