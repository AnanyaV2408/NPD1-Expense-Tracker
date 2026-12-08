import { useState } from 'react'
import type { FormEvent } from 'react'
import { FileUp, ShieldCheck } from 'lucide-react'
import type { SupabaseClient } from '@supabase/supabase-js'
import { readInvokeErrorCode } from '../lib/auth'
import type { Account } from '../types'

type ImportType = 'upi_screenshot' | 'receipt' | 'bank_statement' | 'card_statement'
type CreditCard = { id: string; nickname: string; masked_number: string | null }
type Props = { client: SupabaseClient; accounts: Account[]; cards: CreditCard[]; onComplete: () => void }

export default function ImportPage({ client, accounts, cards, onComplete }: Props) {
  const [type, setType] = useState<ImportType>('upi_screenshot')
  const [file, setFile] = useState<File | null>(null)
  const [consent, setConsent] = useState(false)
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  const [error, setError] = useState('')
  const [uploaded, setUploaded] = useState<{ key: string; path: string } | null>(null)

  const imageJob = type === 'upi_screenshot' || type === 'receipt'
  const bucket = imageJob ? 'receipts' : 'statements'

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); setError(''); setMessage('')
    if (!file) { setError('Choose a file to import.'); return }
    if (imageJob && !consent) { setError('Confirm the OCR processing notice before continuing.'); return }
    if (file.size > (imageJob ? 15 : 25) * 1024 * 1024) { setError(`This file exceeds the ${imageJob ? '15 MB' : '25 MB'} limit.`); return }
    if (!imageJob && !file.name.toLowerCase().endsWith('.csv')) { setError('Bank and card statements must be CSV files.'); return }
    if (imageJob && !/^image\/(jpeg|png|webp)$/.test(file.type)) { setError('Use a JPG, PNG, or WebP image.'); return }
    const form = new FormData(event.currentTarget)
    const accountId = String(form.get('account_id') || '')
    const cardId = String(form.get('credit_card_id') || '')
    if (type === 'bank_statement' && !accountId) { setError('Select the account for this statement.'); return }
    if (type === 'card_statement' && !cardId) { setError('Select the credit card for this statement.'); return }
    setBusy(true)
    const safeName = file.name.replace(/[^a-zA-Z0-9._ -]/g, '_').replace(/\.{2,}/g, '.').slice(-120) || 'import'
    const fileKey = `${type}:${accountId}:${cardId}:${file.name}:${file.size}:${file.lastModified}`
    const contentType = imageJob ? file.type : 'text/csv'
    let objectPath = uploaded?.key === fileKey ? uploaded.path : ''
    if (!objectPath) {
      const { data: grant, error: grantError } = await client.functions.invoke('storage-access', {
        body: { action: 'create_upload_url', bucket_id: bucket, file_name: safeName, content_type: contentType },
      })
      const grantErrorCode = await readInvokeErrorCode(grant, grantError)
      if (grantError || grantErrorCode || !grant?.path || !grant?.token) {
        setBusy(false)
        setError(importError(String(grantErrorCode ?? 'signed_url_failed')))
        return
      }
      const { error: uploadError } = await client.storage.from(bucket).uploadToSignedUrl(grant.path, grant.token, file, { contentType, cacheControl: '3600' })
      if (uploadError) { setBusy(false); setError(uploadError.message); return }
      objectPath = grant.path
      setUploaded({ key: fileKey, path: objectPath })
    }
    const { data, error: invokeError } = await client.functions.invoke('process-import', {
      body: { job_type: type, bucket_id: bucket, object_path: objectPath, file_name: safeName, account_id: accountId || undefined, credit_card_id: cardId || undefined },
    })
    setBusy(false)
    const errorCode = await readInvokeErrorCode(data, invokeError)
    if (invokeError || errorCode) { setError(importError(String(errorCode ?? 'processing_failed'))); return }
    const counts = data?.counts ?? {}
    const statusMessage = data?.status === 'duplicate' ? 'This file was already imported.' : data?.status === 'processing' || data?.status === 'queued' ? 'This file is already being processed.' : 'Import processed.'
    setMessage(`${statusMessage} ${Number(counts.extracted_count ?? 0)} rows, ${Number(counts.matched_count ?? 0)} matched, ${Number(counts.duplicate_count ?? 0)} duplicate signals, ${Number(counts.review_count ?? 0)} to review.`)
    setFile(null); setConsent(false); setUploaded(null); event.currentTarget.reset()
    onComplete()
  }

  return <>
    <div className="page-title-row"><div><p className="eyebrow">PRIVATE DOCUMENT INTAKE</p><h1>Import transactions</h1><p className="muted">Files stay in your private storage. Nothing enters your totals before review.</p></div></div>
    <section className="panel import-panel"><div className="panel-heading"><div><h2>Start an import</h2><p>Images are OCR processed on the server; statement CSVs are parsed deterministically.</p></div><span className="feature-icon"><FileUp size={19}/></span></div>
      <form className="transaction-form" onSubmit={submit}>
        <label>Import type<select value={type} onChange={e => { setType(e.target.value as ImportType); setFile(null); setConsent(false) }}><option value="upi_screenshot">UPI payment screenshot</option><option value="receipt">Receipt image</option><option value="bank_statement">Bank statement CSV</option><option value="card_statement">Credit card statement CSV</option></select></label>
        {type === 'bank_statement' && <label>Bank account<select name="account_id" required defaultValue=""><option value="">Select an account</option>{accounts.map(account => <option value={account.id} key={account.id}>{account.name}</option>)}</select></label>}
        {type === 'card_statement' && <label>Credit card<select name="credit_card_id" required defaultValue=""><option value="">Select a card</option>{cards.map(card => <option value={card.id} key={card.id}>{card.nickname} · {card.masked_number?.slice(-4) ?? '••••'}</option>)}</select></label>}
        <label>File<input key={type} type="file" accept={imageJob ? 'image/jpeg,image/png,image/webp,.jpg,.jpeg,.png,.webp' : '.csv,text/csv'} onChange={e => setFile(e.currentTarget.files?.[0] ?? null)} required /></label>
        {imageJob && <label className="privacy-consent"><input type="checkbox" checked={consent} onChange={e => setConsent(e.target.checked)} /><span>I understand this image is sent to Google Cloud Vision for OCR when I submit it. Only extracted candidate fields are saved; the OCR text is not stored.</span></label>}
        <div className="form-footnote"><ShieldCheck size={14}/>{imageJob ? 'Private image formats: JPG, PNG, WebP · 15 MB maximum' : 'CSV only · 25 MB maximum · Supports date, description, debit and/or credit, and optional reference columns'}</div>
        {error && <div className="form-error">{error}</div>}{message && <div className="success-box">{message}</div>}
        <div className="modal-actions"><button className="primary-button" disabled={busy || !file}><FileUp size={16}/>{busy ? 'Uploading and processing…' : 'Upload and process'}</button></div>
      </form>
    </section>
  </>
}

function importError(code: string): string {
  const known: Record<string, string> = {
    ocr_provider_not_configured: 'Server OCR is not configured yet. Add GOOGLE_CLOUD_VISION_API_KEY to the Edge Function secrets.',
    csv_columns_unsupported: 'This CSV layout was not recognized. Include date, description, and debit and/or credit columns.',
    csv_ambiguous_amount: 'A row contains both debit and credit values. Check the statement export and try again.',
    csv_no_transactions: 'No transaction rows with a valid amount were found.',
    csv_row_limit: 'This file has more than 10,000 transaction rows. Split it into smaller CSV files.',
    file_size_limit: 'The file is empty or larger than the allowed limit.',
    unsupported_image_type: 'The image data is not a supported JPG, PNG, or WebP file.',
    unsupported_statement_type: 'The statement file could not be read as UTF-8 CSV.',
    card_statement_invalid_amount: 'A card statement row has an invalid amount. Correct the CSV before importing it.',
    signed_url_failed: 'Could not prepare a secure storage URL. Verify the storage-access Edge Function is deployed.',
    unauthorized: 'Your session expired. Sign in again and retry.',
  }
  return known[code] ?? `Import could not be completed (${code}). The uploaded file remains private; you can retry or remove it from Storage.`
}
