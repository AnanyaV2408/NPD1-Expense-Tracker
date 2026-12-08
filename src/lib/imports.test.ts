import { describe, expect, it } from 'vitest'
import { parseBankStatementCsv, parseCsv, parseStatementDate, rupeesToPaise, stableLineFingerprint } from '../../supabase/functions/_shared/imports.ts'

describe('deterministic statement parsing', () => {
  it('handles quoted CSV commas, escaped quotes, and a UTF-8 BOM', () => {
    expect(parseCsv('\uFEFFDate,Description,Debit\n01/02/2026,"Cafe, ""Central""",250.00')).toEqual([
      { date: '01/02/2026', description: 'Cafe, "Central"', debit: '250.00' },
    ])
  })

  it('normalizes Indian dates and rejects invalid calendar dates', () => {
    expect(parseStatementDate('2/12/2026')).toBe('2026-12-02')
    expect(parseStatementDate('2026-02-30')).toBeNull()
    expect(parseStatementDate('3 Feb 2026')).toBe('2026-02-03')
  })

  it('converts rupees to exact paise without floating point', () => {
    expect(rupeesToPaise('₹1,234.5')).toBe(123450n)
    expect(rupeesToPaise('0.00')).toBeNull()
    expect(rupeesToPaise('12.345')).toBeNull()
  })

  it('creates reviewable bank rows from debit/credit and signed amount layouts', () => {
    const lines = parseBankStatementCsv([
      'Date,Description,Debit,Credit,Reference',
      '02/12/2026,"Cafe, Central",250.00,,UTR12345678',
      '03/12/2026,Salary,,50000.00,UTR12345679',
    ].join('\n'))
    expect(lines.map(line => [line.amount_minor, line.kind, line.direction, line.reference_id])).toEqual([
      ['25000', 'expense', 'outgoing', 'UTR12345678'], ['5000000', 'income', 'incoming', 'UTR12345679'],
    ])
    expect(stableLineFingerprint(lines[0], 'account-1')).toContain('25000')
    expect(parseBankStatementCsv('Date,Description,Amount,Type\n02/12/2026,Shopping,-85.50,Debit')[0].amount_minor).toBe('8550')
  })

  it('fails closed on ambiguous debit and credit values', () => {
    expect(() => parseBankStatementCsv('Date,Description,Debit,Credit\n02/12/2026,Ambiguous,10,10')).toThrow(/both debit and credit/)
  })
})
