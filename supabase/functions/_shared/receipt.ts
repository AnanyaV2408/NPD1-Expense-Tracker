import { parseStatementDate, rupeesToPaise } from './imports.ts'

export type ReceiptFields = {
  amount_minor: string | null
  currency: 'INR' | null
  kind: 'income' | 'expense' | 'refund' | null
  direction: 'incoming' | 'outgoing' | 'unknown'
  payment_status: 'settled' | 'pending' | 'failed' | 'reversed' | 'unknown'
  occurred_at: string | null
  merchant: string | null
  reference_id: string | null
  warnings: string[]
  field_confidence: Record<string, 'high' | 'medium' | 'low' | 'unknown'>
}

export function parseReceiptText(text: string): ReceiptFields {
  const normalized = text.replace(/\r/g, '\n').replace(/[\t ]+/g, ' ')
  const warnings: string[] = []
  const moneyMatches = [...normalized.matchAll(/(?:₹|\bINR\b|\bRs\.?\s*)(\s*[0-9][0-9,]*(?:\.[0-9]{1,2})?)/gi)]
  const uniqueAmounts = [...new Set(moneyMatches.map(match => match[1].trim().replace(/\s/g, '')))]
  let amount_minor: string | null = null
  if (uniqueAmounts.length === 1) amount_minor = rupeesToPaise(uniqueAmounts[0])?.toString() ?? null
  else if (uniqueAmounts.length > 1) warnings.push('More than one INR amount was found; choose the transaction amount during review.')
  if (!amount_minor) warnings.push('A single unambiguous INR amount was not found.')

  const failed = /\b(failed|declined|unsuccessful|cancelled|canceled)\b/i.test(normalized)
  const reversed = /\b(reversed|reversal)\b/i.test(normalized)
  const pending = /\b(pending|processing|initiated)\b/i.test(normalized)
  const successful = /\b(success(?:ful)?|completed|paid)\b/i.test(normalized)
  const payment_status = failed ? 'failed' : reversed ? 'reversed' : pending ? 'pending' : successful ? 'settled' : 'unknown'
  if (payment_status === 'unknown') warnings.push('Payment status is unclear; verify it before approval.')
  if (payment_status === 'failed' || payment_status === 'pending' || payment_status === 'reversed') warnings.push(`Payment status is ${payment_status}; it cannot be approved as a completed transaction.`)

  const incoming = /\b(received|credited|money in|paid to you)\b/i.test(normalized)
  const outgoing = /\b(sent|paid|debited|payment to|money sent)\b/i.test(normalized)
  const direction = incoming === outgoing ? 'unknown' : incoming ? 'incoming' : 'outgoing'
  const isRefund = /\b(refund|refunded|reversal credit)\b/i.test(normalized)
  const kind = direction === 'unknown' ? null : isRefund ? 'refund' : direction === 'incoming' ? 'income' : 'expense'
  if (direction === 'unknown') warnings.push('Incoming or outgoing direction is unclear; set it during review.')

  const reference = normalized.match(/\b(?:upi\s*(?:ref(?:erence)?|transaction\s*id)|utr|rrn|transaction\s*(?:id|ref(?:erence)?))\s*[:#-]?\s*([A-Z0-9]{8,24})\b/i)
  const merchantMatch = normalized.match(/\b(?:paid\s+to|sent\s+to|payment\s+to|received\s+from|from)\s+([^\n,;]{2,50})/i)
  const merchant = merchantMatch?.[1]?.trim().replace(/\s+(?:on|at)\s+\d{1,2}.*$/i, '').slice(0, 80) || null
  const dateRaw = normalized.match(/\b(\d{4}-\d{2}-\d{2}|\d{1,2}[/-]\d{1,2}[/-]\d{4}|\d{1,2}\s+[A-Za-z]{3,9}\s+\d{4})\b/)?.[1] ?? null
  const date = parseStatementDate(dateRaw)
  if (!date) warnings.push('Transaction date was not read confidently; enter it during review.')
  if (!merchant) warnings.push('Merchant or recipient was not clear; enter it during review.')

  return {
    amount_minor,
    currency: amount_minor ? 'INR' : null,
    kind,
    direction,
    payment_status,
    occurred_at: date ? `${date}T12:00:00.000Z` : null,
    merchant,
    reference_id: reference?.[1] ?? null,
    warnings,
    field_confidence: {
      amount: amount_minor ? 'medium' : 'unknown',
      currency: amount_minor ? 'medium' : 'unknown',
      direction: direction === 'unknown' ? 'unknown' : 'medium',
      payment_status: payment_status === 'unknown' ? 'unknown' : 'medium',
      occurred_at: date ? 'medium' : 'unknown',
      merchant: merchant ? 'low' : 'unknown',
      reference_id: reference ? 'medium' : 'unknown',
    },
  }
}
