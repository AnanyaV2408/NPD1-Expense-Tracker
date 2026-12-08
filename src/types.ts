export type TransactionKind = 'income' | 'expense' | 'transfer' | 'refund' | 'card_payment' | 'fee' | 'interest'

export type Transaction = {
  id: string
  amount_minor: number | string
  currency: string
  kind: TransactionKind
  status: 'approved' | 'pending' | 'rejected'
  merchant: string | null
  description: string | null
  occurred_at: string
  category_id: string | null
  account_id: string | null
  transfer_to_account_id: string | null
  source: string
  categories?: { name: string; color: string | null } | null
  accounts?: { name: string; type: string } | null
}

export type Category = { id: string; name: string; kind: string; color: string | null }
export type Account = { id: string; name: string; type: string; currency: string; opening_balance_minor: number | string }
export type Budget = { id: string; name: string; amount_minor: number | string; category_id: string | null; period_start: string; period_end: string }
