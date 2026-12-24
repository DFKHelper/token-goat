// Dotted values after a secret key: a literal is hidden, a source expression stays readable. Fixture provenance: HAND-DERIVED.
import { describe, expect, it } from 'vitest'

import { redactSecrets } from '../src/secret_redact.js'

const GENERIC = '[REDACTED:generic_secret_assignment]'
// Built from parts at run time so the secret scan over this file stays green.
const VAULT_TOKEN = ['hv', 's.', 'x9Kq'.repeat(7)].join('')

describe('a dotted literal after a secret key is hidden', () => {
  it('hides a Vault service token written as an env line', () => {
    const out = redactSecrets(`VAULT_TOKEN=${VAULT_TOKEN}`)
    expect(out.text).toBe('VAULT_TOKEN=[REDACTED:vault_token]')
    expect(out.count).toBe(1)
  })

  it('hides a short dotted value on an env line', () => {
    expect(redactSecrets('VAULT_TOKEN=hvs.abc123').text).toBe(`VAULT_TOKEN=${GENERIC}`)
  })

  it('hides a dotted passphrase whose first segment is not a receiver', () => {
    expect(redactSecrets('DB_PASSWORD=correct.horse.battery').text).toBe(`DB_PASSWORD=${GENERIC}`)
  })

  it('hides a dotted client secret in a YAML-style line', () => {
    expect(redactSecrets('client_secret: fjord.quartz.vellum').text).toBe(`client_secret: ${GENERIC}`)
  })

  it('hides a receiver path that names a segment with a digit in it', () => {
    expect(redactSecrets('client_secret: this.key9x').text).toBe(`client_secret: ${GENERIC}`)
  })

  it('hides a receiver path on an ALL_CAPS env line', () => {
    expect(redactSecrets('DB_PASSWORD=config.password').text).toBe(`DB_PASSWORD=${GENERIC}`)
  })
})

describe('a source expression after a secret key stays readable', () => {
  it('keeps a property path on a receiver', () => {
    const code = 'private_key: this.privateKey'
    expect(redactSecrets(code).text).toBe(code)
  })

  it('keeps a call on an ALL_CAPS env line', () => {
    const code = 'DB_PASSWORD=ctx.ensureKeys()'
    expect(redactSecrets(code).text).toBe(code)
  })
})
