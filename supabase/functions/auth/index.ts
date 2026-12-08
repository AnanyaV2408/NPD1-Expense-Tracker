import { createSupabaseClients, jsonResponse, preflight, requireUser, safeErrorCode } from '../_shared/http.ts'
import { sha256Hex } from '../_shared/imports.ts'
import { hashPassword, verifyPassword } from '../_shared/password.ts'

const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000
// Pre-formatted dummy hash with identical Argon2id costs prevents timing leaks on unknown emails.
const DUMMY_ARGON2_HASH = '$argon2id$v=19$m=19456,t=2,p=1$AAAAAAAAAAAAAAAAAAAAAA$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

function randomSessionToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32))
  return [...bytes].map(byte => byte.toString(16).padStart(2, '0')).join('')
}

function normalizeEmail(raw: unknown): string {
  return String(raw ?? '').trim().toLowerCase()
}

Deno.serve(async request => {
  if (request.method === 'OPTIONS') return preflight(request)
  if (request.method !== 'POST') return jsonResponse(request, { error_code: 'method_not_allowed' }, 405)

  try {
    const input = await request.json().catch(() => ({}))
    const action = String(input?.action ?? '')

    if (action === 'session') {
      const auth = await requireUser(request)
      return jsonResponse(request, { user: auth.user })
    }

    if (action === 'logout') {
      const token = request.headers.get('x-session-token')?.trim() ?? ''
      if (token) {
        const { admin } = createSupabaseClients()
        const tokenHash = await sha256Hex(new TextEncoder().encode(token))
        await admin.from('user_sessions').delete().eq('token_hash', tokenHash)
      }
      return jsonResponse(request, { ok: true })
    }

    if (action === 'signup') {
      const email = normalizeEmail(input?.email)
      const password = String(input?.password ?? '')
      const displayName = String(input?.display_name ?? '').trim().slice(0, 80)

      if (!EMAIL_PATTERN.test(email) || email.length > 320) throw new Error('invalid_email')
      if (password.length < 8 || password.length > 128) throw new Error('weak_password')
      if (!displayName) throw new Error('display_name_required')

      const { admin } = createSupabaseClients()
      const { data: existing } = await admin.from('users').select('id').eq('email', email).maybeSingle()
      if (existing) return jsonResponse(request, { error_code: 'email_already_registered' }, 409)

      const passwordHash = await hashPassword(password)
      const { data: created, error: createError } = await admin
        .from('users')
        .insert({ email, password_hash: passwordHash, display_name: displayName })
        .select('id,email,display_name')
        .single()

      if (createError) {
        if (createError.code === '23505') return jsonResponse(request, { error_code: 'email_already_registered' }, 409)
        throw new Error('user_create_failed')
      }

      const token = randomSessionToken()
      const tokenHash = await sha256Hex(new TextEncoder().encode(token))
      const expiresAt = new Date(Date.now() + SESSION_TTL_MS).toISOString()
      const { error: sessionError } = await admin
        .from('user_sessions')
        .insert({ user_id: created.id, token_hash: tokenHash, expires_at: expiresAt })

      if (sessionError) throw new Error('session_create_failed')
      return jsonResponse(request, { token, expires_at: expiresAt, user: created })
    }

    if (action === 'login') {
      const email = normalizeEmail(input?.email)
      const password = String(input?.password ?? '')
      if (!EMAIL_PATTERN.test(email) || !password || password.length > 128) {
        await verifyPassword(password || 'placeholder', DUMMY_ARGON2_HASH)
        return jsonResponse(request, { error_code: 'invalid_credentials' }, 401)
      }

      const { admin } = createSupabaseClients()
      const { data: userRow, error: lookupError } = await admin
        .from('users')
        .select('id,email,display_name,password_hash')
        .eq('email', email)
        .maybeSingle()

      if (lookupError) throw new Error('processing_failed')

      const valid = userRow
        ? await verifyPassword(password, userRow.password_hash)
        : await verifyPassword(password, DUMMY_ARGON2_HASH).then(() => false)

      if (!valid || !userRow) {
        return jsonResponse(request, { error_code: 'invalid_credentials' }, 401)
      }

      await admin.from('user_sessions').delete().eq('user_id', userRow.id).lt('expires_at', new Date().toISOString())
      const token = randomSessionToken()
      const tokenHash = await sha256Hex(new TextEncoder().encode(token))
      const expiresAt = new Date(Date.now() + SESSION_TTL_MS).toISOString()
      const { error: sessionError } = await admin
        .from('user_sessions')
        .insert({ user_id: userRow.id, token_hash: tokenHash, expires_at: expiresAt })

      if (sessionError) throw new Error('session_create_failed')
      return jsonResponse(request, {
        token,
        expires_at: expiresAt,
        user: { id: userRow.id, email: userRow.email, display_name: userRow.display_name },
      })
    }

    throw new Error('invalid_request')
  } catch (error) {
    const code = safeErrorCode(error)
    const status = code === 'unauthorized' ? 401
      : code === 'server_configuration' ? 500
      : code === 'email_already_registered' ? 409
      : code === 'invalid_credentials' ? 401
      : 422
    return jsonResponse(request, { error_code: code }, status)
  }
})
