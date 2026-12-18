import crypto from 'node:crypto'

export interface IdentityKeyPair {
  publicKey: string // SPKI base64
  privateKey: string // PKCS8 base64
  deviceId: string
}

export interface EphemeralKeyPair {
  publicKey: string
  privateKey: crypto.KeyObject
}

const CURVE = 'prime256v1'

export function makeDeviceId(publicKeySpkiB64: string): string {
  const der = Buffer.from(publicKeySpkiB64, 'base64')
  return crypto.createHash('sha256').update(der).digest('hex').slice(0, 16)
}

export function generateIdentity(): IdentityKeyPair {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: CURVE })
  const pub = publicKey.export({ type: 'spki', format: 'der' }).toString('base64')
  const priv = privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64')
  return { publicKey: pub, privateKey: priv, deviceId: makeDeviceId(pub) }
}

export function identityFromPrivate(privateKeyB64: string): IdentityKeyPair {
  const privateKey = crypto.createPrivateKey({
    key: Buffer.from(privateKeyB64, 'base64'),
    format: 'der',
    type: 'pkcs8'
  })
  const publicKey = crypto.createPublicKey(privateKey)
  const pub = publicKey.export({ type: 'spki', format: 'der' }).toString('base64')
  return { publicKey: pub, privateKey: privateKeyB64, deviceId: makeDeviceId(pub) }
}

export function generateEphemeral(): EphemeralKeyPair {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: CURVE })
  return {
    publicKey: publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
    privateKey
  }
}

export function publicKeyFromSpki(spkiB64: string): crypto.KeyObject {
  return crypto.createPublicKey({
    key: Buffer.from(spkiB64, 'base64'),
    format: 'der',
    type: 'spki'
  })
}

export function sign(privateKeyB64: string, data: string): string {
  const key = crypto.createPrivateKey({
    key: Buffer.from(privateKeyB64, 'base64'),
    format: 'der',
    type: 'pkcs8'
  })
  return crypto.sign('sha256', Buffer.from(data, 'utf8'), key).toString('base64')
}

export function verify(publicKeySpkiB64: string, data: string, signatureB64: string): boolean {
  try {
    const key = publicKeyFromSpki(publicKeySpkiB64)
    return crypto.verify('sha256', Buffer.from(data, 'utf8'), key, Buffer.from(signatureB64, 'base64'))
  } catch {
    return false
  }
}

export function ecdh(privateKey: crypto.KeyObject, peerSpkiB64: string): Buffer {
  const peer = publicKeyFromSpki(peerSpkiB64)
  return crypto.diffieHellman({ privateKey, publicKey: peer })
}

export function hkdf(ikm: Buffer, salt: string, info: string, length = 32): Buffer {
  return Buffer.from(crypto.hkdfSync('sha256', ikm, Buffer.from(salt, 'utf8'), Buffer.from(info, 'utf8'), length))
}

export function deriveControlKey(shared: Buffer, sessionId: string): Buffer {
  return hkdf(shared, `fengli-v1:${sessionId}`, 'fengli-control', 32)
}

export function deriveFileKey(sessionKey: Buffer, sessionId: string, taskId: string): Buffer {
  return hkdf(sessionKey, `fengli-v1:${sessionId}`, `fengli-file|${taskId}`, 32)
}

export interface Sealed {
  e: 1
  n: string
  d: string
}

export function seal(key: Buffer, plaintext: Buffer, aad = 'fengli-ctl', nonce?: Buffer): Sealed {
  const iv = nonce ?? crypto.randomBytes(12)
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv)
  cipher.setAAD(Buffer.from(aad, 'utf8'))
  const enc = Buffer.concat([cipher.update(plaintext), cipher.final()])
  const tag = cipher.getAuthTag()
  return { e: 1, n: iv.toString('base64'), d: Buffer.concat([enc, tag]).toString('base64') }
}

export function open(key: Buffer, sealed: Sealed, aad = 'fengli-ctl'): Buffer | null {
  try {
    const iv = Buffer.from(sealed.n, 'base64')
    const raw = Buffer.from(sealed.d, 'base64')
    if (raw.length <= 16) return null
    const cipher = crypto.createDecipheriv('aes-256-gcm', key, iv)
    cipher.setAAD(Buffer.from(aad, 'utf8'))
    cipher.setAuthTag(raw.subarray(raw.length - 16))
    return Buffer.concat([cipher.update(raw.subarray(0, raw.length - 16)), cipher.final()])
  } catch {
    return null
  }
}

export function sealJson(key: Buffer, obj: unknown, aad = 'fengli-ctl'): string {
  return JSON.stringify(seal(key, Buffer.from(JSON.stringify(obj), 'utf8'), aad))
}

export function openJson<T = Record<string, unknown>>(key: Buffer, frame: string, aad = 'fengli-ctl'): T | null {
  try {
    const sealed = JSON.parse(frame) as Sealed
    if (sealed?.e !== 1) return null
    const buf = open(key, sealed, aad)
    if (!buf) return null
    return JSON.parse(buf.toString('utf8')) as T
  } catch {
    return null
  }
}

export function randomToken(bytes = 32): string {
  return crypto.randomBytes(bytes).toString('hex')
}

export function generateSessionId(): string {
  return crypto.randomBytes(16).toString('hex')
}
