import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { buildDiagnostics, classifyNetwork, diagFileName, DIAGNOSIS_TEXT } from '../diagnostics'
import { createZip, readZip, crc32 } from '../zip'
import { buildQualitySample } from '../quality'
import { LogSink } from '../logSink'
import type { AccessStoreData } from '../accessStore'

const SAMPLE_CODE = '482 916'
const RAW_PUBLIC_KEY = Buffer.from('SPKI-RAW-VALUE').toString('base64')

function fixture(): Parameters<typeof buildDiagnostics>[0] {
  const now = Date.now()
  const access: AccessStoreData = {
    schemaVersion: 1,
    installSalt: '<redacted>',
    codes: [
      {
        codeId: 'c_1',
        codeHash: 'deadbeefdeadbeef',
        codeHint: '••••••',
        codeCipher: 'CIPHER-SECRET',
        ttlMode: '5m',
        createdAt: now - 60_000,
        expiresAt: now + 60_000,
        state: 'used',
        usedAt: now,
        usedByDeviceId: 'dev-1',
        permRequested: ['status.view', 'screen.cast', 'clipboard'],
        permEffective: ['status.view', 'screen.cast'],
        auditId: 'a_1',
        binding: { name: '小明的手机', platform: 'android' }
      }
    ],
    grants: [
      {
        grantId: 'g_1',
        deviceId: 'dev-1',
        perm: ['status.view', 'screen.cast'],
        permRequested: ['status.view', 'screen.cast'],
        source: 'code',
        codeId: 'c_1',
        grantedAt: now,
        auditId: 'a_1'
      }
    ],
    records: [
      {
        auditId: 'a_1',
        codeId: 'c_1',
        deviceId: 'dev-1',
        deviceName: '小明的手机',
        platform: 'android',
        fingerprint: 'abcd1234',
        sourceIp: '192.168.1.9',
        netType: 'lan',
        subnet: '192.168.1.0/24',
        result: 'binding_mismatch',
        failReason: 'platform_mismatch',
        timings: { acceptedAt: now, totalMs: 120 },
        startedAt: now,
        finishedAt: now + 120
      }
    ],
    meta: { lastPruneAt: 0, createdAt: now }
  }
  const quality = buildQualitySample({
    dir: 'phone_to_pc',
    controlRttMs: 20,
    jitterMs: 3,
    lossPermille: 2,
    recvKbps: 4000,
    decodedFps: 60,
    width: 1920,
    height: 1080,
    decodeMs: 6,
    renderMs: 4,
    net: { type: 'lan', iface: 'WLAN', subnet: '192.168.1.0/24', routed: false }
  })
  return {
    version: '0.3.0',
    platform: 'windows',
    keepFullIp: false,
    system: { appVersion: '0.3.0', osRelease: '10.0.26100', locale: 'zh-CN' },
    network: {
      interfaces: [{ name: 'WLAN', address: '192.168.1.20', cidr: '192.168.1.0/24', kind: 'lan', virtual: false }],
      route: { egress: '192.168.1.20', iface: 'WLAN', subnet: '192.168.1.0/24', routed: false, virtual: false }
    },
    access,
    devices: [
      {
        deviceId: 'dev-1',
        name: '小明的手机',
        platform: 'android',
        publicKey: RAW_PUBLIC_KEY,
        pairedAt: now,
        lastSeenAt: now,
        perm: ['status.view', 'screen.cast']
      }
    ],
    sessions: [
      {
        deviceId: 'dev-1',
        deviceName: '小明的手机',
        platform: 'android',
        connectAt: now,
        reconnects: 1,
        ip: '192.168.1.9',
        perm: ['status.view', 'screen.cast']
      }
    ],
    quality: {
      samples: [quality],
      aggregate: null,
      history: [],
      diagnosis: classifyNetwork({ hasFrames: true, controlOk: true })
    },
    settings: {
      deviceName: '小明的电脑',
      castFps: 60,
      turnCredential: 'super-secret-credential',
      turnUsername: 'turnuser',
      turnUrl: 'turn:turn.example.com:3478',
      receiveDir: 'C:\\Users\\bob\\Downloads\\枫连',
      diagUploadUrl: 'https://diag.example.com'
    },
    logs: [
      {
        name: 'app.log',
        data: Buffer.from(
          `2026-01-01 INFO 连接码 ${SAMPLE_CODE} token=abcdef0123456789abcdef0123456789 ip=192.168.1.9 path=C:\\Users\\bob\\a.txt`
        )
      }
    ],
    crashes: [{ name: 'crash1.dmp', size: 1024, mtime: 1, hash: 'abcd1234' }]
  }
}

function entriesOf(zip: Buffer): Map<string, Buffer> {
  const map = new Map<string, Buffer>()
  for (const entry of readZip(zip, true)) map.set(entry.name, entry.data ?? Buffer.alloc(0))
  return map
}

test('ZIP：写入后可回读，CRC/大小一致，篡改可被发现', () => {
  const zip = createZip([
    { name: 'a.txt', data: 'hello 枫连' },
    { name: 'dir/b.json', data: JSON.stringify({ x: 1 }) }
  ])
  const entries = readZip(zip, true)
  assert.equal(entries.length, 2)
  assert.equal(entries[0].data?.toString('utf8'), 'hello 枫连')
  assert.equal(crc32(Buffer.from('hello 枫连')), entries[0].crc)
  const bad = Buffer.from(zip)
  const idx = bad.indexOf(Buffer.from('枫连'))
  bad[idx] = 0x00
  assert.throws(() => readZip(bad, true))
})

test('诊断包：目录完整、manifest/checksums 自洽、回读校验通过', () => {
  const diag = buildDiagnostics(fixture())
  const entries = entriesOf(diag.zip)
  const names = [...entries.keys()]
  for (const name of names) assert.equal(name.startsWith('fengli-diag/'), true)
  for (const required of [
    'manifest.json',
    'README.txt',
    'summary.txt',
    'system.json',
    'network.json',
    'pairing.json',
    'sessions.json',
    'quality.json',
    'config.json',
    'logs/app.log',
    'crash/crash-index.json',
    'checksums.sha256'
  ]) {
    assert.equal(names.includes(`fengli-diag/${required}`), true, `缺少 ${required}`)
  }
  const manifest = JSON.parse(entries.get('fengli-diag/manifest.json')!.toString('utf8')) as {
    files: { name: string; size: number; sha256: string }[]
    redaction: { fullIp: boolean }
  }
  assert.equal(manifest.redaction.fullIp, false)
  for (const file of manifest.files) {
    const buf = entries.get(`fengli-diag/${file.name}`)
    assert.ok(buf, `manifest 条目缺失 ${file.name}`)
    assert.equal(buf!.length, file.size)
  }
  const checksums = entries.get('fengli-diag/checksums.sha256')!.toString('utf8').trim().split('\n')
  assert.equal(checksums.length, names.length - 1)
  assert.ok(diag.summary.includes('诊断摘要'))
  assert.ok(diag.summary.includes('不可用') || diag.summary.includes('ms') || diag.summary.includes('‰'))
})

test('诊断包脱敏：无连接码/密钥/token/公钥原文/路径，IP 掩码', () => {
  const diag = buildDiagnostics(fixture())
  const entries = entriesOf(diag.zip)
  const allText = [...entries.values()].map((b) => b.toString('utf8')).join('\n')
  for (const secret of [
    SAMPLE_CODE,
    'super-secret-credential',
    'CIPHER-SECRET',
    RAW_PUBLIC_KEY,
    'abcdef0123456789abcdef0123456789',
    'C:\\Users\\bob',
    '192.168.1.9',
    '192.168.1.20',
    '小明的手机',
    '小明的电脑'
  ]) {
    assert.equal(allText.includes(secret), false, `未脱敏：${secret}`)
  }
  const pairing = JSON.parse(entries.get('fengli-diag/pairing.json')!.toString('utf8')) as {
    records: { sourceIp: string }[]
    devices: { pubKeyFingerprint: string; name: string }[]
    qr: string
    clipboard: string
  }
  assert.equal(pairing.records[0].sourceIp, '192.168.*.*')
  assert.notEqual(pairing.devices[0].pubKeyFingerprint, '')
  assert.equal(pairing.devices[0].pubKeyFingerprint.includes(RAW_PUBLIC_KEY), false)
  assert.equal(pairing.qr, 'not_collected')
  assert.equal(pairing.clipboard, 'not_collected')
  const config = JSON.parse(entries.get('fengli-diag/config.json')!.toString('utf8')) as Record<string, unknown>
  assert.equal('turnCredential' in config, false)
  assert.equal('turnUsername' in config, false)
  assert.equal(config.turnCredentialConfigured, true)
  assert.equal(String(config.receiveDir).includes('bob'), false)
  const network = JSON.parse(entries.get('fengli-diag/network.json')!.toString('utf8')) as {
    interfaces: { address: string }[]
  }
  assert.equal(network.interfaces[0].address, '192.168.*.*')
})

test('诊断包：超大日志截断到 20MB 以内，不产出半成品', () => {
  const input = fixture()
  input.logs = [{ name: 'cast-stats.log', data: Buffer.alloc(22 * 1024 * 1024, 0x61) }]
  const diag = buildDiagnostics(input)
  assert.ok(diag.zip.length <= 20 * 1024 * 1024)
  const entries = entriesOf(diag.zip)
  const log = entries.get('fengli-diag/logs/cast-stats.log')
  assert.ok(log)
  assert.ok((log?.length ?? 0) <= 20 * 1024 * 1024)
})

test('日志轮转：超过上限后生成 .1/.2 并删除最旧，写入内容已脱敏', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fengli-logs-'))
  const sink = new LogSink(dir, 1)
  const chunk = 'x'.repeat(64 * 1024)
  for (let i = 0; i < 80; i++) sink.write('app', `${i} ${chunk}`)
  const files = fs.readdirSync(path.join(dir, 'logs'))
  assert.ok(files.includes('app.log'))
  assert.ok(files.length >= 2, '应产生轮转文件')
  const base = path.join(dir, 'logs', 'app.log')
  assert.ok(fs.statSync(base).size <= 1024 * 1024)

  sink.write('app', '连接码 123 456 token=abcdef0123456789abcdef0123456789 ip=10.1.2.3')
  const text = fs.readFileSync(base, 'utf8')
  assert.equal(text.includes('123 456'), false)
  assert.equal(text.includes('abcdef0123456789abcdef0123456789'), false)
  // 本地日志保留 IP（导出时才掩码）
  assert.equal(text.includes('10.1.2.3'), true)
})

test('文件名与诊断文案：固定格式与 8 类结论', () => {
  assert.match(diagFileName('windows', new Date(2026, 0, 2, 3, 4, 5).getTime()), /^fengli-diag-windows-\d{8}-\d{6}\.zip$/)
  for (const code of [
    'pairing_invalid',
    'auth_failed',
    'network_unreachable',
    'port_blocked',
    'virtual_nic_anomaly',
    'media_negotiation_failed',
    'degraded',
    'healthy'
  ] as const) {
    assert.ok(DIAGNOSIS_TEXT[code].title.length > 0)
    assert.ok(DIAGNOSIS_TEXT[code].hint.length > 0)
  }
})
