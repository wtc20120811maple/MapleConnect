import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  anomaliesOf,
  buildQualitySample,
  healthOf,
  metric,
  metricValue,
  QualityStore,
  reasonLabel,
  unavailable,
  withStaleness
} from '../quality'
import { classifyNetwork } from '../diagnostics'
import {
  cidrOf,
  classifyInterface,
  inCidr,
  isTailscaleCgnat,
  netmaskToPrefix,
  peerSubnet,
  resolveRoute,
  type IfaceInfo
} from '../netInfo'

const iface = (name: string, address: string, netmask: string, kind: IfaceInfo['kind'], virtual: boolean): IfaceInfo => ({
  name,
  address,
  netmask,
  cidr: cidrOf(address, netmask) as string,
  kind,
  virtual
})

test('Metric：不可用语义与 0 的区分，stale 自动降级', () => {
  assert.deepEqual(metric(null), { v: null, reason: 'not_measured' })
  assert.deepEqual(metric(undefined), { v: null, reason: 'not_measured' })
  assert.deepEqual(metric(-1), { v: null, reason: 'not_measured' })
  const zero = metric(0, 'rtp-seq', 1000)
  assert.equal(zero.v, 0)
  assert.equal(metricValue(zero), 0)
  assert.equal(metricValue(unavailable('not_supported')), null)
  assert.equal(reasonLabel('not_supported').includes('不支持'), true)
  const stale = withStaleness(zero, 5000, 3000)
  assert.equal(stale.v, null)
  if (stale.v === null) assert.equal(stale.reason, 'stale')
  assert.equal(withStaleness(zero, 2000, 3000).v, 0)
})

test('QualitySample：缺失字段一律不可用，不填 0', () => {
  const sample = buildQualitySample({
    dir: 'phone_to_pc',
    controlRttMs: null,
    mediaRttMs: null,
    jitterMs: null,
    lossPermille: null,
    recvKbps: 0,
    decodedFps: null,
    width: null,
    height: null,
    decodeMs: null,
    renderMs: null,
    net: { type: 'unknown', iface: null, subnet: null, routed: false }
  })
  assert.equal(sample.latency.controlRttMs.v, null)
  assert.equal(sample.jitterMs.v, null)
  assert.equal(sample.udp.nacksReceived.v, null)
  assert.equal(sample.decodeMs.v, null)
  assert.equal(sample.renderMs.v, null)
  assert.equal(sample.bandwidth.capacityKbps.v, null)
  assert.equal(sample.resolution, null)
  assert.equal(sample.fps.decoded.v, null)
  assert.equal(sample.bandwidth.recvKbps.v, 0)
  assert.equal(sample.health, 'unknown')
})

test('异常判定：丢包/延迟/抖动/解码/渲染/重连阈值', () => {
  const sample = buildQualitySample({
    dir: 'phone_to_pc',
    controlRttMs: 120,
    jitterMs: 50,
    lossPermille: 60,
    recvKbps: 4000,
    decodedFps: 40,
    width: 1920,
    height: 1080,
    decodeMs: 20,
    renderMs: 18,
    reconnects: 3,
    nackSent: 4,
    net: { type: 'lan', iface: 'WLAN', subnet: '192.168.1.0/24', routed: false }
  })
  const list = anomaliesOf(sample)
  for (const code of ['loss', 'latency', 'jitter', 'decode', 'render', 'reconnect']) {
    assert.equal(list.includes(code), true, `缺少异常 ${code}`)
  }
  assert.equal(sample.health, 'bad')
  const healthy = buildQualitySample({
    dir: 'phone_to_pc',
    controlRttMs: 20,
    jitterMs: 5,
    lossPermille: 0,
    decodedFps: 60,
    net: { type: 'lan', iface: 'WLAN', subnet: '192.168.1.0/24', routed: false }
  })
  assert.equal(healthy.health, 'good')
})

test('聚合与历史：均值/p95/峰值，会话摘要最多 3 条', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fengli-quality-'))
  const store = new QualityStore(dir)
  for (let i = 1; i <= 5; i++) {
    store.ingest(
      'dev1',
      buildQualitySample({
        dir: 'phone_to_pc',
        now: 1000 + i,
        controlRttMs: i * 10,
        lossPermille: i,
        decodedFps: 50,
        net: { type: 'lan', iface: 'WLAN', subnet: '192.168.1.0/24', routed: false }
      })
    )
  }
  const agg = store.aggregate('dev1')
  assert.equal(agg.samples, 5)
  assert.equal(agg.latencyMs?.avg, 30)
  assert.equal(agg.latencyMs?.max, 50)
  assert.equal(agg.lossPermille?.p95, 5)
  store.finalize('dev1', 2000)
  store.finalize('dev1', 3000)
  store.finalize('dev1', 4000)
  store.finalize('dev1', 5000)
  assert.equal(store.sessionHistory().length, 3)
  const raw = fs.readFileSync(path.join(dir, 'quality-history.json'), 'utf8')
  assert.equal(raw.includes('192.168'), false)
})

test('网络接口分类：Tailscale/ZeroTier/EasyTier/WireGuard/物理网卡', () => {
  assert.equal(classifyInterface('Tailscale', '100.101.2.3').kind, 'tailscale')
  assert.equal(classifyInterface('以太网', '100.101.2.3').kind, 'tailscale')
  assert.equal(isTailscaleCgnat('100.64.0.1'), true)
  assert.equal(isTailscaleCgnat('192.168.1.2'), false)
  assert.equal(classifyInterface('ZeroTier One', '10.147.20.5').kind, 'zerotier')
  assert.equal(classifyInterface('EasyTier', '10.1.2.3').kind, 'easytier')
  assert.equal(classifyInterface('wg0', '10.9.0.2').kind, 'wireguard')
  assert.equal(classifyInterface('WLAN', '192.168.1.20').kind, 'lan')
  assert.equal(classifyInterface('tun0', '10.8.0.2').kind, 'unknown')
  assert.equal(classifyInterface('tun0', '10.8.0.2').virtual, true)
})

test('CIDR 与路由：同网段直连 / 跨网段经网关 / 虚拟网段', () => {
  assert.equal(netmaskToPrefix('255.255.255.0'), 24)
  assert.equal(netmaskToPrefix('255.0.0.255'), null)
  assert.equal(cidrOf('192.168.1.20', '255.255.255.0'), '192.168.1.0/24')
  assert.equal(inCidr('192.168.1.99', '192.168.1.0/24'), true)
  assert.equal(inCidr('192.168.2.99', '192.168.1.0/24'), false)

  const lan = iface('WLAN', '192.168.1.20', '255.255.255.0', 'lan', false)
  const ts = iface('Tailscale', '100.101.2.3', '255.255.0.0', 'tailscale', true)
  const direct = resolveRoute('192.168.1.50', [lan, ts])
  assert.equal(direct.routed, false)
  assert.equal(direct.iface, 'WLAN')
  assert.equal(direct.subnet, '192.168.1.0/24')
  const viaTs = resolveRoute('100.101.9.9', [lan, ts])
  assert.equal(viaTs.routed, false)
  assert.equal(viaTs.kind, 'tailscale')
  assert.equal(viaTs.virtual, true)
  const routed = resolveRoute('8.8.8.8', [ts, lan])
  assert.equal(routed.routed, true)
  assert.equal(routed.virtual, false)
  assert.equal(peerSubnet('8.8.8.8', routed), '192.168.1.0/24')
})

test('诊断判定树：8 类结论，首个命中即返回', () => {
  assert.equal(classifyNetwork({ pairFailReason: 'used' }).code, 'pairing_invalid')
  assert.equal(classifyNetwork({ rejectReason: 'signature' }).code, 'auth_failed')
  assert.equal(classifyNetwork({ kickCode: 'perm_revoked' }).code, 'auth_failed')
  assert.equal(classifyNetwork({ tcpError: 'refused' }).code, 'network_unreachable')
  assert.equal(classifyNetwork({ handshakeTimedOut: true, tcpError: 'timeout' }).code, 'network_unreachable')
  assert.equal(
    classifyNetwork({ handshakeTimedOut: true, tcpError: 'timeout', mdnsDiscovered: true }).code,
    'port_blocked'
  )
  assert.equal(classifyNetwork({ transportError: 'bad_token' }).code, 'media_negotiation_failed')
  assert.equal(
    classifyNetwork({ mediaStarted: true, udpSilentMs: 5000, virtualEgress: true }).code,
    'virtual_nic_anomaly'
  )
  assert.equal(classifyNetwork({ lossPermille: 80 }).code, 'degraded')
  assert.equal(classifyNetwork({ hasFrames: true, controlOk: true }).code, 'healthy')
})
