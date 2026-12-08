import { describe, expect, it } from 'vitest'
import { accountBalance, accountImpact, formatINR, parseRupeesToPaise, summarizeEntries } from './money'

describe('rupee parsing', () => {
  it('converts decimal rupees to integer paise without rounding', () => {
    expect(parseRupeesToPaise('1250.05')).toBe(125005n)
    expect(parseRupeesToPaise('0.01')).toBe(1n)
  })

  it('rejects malformed, negative, over-precision, and unsafe amounts', () => {
    expect(parseRupeesToPaise('-1')).toBeNull()
    expect(parseRupeesToPaise('1.001')).toBeNull()
    expect(parseRupeesToPaise('1e3')).toBeNull()
    expect(parseRupeesToPaise('92233720368547758.08')).toBeNull()
    expect(parseRupeesToPaise('0')).toBe(0n)
  })

  it('formats large and negative balances without floating-point conversion', () => {
    expect(formatINR(123456n)).toBe('₹1,234.56')
    expect(formatINR(-1n)).toBe('-₹0.01')
  })
})

describe('approved financial summaries', () => {
  it('excludes transfers and unapproved entries and nets refunds against expenses', () => {
    expect(summarizeEntries([
      { kind: 'income', amount_minor: 500000n, status: 'approved' },
      { kind: 'expense', amount_minor: 25000n, status: 'approved' },
      { kind: 'refund', amount_minor: 3000n, status: 'approved' },
      { kind: 'fee', amount_minor: 200n, status: 'approved' },
      { kind: 'transfer', amount_minor: 100000n, status: 'approved' },
      { kind: 'expense', amount_minor: 99000n, status: 'pending' },
    ])).toEqual({ income: 500000n, expenses: 22200n })
  })

  it('uses the right account-side effect for refunds, settlements, and transfers', () => {
    expect(accountImpact('refund', 1200n)).toBe(1200n)
    expect(accountImpact('card_payment', 1200n)).toBe(-1200n)
    expect(accountImpact('transfer', 1200n)).toBe(0n)
  })

  it('moves a transfer between accounts without changing total cash', () => {
    const transfer = [{ kind: 'transfer', amount_minor: 750n, account_id: 'cash', transfer_to_account_id: 'savings' }]
    expect(accountBalance(1200n, 'cash', transfer)).toBe(450n)
    expect(accountBalance(300n, 'savings', transfer)).toBe(1050n)
  })
})
