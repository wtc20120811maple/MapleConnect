import { EventEmitter } from 'node:events'
import crypto from 'node:crypto'
import { CODE_LOCK_SECONDS, CODE_MAX_FAILURES, CODE_TTL_SECONDS, type PairingCodeInfo } from '@shared/types'

interface FailureState {
  count: number
  lockedUntil: number
}

export class PairingCodeManager extends EventEmitter {
  private code = ''
  private expiresAt = 0
  private failures = new Map<string, FailureState>()
  private timer: NodeJS.Timeout

  constructor() {
    super()
    this.rotate()
    this.timer = setInterval(() => this.tick(), 1000)
    this.timer.unref()
  }

  private tick(): void {
    if (Date.now() >= this.expiresAt) this.rotate()
  }

  rotate(): PairingCodeInfo {
    this.code = String(crypto.randomInt(0, 1_000_000)).padStart(6, '0')
    this.expiresAt = Date.now() + CODE_TTL_SECONDS * 1000
    const info = this.current()
    this.emit('rotated', info)
    return info
  }

  current(): PairingCodeInfo {
    return { code: this.code, expiresAt: this.expiresAt }
  }

  private failureState(ip: string): FailureState {
    let st = this.failures.get(ip)
    if (!st) {
      st = { count: 0, lockedUntil: 0 }
      this.failures.set(ip, st)
    }
    return st
  }

  isLocked(ip: string): boolean {
    const st = this.failureState(ip)
    return st.lockedUntil > Date.now()
  }

  lockRemaining(ip: string): number {
    const st = this.failureState(ip)
    return Math.max(0, Math.ceil((st.lockedUntil - Date.now()) / 1000))
  }

  /**
   * 校验连接码。失败计数按来源累计，5 次失败锁定 60 秒。
   * 返回 { ok } 或 { ok:false, reason, message }。
   */
  validate(ip: string, code: string, now = Date.now()): { ok: boolean; reason?: 'locked' | 'expired' | 'bad_code'; message?: string } {
    if (this.isLocked(ip)) {
      return {
        ok: false,
        reason: 'locked',
        message: `尝试次数过多，请 ${this.lockRemaining(ip)} 秒后重试。`
      }
    }
    if (now >= this.expiresAt) {
      this.rotate()
      return { ok: false, reason: 'expired', message: '连接码已过期，请刷新后重试。' }
    }
    if (code.trim() !== this.code) {
      const st = this.failureState(ip)
      st.count += 1
      if (st.count >= CODE_MAX_FAILURES) {
        st.count = 0
        st.lockedUntil = now + CODE_LOCK_SECONDS * 1000
        return {
          ok: false,
          reason: 'locked',
          message: `连接码错误次数过多，已锁定 ${CODE_LOCK_SECONDS} 秒。`
        }
      }
      return {
        ok: false,
        reason: 'bad_code',
        message: `连接码不正确，还可尝试 ${CODE_MAX_FAILURES - st.count} 次。`
      }
    }
    this.clearFailures(ip)
    return { ok: true }
  }

  clearFailures(ip?: string): void {
    if (ip) this.failures.delete(ip)
    else this.failures.clear()
  }

  dispose(): void {
    clearInterval(this.timer)
  }
}
