import { createClient } from '@supabase/supabase-js'

const url = import.meta.env.VITE_SUPABASE_URL as string | undefined
const anonKey = import.meta.env.VITE_SUPABASE_ANON_KEY as string | undefined
const SESSION_TOKEN_KEY = 'spendwise.session.token'

let memoryToken: string | null = null

export function getSessionToken(): string | null {
  try {
    return window.localStorage.getItem(SESSION_TOKEN_KEY) ?? memoryToken
  } catch {
    return memoryToken
  }
}

export function setSessionToken(token: string | null) {
  memoryToken = token
  try {
    if (token) window.localStorage.setItem(SESSION_TOKEN_KEY, token)
    else window.localStorage.removeItem(SESSION_TOKEN_KEY)
  } catch {
    // Ignore storage quota or sandbox restrictions; memoryToken still holds the session.
  }
}

const sessionFetch: typeof fetch = (input, init) => {
  const token = getSessionToken()
  const requestUrl = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
  if (token && (requestUrl.includes('/rest/v1/') || requestUrl.includes('/functions/v1/'))) {
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined))
    headers.set('x-session-token', token)
    return fetch(input, { ...init, headers })
  }
  return fetch(input, init)
}

export const hasSupabaseConfig = Boolean(url && anonKey)
export const supabase = hasSupabaseConfig ? createClient(url!, anonKey!, {
  auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  global: { fetch: sessionFetch },
}) : null
