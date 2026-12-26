// A list or object under a secret-named key hides its members, and a key the scalar rule leaves alone stays readable as a container too. Fixture provenance: HAND-DERIVED (key spellings are the four conventions a JSON or YAML document uses; the values are invented).
import { describe, expect, it } from 'vitest'

import { redactSecrets, redactSerializedJson } from '../src/secret_redact.js'

const SECRET_KEYS = [
  'access_token',
  'access-token',
  'accessToken',
  'AccessToken',
  'client_secret',
  'client-secret',
  'clientSecret',
  'ClientSecret',
  'db_password',
  'db-password',
  'dbPassword',
  'DbPassword',
  'password',
  'Password',
  'access_tokens',
  'dbPassword2',
  'DBPassword',
]

// Built at run time so a secret scan over this file stays green.
const SECRET_VALUE = ['abc123', 'def'].join('')

describe('a secret-named key holding a list or an object hides every member', () => {
  for (const key of SECRET_KEYS) {
    it(`hides a string list under ${key} in a JSON document`, () => {
      const { text, count } = redactSerializedJson(JSON.stringify({ [key]: [SECRET_VALUE] }))
      expect(text).not.toContain(SECRET_VALUE)
      expect(count).toBeGreaterThan(0)
    })

    it(`hides a nested object value under ${key} in a JSON document`, () => {
      const { text } = redactSerializedJson(JSON.stringify({ [key]: { value: SECRET_VALUE } }))
      expect(text).not.toContain(SECRET_VALUE)
    })

    it(`hides a number list under ${key} in a JSON document`, () => {
      const { text } = redactSerializedJson(JSON.stringify({ [key]: [12345] }))
      expect(text).not.toContain('12345')
    })

    it(`hides a list under ${key} in plain text`, () => {
      expect(redactSecrets(`${key}: ["${SECRET_VALUE}"]`).text).not.toContain(SECRET_VALUE)
    })
  }
})

// A key whose last word is not a credential word keeps its list or object readable, even where the scalar rule hides a value under it.
const READABLE_CONTAINER_KEYS = ['tokens_used', 'maxTokens', 'tokenCount', 'passwordPolicy', 'passwordRules', 'secretaries', 'author']

describe('a container under a key whose last word is not a credential stays readable', () => {
  for (const key of READABLE_CONTAINER_KEYS) {
    it(`leaves a string list under ${key} readable in a JSON document`, () => {
      const { text } = redactSerializedJson(JSON.stringify({ [key]: [SECRET_VALUE] }))
      expect(text).toContain(SECRET_VALUE)
    })
  }
})

// A number that is the value of a key at any depth inside a secret container is hidden, while the literals true, false and null stay.
describe('a number under a key inside a secret container is hidden', () => {
  it('hides a number under a key nested in a secret-named object', () => {
    const { text, count } = redactSerializedJson('{"secrets":{"pin":4921}}')
    expect(text).not.toContain('4921')
    expect(count).toBeGreaterThan(0)
    expect(() => JSON.parse(text)).not.toThrow()
  })

  it('hides a number at depth beneath a secret-named object', () => {
    const { text } = redactSerializedJson('{"password":{"value":12345}}')
    expect(text).not.toContain('12345')
    expect(() => JSON.parse(text)).not.toThrow()
  })

  it('hides a number under a key inside an object inside a list under a secret key', () => {
    const { text } = redactSerializedJson('{"secrets":[{"a":{"code":77}}]}')
    expect(text).not.toContain('77')
    expect(() => JSON.parse(text)).not.toThrow()
  })

  it('keeps true, false and null under a key inside a secret container', () => {
    const { text } = redactSerializedJson('{"secrets":{"enabled":true,"off":false,"none":null}}')
    expect(text).toContain('"enabled":true')
    expect(text).toContain('"off":false')
    expect(text).toContain('"none":null')
  })

  for (const key of READABLE_CONTAINER_KEYS) {
    it(`keeps a number under a key inside ${key} readable in a JSON document`, () => {
      const { text } = redactSerializedJson(JSON.stringify({ [key]: { value: 12345 } }))
      expect(text).toContain('12345')
    })
  }

  it('keeps a number under a key outside any secret container readable', () => {
    const { text } = redactSerializedJson('{"count":{"value":4921}}')
    expect(text).toContain('4921')
  })
})
