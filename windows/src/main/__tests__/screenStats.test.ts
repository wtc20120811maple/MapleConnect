import test from 'node:test'
import assert from 'node:assert/strict'
import { buildScreenStatsPayload } from '../screenStats'
import { SenderTelemetry } from '../senderTelemetry'

test('screen.stats：新增字段齐全，无法测量时为 null 而不是 0', () => {
  const msg = buildScreenStatsPayload({
    castId: 'c1',
    width: 1920,
    height: 1080,
    fps: 60,
    kbps: 8000,
    rttMs: 0
  })
  assert.equal(msg.t, 'screen.stats')
  for (const key of ['decodeMs', 'renderMs', 'connectMs', 'reconnects', 'fragRecv']) {
    assert.equal(key in msg, true, `缺少 ${key}`)
    assert.equal(msg[key], null, `${key} 应为 null`)
  }
  assert.equal(msg.rttMs, null)
  assert.equal(msg.netType, 'unknown')
  assert.equal('subnet' in msg, true)
  assert.equal(msg.subnet, null)
  assert.equal('diagCode' in msg, true)
  assert.equal(msg.diagCode, null)
})

test('screen.stats：上下文与会话指标按值下发，抖动保留一位小数', () => {
  const msg = buildScreenStatsPayload({
    castId: 'c2',
    width: 1280,
    height: 720,
    fps: 45,
    kbps: 4000,
    rttMs: 32,
    decodeMs: 5.2,
    renderMs: 2.1,
    jitterMs: 1.26,
    bufferMs: 14,
    lossPermille: 3,
    nack: 2,
    fragRecv: 900,
    context: {
      connectMs: 850,
      reconnects: 2,
      netType: 'tailscale',
      subnet: '100.64.0.0/24',
      diagCode: 'degraded'
    }
  })
  assert.equal(msg.decodeMs, 5.2)
  assert.equal(msg.renderMs, 2.1)
  assert.equal(msg.connectMs, 850)
  assert.equal(msg.reconnects, 2)
  assert.equal(msg.fragRecv, 900)
  assert.equal(msg.netType, 'tailscale')
  assert.equal(msg.subnet, '100.64.0.0/24')
  assert.equal(msg.diagCode, 'degraded')
  assert.equal(msg.jitterMs, 1.3)
  assert.equal(msg.bufferMs, 14)
  assert.equal(msg.lossPermille, 3)
  assert.equal(msg.nack, 2)
})

test('sender.stats：按 castId 隔离，非当前会话/非归属设备一律拒绝', () => {
  const telemetry = new SenderTelemetry()
  const active = { castId: 'cast-a', deviceId: 'dev-1' }
  assert.equal(telemetry.accept(active, 'dev-1', { kbps: 100 }), true)
  assert.equal(telemetry.get('cast-a').kbps, 100)

  // 其他设备伪造
  assert.equal(telemetry.accept(active, 'dev-2', { kbps: 200 }), false)
  // 旧会话 castId 迟到
  assert.equal(telemetry.accept(active, 'dev-1', { castId: 'cast-old', kbps: 300 }), false)
  // 无活动会话
  assert.equal(telemetry.accept(null, 'dev-1', { kbps: 400 }), false)
  assert.equal(telemetry.get('cast-a').kbps, 100)
  assert.deepEqual(telemetry.get('cast-old'), {})

  telemetry.clear()
  assert.deepEqual(telemetry.get('cast-a'), {})
})
