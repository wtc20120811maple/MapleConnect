import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import type { AccessRecord, Grant, PairingCode } from '@shared/accessTypes'

export const ACCESS_SCHEMA_VERSION = 1
const RECORD_MAX = 5000
const RECORD_KEEP_MS = 90 * 24 * 3600 * 1000
const CODE_KEEP_MS = 30 * 24 * 3600 * 1000
const FILE_MAX_BYTES = 5 * 1024 * 1024

export interface AccessStoreData {
  schemaVersion: number
  /** HMAC 盐：只在本机使用，用于连接码匹配，不参与任何网络协议 */
  installSalt: string
  codes: PairingCode[]
  grants: Grant[]
  records: AccessRecord[]
  meta: { lastPruneAt: number; createdAt: number; pruneForced?: boolean; migratedFrom?: number }
}

export interface AccessStoreOptions {
  /** 加密连接码值（Electron safeStorage）；返回 null 表示不可用，不持久化 */
  encrypt?: (plain: string) => string | null
  /** 解密连接码值 */
  decrypt?: (cipher: string) => string | null
  now?: () => number
}

function emptyData(now: number): AccessStoreData {
  return {
    schemaVersion: ACCESS_SCHEMA_VERSION,
    installSalt: crypto.randomBytes(32).toString('hex'),
    codes: [],
    grants: [],
    records: [],
    meta: { lastPruneAt: 0, createdAt: now }
  }
}

function writeJsonAtomic(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2), 'utf8')
  fs.renameSync(tmp, file)
}

function isTerminal(state: PairingCode['state']): boolean {
  return state === 'used' || state === 'expired' || state === 'revoked'
}

/**
 * 访问控制持久化（不引入 SQLite）。
 *
 * 设计要点：
 * - 与 settings.json / devices.json 分文件，旧版本忽略该文件即可回滚；
 * - 启动时迁移（缺字段补齐 + .bak 备份），损坏则重命名并以空结构继续；
 * - 只保存码哈希，码值仅以 safeStorage 密文形式保存（用于"今日内"重启后继续展示）。
 */
export class AccessStore {
  readonly file: string
  data: AccessStoreData
  /** 迁移/损坏等需要上报的事件文本（不含敏感信息） */
  readonly notices: string[] = []
  private readonly opts: AccessStoreOptions
  private readonly now: () => number

  constructor(baseDir: string, opts: AccessStoreOptions = {}) {
    this.file = path.join(baseDir, 'access-control.json')
    this.opts = opts
    this.now = opts.now ?? (() => Date.now())
    this.data = this.load()
  }

  private load(): AccessStoreData {
    if (!fs.existsSync(this.file)) return emptyData(this.now())
    let raw: Partial<AccessStoreData>
    try {
      raw = JSON.parse(fs.readFileSync(this.file, 'utf8')) as Partial<AccessStoreData>
    } catch {
      const target = path.join(path.dirname(this.file), `access-control.corrupt-${Date.now()}.json`)
      try {
        fs.renameSync(this.file, target)
        this.notices.push(`访问控制文件损坏，已重命名为 ${path.basename(target)}，以空结构继续`)
      } catch {
        this.notices.push('访问控制文件损坏且无法重命名，本次以空结构运行')
      }
      return emptyData(this.now())
    }

    const version = typeof raw.schemaVersion === 'number' ? raw.schemaVersion : 0
    const data: AccessStoreData = {
      schemaVersion: ACCESS_SCHEMA_VERSION,
      installSalt:
        typeof raw.installSalt === 'string' && /^[0-9a-f]{32,}$/i.test(raw.installSalt)
          ? raw.installSalt
          : crypto.randomBytes(32).toString('hex'),
      codes: Array.isArray(raw.codes) ? raw.codes : [],
      grants: Array.isArray(raw.grants) ? raw.grants : [],
      records: Array.isArray(raw.records) ? raw.records : [],
      meta: {
        lastPruneAt: typeof raw.meta?.lastPruneAt === 'number' ? raw.meta.lastPruneAt : 0,
        createdAt: typeof raw.meta?.createdAt === 'number' ? raw.meta.createdAt : this.now()
      }
    }
    // 旧记录缺字段时补安全默认值：ttlMode=5m、权限=完整（等价旧版行为）
    for (const code of data.codes) {
      if (!code.ttlMode) code.ttlMode = '5m'
      code.permRequested = Array.isArray(code.permRequested) ? code.permRequested : ['status.view']
      code.permEffective = Array.isArray(code.permEffective) ? code.permEffective : [...code.permRequested]
      if (!code.codeHint) code.codeHint = '••••••'
    }
    for (const grant of data.grants) {
      if (!Array.isArray(grant.perm) || grant.perm.length === 0) {
        grant.perm = ['status.view', 'screen.cast', 'remote.input', 'file.transfer']
        grant.source = 'legacy'
      }
      if (!Array.isArray(grant.permRequested)) grant.permRequested = [...grant.perm]
    }

    if (version !== ACCESS_SCHEMA_VERSION) {
      try {
        fs.copyFileSync(this.file, path.join(path.dirname(this.file), 'access-control.v1.bak'))
        this.notices.push(`访问控制数据已从版本 ${version} 迁移到 ${ACCESS_SCHEMA_VERSION}`)
      } catch {
        this.notices.push('访问控制数据迁移备份失败，已直接升级结构')
      }
      data.meta.migratedFrom = version
      this.data = data
      this.save()
    }
    this.data = data
    return data
  }

  save(): void {
    try {
      writeJsonAtomic(this.file, this.data)
    } catch {
      this.notices.push('访问控制数据写入失败（磁盘只读或权限不足）')
    }
  }

  sizeBytes(): number {
    try {
      return fs.statSync(this.file).size
    } catch {
      return 0
    }
  }

  // ---------------- 连接码 ----------------

  createCode(code: PairingCode): PairingCode {
    this.data.codes.push(code)
    this.save()
    return code
  }

  updateCode(code: PairingCode): void {
    const idx = this.data.codes.findIndex((c) => c.codeId === code.codeId)
    if (idx >= 0) this.data.codes[idx] = code
    else this.data.codes.push(code)
    this.save()
  }

  getCodeById(codeId: string): PairingCode | undefined {
    return this.data.codes.find((c) => c.codeId === codeId)
  }

  getCodeByHash(hash: string): PairingCode | undefined {
    return this.data.codes.find((c) => c.codeHash === hash)
  }

  listCodes(limit = 50): PairingCode[] {
    return [...this.data.codes].sort((a, b) => b.createdAt - a.createdAt).slice(0, limit)
  }

  encryptCode(plain: string): string | undefined {
    try {
      return this.opts.encrypt?.(plain) ?? undefined
    } catch {
      return undefined
    }
  }

  decryptCode(cipher: string): string | null {
    try {
      return this.opts.decrypt?.(cipher) ?? null
    } catch {
      return null
    }
  }

  // ---------------- 授权 ----------------

  upsertGrant(grant: Grant): Grant {
    const idx = this.data.grants.findIndex((g) => g.deviceId === grant.deviceId)
    if (idx >= 0) this.data.grants[idx] = grant
    else this.data.grants.push(grant)
    this.save()
    return grant
  }

  getGrant(deviceId: string): Grant | undefined {
    return this.data.grants.find((g) => g.deviceId === deviceId)
  }

  listGrants(): Grant[] {
    return [...this.data.grants]
  }

  revokeGrant(deviceId: string, now = this.now()): Grant | undefined {
    const grant = this.getGrant(deviceId)
    if (!grant) return undefined
    grant.revokedAt = now
    this.save()
    return grant
  }

  // ---------------- 使用记录 ----------------

  addRecord(record: AccessRecord): AccessRecord {
    this.data.records.unshift(record)
    if (this.data.records.length > RECORD_MAX) this.data.records.length = RECORD_MAX
    this.save()
    return record
  }

  updateRecord(auditId: string, patch: Partial<AccessRecord>): void {
    const rec = this.data.records.find((r) => r.auditId === auditId)
    if (!rec) return
    Object.assign(rec, patch)
    this.save()
  }

  listRecords(limit = 20): AccessRecord[] {
    return this.data.records.slice(0, limit)
  }

  getRecord(auditId: string): AccessRecord | undefined {
    return this.data.records.find((r) => r.auditId === auditId)
  }

  lastRecord(): AccessRecord | undefined {
    return this.data.records[0]
  }

  findByCodeId(codeId: string): AccessRecord[] {
    return this.data.records.filter((r) => r.codeId === codeId)
  }

  // ---------------- 清理 ----------------

  prune(now = this.now()): { codes: number; records: number } {
    const beforeCodes = this.data.codes.length
    const beforeRecords = this.data.records.length
    const recordCutoff = now - RECORD_KEEP_MS
    this.data.records = this.data.records
      .filter((r) => r.startedAt >= recordCutoff)
      .slice(0, RECORD_MAX)
    const codeCutoff = now - CODE_KEEP_MS
    this.data.codes = this.data.codes.filter((c) => {
      if (!isTerminal(c.state)) return true
      const endedAt = c.usedAt ?? c.revokedAt ?? c.expiresAt
      return endedAt >= codeCutoff
    })
    this.data.meta.lastPruneAt = now

    // 体积兜底：仍超过 5MB 时继续裁剪最旧记录
    let serialized = JSON.stringify(this.data)
    while (serialized.length > FILE_MAX_BYTES && this.data.records.length > 0) {
      this.data.records = this.data.records.slice(0, Math.floor(this.data.records.length / 2))
      this.data.meta.pruneForced = true
      serialized = JSON.stringify(this.data)
    }
    this.save()
    return {
      codes: beforeCodes - this.data.codes.length,
      records: beforeRecords - this.data.records.length
    }
  }

  /** 诊断包使用的原始快照（由 diagnostics 再做字段级脱敏） */
  snapshot(): AccessStoreData {
    return {
      schemaVersion: this.data.schemaVersion,
      installSalt: '<redacted>',
      codes: this.data.codes,
      grants: this.data.grants,
      records: this.data.records,
      meta: this.data.meta
    }
  }
}
