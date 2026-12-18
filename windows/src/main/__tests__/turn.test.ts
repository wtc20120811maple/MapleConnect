import test from 'node:test'
import assert from 'node:assert/strict'
import {
  TURN_FALLBACK_HINT,
  TURN_INCOMPLETE_MESSAGE,
  TURN_INVALID_PORT_MESSAGE,
  TURN_INVALID_URL_MESSAGE,
  validateTurnConfig
} from '../../shared/turn'
import { defaultSettings } from '../store'

test('TURN：默认设置三项均为空，默认不启用中继', () => {
  const settings = defaultSettings()
  assert.equal(settings.turnUrl, '')
  assert.equal(settings.turnUsername, '')
  assert.equal(settings.turnCredential, '')
  assert.equal(validateTurnConfig(settings).status, 'disabled')
})

test('TURN：三项全部留空时默认禁用中继，不生成任何 ICE server', () => {
  for (const input of [
    {},
    { turnUrl: '', turnUsername: '', turnCredential: '' },
    { turnUrl: '   ', turnUsername: '  ', turnCredential: '  ' }
  ]) {
    const res = validateTurnConfig(input)
    assert.equal(res.status, 'disabled')
    assert.deepEqual(res.iceServers, [])
  }
})

test('TURN：只填写部分字段时判为无效，不能悄悄启用中继', () => {
  const cases = [
    { turnUrl: 'turn:turn.example.com:3478' },
    { turnUsername: 'user' },
    { turnCredential: 'pass' },
    { turnUrl: 'turn:turn.example.com:3478', turnUsername: 'user' },
    { turnUrl: 'turn:turn.example.com:3478', turnCredential: 'pass' },
    { turnUsername: 'user', turnCredential: 'pass' }
  ]
  for (const input of cases) {
    const res = validateTurnConfig(input)
    assert.equal(res.status, 'invalid')
    assert.equal(res.message, TURN_INCOMPLETE_MESSAGE)
    assert.deepEqual(res.iceServers, [])
  }
})

test('TURN：地址必须使用 turn:/turns:，非法地址和端口被拒绝', () => {
  const invalidUrls = [
    'stun:stun.example.com:3478',
    'http://turn.example.com:3478',
    'turn:',
    'turn:turn example.com:3478',
    'turn:turn.example.com:3478/extra',
    'turn:user@turn.example.com:3478'
  ]
  for (const turnUrl of invalidUrls) {
    const res = validateTurnConfig({ turnUrl, turnUsername: 'u', turnCredential: 'p' })
    assert.equal(res.status, 'invalid', turnUrl)
    assert.equal(res.message, TURN_INVALID_URL_MESSAGE)
  }
  for (const port of ['0', '65536', '999999']) {
    const res = validateTurnConfig({
      turnUrl: `turn:turn.example.com:${port}`,
      turnUsername: 'u',
      turnCredential: 'p'
    })
    assert.equal(res.status, 'invalid', port)
    assert.equal(res.message, TURN_INVALID_PORT_MESSAGE)
  }
})

test('TURN：有效自备配置生成 ICE servers，并归一化地址 scheme', () => {
  const res = validateTurnConfig({
    turnUrl: '  TURN:turn.example.com:3478?transport=udp  ',
    turnUsername: '  alice  ',
    turnCredential: '  s3cret  '
  })
  assert.equal(res.status, 'enabled')
  assert.deepEqual(res.iceServers, [
    {
      urls: ['turn:turn.example.com:3478?transport=udp'],
      username: 'alice',
      credential: 's3cret'
    }
  ])
})

test('TURN：支持 turns:、无端口和 IPv6 方括号地址', () => {
  for (const url of [
    'turns:turn.example.com',
    'turns:turn.example.com:5349',
    'turn:[2001:db8::1]:3478',
    'turn:turn.example.com:3478?transport=tcp'
  ]) {
    const res = validateTurnConfig({ turnUrl: url, turnUsername: 'u', turnCredential: 'p' })
    assert.equal(res.status, 'enabled', url)
    assert.equal(res.iceServers.length, 1)
    assert.deepEqual(res.iceServers[0].urls, [url])
  }
})

test('TURN：不会自动附加官方/第三方 STUN 或 TURN 服务器', () => {
  const disabled = validateTurnConfig({})
  assert.equal(disabled.status, 'disabled')
  assert.deepEqual(disabled.iceServers, [])

  const enabled = validateTurnConfig({
    turnUrl: 'turn:my-turn.example.com:3478',
    turnUsername: 'u',
    turnCredential: 'p'
  })
  assert.equal(enabled.status, 'enabled')
  assert.equal(enabled.iceServers.length, 1)
  assert.deepEqual(enabled.iceServers[0].urls, ['turn:my-turn.example.com:3478'])
})

test('TURN：打洞失败提示文案固定', () => {
  assert.equal(TURN_FALLBACK_HINT, '无内置官方中继，可选：异地组网 / 自建 TURN / IPv6 直连')
})
