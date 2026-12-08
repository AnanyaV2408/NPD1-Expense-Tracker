import { useState } from 'react'
import type { FormEvent } from 'react'
import { Check, FileUp, ShieldCheck, X } from 'lucide-react'
import type { SupabaseClient } from '@supabase/supabase-js'
import { formatINR, parseRupeesToPaise } from '../lib/money'
import type { Account, Category, TransactionKind } from '../types'

export type Candidate = {
  id: string; state: string; amount_minor: number | string | null; currency: string | null; kind: TransactionKind | null
  merchant: string | null; description: string | null; occurred_at: string | null; account_id: string | null
  transfer_to_account_id: string | null; category_id: string | null; reference_id: string | null; payment_status: string
  direction: string; source: string; source_document_path: string | null; extraction: Record<string, unknown>
  field_confidence: Record<string, unknown>; warnings: unknown; duplicate_of: string | null; created_at: string
}
type Props = { client: SupabaseClient; candidates: Candidate[]; accounts: Account[]; categories: Category[]; onChanged: () => void }

export default function ReviewQueue({ client, candidates, accounts, categories, onChanged }: Props) {
  const [active, setActive] = useState<Candidate | null>(null)
  const [confirmDuplicate, setConfirmDuplicate] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [preview, setPreview] = useState('')
  const [kind, setKind] = useState<TransactionKind>('expense')
  const [defaultAccount, setDefaultAccount] = useState('')
  const [defaultDestination, setDefaultDestination] = useState('')

  async function open(candidate: Candidate) {
    setActive(candidate); setKind(candidate.kind ?? 'expense'); setConfirmDuplicate(false); setError(''); setPreview('')
    const cardAccount = candidate.kind === 'card_payment' ? candidate.account_id ?? '' : ''
    setDefaultDestination(candidate.transfer_to_account_id ?? cardAccount)
    setDefaultAccount(candidate.kind === 'card_payment' ? accounts.find(account => account.type !== 'credit_card')?.id ?? '' : candidate.account_id ?? '')
    if (!candidate.source_document_path) return
    const [bucket, ...pathParts] = candidate.source_document_path.split('/')
    if (!['receipts', 'statements'].includes(bucket) || !pathParts.length) return
    const { data } = await client.functions.invoke('storage-access', {
      body: { action: 'create_download_url', bucket_id: bucket, object_path: pathParts.join('/') },
    })
    if (data?.signed_url) setPreview(String(data.signed_url))
  }

  async function approve(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); if (!active) return
    setBusy(true); setError('')
    const form = new FormData(event.currentTarget)
    const amount = parseRupeesToPaise(String(form.get('amount') ?? ''))
    if (!amount) { setBusy(false); setError('Enter a positive amount with no more than two decimal places.'); return }
    const result = await client.rpc('approve_transaction_candidate', {
      p_candidate_id: active.id,
      p_confirm_possible_duplicate: active.state !== 'possible_duplicate' || confirmDuplicate,
      p_values: {
        amount_minor: amount.toString(), currency: String(form.get('currency') || 'INR'), kind,
        occurred_at: new Date(`${String(form.get('date'))}T12:00:00+05:30`).toISOString(),
        merchant: String(form.get('merchant') || '').trim() || null, description: String(form.get('description') || '').trim() || null,
        account_id: String(form.get('account_id') || ''), transfer_to_account_id: kind === 'transfer' || kind === 'card_payment' ? String(form.get('transfer_to_account_id') || '') || null : null,
        category_id: String(form.get('category_id') || '') || null, reference_id: String(form.get('reference_id') || '').trim() || null,
        payment_status: String(form.get('payment_status')),
      },
    })
    setBusy(false)
    if (result.error) { setError(reviewError(result.error.message)); return }
    if (kind === 'card_payment') {
      const destinationId = String(form.get('transfer_to_account_id') || '')
      const { data: card } = await client.from('credit_cards').select('id').eq('account_id', destinationId).maybeSingle()
      if (card) {
        const { data: statements } = await client.from('card_statements').select('id').eq('credit_card_id', card.id).neq('status', 'reconciled')
        for (const statement of statements ?? []) await client.rpc('reconcile_card_statement', { p_statement_id: statement.id })
      }
    }
    setActive(null); onChanged()
  }

  async function reject() {
    if (!active) return
    setBusy(true); setError('')
    const { error: rejectError } = await client.rpc('reject_transaction_candidate', { p_candidate_id: active.id, p_reason: 'Rejected from review queue' })
    setBusy(false)
    if (rejectError) { setError(rejectError.message); return }
    setActive(null); onChanged()
  }

  return <>
    <div className="page-title-row"><div><p className="eyebrow">CHECK BEFORE IT COUNTS</p><h1>Review queue</h1><p className="muted">Edit extracted fields and approve each record deliberately.</p></div></div>
    {candidates.length ? <section className="panel"><div className="review-candidate-list">{candidates.map(candidate => <button className="review-candidate review-candidate-button" key={candidate.id} onClick={() => void open(candidate)}><span className="transaction-icon transfer"><FileUp size={16}/></span><span className="review-title"><strong>{candidate.merchant || 'Imported transaction'}</strong><small>{candidate.source.replaceAll('_', ' ')} · {candidate.state.replaceAll('_', ' ')} · {new Date(candidate.created_at).toLocaleDateString('en-IN')}</small></span><strong>{candidate.amount_minor ? formatINR(BigInt(candidate.amount_minor)) : 'Amount unknown'}</strong><span className="status-badge">REVIEW</span></button>)}</div><div className="review-rule"><ShieldCheck size={16}/> Only approved records enter balances. Possible duplicates require a separate confirmation.</div></section> : <div className="panel review-empty"><div className="review-illustration"><FileUp size={25}/></div><p className="eyebrow">YOUR APPROVAL MATTERS</p><h2>No transactions to review</h2><p>Uploads and imported records are not counted until you approve them.</p><div className="review-rule"><ShieldCheck size={16}/> Nothing is automatically added to your financial history.</div></div>}
    {active && <div className="modal-backdrop" onMouseDown={event => { if (event.target === event.currentTarget) setActive(null) }}><div className="modal-card review-modal"><div className="modal-heading"><div><p className="eyebrow">{active.state.replaceAll('_', ' ').toUpperCase()}</p><h2>Review imported transaction</h2></div><button className="icon-button" onClick={() => setActive(null)} aria-label="Close"><X size={19}/></button></div>
      {preview && <div className="import-preview">{active.source === 'receipt' || active.source === 'upi_screenshot' ? <img src={preview} alt="Private source document preview" /> : <a href={preview} target="_blank" rel="noreferrer">Open private statement CSV</a>}</div>}
      {Object.keys(active.field_confidence).length > 0 && <p className="muted confidence-note">Field confidence: {Object.entries(active.field_confidence).map(([field, confidence]) => `${field} ${String(confidence)}`).join(' · ')}</p>}
      {Array.isArray(active.warnings) && active.warnings.length > 0 && <div className="review-warning"><strong>Check these fields</strong>{active.warnings.map((warning, index) => <p key={index}>{typeof warning === 'string' ? warning : JSON.stringify(warning)}</p>)}</div>}
      {active.duplicate_of && <div className="review-warning"><strong>{active.state === 'possible_duplicate' ? 'Possible duplicate' : 'Duplicate signal'}</strong><p>Similar existing transaction: {active.duplicate_of}</p></div>}
      <form className="transaction-form" onSubmit={approve}>
        <div className="form-row"><label>Amount (₹)<input name="amount" type="number" min="0.01" step="0.01" defaultValue={active.amount_minor == null ? '' : minorToRupees(active.amount_minor)} required /></label><label>Type<select name="kind" value={kind} onChange={event => setKind(event.target.value as TransactionKind)}>{(['expense','income','refund','fee','interest','transfer','card_payment'] as TransactionKind[]).map(kind => <option key={kind} value={kind}>{kind.replace('_',' ')}</option>)}</select></label></div>
        <div className="form-row"><label>Merchant / source<input name="merchant" maxLength={160} defaultValue={active.merchant ?? ''} /></label><label>Date<input name="date" type="date" defaultValue={active.occurred_at?.slice(0,10) ?? ''} required /></label></div>
        <div className="form-row"><label>{kind === 'card_payment' ? 'Pay from account' : 'Account'}<select name="account_id" defaultValue={defaultAccount} required><option value="">Select account</option>{accounts.map(account => <option value={account.id} key={account.id}>{account.name}</option>)}</select></label><label>Category<select name="category_id" defaultValue={active.category_id ?? ''}><option value="">Uncategorized</option>{categories.map(category => <option value={category.id} key={category.id}>{category.name}</option>)}</select></label></div>
        {(kind === 'transfer' || kind === 'card_payment') && <label>{kind === 'card_payment' ? 'Pay credit card' : 'Transfer to'}<select name="transfer_to_account_id" defaultValue={defaultDestination} required><option value="">Select destination account</option>{accounts.filter(account => kind !== 'card_payment' || account.type === 'credit_card').map(account => <option value={account.id} key={account.id}>{account.name}</option>)}</select></label>}
        <label>Reference<input name="reference_id" defaultValue={active.reference_id ?? ''} maxLength={160} /></label>
        <div className="form-row"><label>Payment status<select name="payment_status" defaultValue={active.payment_status}><option value="unknown">Choose status</option><option value="settled">Settled</option><option value="success">Success</option><option value="pending">Pending</option><option value="failed">Failed</option><option value="reversed">Reversed</option></select></label><label>Currency<input name="currency" defaultValue={active.currency ?? 'INR'} maxLength={3} required /></label></div>
        <label>Description<textarea name="description" rows={2} defaultValue={active.description ?? ''} /></label>
        {active.state === 'possible_duplicate' && <label className="privacy-consent"><input type="checkbox" checked={confirmDuplicate} onChange={event => setConfirmDuplicate(event.target.checked)} /><span>I checked the matching record and still want to approve this transaction.</span></label>}
        {error && <div className="form-error">{error}</div>}
        <div className="modal-actions"><button type="button" className="outline-button danger-outline" onClick={() => void reject()} disabled={busy}>Reject</button><button className="primary-button" disabled={busy || (active.state === 'possible_duplicate' && !confirmDuplicate)}><Check size={16}/>{busy ? 'Saving…' : 'Approve transaction'}</button></div>
      </form>
    </div></div>}
  </>
}

function minorToRupees(value: number | string) { const amount = BigInt(value); return `${amount / 100n}.${String(amount % 100n).padStart(2, '0')}` }
function reviewError(message: string) { return message.includes('possible_duplicate_requires_confirmation') ? 'Confirm the possible duplicate before approval.' : message.includes('payment_not_completed') ? 'Set the payment status to Settled or Success before approval.' : message }
