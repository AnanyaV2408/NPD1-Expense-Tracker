import { describe, expect, it } from 'vitest'
import { authErrorMessage, readInvokeErrorCode } from './auth'

describe('table auth client helpers', () => {
  it('maps Edge Function error codes to user-facing messages', () => {
    expect(authErrorMessage('invalid_credentials')).toBe('Invalid email or password.')
    expect(authErrorMessage('email_already_registered')).toBe('An account with this email already exists.')
    expect(authErrorMessage('weak_password')).toContain('8 and 128')
  })

  it('extracts error_code from Edge Function data or HTTP error response context', async () => {
    expect(await readInvokeErrorCode({ error_code: 'email_already_registered' }, null)).toBe('email_already_registered')

    const err = Object.assign(new Error('Edge Function returned a non-2xx status code'), {
      context: new Response(JSON.stringify({ error_code: 'invalid_credentials' }), { status: 401 }),
    })
    expect(await readInvokeErrorCode(null, err)).toBe('invalid_credentials')
  })
})
