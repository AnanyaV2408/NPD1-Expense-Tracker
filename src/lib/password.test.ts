import { describe, expect, it } from 'vitest'
import { hashPassword, verifyPassword } from '../../supabase/functions/_shared/password.ts'

describe('Argon2id table password hashing', () => {
  it('uses a unique random salt per password hash in PHC format', async () => {
    const first = await hashPassword('CorrectHorseBattery99')
    const second = await hashPassword('CorrectHorseBattery99')

    expect(first).toMatch(/^\$argon2id\$v=19\$m=19456,t=2,p=1\$[A-Za-z0-9+/]+\$[A-Za-z0-9+/]+$/)
    expect(second).toMatch(/^\$argon2id\$v=19\$m=19456,t=2,p=1\$[A-Za-z0-9+/]+\$[A-Za-z0-9+/]+$/)

    const firstSalt = first.split('$')[4]
    const secondSalt = second.split('$')[4]
    expect(firstSalt).not.toBe(secondSalt)
    expect(first).not.toBe(second)
  })

  it('verifies matching passwords and rejects wrong or malformed hashes', async () => {
    const hash = await hashPassword('SpendWiseSecret#2026')
    expect(await verifyPassword('SpendWiseSecret#2026', hash)).toBe(true)
    expect(await verifyPassword('WrongPassword#2026', hash)).toBe(false)
    expect(await verifyPassword('', hash)).toBe(false)
    expect(await verifyPassword('SpendWiseSecret#2026', '!migrated-reset-required')).toBe(false)
    expect(await verifyPassword('SpendWiseSecret#2026', '$argon2id$v=19$m=19456,t=2,p=1$AAAAAAAAAAAAAAAAAAAAAA$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA')).toBe(false)
    expect(await verifyPassword('SpendWiseSecret#2026', '$argon2id$v=19$m=99999999,t=2,p=1$AAAA$AAAA')).toBe(false)
  })
})
