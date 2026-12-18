import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { EventEmitter } from 'node:events'
import type { Socket } from 'node:net'
import crypto from 'node:crypto'
import {
  deriveControlKey,
  deriveFileKey,
  ecdh,
  generateEphemeral,
  generateIdentity,
  identityFromPrivate,
  open,
  openJson,
  seal,
  sealJson,
  sign,
  verify
} from '../crypto'
import { PairingCodeManager } from '../pairing'
import {
  MAX_FILE_SIZE,
  formatBytes,
  isDangerousFile,
  sanitizeName,
  sanitizeRelPath,
  uniquePath
} from '../fileSecurity'
import { SealedReader, SealedWriter } from '../dataChannel'
import { CODE_MAX_FAILURES, CODE_TTL_SECONDS } from '../../shared/types'

test('身份密钥：生成后可还原且签名可验证', () => {
  const id = generateIdentity()
  assert.match(id.deviceId, /^[0-9a-f]{16}$/)
  const restored = identityFromPrivate(id.privateKey)
  assert.equal(restored.deviceId, id.deviceId)
  assert.equal(restored.publicKey, id.publicKey)
  const data = 'fengli-hello|abc|def|123'
  const sig = sign(id.privateKey, data)
  assert.equal(verify(id.publicKey, data, sig), true)
  assert.equal(verify(id.publicKey, data + 'x', sig), false)
})

test('ECDH：双方派生相同控制密钥，AES-GCM 可加解密且防篡改', () => {
  const a = generateEphemeral()
  const b = generateEphemeral()
  const sharedA = ecdh(a.privateKey, b.publicKey)
  const sharedB = ecdh(b.privateKey, a.publicKey)
  assert.ok(sharedA.equals(sharedB))
  const keyA = deriveControlKey(sharedA, 'session-1')
  const keyB = deriveControlKey(sharedB, 'session-1')
  assert.ok(keyA.equals(keyB))

  const sealed = seal(keyA, Buffer.from('hello 枫连'))
  const plain = open(keyB, sealed)
  assert.equal(plain?.toString('utf8'), 'hello 枫连')

  const tampered = { ...sealed, d: sealed.d.slice(0, -8) + 'AAAAAAAA' }
  assert.equal(open(keyB, tampered), null)
  const otherKey = crypto.randomBytes(32)
  assert.equal(open(otherKey, sealed), null)
})

test('文件密钥按 taskId 隔离', () => {
  const session = crypto.randomBytes(32)
  const k1 = deriveFileKey(session, 's1', 'task-a')
  const k2 = deriveFileKey(session, 's1', 'task-b')
  assert.notEqual(k1.toString('hex'), k2.toString('hex'))
  const sealed = sealJson(k1, { t: 'file.data' }, 'fengli-data')
  const parsed = openJson<{ t: string }>(k1, sealed, 'fengli-data')
  assert.equal(parsed?.t, 'file.data')
  assert.equal(openJson(k2, sealed, 'fengli-data'), null)
})

test('连接码：正确校验、5 次失败锁定、过期自动轮换', () => {
  const m = new PairingCodeManager()
  try {
    const code = m.current().code
    assert.match(code, /^\d{6}$/)
    assert.deepEqual(m.validate('10.0.0.5', code), { ok: true })

    for (let i = 1; i <= CODE_MAX_FAILURES - 1; i++) {
      const r = m.validate('10.0.0.6', '000000' === code ? '111111' : '000000')
      assert.equal(r.ok, false)
      assert.equal(r.reason, 'bad_code')
    }
    const last = m.validate('10.0.0.6', '000000' === code ? '111111' : '000000')
    assert.equal(last.reason, 'locked')
    assert.equal(m.isLocked('10.0.0.6'), true)
    assert.equal(m.validate('10.0.0.6', code).reason, 'locked')

    // 其他 IP 不受影响
    assert.equal(m.validate('10.0.0.7', code).ok, true)
    m.clearFailures()
    assert.equal(m.validate('10.0.0.6', code).ok, true)

    const expired = m.validate('10.0.0.8', m.current().code, Date.now() + CODE_TTL_SECONDS * 1000 + 5)
    assert.equal(expired.ok, false)
    assert.equal(expired.reason, 'expired')
  } finally {
    m.dispose()
  }
})

test('文件安全：清洗名、拒绝路径穿越、危险类型识别', () => {
  assert.equal(sanitizeName('a<b>:c?.txt'), 'a_b__c_.txt')
  assert.equal(sanitizeName('CON.txt'), '_CON.txt')
  assert.equal(sanitizeName('..'), 'file')
  assert.equal(sanitizeRelPath('sub/../x.txt', 'x.txt'), null)
  assert.equal(sanitizeRelPath('C:\\Windows\\evil.exe', 'evil.exe'), null)
  assert.equal(sanitizeRelPath('/etc/passwd', 'passwd'), 'etc/passwd')
  assert.equal(sanitizeRelPath('照片/2026/a.jpg', 'a.jpg'), '照片/2026/a.jpg')
  assert.equal(isDangerousFile('setup.exe'), true)
  assert.equal(isDangerousFile('app.APK'), true)
  assert.equal(isDangerousFile('notes.txt'), false)
  assert.equal(MAX_FILE_SIZE, 20 * 1024 * 1024 * 1024)
  assert.equal(formatBytes(1536), '1.5 KB')
})

test('保存路径：重名自动追加序号', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fengli-test-'))
  try {
    fs.writeFileSync(path.join(dir, '报告.pdf'), 'x')
    assert.equal(uniquePath(dir, '报告.pdf'), path.join(dir, '报告 (1).pdf'))
    assert.equal(uniquePath(dir, 'nested/new.txt'), path.join(dir, 'nested', 'new.txt'))
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

async function sealRoundtrip(key: Buffer, wrongKey?: Buffer): Promise<Buffer[]> {
  const fake = new EventEmitter() as unknown as Socket
  const reader = new SealedReader(fake, wrongKey ?? key)
  const writer = new SealedWriter(fake, key)
  const result = (async () => {
    const out: Buffer[] = []
    for await (const frame of reader.frames()) out.push(frame)
    return out
  })()
  fake.emit('data', writer.encode(Buffer.from('chunk-1')))
  fake.emit('data', writer.encode(Buffer.from('chunk-2')))
  fake.emit('end')
  return result
}

test('数据通道：密封帧往返并支持多帧', async () => {
  const key = crypto.randomBytes(32)
  const frames = await sealRoundtrip(key)
  assert.deepEqual(
    frames.map((f) => f.toString('utf8')),
    ['chunk-1', 'chunk-2']
  )
})

test('数据通道：错误密钥导致解密失败', async () => {
  const key = crypto.randomBytes(32)
  await assert.rejects(sealRoundtrip(key, crypto.randomBytes(32)))
})

test('数据通道：SealedReader 队列上限与背压控制（pause/resume）', async () => {
  const key = crypto.randomBytes(32)
  class MockSocket extends EventEmitter {
    pauseCalls = 0
    resumeCalls = 0
    paused = false
    pause(): this {
      this.paused = true
      this.pauseCalls += 1
      return this
    }
    resume(): this {
      this.paused = false
      this.resumeCalls += 1
      return this
    }
  }
  const sock = new MockSocket()
  const reader = new SealedReader(sock as unknown as Socket, key, 'fengli-data', {
    maxQueueFrames: 4,
    maxQueueBytes: 4096,
    highWaterMarkBytes: 1024,
    lowWaterMarkBytes: 256
  })
  const writer = new SealedWriter(sock as unknown as Socket, key)

  const received: string[] = []
  const consuming = (async () => {
    for await (const frame of reader.frames()) {
      received.push(frame.toString('utf8'))
      // 模拟慢速消费者，让数据先触发背压
      await new Promise((r) => setTimeout(r, 10))
    }
  })()

  // 发送 3 帧（超过 highWaterMarkFrames=2），应触发 socket.pause()
  sock.emit('data', writer.encode(Buffer.from('f1')))
  sock.emit('data', writer.encode(Buffer.from('f2')))
  sock.emit('data', writer.encode(Buffer.from('f3')))
  assert.ok(sock.pauseCalls >= 1, '队列达到高水位应暂停 socket')
  assert.equal(sock.paused, true)

  // 等待消费者消化队列（此时流尚未结束，应触发 socket.resume()）
  await new Promise((r) => setTimeout(r, 60))
  assert.ok(sock.resumeCalls >= 1, '消费低于低水位后应恢复 socket')
  assert.equal(sock.paused, false)

  sock.emit('end')
  await consuming
  assert.deepEqual(received, ['f1', 'f2', 'f3'])
  assert.equal(reader.droppedCount, 0)
})

test('数据通道：SealedReader 队列过载丢弃策略防止 OOM', async () => {
  const key = crypto.randomBytes(32)
  const fake = new EventEmitter() as unknown as Socket
  let dropEvents = 0
  const reader = new SealedReader(fake, key, 'fengli-data', {
    maxQueueFrames: 3,
    maxQueueBytes: 4096,
    overloadPolicy: 'drop-oldest',
    onDrop: (n) => {
      dropEvents += n
    }
  })
  const writer = new SealedWriter(fake, key)

  const out: string[] = []
  const run = (async () => {
    for await (const frame of reader.frames()) {
      out.push(frame.toString('utf8'))
    }
  })()

  for (let i = 1; i <= 6; i += 1) {
    fake.emit('data', writer.encode(Buffer.from(`msg-${i}`)))
  }
  fake.emit('end')
  await run
  assert.deepEqual(out, ['msg-4', 'msg-5', 'msg-6'])
  assert.equal(reader.droppedCount, 3)
  assert.equal(dropEvents, 3)

  // drop-newest 策略与原始缓冲区溢出保护
  const fake2 = new EventEmitter() as unknown as Socket
  const readerNewest = new SealedReader(fake2, key, 'fengli-data', {
    maxQueueFrames: 2,
    overloadPolicy: 'drop-newest'
  })
  const writer2 = new SealedWriter(fake2, key)
  const out2: string[] = []
  const run2 = (async () => {
    for await (const frame of readerNewest.frames()) out2.push(frame.toString('utf8'))
  })()
  fake2.emit('data', writer2.encode(Buffer.from('a')))
  fake2.emit('data', writer2.encode(Buffer.from('b')))
  fake2.emit('data', writer2.encode(Buffer.from('c')))
  fake2.emit('end')
  await run2
  assert.deepEqual(out2, ['a', 'b'])
  assert.equal(readerNewest.droppedCount, 1)
})
