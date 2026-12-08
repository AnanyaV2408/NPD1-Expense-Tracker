export type CsvRecord = Record<string, string>

export type NormalizedLine = {
  line_index: number
  amount_minor: string | null
  currency: 'INR'
  kind: 'income' | 'expense' | null
  direction: 'incoming' | 'outgoing' | 'unknown'
  payment_status: 'settled' | 'pending' | 'failed' | 'unknown'
  occurred_at: string | null
  merchant: string | null
  reference_id: string | null
  warnings: string[]
  field_confidence: Record<string, 'high' | 'medium' | 'low' | 'unknown'>
  extraction: Record<string, unknown>
}

export class ImportParseError extends Error {
  constructor(message: string, readonly code: string) { super(message); this.name = 'ImportParseError' }
}

export function parseCsv(text: string): CsvRecord[] {
  const rows: string[][] = []
  let row: string[] = []
  let cell = ''
  let quoted = false
  const input = text.replace(/^\uFEFF/, '')
  for (let i = 0; i < input.length; i++) {
    const ch = input[i]
    if (quoted) {
      if (ch === '"' && input[i + 1] === '"') { cell += '"'; i++ }
      else if (ch === '"') quoted = false
      else cell += ch
    } else if (ch === '"' && cell.length === 0) quoted = true
    else if (ch === ',') { row.push(cell); cell = '' }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && input[i + 1] === '\n') i++
      row.push(cell); cell = ''
      if (row.some(value => value.trim() !== '')) rows.push(row)
      row = []
    } else cell += ch
  }
  if (quoted) throw new ImportParseError('CSV has an unterminated quoted field.', 'csv_unclosed_quote')
  row.push(cell)
  if (row.some(value => value.trim() !== '')) rows.push(row)
  if (rows.length < 2) throw new ImportParseError('CSV needs a header row and at least one transaction row.', 'csv_empty')
  if (rows.length > 10001) throw new ImportParseError('CSV exceeds the 10,000 transaction row limit.', 'csv_row_limit')
  const headers = rows[0].map(headerKey)
  if (headers.some(header => !header)) throw new ImportParseError('CSV contains an empty column name.', 'csv_header_empty')
  return rows.slice(1).map(values => Object.fromEntries(headers.map((header, index) => [header, (values[index] ?? '').trim()])))
}

function headerKey(value: string): string {
  return value.toLowerCase().trim().replace(/[\s_-]+/g, ' ')
}

function findValue(row: CsvRecord, aliases: string[]): string | null {
  for (const alias of aliases) {
    const value = row[headerKey(alias)]?.trim()
    if (value) return value
  }
  return null
}

export function parseStatementDate(raw: string | null): string | null {
  if (!raw) return null
  const iso = raw.match(/^(\d{4})-(\d{2})-(\d{2})$/)
  if (iso) return validDate(Number(iso[1]), Number(iso[2]), Number(iso[3]))
  const india = raw.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{4})$/)
  if (india) return validDate(Number(india[3]), Number(india[2]), Number(india[1]))
  const named = raw.match(/^(\d{1,2})\s+([A-Za-z]{3,9})\s+(\d{4})$/)
  if (named) {
    const month = new Date(`${named[2]} 1, ${named[3]}`).getMonth() + 1
    if (month >= 1 && month <= 12) return validDate(Number(named[3]), month, Number(named[1]))
  }
  return null
}

function validDate(year: number, month: number, day: number): string | null {
  const date = new Date(Date.UTC(year, month - 1, day))
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return null
  return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`
}

export function rupeesToPaise(raw: string): bigint | null {
  const value = raw.trim().replace(/^₹|^INR\s*|^Rs\.?\s*/i, '').trim()
  if (!/^(?:0|[1-9]\d*|[1-9]\d{0,2}(?:,\d{2,3})+)(?:\.\d{1,2})?$/.test(value)) return null
  const normalized = value.replace(/,/g, '')
  const [rupees, fraction = ''] = normalized.split('.')
  const amount = BigInt(rupees) * 100n + BigInt(fraction.padEnd(2, '0'))
  return amount > 0n && amount <= 9223372036854775807n ? amount : null
}

export function parseBankStatementCsv(text: string): NormalizedLine[] {
  const rows = parseCsv(text)
  const first = rows[0]
  const dateKey = Object.keys(first).find(key => ['date', 'transaction date', 'posting date', 'value date'].includes(key))
  const descriptionKey = Object.keys(first).find(key => ['description', 'narration', 'details', 'merchant', 'particulars'].includes(key))
  const debitKey = Object.keys(first).find(key => ['debit', 'withdrawal', 'withdrawals', 'paid out', 'dr'].includes(key))
  const creditKey = Object.keys(first).find(key => ['credit', 'deposit', 'deposits', 'paid in', 'cr'].includes(key))
  const amountKey = Object.keys(first).find(key => ['amount', 'transaction amount', 'value'].includes(key))
  const typeKey = Object.keys(first).find(key => ['type', 'transaction type', 'dr cr', 'debit credit'].includes(key))
  const referenceKey = Object.keys(first).find(key => ['reference', 'reference id', 'transaction id', 'utr', 'rrn'].includes(key))
  const statusKey = Object.keys(first).find(key => ['status', 'payment status'].includes(key))
  if (!dateKey || !descriptionKey || (!debitKey && !creditKey && !amountKey)) {
    throw new ImportParseError('Use CSV columns for date, description, and debit and/or credit amounts.', 'csv_columns_unsupported')
  }
  const normalized: NormalizedLine[] = []
  rows.forEach((row, index) => {
    const debitRaw = debitKey ? row[debitKey] : ''
    const creditRaw = creditKey ? row[creditKey] : ''
    const amountRaw = amountKey ? row[amountKey] : ''
    const amountType = typeKey ? row[typeKey].toLowerCase() : ''
    const singleAmount = amountRaw ? rupeesToPaise(amountRaw.replace(/^\s*-/, '').replace(/\s*(?:dr|cr)$/i, '').replace(/^\((.*)\)$/, '$1')) : null
    const signedOutgoing = /^\s*-/.test(amountRaw) || /^\s*\(/.test(amountRaw) || /\b(debit|withdrawal|purchase|paid|dr)\b/.test(amountType)
    const signedIncoming = /\b(credit|deposit|received|cr|refund)\b/.test(amountType)
    const debit = debitRaw ? rupeesToPaise(debitRaw) : !debitRaw && !creditRaw && (signedOutgoing || (!signedIncoming && !amountType && /^\s*-/.test(amountRaw))) ? singleAmount : null
    const credit = creditRaw ? rupeesToPaise(creditRaw) : !debitRaw && !creditRaw && !signedOutgoing && (signedIncoming || Boolean(amountRaw)) ? singleAmount : null
    const date = parseStatementDate(row[dateKey])
    const merchant = row[descriptionKey]?.trim() || null
    const warnings: string[] = []
    if (debitRaw && creditRaw) throw new ImportParseError(`Row ${index + 2} contains both debit and credit values. Review the CSV layout.`, 'csv_ambiguous_amount')
    if (!debitRaw && !creditRaw && !amountRaw) {
      if (row[dateKey] || merchant) warnings.push('No debit or credit amount was provided; this row was skipped.')
      return
    }
    if ((debitRaw && !debit) || (creditRaw && !credit) || (amountRaw && !singleAmount)) {
      warnings.push('Amount could not be read exactly; this row needs correction.')
    }
    if (!date) warnings.push('Date format is unsupported or invalid; enter the date during review.')
    const outgoing = Boolean(debitRaw || (!creditRaw && amountRaw && signedOutgoing))
    const ambiguousDirection = Boolean(amountRaw && !debitRaw && !creditRaw && !signedOutgoing && !signedIncoming)
    const statusText = statusKey ? row[statusKey].toLowerCase() : ''
    const payment_status = /fail|declin|revers|cancel/.test(statusText) ? 'failed'
      : /pend|process/.test(statusText) ? 'pending' : debit || credit ? 'settled' : 'unknown'
    if (payment_status === 'failed' || payment_status === 'pending') warnings.push(`Statement status is ${payment_status}; it will not be approved as a completed transaction.`)
    if (!outgoing && !signedIncoming) warnings.push('Credit or unsigned amount may be income, refund, or transfer; confirm the transaction type.')
    if (ambiguousDirection) warnings.push('No debit/credit direction was present; choose the transaction type during review.')
    normalized.push({
      line_index: index + 2,
      amount_minor: (debit ?? credit)?.toString() ?? null,
      currency: 'INR',
      kind: ambiguousDirection ? null : outgoing ? 'expense' : 'income',
      direction: ambiguousDirection ? 'unknown' : outgoing ? 'outgoing' : 'incoming',
      payment_status,
      occurred_at: date ? `${date}T12:00:00.000Z` : null,
      merchant,
      reference_id: referenceKey ? row[referenceKey].trim() || null : null,
      warnings,
      field_confidence: { amount: debit || credit ? 'high' : 'unknown', date: date ? 'high' : 'unknown', merchant: merchant ? 'medium' : 'unknown' },
      extraction: { parser: 'spendwise-bank-csv-v1', line_index: index + 2, source_type: amountType },
    })
  })
  if (!normalized.length) throw new ImportParseError('No transaction rows with debit or credit amounts were found.', 'csv_no_transactions')
  return normalized
}

export function normalizeMerchant(value: string | null): string {
  return (value ?? '').normalize('NFKD').toLocaleLowerCase('en-IN').replace(/[^\p{L}\p{N}]+/gu, ' ').trim().replace(/\s+/g, ' ')
}

export function stableLineFingerprint(line: Partial<NormalizedLine>, accountId: string): string {
  return [accountId, line.occurred_at?.slice(0, 10) ?? '', line.amount_minor ?? '', line.direction ?? '', normalizeMerchant(line.merchant ?? null), line.reference_id?.trim().toLowerCase() ?? ''].join('|')
}

export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', bytes)
  return [...new Uint8Array(digest)].map(value => value.toString(16).padStart(2, '0')).join('')
}
