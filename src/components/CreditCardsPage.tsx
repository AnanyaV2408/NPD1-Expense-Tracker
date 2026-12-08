import { useEffect, useState } from 'react'
import type { FormEvent } from 'react'
import { CreditCard, FileUp, Plus, RefreshCw } from 'lucide-react'
import type { SupabaseClient } from '@supabase/supabase-js'
import { formatINR, parseRupeesToPaise } from '../lib/money'
import type { Transaction } from '../types'

export type CreditCardRow = { id: string; nickname: string; issuer: string | null; masked_number: string | null; credit_limit_minor: number | string | null; account_id: string | null }
type StatementLine = { id: string; card_statement_id: string; kind: string; merchant: string | null; amount_minor: number | string; occurred_at: string | null; match_state: string; transaction_matches?: { transaction_id: string; confirmed: boolean }[] }
type Statement = { id: string; credit_card_id: string; status: string; created_at: string }
type Props = { client: SupabaseClient; cards: CreditCardRow[]; transactions: Transaction[]; onImport: () => void; onRefresh: () => void; refreshToken: number }

export default function CreditCardsPage({ client, cards, transactions, onImport, onRefresh, refreshToken }: Props) {
  const [adding, setAdding] = useState(false)
  const [statements, setStatements] = useState<Statement[]>([])
  const [lines, setLines] = useState<StatementLine[]>([])
  const [error, setError] = useState('')
  const [busyLine, setBusyLine] = useState('')

  useEffect(() => { void loadStatements() }, [client, refreshToken])
  async function loadStatements() {
    const { data: statementRows } = await client.from('card_statements').select('id,credit_card_id,status,created_at').order('created_at', { ascending: false }).limit(20)
    const list = (statementRows ?? []) as Statement[]
    setStatements(list)
    if (!list.length) { setLines([]); return }
    const { data: lineRows } = await client.from('statement_transactions').select('id,card_statement_id,kind,merchant,amount_minor,occurred_at,match_state,transaction_matches(transaction_id,confirmed)').in('card_statement_id', list.map(row => row.id)).order('occurred_at', { ascending: false })
    setLines((lineRows ?? []) as unknown as StatementLine[])
  }

  async function createCard(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); setError('')
    const form = new FormData(event.currentTarget)
    const rawLimit = String(form.get('limit') ?? '').trim()
    const limit = rawLimit === '0' ? 0n : rawLimit ? parseRupeesToPaise(rawLimit) : null
    if (rawLimit && !limit) { setError('Enter a nonnegative limit with up to two decimal places.'); return }
    const { error: createError } = await client.rpc('create_credit_card', {
      p_name: String(form.get('name') || '').trim(), p_issuer: String(form.get('issuer') || '').trim() || null,
      p_last_four: String(form.get('last_four') || ''), p_credit_limit_minor: limit?.toString() ?? null,
    })
    if (createError) { setError(createError.message); return }
    setAdding(false); onRefresh()
  }

  async function confirmMatch(line: StatementLine, transactionId: string) {
    setBusyLine(line.id); setError('')
    const { error: matchError } = await client.rpc('confirm_card_statement_match', { p_statement_line_id: line.id, p_transaction_id: transactionId })
    setBusyLine('')
    if (matchError) { setError(matchError.message); return }
    await loadStatements()
  }

  const waiting = lines.filter(line => line.match_state === 'possible_match' || (line.match_state === 'unmatched' && line.kind === 'payment'))
  const labelFor = (cardId: string) => cards.find(card => card.id === cardId)?.nickname ?? 'Credit card'
  return <>
    <div className="page-title-row"><div><p className="eyebrow">STATEMENT RECONCILIATION</p><h1>Credit cards</h1><p className="muted">Match statement purchases to approved transactions and review the rest.</p></div><div className="title-actions"><button className="outline-button" onClick={onImport}><FileUp size={15}/> Import statement</button><button className="primary-button" onClick={() => setAdding(true)}><Plus size={16}/> Add card</button></div></div>
    {error && <div className="form-error card-error">{error}</div>}
    {cards.length ? <div className="account-grid card-grid">{cards.map(card => <div className="panel account-card" key={card.id}><div className="account-card-top"><span className="account-symbol"><CreditCard size={18}/></span><span className="account-type">{card.masked_number ?? '••••'}</span></div><h2>{card.nickname}</h2><p>{card.issuer || 'Card account'}</p>{card.credit_limit_minor != null && <strong>{formatINR(BigInt(card.credit_limit_minor))}<small className="card-limit"> credit limit</small></strong>}</div>)}</div> : <div className="panel feature-empty"><div className="feature-icon"><CreditCard/></div><p className="eyebrow">STATEMENT RECONCILIATION</p><h2>Add your first credit card</h2><p>Store only the card label and final four digits. Do not enter card numbers, CVVs, PINs, or credentials.</p><button className="outline-button" onClick={() => setAdding(true)}>Add a credit card <Plus size={14}/></button></div>}
    {waiting.length > 0 && <section className="panel reconcile-panel"><div className="panel-heading"><div><h2>Statement rows to reconcile</h2><p>Confirm a matching card payment or possible transaction to complete reconciliation.</p></div><RefreshCw size={17}/></div>{waiting.map(line => { const statement = statements.find(row => row.id === line.card_statement_id); const cardAccountId = cards.find(card => card.id === statement?.credit_card_id)?.account_id; const options = transactions.filter(tx => BigInt(tx.amount_minor) === BigInt(line.amount_minor) && (line.kind === 'payment' ? tx.kind === 'card_payment' : tx.account_id === cardAccountId) && Math.abs(new Date(tx.occurred_at).getTime() - new Date(line.occurred_at ?? '').getTime()) <= 4 * 86400000); return <div className="reconcile-line" key={line.id}><div><strong>{line.merchant || line.kind}</strong><small>{labelFor(statement?.credit_card_id ?? '')} · {line.occurred_at ? new Date(line.occurred_at).toLocaleDateString('en-IN') : 'Date unknown'} · {formatINR(BigInt(line.amount_minor))}</small></div><select aria-label="Match transaction" defaultValue="" disabled={busyLine === line.id || options.length === 0} onChange={event => { if (event.target.value) void confirmMatch(line, event.target.value) }}><option value="">{options.length ? 'Select matching transaction' : 'No amount/date match found'}</option>{options.map(tx => <option value={tx.id} key={tx.id}>{tx.merchant || tx.description || tx.kind} · {new Date(tx.occurred_at).toLocaleDateString('en-IN')}</option>)}</select></div> })}</section>}
    {statements.length > 0 && <section className="panel reconcile-panel"><div className="panel-heading"><div><h2>Recent statements</h2><p>Exact matches are reconciled automatically. Unmatched rows go to review.</p></div></div><div className="statement-list">{statements.map(statement => { const count = lines.filter(line => line.card_statement_id === statement.id); return <div className="statement-row" key={statement.id}><div><strong>{labelFor(statement.credit_card_id)}</strong><small>{new Date(statement.created_at).toLocaleDateString('en-IN')} · {count.length} lines</small></div><span className={`status-badge ${statement.status === 'reconciled' ? 'status-ok' : ''}`}>{statement.status.replaceAll('_',' ')}</span></div> })}</div></section>}
    {adding && <div className="modal-backdrop" onMouseDown={event => { if (event.target === event.currentTarget) setAdding(false) }}><div className="modal-card"><div className="modal-heading"><div><p className="eyebrow">CARD DETAILS</p><h2>Add credit card</h2></div><button className="icon-button" onClick={() => setAdding(false)} aria-label="Close">×</button></div><form className="transaction-form" onSubmit={createCard}><label>Card nickname<input name="name" maxLength={80} required placeholder="e.g. Travel card" /></label><label>Issuer <span className="optional">OPTIONAL</span><input name="issuer" maxLength={80} placeholder="e.g. Bank name" /></label><div className="form-row"><label>Last four digits<input name="last_four" inputMode="numeric" pattern="[0-9]{4}" maxLength={4} required placeholder="1234" /></label><label>Credit limit (₹)<input name="limit" type="number" min="0" step="0.01" placeholder="Optional" /></label></div><p className="muted">Only the last four digits are saved. The card account is created atomically with this card.</p>{error && <div className="form-error">{error}</div>}<div className="modal-actions"><button type="button" className="outline-button" onClick={() => setAdding(false)}>Cancel</button><button className="primary-button">Save card</button></div></form></div></div>}
  </>
}
