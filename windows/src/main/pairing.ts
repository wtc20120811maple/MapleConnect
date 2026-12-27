import { EventEmitter } from 'node:events'
import crypto from 'node:crypto'
import {
  CODE_LOCK_SECONDS,
  CODE_MAX_FAILURES,
  CODE_TTL_SECONDS,
  type PairingCodeInfo
} from '@shared/types'
import type {
  Capability,
  CodeTtlMode,
  CodeView,
  PairingCode,
  PermissionPreset,
  BindingRule
} from '@shared/accessTypes'
import type { AccessStore } from './accessStore'
import { evaluateBinding, type BindingContext } from './binding'
import { effectiveCapabilities, expandPreset, normalizeRequested } from './permissions'

const CLAIM_MS = 120_000
const BINDING_LOCK_MS = 5 * 60_000
const BINDING_MAX_FAILURES = 10
const TODAY_END_HOUR = 23
const TODAY_END_MINUTE = 59
const TODAY_END_SECOND = 59
const TODAY_END_MS = 999

export function ttlMsOf(mode: CodeTtlMode, now = Date.now()): number {
  switch (mode) {
    case '5m':
      return 5 * 60_000
    case '10m':
      return 10 * 60_000
    case '20m':
      return 20 * 60_000
    case 'today':
      return Math.max(1000, endOfLocalDay(now) - now)
    default:
      return CODE_TTL_SECONDS * 1000
  }
}

/** 本地时区当天 23:59:59.999（不依赖 UTC，跨夏令时按创建时固化） */
export function endOfLocalDay(ts: number): number {
  const d = new Date(ts)
  return new Date(
    d.getFullYear(),
    d.getMonth(),
    d.getDate(),
    TODAY_END_HOUR,
    TODAY_END_MINUTE,
    TODAY_END_SECOND,
    TODAY_END_MS
  ).getTime()
}

export interface CreateCodeOptions {
  ttlMode?: CodeTtlMode
  binding?: BindingRule
  /** 直接指定能力（与 preset 二选一，permissions 优先） */
  permissions?: Capability[]
  preset?: PermissionPreset
  createdBy?: 'operator' | 'auto'
}

export interface PairingClaimContext extends BindingContext {
  ip: string
  /** 已验签的设备 ID（写入 claim 与审计，不参与绑定判定） */
  deviceId?: string
}

export type PairingFailureReason =
  | 'locked'
  | 'expired'
  | 'bad_code'
  | 'used'
  | 'revoked'
  | 'binding_mismatch'
  | 'busy'
  | 'rate_limited'

export interface PairingClaimFailure {
  ok: false
  reason: PairingFailureReason
  message: string
  detail?: {
    constraint: string
    expected: string
    actual: string
    strength: string
  }
}

export interface PairingClaimSuccess {
  ok: true
  code: PairingCode
  claimId: string
}

export type PairingClaimResult = PairingClaimSuccess | PairingClaimFailure

interface FailureState {
  count: number
  lockedUntil: number
}

export interface PairingCodeManagerOptions {
  now?: () => number
  defaultTtlMode?: CodeTtlMode
  /** 没有任何可用码时是否自动生成（默认 true，保持旧版"总有码可用"体验） */
  autoRotate?: boolean
  claimMs?: number
}

/**
 * 连接码注册表（v0.3）。
 *
 * 与旧版的差别：
 * - 支持多码、四档有效期、单次使用、设备绑定、手动作废、审计挂钩；
 * - 不再保存明文码到磁盘（仅 safeStorage 密文，且可选）；
 * - 校验使用 HMAC 哈希匹配，支持 claim 抢占避免"先校验后弹窗"并发竞态。
 */
export class PairingCodeManager extends EventEmitter {
  private readonly store: AccessStore | null
  private readonly now: () => number
  private readonly autoRotate: boolean
  private readonly claimMs: number
  private readonly salt: string
  /** codeId → 明文码（仅内存，重启由 safeStorage 密文恢复；不可用时为空） */
  private readonly plain = new Map<string, string>()
  private readonly failures = new Map<string, FailureState>()
  private readonly bindingFailures = new Map<string, FailureState>()
  private timer: NodeJS.Timeout
  private lastPruneAt = 0
  defaultTtlMode: CodeTtlMode = '5m'

  constructor(store?: AccessStore | null, opts: PairingCodeManagerOptions = {}) {
    super()
    this.store = store ?? null
    this.now = opts.now ?? (() => Date.now())
    this.autoRotate = opts.autoRotate ?? true
    this.claimMs = opts.claimMs ?? CLAIM_MS
    this.defaultTtlMode = opts.defaultTtlMode ?? '5m'
    this.salt = store?.data.installSalt ?? crypto.randomBytes(32).toString('hex')

    // 恢复未结束的码（仅用于展示二维码；校验始终用哈希）
    for (const code of store?.data.codes ?? []) {
      if (code.state !== 'pending' && code.state !== 'claiming') continue
      const plain = code.codeCipher ? store?.decryptCode(code.codeCipher) : null
      if (plain && /^\d{6}$/.test(plain) && this.hashOf(plain) === code.codeHash) {
        this.plain.set(code.codeId, plain)
      }
    }

    this.timer = setInterval(() => this.tick(), 1000)
    this.timer.unref()
    // 首次运行（或数据被清空）时生成一张默认码；之后不再自动轮换，终态由 UI 显式"生成新码"
    if (this.autoRotate && this.codes().length === 0) {
      this.create({ ttlMode: this.defaultTtlMode, createdBy: 'auto' })
    }
  }

  // ---------------- 码工具 ----------------

  private hashOf(code: string): string {
    return crypto.createHmac('sha256', this.salt).update(code.trim()).digest('hex').slice(0, 16)
  }

  private newId(prefix: string): string {
    return `${prefix}${crypto.randomBytes(8).toString('hex')}`
  }

  private generateCode(): string {
    const used = new Set(this.plain.values())
    for (let i = 0; i < 100; i++) {
      const code = String(crypto.randomInt(0, 1_000_000)).padStart(6, '0')
      if (!used.has(code) && !this.store?.getCodeByHash(this.hashOf(code))) return code
    }
    return String(crypto.randomInt(0, 1_000_000)).padStart(6, '0')
  }

  private codes(): PairingCode[] {
    return this.store?.data.codes ?? this.localCodes
  }

  /** 无 store（单测/降级）时的内存注册表 */
  private localCodes: PairingCode[] = []

  private persist(code: PairingCode): void {
    if (this.store) this.store.updateCode(code)
  }

  private addCode(code: PairingCode): void {
    if (this.store) this.store.createCode(code)
    else this.localCodes.push(code)
  }

  // ---------------- 生命周期 ----------------

  create(opts: CreateCodeOptions = {}): PairingCode {
    const now = this.now()
    const mode = opts.ttlMode ?? this.defaultTtlMode
    const requested =
      opts.permissions !== undefined
        ? normalizeRequested(opts.permissions)
        : normalizeRequested(expandPreset(opts.preset ?? 'full'))
    const plainCode = this.generateCode()
    const code: PairingCode = {
      codeId: this.newId('c_'),
      codeHash: this.hashOf(plainCode),
      codeHint: '••••••',
      ttlMode: mode,
      createdAt: now,
      expiresAt: now + ttlMsOf(mode, now),
      state: 'pending',
      binding: opts.binding,
      permRequested: requested,
      permEffective: effectiveCapabilities(requested),
      auditId: this.newId('a_'),
      createdBy: opts.createdBy ?? 'operator'
    }
    const cipher = this.store?.encryptCode(plainCode)
    if (cipher) code.codeCipher = cipher
    this.addCode(code)
    this.plain.set(code.codeId, plainCode)
    this.emit('codes-changed')
    return code
  }

  /** UI / LocalBridge 使用的"主码"；返回空码表示当前没有可用码（需要显式生成） */
  current(now = this.now()): PairingCodeInfo {
    let primary = this.primaryCode()
    if (!primary && this.autoRotate) {
      primary = this.create({ ttlMode: this.defaultTtlMode, createdBy: 'auto' })
    } else if (
      primary &&
      (primary.state === 'pending' || primary.state === 'claiming') &&
      !this.plain.has(primary.codeId)
    ) {
      // 密文不可解（safeStorage 不可用/换了系统账户）：旧码无法再展示，生成新码
      primary = this.autoRotate ? this.create({ ttlMode: this.defaultTtlMode, createdBy: 'auto' }) : primary
    }
    if (!primary) return { code: '', expiresAt: now }
    const active = primary.state === 'pending' || primary.state === 'claiming'
    return { code: active ? this.plainOf(primary) : '', expiresAt: primary.expiresAt }
  }

  /** 与旧版语义一致：作废当前码并立刻生成新码 */
  rotate(opts: { ttlMode?: CodeTtlMode; binding?: BindingRule; preset?: PermissionPreset } = {}): PairingCodeInfo {
    const now = this.now()
    for (const code of this.codes()) {
      if (code.state === 'pending' || code.state === 'claiming') {
        code.state = 'revoked'
        code.revokedAt = now
        code.revokedBy = 'auto'
        code.claim = undefined
        this.persist(code)
      }
    }
    const created = this.create({ ...opts, createdBy: 'operator' })
    const info: PairingCodeInfo = { code: this.plainOf(created), expiresAt: created.expiresAt }
    this.emit('codes-changed')
    this.emit('rotated', info)
    return info
  }

  revoke(codeId: string, by: 'operator' | 'auto' = 'operator'): boolean {
    const code = this.codes().find((c) => c.codeId === codeId)
    if (!code) return false
    if (code.state === 'used' || code.state === 'expired' || code.state === 'revoked') return false
    code.state = 'revoked'
    code.revokedAt = this.now()
    code.revokedBy = by
    code.claim = undefined
    this.persist(code)
    this.emit('codes-changed')
    return true
  }

  /** 释放被拒绝/超时占用的 claim，让码回到可校验状态 */
  release(codeId: string, claimId?: string): void {
    const code = this.codes().find((c) => c.codeId === codeId)
    if (!code || code.state !== 'claiming') return
    if (claimId && code.claim?.claimId !== claimId) return
    code.state = 'pending'
    code.claim = undefined
    this.persist(code)
    this.emit('codes-changed')
  }

  /** 单次使用：成功下发会话密钥前调用；失败时不得下发密钥 */
  consume(codeId: string, deviceId: string): boolean {
    const code = this.codes().find((c) => c.codeId === codeId)
    if (!code) return false
    if (code.state !== 'claiming' && code.state !== 'pending') return false
    const now = this.now()
    if (now >= code.expiresAt) {
      code.state = 'expired'
      code.claim = undefined
      this.persist(code)
      this.emit('codes-changed')
      return false
    }
    code.state = 'used'
    code.usedAt = now
    code.usedByDeviceId = deviceId
    code.claim = undefined
    this.persist(code)
    this.emit('codes-changed')
    return true
  }

  // ---------------- 校验 ----------------

  private codeFromInput(input: string): PairingCode | undefined {
    const trimmed = input.trim()
    if (!/^\d{6}$/.test(trimmed)) return undefined
    const hash = this.hashOf(trimmed)
    return this.codes().find((c) => c.codeHash === hash)
  }

  private expiryVerdict(code: PairingCode | undefined, now: number): PairingClaimFailure | null {
    if (!code) return null
    if (code.state === 'used') {
      return { ok: false, reason: 'used', message: '该连接码已被使用，请刷新后使用新码。' }
    }
    if (code.state === 'revoked') {
      return { ok: false, reason: 'revoked', message: '该连接码已作废，请刷新后使用新码。' }
    }
    if (code.state === 'expired' || now >= code.expiresAt) {
      if (code.state !== 'expired') {
        code.state = 'expired'
        code.claim = undefined
        this.persist(code)
        this.emit('codes-changed')
      }
      return { ok: false, reason: 'expired', message: '连接码已过期，请刷新后重试。' }
    }
    return null
  }

  /** 旧接口：仅校验不占用（保留给既有单测与兼容调用） */
  validate(
    ip: string,
    code: string,
    now = this.now()
  ): { ok: boolean; reason?: PairingFailureReason; message?: string } {
    if (this.isLocked(ip)) {
      return {
        ok: false,
        reason: 'locked',
        message: `尝试次数过多，请 ${this.lockRemaining(ip)} 秒后重试。`
      }
    }
    const found = this.codeFromInput(code)
    if (!found) {
      return this.recordBadCode(ip, now)
    }
    const verdict = this.expiryVerdict(found, now)
    if (verdict) return { ok: false, reason: verdict.reason, message: verdict.message }
    this.clearFailures(ip)
    return { ok: true }
  }

  /**
   * 校验并抢占（单次使用 + 并发正确性的关键）。
   * 校验与 claim 在同一个同步临界区内完成，弹窗确认在 claim 之后进行。
   */
  validateAndClaim(ip: string, code: string, ctx: PairingClaimContext, now = this.now()): PairingClaimResult {
    if (this.isLocked(ip)) {
      return {
        ok: false,
        reason: 'locked',
        message: `尝试次数过多，请 ${this.lockRemaining(ip)} 秒后重试。`
      }
    }
    const found = this.codeFromInput(code)
    if (!found) {
      const failed = this.recordBadCode(ip, now)
      return { ok: false, reason: failed.reason, message: failed.message }
    }
    const verdict = this.expiryVerdict(found, now)
    if (verdict) return verdict

    const binding = evaluateBinding(found.binding, ctx)
    if (!binding.ok) {
      const locked = this.recordBindingFailure(ip, now)
      if (locked) {
        return {
          ok: false,
          reason: 'rate_limited',
          message: `绑定条件连续不匹配次数过多，请 ${Math.ceil(BINDING_LOCK_MS / 1000)} 秒后重试。`,
          detail: {
            constraint: binding.constraint,
            expected: binding.expected,
            actual: binding.actual,
            strength: binding.strength
          }
        }
      }
      return {
        ok: false,
        reason: 'binding_mismatch',
        message: binding.message,
        detail: {
          constraint: binding.constraint,
          expected: binding.expected,
          actual: binding.actual,
          strength: binding.strength
        }
      }
    }

    if (found.claim && found.state === 'claiming') {
      if (now < found.claim.expiresAt) {
        return { ok: false, reason: 'busy', message: '该连接码正在被其他设备使用，请稍后重试。' }
      }
      // 过期 claim 直接回收，避免码被"吃掉"
      found.claim = undefined
      found.state = 'pending'
    }

    const claimId = this.newId('k_')
    found.state = 'claiming'
    found.claim = { claimId, deviceId: ctx.deviceId ?? '', at: now, expiresAt: now + this.claimMs }
    this.persist(found)
    this.clearFailures(ip)
    this.bindingFailures.delete(ip)
    this.emit('codes-changed')
    return { ok: true, code: found, claimId }
  }

  // ---------------- 失败计数 ----------------

  private failureState(ip: string): FailureState {
    let st = this.failures.get(ip)
    if (!st) {
      st = { count: 0, lockedUntil: 0 }
      this.failures.set(ip, st)
    }
    return st
  }

  private recordBadCode(
    ip: string,
    now: number
  ): { ok: false; reason: PairingFailureReason; message: string } {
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

  private recordBindingFailure(ip: string, now: number): boolean {
    let st = this.bindingFailures.get(ip)
    if (!st) {
      st = { count: 0, lockedUntil: 0 }
      this.bindingFailures.set(ip, st)
    }
    st.count += 1
    if (st.count >= BINDING_MAX_FAILURES) {
      st.count = 0
      st.lockedUntil = now + BINDING_LOCK_MS
      return true
    }
    return false
  }

  isLocked(ip: string, now = this.now()): boolean {
    const st = this.failureState(ip)
    if (st.lockedUntil > now) return true
    const b = this.bindingFailures.get(ip)
    return Boolean(b && b.lockedUntil > now)
  }

  lockRemaining(ip: string, now = this.now()): number {
    const st = this.failureState(ip)
    const b = this.bindingFailures.get(ip)
    const until = Math.max(st.lockedUntil, b?.lockedUntil ?? 0)
    return Math.max(0, Math.ceil((until - now) / 1000))
  }

  clearFailures(ip?: string): void {
    if (ip) {
      this.failures.delete(ip)
      this.bindingFailures.delete(ip)
    } else {
      this.failures.clear()
      this.bindingFailures.clear()
    }
  }

  // ---------------- 查询 ----------------

  list(limit = 50): CodeView[] {
    const rank = (state: PairingCode['state']): number =>
      state === 'pending' || state === 'claiming' ? 0 : 1
    return this.codes()
      .slice()
      .sort((a, b) => rank(a.state) - rank(b.state) || b.createdAt - a.createdAt)
      .slice(0, limit)
      .map((c) => this.view(c))
  }

  viewOf(codeId: string): CodeView | null {
    const code = this.codes().find((c) => c.codeId === codeId)
    return code ? this.view(code) : null
  }

  private view(code: PairingCode): CodeView {
    const data = this.store
    const last = data?.findByCodeId(code.codeId)[0]
    const active = code.state === 'pending' || code.state === 'claiming'
    return {
      codeId: code.codeId,
      state: code.state,
      code: active ? this.plain.get(code.codeId) ?? null : null,
      ttlMode: code.ttlMode,
      createdAt: code.createdAt,
      expiresAt: code.expiresAt,
      binding: code.binding,
      permRequested: [...code.permRequested],
      permEffective: [...code.permEffective],
      usedAt: code.usedAt,
      usedByDeviceId: code.usedByDeviceId,
      revokedAt: code.revokedAt,
      lastResult: last?.result,
      lastFailReason: last?.failReason,
      auditId: code.auditId
    }
  }

  /** 当前可用的 pending 码数量（LocalBridge 展示） */
  activeCount(now = this.now()): number {
    return this.codes().filter((c) => (c.state === 'pending' || c.state === 'claiming') && now < c.expiresAt).length
  }

  /** 最近一次连接尝试（LocalBridge / UI 六态派生） */
  lastAttempt(): { result: string; at: number; failReason?: string; deviceName?: string } | null {
    const rec = this.store?.lastRecord()
    if (!rec) return null
    return {
      result: rec.result,
      at: rec.finishedAt ?? rec.startedAt,
      failReason: rec.failReason,
      deviceName: rec.deviceName
    }
  }

  /** 最近的一张可用码优先；没有可用码时返回最近创建的终态码 */
  private primaryCode(): PairingCode | null {
    const list = this.codes()
    const active = list
      .filter((c) => c.state === 'pending' || c.state === 'claiming')
      .sort((a, b) => b.createdAt - a.createdAt)
    if (active.length > 0) return active[0]
    const all = list.slice().sort((a, b) => b.createdAt - a.createdAt)
    return all[0] ?? null
  }

  plainOf(code: PairingCode): string {
    return this.plain.get(code.codeId) ?? ''
  }

  // ---------------- 定时维护 ----------------

  private tick(): void {
    const now = this.now()
    let changed = false
    for (const code of this.codes()) {
      if (code.state === 'pending' || code.state === 'claiming') {
        if (code.claim && code.claim.expiresAt <= now && code.state === 'claiming') {
          code.state = 'pending'
          code.claim = undefined
          this.persist(code)
          changed = true
        }
        if (now >= code.expiresAt) {
          code.state = 'expired'
          code.claim = undefined
          this.persist(code)
          changed = true
        }
      }
    }
    if (changed) this.emit('codes-changed')

    if (this.store && now - this.lastPruneAt > 24 * 3600 * 1000) {
      this.lastPruneAt = now
      this.store.prune(now)
    }
  }

  dispose(): void {
    clearInterval(this.timer)
  }
}
