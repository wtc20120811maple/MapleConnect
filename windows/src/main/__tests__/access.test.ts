import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { AccessStore } from '../accessStore'
import { endOfLocalDay, PairingCodeManager, ttlMsOf } from '../pairing'
import { evaluateBinding } from '../binding'
import { effectiveCapabilities, expandPreset, normalizeRequested, requiredCapability } from '../permissions'
import type { AccessRecord, PairingCode } from '@shared/accessTypes'

function tmpDir(tag: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), `fengli-${tag}-`))
}

function record(auditId: string, startedAt: number): AccessRecord {
  return {
    auditId,
    result: 'success',
    startedAt,
    timings: { acceptedAt: startedAt }
  }
}

test('有效期：5/10/20 分钟精确，today 为本地 23:59:59.999', () => {
  let now = new Date(2026, 0, 15, 10, 30, 0, 0).getTime()
  const dir = tmpDir('ttl')
  const store = new AccessStore(dir, { now: () => now })
  const mgr = new PairingCodeManager(store, { now: () => now, autoRotate: false })
  try {
    const code5 = mgr.create({ ttlMode: '5m' })
    assert.equal(code5.expiresAt - code5.createdAt, 5 * 60_000)
    const code10 = mgr.create({ ttlMode: '10m' })
    assert.equal(code10.expiresAt - code10.createdAt, 10 * 60_000)
    const code20 = mgr.create({ ttlMode: '20m' })
    assert.equal(code20.expiresAt - code20.createdAt, 20 * 60_000)
    const today = mgr.create({ ttlMode: 'today' })
    assert.equal(today.expiresAt, new Date(2026, 0, 15, 23, 59, 59, 999).getTime())
    assert.equal(endOfLocalDay(now), today.expiresAt)
    // 跨午夜：过期按绝对时间，不复活
    now = new Date(2026, 0, 16, 0, 0, 1).getTime()
    assert.equal(ttlMsOf('today', now) > 0, true)
    assert.equal(mgr.validate('10.0.0.1', mgr.plainOf(today), now).reason, 'expired')
  } finally {
    mgr.dispose()
  }
})

test('单次使用：成功后立即失效，二次校验返回 used', () => {
  let now = Date.now()
  const dir = tmpDir('single')
  const store = new AccessStore(dir, { now: () => now })
  const mgr = new PairingCodeManager(store, { now: () => now, autoRotate: false })
  try {
    const code = mgr.create({ ttlMode: '5m' })
    const plain = mgr.plainOf(code)
    const claim = mgr.validateAndClaim('10.0.0.5', plain, { ip: '10.0.0.5', fingerprint: 'ab' })
    assert.equal(claim.ok, true)
    if (!claim.ok) return
    assert.equal(claim.code.state, 'claiming')
    assert.equal(mgr.consume(code.codeId, 'dev-1'), true)
    const again = mgr.validateAndClaim('10.0.0.6', plain, { ip: '10.0.0.6', fingerprint: 'ab' })
    assert.equal(again.ok, false)
    if (!again.ok) assert.equal(again.reason, 'used')
    // 持久化文件里不得出现明文码
    const raw = fs.readFileSync(path.join(dir, 'access-control.json'), 'utf8')
    assert.equal(raw.includes(plain), false)
    assert.equal(mgr.list()[0].code, null)
  } finally {
    mgr.dispose()
  }
})

test('并发抢占：同一码同时只能有一个 claim，第二个返回 busy', () => {
  const now = Date.now()
  const dir = tmpDir('race')
  const store = new AccessStore(dir, { now: () => now })
  const mgr = new PairingCodeManager(store, { now: () => now, autoRotate: false })
  try {
    const code = mgr.create({ ttlMode: '5m' })
    const plain = mgr.plainOf(code)
    const first = mgr.validateAndClaim('10.0.0.5', plain, { ip: '10.0.0.5', fingerprint: 'aa' })
    const second = mgr.validateAndClaim('10.0.0.6', plain, { ip: '10.0.0.6', fingerprint: 'bb' })
    assert.equal(first.ok, true)
    assert.equal(second.ok, false)
    if (!second.ok) assert.equal(second.reason, 'busy')
    // 拒绝/超时后 release 可恢复
    if (first.ok) mgr.release(code.codeId, first.claimId)
    const third = mgr.validateAndClaim('10.0.0.6', plain, { ip: '10.0.0.6', fingerprint: 'bb' })
    assert.equal(third.ok, true)
  } finally {
    mgr.dispose()
  }
})

test('设备绑定：指纹/网段/网络类型/平台/名称不匹配均明确拒绝且不消耗码', () => {
  const now = Date.now()
  const dir = tmpDir('binding')
  const store = new AccessStore(dir, { now: () => now })
  const mgr = new PairingCodeManager(store, { now: () => now, autoRotate: false })
  try {
    const ctx = {
      ip: '192.168.1.9',
      fingerprint: 'aaaa',
      name: '教室平板',
      platform: 'android',
      netType: 'lan',
      subnet: '192.168.1.0/24'
    }
    const cases: { rule: Parameters<typeof evaluateBinding>[0]; constraint: string }[] = [
      { rule: { fingerprint: 'bbbb' }, constraint: 'fingerprint' },
      { rule: { subnet: '10.0.0.0/24' }, constraint: 'subnet' },
      { rule: { netType: 'tailscale' }, constraint: 'netType' },
      { rule: { platform: 'windows' }, constraint: 'platform' },
      { rule: { name: '别的设备' }, constraint: 'name' }
    ]
    for (const c of cases) {
      const verdict = evaluateBinding(c.rule, ctx)
      assert.equal(verdict.ok, false)
      if (!verdict.ok) {
        assert.equal(verdict.constraint, c.constraint)
        assert.ok(verdict.message.includes('已拒绝'))
      }
    }
    assert.equal(evaluateBinding(undefined, ctx).ok, true)
    assert.equal(
      evaluateBinding(
        { fingerprint: 'aaaa', subnet: '192.168.1.0/24', netType: 'lan', platform: 'android', name: '教室平板' },
        ctx
      ).ok,
      true
    )

    const code = mgr.create({ ttlMode: '5m', binding: { platform: 'windows' } })
    const plain = mgr.plainOf(code)
    const res = mgr.validateAndClaim(ctx.ip, plain, ctx)
    assert.equal(res.ok, false)
    if (!res.ok) {
      assert.equal(res.reason, 'binding_mismatch')
      assert.equal(res.detail?.constraint, 'platform')
    }
    // 码仍为 pending，可被符合条件的新请求使用
    assert.equal(mgr.list()[0].state, 'pending')
  } finally {
    mgr.dispose()
  }
})

test('作废与撤销：作废后禁止新连接，活动 claim 被回收', () => {
  const now = Date.now()
  const dir = tmpDir('revoke')
  const store = new AccessStore(dir, { now: () => now })
  const mgr = new PairingCodeManager(store, { now: () => now, autoRotate: false })
  try {
    const code = mgr.create({ ttlMode: '5m' })
    const plain = mgr.plainOf(code)
    const claim = mgr.validateAndClaim('10.0.0.5', plain, { ip: '10.0.0.5' })
    assert.equal(claim.ok, true)
    assert.equal(mgr.revoke(code.codeId), true)
    const res = mgr.validateAndClaim('10.0.0.5', plain, { ip: '10.0.0.5' })
    assert.equal(res.ok, false)
    if (!res.ok) assert.equal(res.reason, 'revoked')
  } finally {
    mgr.dispose()
  }
})

test('权限模型：预设展开、status.view 基线、远控依赖投屏、预留能力不生效', () => {
  assert.deepEqual(expandPreset('status'), ['status.view'])
  assert.deepEqual(expandPreset('cast'), ['status.view', 'screen.cast'])
  assert.deepEqual(expandPreset('input'), ['status.view', 'screen.cast', 'remote.input'])
  assert.deepEqual(expandPreset('file'), ['status.view', 'file.transfer'])
  assert.deepEqual(expandPreset('clipboard'), ['status.view', 'clipboard'])
  assert.deepEqual(effectiveCapabilities(['clipboard', 'cli']), ['status.view'])
  assert.deepEqual(normalizeRequested(['remote.input']), ['status.view', 'screen.cast', 'remote.input'])
  assert.deepEqual(normalizeRequested([]), ['status.view'])
  assert.equal(requiredCapability('screen.start'), 'screen.cast')
  assert.equal(requiredCapability('input.event'), 'remote.input')
  assert.equal(requiredCapability('file.offer'), 'file.transfer')
  assert.equal(requiredCapability('ping'), 'status.view')
  assert.equal(requiredCapability('unknown.cmd'), null)
})

test('迁移：v0 文件补齐字段并生成 .bak；损坏文件重命名后以空结构启动', () => {
  const dir = tmpDir('migrate')
  const file = path.join(dir, 'access-control.json')
  fs.writeFileSync(file, JSON.stringify({ schemaVersion: 0, codes: [], grants: null, records: undefined }))
  const store = new AccessStore(dir)
  assert.equal(store.data.schemaVersion, 1)
  assert.equal(Array.isArray(store.data.grants), true)
  assert.equal(Array.isArray(store.data.records), true)
  assert.ok(store.data.installSalt.length >= 32)
  assert.equal(fs.existsSync(path.join(dir, 'access-control.v1.bak')), true)

  const badDir = tmpDir('corrupt')
  fs.writeFileSync(path.join(badDir, 'access-control.json'), '{not-json')
  const bad = new AccessStore(badDir)
  assert.equal(bad.data.codes.length, 0)
  assert.equal(bad.notices.length > 0, true)
  assert.equal(
    fs.readdirSync(badDir).some((n) => n.startsWith('access-control.corrupt-')),
    true
  )
})

test('清理：记录保留 ≤5000 且 ≤90 天；终态码 30 天后删除，pending 保留', () => {
  const now = Date.now()
  const dir = tmpDir('prune')
  const store = new AccessStore(dir, { now: () => now })
  store.data.records = Array.from({ length: 6000 }, (_, i) => record(`a_${i}`, now - i * 1000))
  const old: PairingCode = {
    codeId: 'c_old',
    codeHash: 'ffff',
    codeHint: '••••••',
    ttlMode: '5m',
    createdAt: now - 100 * 24 * 3600 * 1000,
    expiresAt: now - 100 * 24 * 3600 * 1000 + 300_000,
    state: 'expired',
    permRequested: ['status.view'],
    permEffective: ['status.view'],
    auditId: 'a_old'
  }
  const pending: PairingCode = { ...old, codeId: 'c_pending', state: 'pending', createdAt: now, expiresAt: now + 300_000 }
  store.data.codes = [old, pending]
  const result = store.prune(now)
  assert.equal(store.data.records.length, 5000)
  assert.equal(store.data.codes.some((c) => c.codeId === 'c_old'), false)
  assert.equal(store.data.codes.some((c) => c.codeId === 'c_pending'), true)
  assert.ok(result.records > 0)
})

test('LocalBridge 六态：使用后主码返回空，生成新码后恢复 pending', () => {
  const now = Date.now()
  const dir = tmpDir('state')
  const store = new AccessStore(dir, { now: () => now })
  const mgr = new PairingCodeManager(store, { now: () => now, autoRotate: false })
  try {
    const code = mgr.create({ ttlMode: '5m' })
    const plain = mgr.plainOf(code)
    const claim = mgr.validateAndClaim('10.0.0.5', plain, { ip: '10.0.0.5' })
    if (claim.ok) mgr.consume(code.codeId, 'dev')
    assert.equal(mgr.list()[0].state, 'used')
    assert.equal(mgr.current().code, '')
    const fresh = mgr.create({ ttlMode: '5m' })
    assert.equal(mgr.current().code, mgr.plainOf(fresh))
  } finally {
    mgr.dispose()
  }
})
