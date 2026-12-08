import { createClient, type SupabaseClient } from 'npm:@supabase/supabase-js@2'
import { sha256Hex } from './imports.ts'

const allowedOrigins = (Deno.env.get('SPENDWISE_ALLOWED_ORIGINS') ?? 'http://localhost:5173')
  .split(',').map(value => value.trim()).filter(Boolean)

export function corsHeaders(request: Request): Headers {
  const headers = new Headers({
    'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-request-id, x-session-token',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Vary': 'Origin',
  })
  const origin = request.headers.get('Origin')
  if (origin && allowedOrigins.includes(origin)) headers.set('Access-Control-Allow-Origin', origin)
  return headers
}

export function jsonResponse(request: Request, value: unknown, status = 200): Response {
  const headers = corsHeaders(request)
  headers.set('Content-Type', 'application/json; charset=utf-8')
  headers.set('Cache-Control', 'no-store')
  return new Response(JSON.stringify(value), { status, headers })
}

export function preflight(request: Request): Response {
  return new Response(null, { status: 204, headers: corsHeaders(request) })
}

export type TableUser = { id: string; email: string; display_name: string }
type AuthContext = { user: TableUser; sessionToken: string; userClient: SupabaseClient; admin: SupabaseClient }

export function createSupabaseClients() {
  const url = Deno.env.get('SUPABASE_URL')
  const publishableKeys = parseJsonEnv('SUPABASE_PUBLISHABLE_KEYS')
  const secretKeys = parseJsonEnv('SUPABASE_SECRET_KEYS')
  const publicKey = Deno.env.get('SUPABASE_ANON_KEY') ?? String(publishableKeys.default ?? '')
  const secretKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? String(secretKeys.default ?? '')
  if (!url || !publicKey || !secretKey) throw new Error('server_configuration')

  const admin = createClient(url, secretKey, { auth: { autoRefreshToken: false, persistSession: false } })
  return { url, publicKey, admin }
}

export async function requireUser(request: Request): Promise<AuthContext> {
  const token = request.headers.get('x-session-token')?.trim() ?? ''
  if (!token) throw new Error('unauthorized')

  const { url, publicKey, admin } = createSupabaseClients()
  const tokenHash = await sha256Hex(new TextEncoder().encode(token))
  const { data: sessionRow, error: sessionError } = await admin
    .from('user_sessions')
    .select('user_id,expires_at')
    .eq('token_hash', tokenHash)
    .maybeSingle()

  if (sessionError || !sessionRow || new Date(sessionRow.expires_at).getTime() <= Date.now()) {
    throw new Error('unauthorized')
  }

  const { data: userRow, error: userError } = await admin
    .from('users')
    .select('id,email,display_name')
    .eq('id', sessionRow.user_id)
    .maybeSingle()

  if (userError || !userRow) throw new Error('unauthorized')

  const userClient = createClient(url, publicKey, {
    global: { headers: { 'x-session-token': token } },
    auth: { autoRefreshToken: false, persistSession: false },
  })
  return { user: userRow as TableUser, sessionToken: token, userClient, admin }
}

function parseJsonEnv(name: string): Record<string, unknown> {
  try { return JSON.parse(Deno.env.get(name) ?? '{}') as Record<string, unknown> }
  catch { return {} }
}

export function safeErrorCode(error: unknown): string {
  const message = error instanceof Error ? error.message : ''
  const safeCodes = new Set([
    'unauthorized', 'server_configuration', 'invalid_request', 'invalid_storage_path', 'account_required',
    'credit_card_required', 'account_not_found', 'credit_card_not_found', 'source_file_unavailable',
    'file_size_limit', 'unsupported_image_type', 'unsupported_statement_type', 'ocr_provider_not_configured',
    'ocr_provider_failed', 'job_create_failed', 'candidate_write_failed', 'duplicate_scoring_failed',
    'job_update_failed', 'card_statement_create_failed', 'card_statement_lines_failed', 'card_statement_invalid_amount',
    'card_reconciliation_failed', 'card_candidate_write_failed', 'csv_unclosed_quote', 'csv_empty',
    'csv_header_empty', 'csv_columns_unsupported', 'csv_ambiguous_amount', 'csv_no_transactions', 'csv_row_limit',
    'invalid_email', 'weak_password', 'display_name_required', 'email_already_registered', 'invalid_credentials',
    'user_create_failed', 'session_create_failed', 'signed_url_failed',
  ])
  if (safeCodes.has(message)) return message
  if (error instanceof Error && error.name === 'ImportParseError') {
    const parserCode = String((error as Error & { code?: unknown }).code ?? '')
    return safeCodes.has(parserCode) ? parserCode : 'statement_parse_error'
  }
  return 'processing_failed'
}
