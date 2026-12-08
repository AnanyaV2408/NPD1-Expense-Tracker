import { argon2idAsync } from '@noble/hashes/argon2.js'

export const ARGON2_MEMORY_KIB = 19456
export const ARGON2_ITERATIONS = 2
export const ARGON2_PARALLELISM = 1
export const ARGON2_VERSION = 0x13
export const ARGON2_SALT_BYTES = 16
export const ARGON2_HASH_BYTES = 32

function toBase64Unpadded(bytes: Uint8Array): string {
  let binary = ''
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i])
  return btoa(binary).replace(/=+$/, '')
}

function fromBase64Unpadded(value: string): Uint8Array | null {
  if (!/^[A-Za-z0-9+/]+$/.test(value)) return null
  const padded = value + '='.repeat((4 - (value.length % 4)) % 4)
  try {
    const binary = atob(padded)
    const out = new Uint8Array(binary.length)
    for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i)
    return out
  } catch {
    return null
  }
}

function timingSafeEqual(a: Uint8Array, b: Uint8Array): boolean {
  let diff = a.length ^ b.length
  const length = Math.min(a.length, b.length)
  for (let i = 0; i < length; i++) diff |= a[i] ^ b[i]
  return diff === 0
}

/** Hash a password with Argon2id using a fresh per-user cryptographic salt in PHC format. */
export async function hashPassword(password: string): Promise<string> {
  if (!password) throw new Error('Password must not be empty.')
  const salt = crypto.getRandomValues(new Uint8Array(ARGON2_SALT_BYTES))
  const derived = await argon2idAsync(password, salt, {
    m: ARGON2_MEMORY_KIB,
    t: ARGON2_ITERATIONS,
    p: ARGON2_PARALLELISM,
    version: ARGON2_VERSION,
    dkLen: ARGON2_HASH_BYTES,
  })
  return `$argon2id$v=19$m=${ARGON2_MEMORY_KIB},t=${ARGON2_ITERATIONS},p=${ARGON2_PARALLELISM}$${toBase64Unpadded(salt)}$${toBase64Unpadded(derived)}`
}

/** Verify a password against an Argon2id PHC string using constant-time byte comparison. */
export async function verifyPassword(password: string, storedHash: string): Promise<boolean> {
  if (!password || !storedHash) return false
  const parts = storedHash.split('$')
  if (parts.length !== 6 || parts[0] !== '' || parts[1] !== 'argon2id' || parts[2] !== 'v=19') return false

  const params = Object.fromEntries(parts[3].split(',').map(pair => pair.split('=')))
  const m = Number(params.m)
  const t = Number(params.t)
  const p = Number(params.p)
  if (!Number.isInteger(m) || m < 1024 || m > 65536) return false
  if (!Number.isInteger(t) || t < 1 || t > 10) return false
  if (!Number.isInteger(p) || p < 1 || p > 4) return false

  const salt = fromBase64Unpadded(parts[4])
  const expected = fromBase64Unpadded(parts[5])
  if (!salt || salt.length < 8 || !expected || expected.length < 16 || expected.length > 64) return false

  const derived = await argon2idAsync(password, salt, {
    m,
    t,
    p,
    version: ARGON2_VERSION,
    dkLen: expected.length,
  })
  return timingSafeEqual(derived, expected)
}
