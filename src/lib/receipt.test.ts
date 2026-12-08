import { describe, expect, it } from 'vitest'
import { parseReceiptText } from '../../supabase/functions/_shared/receipt.ts'

describe('receipt OCR normalization', () => {
  it('extracts one explicit INR amount and recognizable fields', () => {
    const fields = parseReceiptText('Paid to Cafe North\n₹245.50\nSuccessful\nUPI Ref: 123456789012')
    expect(fields.amount_minor).toBe('24550')
    expect(fields.kind).toBe('expense')
    expect(fields.payment_status).toBe('settled')
    expect(fields.reference_id).toBe('123456789012')
  })

  it('leaves ambiguous amounts and direction for the user', () => {
    const fields = parseReceiptText('Paid to Shop\nSubtotal ₹100\nTotal ₹120')
    expect(fields.amount_minor).toBeNull()
    expect(fields.direction).toBe('outgoing')
    expect(fields.warnings).toContain('More than one INR amount was found; choose the transaction amount during review.')
  })
})
