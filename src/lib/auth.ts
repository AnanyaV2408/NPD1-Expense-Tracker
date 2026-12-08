import { getSessionToken, setSessionToken, supabase } from './supabase'

export type TableUser = {
  id: string
  email: string
  display_name: string
}

export type AuthSession = {
  token: string
  user: TableUser
}

export async function readInvokeErrorCode(data: unknown, error: unknown): Promise<string | null> {
  const dataCode = (data as { error_code?: unknown } | null)?.error_code
  if (typeof dataCode === 'string' && dataCode) return dataCode
  if (!error) return null
  const response = (error as Error & { context?: Response }).context
  if (response) {
    try {
      const payload = await response.clone().json() as { error_code?: unknown }
      if (typeof payload?.error_code === 'string' && payload.error_code) return payload.error_code
    } catch {
      // Fall back to the SDK error message below.
    }
  }
  return error instanceof Error ? error.message : 'request_failed'
}

export function authErrorMessage(code: string | null): string {
  const messages: Record<string, string> = {
    invalid_credentials: 'Invalid email or password.',
    email_already_registered: 'An account with this email already exists.',
    invalid_email: 'Enter a valid email address.',
    weak_password: 'Password must be between 8 and 128 characters.',
    display_name_required: 'Enter your name to create an account.',
    unauthorized: 'Your session expired. Sign in again.',
    server_configuration: 'Server configuration is incomplete. Check Supabase Edge Function secrets.',
    user_create_failed: 'Could not create your user record. Verify database migrations are applied.',
    session_create_failed: 'Could not start a session. Verify database migrations are applied.',
  }
  if (code && messages[code]) return messages[code]
  if (code && /Failed to send a request to the Edge Function/i.test(code)) {
    return 'Could not reach the auth Edge Function. Deploy supabase/functions/auth and apply migrations.'
  }
  return code ? `Authentication failed (${code}).` : 'Authentication failed.'
}

export async function restoreTableSession(): Promise<AuthSession | null> {
  if (!supabase) return null
  const token = getSessionToken()
  if (!token) return null

  const { data, error } = await supabase.functions.invoke('auth', {
    body: { action: 'session' },
  })
  const errorCode = await readInvokeErrorCode(data, error)
  if (!error && !errorCode && data?.user) {
    return { token, user: data.user as TableUser }
  }
  if (errorCode === 'unauthorized') setSessionToken(null)
  return null
}

export async function signInWithTable(email: string, password: string): Promise<AuthSession> {
  if (!supabase) throw new Error('Supabase is not configured.')
  const { data, error } = await supabase.functions.invoke('auth', {
    body: { action: 'login', email, password },
  })
  const errorCode = await readInvokeErrorCode(data, error)
  if (error || errorCode || !data?.token || !data?.user) {
    throw new Error(authErrorMessage(errorCode))
  }
  setSessionToken(String(data.token))
  return { token: String(data.token), user: data.user as TableUser }
}

export async function signUpWithTable(displayName: string, email: string, password: string): Promise<AuthSession> {
  if (!supabase) throw new Error('Supabase is not configured.')
  const { data, error } = await supabase.functions.invoke('auth', {
    body: { action: 'signup', display_name: displayName, email, password },
  })
  const errorCode = await readInvokeErrorCode(data, error)
  if (error || errorCode || !data?.token || !data?.user) {
    throw new Error(authErrorMessage(errorCode))
  }
  setSessionToken(String(data.token))
  return { token: String(data.token), user: data.user as TableUser }
}

export async function signOutFromTable(): Promise<void> {
  const token = getSessionToken()
  try {
    if (supabase && token) {
      await supabase.functions.invoke('auth', { body: { action: 'logout' } })
    }
  } finally {
    setSessionToken(null)
  }
}
