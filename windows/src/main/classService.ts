import { EventEmitter } from 'node:events'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

export interface ClassState {
  serverUrl: string
  org: string
  bound: boolean
  classId: string
  className: string
  boundAt: number
  token: string
  managed: boolean
  lastError: string
}

const EMPTY: ClassState = {
  serverUrl: '',
  org: '',
  bound: false,
  classId: '',
  className: '',
  boundAt: 0,
  token: '',
  managed: false,
  lastError: ''
}

/**
 * 集控（Class）绑定模块：与基础投屏完全解耦。
 * 本项目不提供托管服务器；此处按 docs/class-management.md 的自建服务器 API 对接。
 * 未绑定/服务器不可达时，设备保持个人点对点模式，集控功能全部隐藏。
 */
export class ClassService extends EventEmitter {
  private state: ClassState = { ...EMPTY }
  private pollTimer: NodeJS.Timeout | null = null
  private file: string

  constructor(
    userDataDir: string,
    private deviceId: string,
    private deviceName: () => string
  ) {
    super()
    this.file = path.join(userDataDir, 'class.json')
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8')) as Partial<ClassState>
      this.state = { ...EMPTY, ...raw }
      // 重启后仅信任已完成绑定的状态，绑定中的一次性 token 作废
      if (!this.state.bound) {
        this.state.managed = false
        this.state.token = ''
      }
    } catch {
      this.state = { ...EMPTY }
    }
  }

  getState(): ClassState {
    return { ...this.state }
  }

  setConfig(serverUrl: string, org: string): ClassState {
    const url = serverUrl.trim().replace(/\/+$/, '')
    if (url && !/^https?:\/\//i.test(url)) {
      this.state.lastError = '服务器地址需以 http:// 或 https:// 开头'
      this.emit('changed', this.getState())
      return this.getState()
    }
    this.state.serverUrl = url
    this.state.org = org.trim()
    this.state.lastError = ''
    this.save()
    this.emit('changed', this.getState())
    return this.getState()
  }

  /** 生成一次性绑定二维码；管理员在集控后台扫码完成注册 */
  beginBind(): { ok: boolean; payload?: string; message?: string } {
    if (!this.state.serverUrl || !this.state.org) {
      return { ok: false, message: '请先填写集控服务器地址与组织标识；未部署服务器请继续使用个人模式。' }
    }
    this.cancelBind()
    const token = crypto.randomBytes(16).toString('hex')
    this.state.token = token
    this.state.lastError = ''
    this.save()
    const payload =
      `fengli-class://bind?v=1&server=${encodeURIComponent(this.state.serverUrl)}` +
      `&org=${encodeURIComponent(this.state.org)}` +
      `&device=${encodeURIComponent(this.deviceId)}` +
      `&name=${encodeURIComponent(this.deviceName())}` +
      `&token=${token}`
    this.startPoll(token)
    this.emit('changed', this.getState())
    return { ok: true, payload }
  }

  cancelBind(): void {
    if (this.pollTimer) clearInterval(this.pollTimer)
    this.pollTimer = null
    if (!this.state.bound) this.state.token = ''
  }

  /** 断开集控：回落个人模式；本地个人配置不受影响 */
  unbind(): void {
    this.cancelBind()
    const server = this.state.serverUrl
    const token = this.state.token
    this.state.bound = false
    this.state.managed = false
    this.state.classId = ''
    this.state.className = ''
    this.state.boundAt = 0
    this.state.token = ''
    this.save()
    this.emit('changed', this.getState())
    // 尽力通知服务器（失败不阻塞）
    if (server) {
      void fetch(`${server}/api/class/device/unbind`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ device: this.deviceId, token })
      }).catch(() => undefined)
    }
  }

  private startPoll(token: string): void {
    const url = this.state.serverUrl
    const org = this.state.org
    let attempts = 0
    this.pollTimer = setInterval(() => {
      attempts += 1
      if (attempts > 150) {
        this.cancelBind()
        this.state.lastError = '绑定二维码已过期，请重新生成。'
        this.save()
        this.emit('changed', this.getState())
        return
      }
      void this.pollOnce(url, org, token).catch(() => undefined)
    }, 2000)
    this.pollTimer.unref()
    void this.pollOnce(url, org, token).catch(() => undefined)
  }

  private async pollOnce(url: string, org: string, token: string): Promise<void> {
    if (this.state.token !== token || this.state.bound) return
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 6000)
    try {
      const q =
        `/api/class/device/enroll/status?org=${encodeURIComponent(org)}` +
        `&device=${encodeURIComponent(this.deviceId)}&token=${encodeURIComponent(token)}`
      const res = await fetch(url + q, { signal: controller.signal })
      if (!res.ok) return
      const data = (await res.json()) as {
        status?: string
        classId?: string
        className?: string
      }
      if (data.status === 'bound') {
        this.cancelBind()
        this.state.bound = true
        this.state.managed = true
        this.state.classId = String(data.classId ?? '')
        this.state.className = String(data.className ?? '')
        this.state.boundAt = Date.now()
        this.state.lastError = ''
        this.save()
        this.emit('changed', this.getState())
        this.emit('notice', `已加入集控：${this.state.className || this.state.classId}`, 'success')
      } else if (data.status === 'expired') {
        this.cancelBind()
        this.state.lastError = '绑定二维码已过期，请重新生成。'
        this.save()
        this.emit('changed', this.getState())
      }
    } finally {
      clearTimeout(timer)
    }
  }

  private save(): void {
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true })
      fs.writeFileSync(this.file, JSON.stringify(this.state, null, 2), 'utf8')
    } catch {
      /* ignore */
    }
  }
}
