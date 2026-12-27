import test from 'node:test'
import assert from 'node:assert/strict'
import { SessionGuard, type LocalContext } from '../sessionGuard'
import type { ControlServer, Peer } from '../controlServer'
import type { Capability } from '@shared/accessTypes'

function peer(perm: Capability[] | undefined, deviceId = 'dev-1'): Peer {
  return {
    key: 'p1',
    ws: {} as Peer['ws'],
    ip: '10.0.0.9',
    state: 'ready',
    deviceId,
    name: '手机',
    platform: 'android',
    inSeq: -1,
    outSeq: -1,
    lastSeen: 0,
    trusted: true,
    rttMs: 0,
    connectAt: 0,
    caps: [],
    fingerprint: '',
    perm: perm ? new Set(perm) : undefined
  }
}

function fakeControl(): { control: ControlServer; kicks: string[] } {
  const kicks: string[] = []
  const control = {
    kick: (deviceId: string) => {
      kicks.push(deviceId)
    }
  } as unknown as ControlServer
  return { control, kicks }
}

const localCtx = (patch: Partial<LocalContext> = {}): LocalContext => ({
  webContentsId: 1,
  frameUrl: 'file:///app/index.html',
  isMainWindow: true,
  isTopFrame: true,
  devToolsOpened: false,
  managed: false,
  ...patch
})

test('能力校验：只有 status.view 时投屏/输入/文件指令被拒绝，ping 放行', () => {
  const { control } = fakeControl()
  const guard = new SessionGuard(control, { maxStrikes: 0 })
  const p = peer(['status.view'])
  assert.equal(guard.authorize(p, { t: 'ping' }).ok, true)
  assert.equal(guard.authorize(p, { t: 'screen.start', castId: 'c1' }).reason, 'perm_denied')
  assert.equal(guard.authorize(p, { t: 'file.offer', taskId: 't1' }).reason, 'perm_denied')
  guard.bind('cast', 'c1', 'dev-1')
  assert.equal(guard.authorize(p, { t: 'input.event', castId: 'c1' }).reason, 'perm_denied')
})

test('能力校验：screen.stop 为收尾例外，归属正确即可停止', () => {
  const { control } = fakeControl()
  const guard = new SessionGuard(control, { maxStrikes: 0 })
  guard.bind('cast', 'c1', 'dev-1')
  const p = peer(['status.view'])
  assert.equal(guard.authorize(p, { t: 'screen.stop', castId: 'c1' }).ok, true)
  // 其他设备仍然不能停止别人的投屏
  const other = peer(['status.view', 'screen.cast'], 'dev-2')
  assert.equal(guard.authorize(other, { t: 'screen.stop', castId: 'c1' }).reason, 'owner_mismatch')
})

test('归属校验优先于能力：任务被他人占用时返回 task_id_taken 并计数', () => {
  const { control, kicks } = fakeControl()
  const guard = new SessionGuard(control, { maxStrikes: 1 })
  guard.bind('cast', 'c1', 'dev-1')
  const intruder = peer(['status.view', 'screen.cast'], 'dev-2')
  const alerts: string[] = []
  guard.on('security-alert', (a) => alerts.push(a.reason))
  const verdict = guard.authorize(intruder, { t: 'screen.start', castId: 'c1' })
  assert.equal(verdict.ok, false)
  assert.equal(verdict.reason, 'task_id_taken')
  assert.equal(alerts.includes('task_id_taken'), true)
  assert.deepEqual(kicks, ['dev-2'])
})

test('未知指令默认拒绝但不计违规、不踢连接', () => {
  const { control, kicks } = fakeControl()
  const guard = new SessionGuard(control, { maxStrikes: 1 })
  const p = peer(['status.view', 'screen.cast'])
  const verdict = guard.authorize(p, { t: 'future.cmd' })
  assert.equal(verdict.ok, false)
  assert.equal(verdict.reason, 'unknown_command')
  assert.deepEqual(kicks, [])
})

test('权限为空数组时 fail-closed：连广播指令也被拒绝', () => {
  const { control } = fakeControl()
  const guard = new SessionGuard(control, { maxStrikes: 0 })
  const p = peer([])
  assert.equal(guard.authorize(p, { t: 'ping' }).reason, 'perm_denied')
  assert.equal(guard.authorize(p, { t: 'device.update' }).reason, 'perm_denied')
})

test('旧客户端（perm 未设置）按完整权限处理，保持 v0.2.1 行为', () => {
  const { control } = fakeControl()
  const guard = new SessionGuard(control, { maxStrikes: 0 })
  const legacy = peer(undefined)
  guard.bind('cast', 'c1', 'dev-1')
  assert.equal(guard.authorize(legacy, { t: 'screen.start', castId: 'c2' }).ok, true)
  assert.equal(guard.authorize(legacy, { t: 'input.event', castId: 'c1' }).ok, true)
  assert.equal(guard.authorize(legacy, { t: 'file.offer', taskId: 't1' }).ok, true)
})

test('本地 IPC 鉴权：窗口/来源/集控/DevTools 四道检查', () => {
  const { control } = fakeControl()
  const guard = new SessionGuard(control)
  assert.equal(guard.authorizeLocal('code.create', localCtx()).ok, true)
  assert.equal(
    guard.authorizeLocal('code.create', localCtx({ isTopFrame: false })).reason,
    'not_privileged_frame'
  )
  assert.equal(
    guard.authorizeLocal('code.create', localCtx({ isMainWindow: false })).reason,
    'not_privileged_frame'
  )
  assert.equal(
    guard.authorizeLocal('code.create', localCtx({ frameUrl: 'https://evil.example' })).reason,
    'bad_origin'
  )
  assert.equal(
    guard.authorizeLocal('code.create', localCtx({ managed: true })).reason,
    'operator_capability'
  )
  assert.equal(guard.authorizeLocal('record.list', localCtx({ managed: true })).ok, true)
  assert.equal(
    guard.authorizeLocal('diag.export', localCtx({ devToolsOpened: true })).reason,
    'confirm_required'
  )
  assert.equal(guard.authorizeLocal('quality.read', localCtx({ devToolsOpened: true })).ok, true)
})
