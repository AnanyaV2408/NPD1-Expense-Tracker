import { parseBankStatementCsv, sha256Hex, stableLineFingerprint, type NormalizedLine } from '../_shared/imports.ts'
import { parseReceiptText } from '../_shared/receipt.ts'
import { jsonResponse, preflight, requireUser, safeErrorCode } from '../_shared/http.ts'

const MAX_RECEIPT_BYTES = 15 * 1024 * 1024
const MAX_STATEMENT_BYTES = 25 * 1024 * 1024
const allowedJobs = new Set(['upi_screenshot', 'receipt', 'bank_statement', 'card_statement'])

Deno.serve(async request => {
  if (request.method === 'OPTIONS') return preflight(request)
  if (request.method !== 'POST') return jsonResponse(request, { error_code: 'method_not_allowed' }, 405)
  let jobId: string | null = null
  let admin: Awaited<ReturnType<typeof requireUser>>['admin'] | null = null
  try {
    const auth = await requireUser(request)
    admin = auth.admin
    const input = await request.json()
    const jobType = String(input?.job_type ?? '')
    const bucketId = String(input?.bucket_id ?? '')
    const objectPath = String(input?.object_path ?? '')
    const fileName = String(input?.file_name ?? '').slice(0, 180)
    if (!allowedJobs.has(jobType) || !fileName || fileName.includes('/') || fileName.includes('\\')) throw new Error('invalid_request')
    if (!['receipts', 'statements'].includes(bucketId) || !objectPath.startsWith(`${auth.user.id}/`) || objectPath.length > 512 || objectPath.includes('..')) throw new Error('invalid_storage_path')
    const isImageJob = jobType === 'upi_screenshot' || jobType === 'receipt'
    const expectedBucket = isImageJob ? 'receipts' : 'statements'
    if (bucketId !== expectedBucket) throw new Error('invalid_storage_path')
    const accountId = typeof input.account_id === 'string' ? input.account_id : null
    const creditCardId = typeof input.credit_card_id === 'string' ? input.credit_card_id : null
    if (jobType === 'bank_statement' && !accountId) throw new Error('account_required')
    if (jobType === 'card_statement' && !creditCardId) throw new Error('credit_card_required')

    if (accountId) {
      const { data, error } = await auth.userClient.from('accounts').select('id').eq('id', accountId).eq('is_active', true).maybeSingle()
      if (error || !data) throw new Error('account_not_found')
    }
    if (creditCardId) {
      const { data, error } = await auth.userClient.from('credit_cards').select('id,account_id').eq('id', creditCardId).eq('is_active', true).maybeSingle()
      if (error || !data) throw new Error('credit_card_not_found')
    }

    const { data: file, error: downloadError } = await admin.storage.from(bucketId).download(objectPath)
    if (downloadError || !file) throw new Error('source_file_unavailable')
    const maximum = isImageJob ? MAX_RECEIPT_BYTES : MAX_STATEMENT_BYTES
    if (file.size <= 0 || file.size > maximum) throw new Error('file_size_limit')
    const bytes = new Uint8Array(await file.arrayBuffer())
    const mimeType = isImageJob ? imageMime(bytes) : csvMime(bytes)
    if (!mimeType) throw new Error(isImageJob ? 'unsupported_image_type' : 'unsupported_statement_type')
    const sha256 = await sha256Hex(bytes)
    let duplicateQuery = admin.from('import_jobs').select('id,status,object_path,file_name,extracted_count,matched_count,duplicate_count,review_count')
      .eq('user_id', auth.user.id).eq('job_type', jobType).eq('sha256', sha256).neq('object_path', objectPath)
    duplicateQuery = accountId ? duplicateQuery.eq('account_id', accountId) : duplicateQuery.is('account_id', null)
    duplicateQuery = creditCardId ? duplicateQuery.eq('credit_card_id', creditCardId) : duplicateQuery.is('credit_card_id', null)
    const { data: duplicate } = await duplicateQuery.maybeSingle()
    if (duplicate && duplicate.status !== 'failed') return jsonResponse(request, { job_id: duplicate.id, status: duplicate.status === 'processing' || duplicate.status === 'queued' ? duplicate.status : 'duplicate', counts: counts(duplicate), error_code: null })
    const processObjectPath = duplicate?.status === 'failed' ? duplicate.object_path : objectPath
    const processFileName = duplicate?.status === 'failed' ? duplicate.file_name : fileName

    const { data: job, error: jobError } = await admin.from('import_jobs').upsert({
      user_id: auth.user.id, job_type: jobType, bucket_id: bucketId, object_path: processObjectPath, file_name: processFileName,
      mime_type: mimeType, byte_size: bytes.byteLength, sha256, account_id: accountId, credit_card_id: creditCardId,
      status: 'processing', provider: isImageJob ? 'google_vision' : 'deterministic_csv', parser_version: 'spendwise-import-v1', error_code: null,
    }, { onConflict: 'user_id,bucket_id,object_path' }).select('id').single()
    if (jobError || !job) throw new Error('job_create_failed')
    jobId = job.id

    if (jobType === 'card_statement') {
      const cardResult = await processCardStatement(auth.user.id, creditCardId!, jobId, new TextDecoder('utf-8', { fatal: true }).decode(bytes), auth.userClient, admin)
      await admin.from('import_jobs').update({ status: cardResult.review_count ? 'needs_review' : 'completed', extracted_count: cardResult.extracted_count, matched_count: cardResult.matched_count, duplicate_count: cardResult.duplicate_count, review_count: cardResult.review_count, updated_at: new Date().toISOString() }).eq('id', jobId).eq('user_id', auth.user.id)
      return jsonResponse(request, { job_id: jobId, status: cardResult.review_count ? 'needs_review' : 'completed', counts: cardResult, error_code: null })
    }

    let candidates: Record<string, unknown>[]
    if (jobType === 'bank_statement') {
      const lines = parseBankStatementCsv(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
      candidates = await Promise.all(lines.map(line => candidateForLine(auth.user.id, jobId!, bucketId, processObjectPath, jobType, accountId, line)))
    } else {
      const visionKey = Deno.env.get('GOOGLE_CLOUD_VISION_API_KEY')
      if (!visionKey) throw new Error('ocr_provider_not_configured')
      const text = await recognizeImage(bytes, visionKey)
      const fields = parseReceiptText(text)
      const line = { ...fields, line_index: 1, extraction: { parser: 'spendwise-receipt-v1' } }
      candidates = [await candidateForLine(auth.user.id, jobId, bucketId, processObjectPath, jobType, null, line)]
    }

    if (candidates.length) {
      const { error: insertError } = await admin.from('transaction_candidates').upsert(candidates, { onConflict: 'user_id,idempotency_key', ignoreDuplicates: true })
      if (insertError) throw new Error('candidate_write_failed')
    }
    const { data: jobCandidates } = await admin.from('transaction_candidates').select('id,state').eq('user_id', auth.user.id).eq('import_job_id', jobId)
    let duplicateCount = 0
    let reviewCount = 0
    for (const candidate of jobCandidates ?? []) {
      const { data: state, error: scoreError } = await admin.rpc('score_import_candidate', { p_candidate_id: candidate.id })
      if (scoreError) throw new Error('duplicate_scoring_failed')
      if (state === 'exact_duplicate' || state === 'possible_duplicate') duplicateCount++
      if (state !== 'exact_duplicate') reviewCount++
    }
    const finalStatus = reviewCount ? 'needs_review' : 'completed'
    const resultCounts = { extracted_count: candidates.length, matched_count: 0, duplicate_count: duplicateCount, review_count: reviewCount }
    const { error: finishError } = await admin.from('import_jobs').update({ ...resultCounts, status: finalStatus, updated_at: new Date().toISOString() }).eq('id', jobId).eq('user_id', auth.user.id)
    if (finishError) throw new Error('job_update_failed')
    return jsonResponse(request, { job_id: jobId, status: finalStatus, counts: resultCounts, error_code: null })
  } catch (error) {
    const code = safeErrorCode(error)
    if (jobId && admin) await admin.from('import_jobs').update({ status: 'failed', error_code: code, updated_at: new Date().toISOString() }).eq('id', jobId)
    const status = code === 'unauthorized' ? 401 : code === 'server_configuration' ? 500 : code === 'processing_failed' ? 400 : code === 'ocr_provider_not_configured' ? 503 : 422
    return jsonResponse(request, { error_code: code }, status)
  }
})

async function candidateForLine(userId: string, jobId: string, bucket: string, path: string, jobType: string, accountId: string | null, line: Partial<NormalizedLine> & { description?: string }): Promise<Record<string, unknown>> {
  const idempotencyKey = `import:${jobId}:line:${String(line.line_index ?? 1)}`
  const amount = typeof line.amount_minor === 'string' && /^[1-9]\d{0,18}$/.test(line.amount_minor) ? line.amount_minor : null
  const warnings: string[] = Array.isArray(line.warnings) ? line.warnings.filter((warning): warning is string => typeof warning === 'string') : []
  if (!amount) warnings.push('Enter a valid amount during review.')
  if (!line.occurred_at) warnings.push('Enter the transaction date during review.')
  if (!line.kind) warnings.push('Choose the transaction type during review.')
  const normalized = { ...line, amount_minor: amount }
  return {
    user_id: userId, source: jobType, import_job_id: jobId, idempotency_key: idempotencyKey,
    amount_minor: amount, currency: line.currency ?? (amount ? 'INR' : null), kind: line.kind ?? null,
    merchant: line.merchant ?? null, description: typeof line.description === 'string' ? line.description : null,
    occurred_at: line.occurred_at ?? null, account_id: accountId, reference_id: line.reference_id ?? null,
    payment_status: line.payment_status ?? 'unknown', direction: line.direction ?? 'unknown', line_index: line.line_index ?? 1,
    line_fingerprint: await sha256Hex(new TextEncoder().encode(stableLineFingerprint(normalized, accountId ?? userId))),
    source_document_path: `${bucket}/${path}`, extraction: line.extraction ?? {}, field_confidence: line.field_confidence ?? {}, warnings,
  }
}

async function processCardStatement(userId: string, cardId: string, jobId: string, csv: string, userClient: Awaited<ReturnType<typeof requireUser>>['userClient'], admin: Awaited<ReturnType<typeof requireUser>>['admin']) {
  const { data: card } = await userClient.from('credit_cards').select('id,account_id').eq('id', cardId).single()
  if (!card) throw new Error('credit_card_not_found')
  const lines = parseBankStatementCsv(csv)
  const { data: statement, error: createError } = await admin.from('card_statements').upsert({ user_id: userId, import_job_id: jobId, credit_card_id: cardId, status: 'reconciling' }, { onConflict: 'import_job_id', ignoreDuplicates: true }).select('id').maybeSingle()
  if (createError) throw new Error('card_statement_create_failed')
  let statementId = statement?.id
  if (!statementId) {
    const { data } = await admin.from('card_statements').select('id').eq('import_job_id', jobId).eq('user_id', userId).single()
    statementId = data?.id
  }
  if (!statementId) throw new Error('card_statement_create_failed')
  const lineRows = lines.map(line => {
    if (!line.amount_minor) throw new Error('card_statement_invalid_amount')
    const amount = BigInt(line.amount_minor)
    const rowContext = `${line.merchant ?? ''} ${String(line.extraction?.source_type ?? '')}`
    const type = line.kind === 'income' && /refund|reversal/i.test(rowContext) ? 'refund' : line.kind === 'income' ? 'payment'
      : /refund|reversal|credit/i.test(rowContext) ? 'refund'
        : /fee|charge/i.test(rowContext) ? 'fee' : /interest/i.test(rowContext) ? 'interest'
          : /emi|installment/i.test(rowContext) ? 'emi' : /payment|autopay|thank you|card bill/i.test(rowContext) ? 'payment' : 'purchase'
    return { user_id: userId, card_statement_id: statementId, line_index: line.line_index, amount_minor: amount.toString(), currency: 'INR', kind: type, merchant: line.merchant, occurred_at: line.occurred_at, reference_id: line.reference_id, raw_line: { parser: 'spendwise-card-csv-v1', warnings: line.warnings } }
  })
  const { error: lineError } = await admin.from('statement_transactions').upsert(lineRows, { onConflict: 'card_statement_id,line_index', ignoreDuplicates: true })
  if (lineError) throw new Error('card_statement_lines_failed')
  const { data: reconciliation, error: reconcileError } = await userClient.rpc('reconcile_card_statement', { p_statement_id: statementId })
  if (reconcileError) throw new Error('card_reconciliation_failed')
    const { data: allLines, error: linesReadError } = await admin.from('statement_transactions').select('id,line_index,amount_minor,currency,kind,merchant,occurred_at,reference_id,match_state').eq('card_statement_id', statementId).eq('user_id', userId)
  if (linesReadError) throw new Error('card_statement_lines_failed')
  const pending = (allLines ?? []).filter(line => line.match_state === 'unmatched')
  const candidates = pending.map(line => ({
    user_id: userId, source: 'card_statement', import_job_id: jobId, idempotency_key: `card-line:${line.id}`,
    amount_minor: line.amount_minor, currency: line.currency, kind: line.kind === 'payment' ? 'card_payment' : line.kind === 'refund' ? 'refund' : line.kind === 'fee' ? 'fee' : line.kind === 'interest' ? 'interest' : line.kind === 'other' ? null : 'expense',
    merchant: line.merchant, description: `${line.kind} on card statement`, occurred_at: line.occurred_at,
    account_id: card.account_id, reference_id: line.reference_id, payment_status: 'settled', direction: 'outgoing', line_index: line.line_index,
    source_document_path: null, extraction: { parser: 'spendwise-card-csv-v1', statement_line_id: line.id }, field_confidence: { amount: 'high', date: line.occurred_at ? 'high' : 'unknown', merchant: line.merchant ? 'medium' : 'unknown' },
    warnings: line.kind === 'payment'
      ? ['Statement credit may be a card payment or refund. Choose the correct type and account before approval.']
      : ['Imported from a card statement. Check for an existing transaction before approval.'],
  }))
  if (candidates.length) {
    const { error } = await admin.from('transaction_candidates').upsert(candidates, { onConflict: 'user_id,idempotency_key', ignoreDuplicates: true })
    if (error) throw new Error('card_candidate_write_failed')
    for (const candidate of candidates) {
      const { data: saved } = await admin.from('transaction_candidates').select('id').eq('user_id', userId).eq('idempotency_key', candidate.idempotency_key).single()
      if (saved) await admin.rpc('score_import_candidate', { p_candidate_id: saved.id })
    }
  }
  const matched = Number(reconciliation?.matched ?? 0)
  const possible = Number(reconciliation?.possible_match ?? 0)
  return { extracted_count: lineRows.length, matched_count: matched, duplicate_count: possible, review_count: pending.length + possible }
}

async function recognizeImage(bytes: Uint8Array, apiKey: string): Promise<string> {
  let binary = ''
  for (let offset = 0; offset < bytes.length; offset += 0x8000) binary += String.fromCharCode(...bytes.subarray(offset, Math.min(offset + 0x8000, bytes.length)))
  const response = await fetch('https://vision.googleapis.com/v1/images:annotate', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Goog-Api-Key': apiKey },
    body: JSON.stringify({ requests: [{ image: { content: btoa(binary) }, features: [{ type: 'DOCUMENT_TEXT_DETECTION' }] }] }),
  })
  if (!response.ok) throw new Error('ocr_provider_failed')
  const payload = await response.json()
  return String(payload?.responses?.[0]?.fullTextAnnotation?.text ?? '')
}

function imageMime(bytes: Uint8Array): string | null {
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg'
  if (bytes.length >= 8 && bytes.slice(0, 8).join(',') === '137,80,78,71,13,10,26,10') return 'image/png'
  if (bytes.length >= 12 && String.fromCharCode(...bytes.slice(0, 4)) === 'RIFF' && String.fromCharCode(...bytes.slice(8, 12)) === 'WEBP') return 'image/webp'
  return null
}

function csvMime(bytes: Uint8Array): string | null {
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    return text.includes(',') && /\r?\n/.test(text) && !text.includes('\0') ? 'text/csv' : null
  } catch { return null }
}

function counts(value: Record<string, unknown>) {
  return { extracted_count: Number(value.extracted_count ?? 0), matched_count: Number(value.matched_count ?? 0), duplicate_count: Number(value.duplicate_count ?? 0), review_count: Number(value.review_count ?? 0) }
}
