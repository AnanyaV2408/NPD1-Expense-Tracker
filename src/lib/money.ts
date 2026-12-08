export function parseRupeesToPaise(value: string): bigint | null {
  const normalized = value.trim().replace(/,/g, '')
  if (!/^(?:0|[1-9]\d*)(?:\.\d{1,2})?$/.test(normalized)) return null
  const [rupees, fraction = ''] = normalized.split('.')
  const paise = BigInt(rupees) * 100n + BigInt(fraction.padEnd(2, '0'))
  return paise >= 0n && paise <= 9223372036854775807n ? paise : null
}

export function formatINR(paise: bigint | number | string): string {
  const minor = typeof paise === 'bigint' ? paise : BigInt(paise)
  const negative = minor < 0n
  const absolute = negative ? -minor : minor
  const rupees = absolute / 100n
  const fraction = (absolute % 100n).toString().padStart(2, '0')
  const formatter = new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', maximumFractionDigits: 0 })
  const amount = formatter.format(rupees)
  const minus = negative ? formatter.formatToParts(-1n).find(part => part.type === 'minusSign')?.value ?? '-' : ''
  const decimal = new Intl.NumberFormat('en-IN').formatToParts(1.1).find(part => part.type === 'decimal')?.value ?? '.'
  return `${minus}${amount}${decimal}${fraction}`
}

export function accountImpact(kind: string, amountPaise: bigint): bigint {
  if (kind === 'income' || kind === 'refund') return amountPaise
  if (kind === 'expense' || kind === 'fee' || kind === 'interest' || kind === 'card_payment') return -amountPaise
  return 0n
}

export function accountBalance(openingMinor: bigint, accountId: string, entries: { account_id: string | null; transfer_to_account_id: string | null; kind: string; amount_minor: bigint }[]): bigint {
  return entries.reduce((balance, entry) => {
    if (entry.kind === 'transfer') {
      if (entry.account_id === accountId) return balance - entry.amount_minor
      if (entry.transfer_to_account_id === accountId) return balance + entry.amount_minor
      return balance
    }
    return entry.account_id === accountId ? balance + accountImpact(entry.kind, entry.amount_minor) : balance
  }, openingMinor)
}

export type FinancialEntry = { kind: string; amount_minor: bigint; status: string }

export function summarizeEntries(entries: FinancialEntry[]) {
  return entries.reduce((totals, entry) => {
    if (entry.status !== 'approved') return totals
    if (entry.kind === 'income') totals.income += entry.amount_minor
    if (entry.kind === 'expense' || entry.kind === 'fee' || entry.kind === 'interest') totals.expenses += entry.amount_minor
    if (entry.kind === 'refund') totals.expenses -= entry.amount_minor
    return totals
  }, { income: 0n, expenses: 0n })
}
