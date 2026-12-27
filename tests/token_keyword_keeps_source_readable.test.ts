/** Bare `token` hides credentials, not lexer source. Fixture provenance: HAND-DERIVED. */
import { describe, expect, it } from 'vitest'

import { redactSecrets } from '../src/secret_redact.js'

const GENERIC = '[REDACTED:generic_secret_assignment]'
const KEY_SHAPED = ['Zx9k', 'Q2mW7pLr'].join('')

describe('source that names a variable token stays readable', () => {
  it.each([
    'const token = lexer.next()',
    'token: Token',
    'next_token = parser.advance()',
    'let token = this.scan();',
    'self.token = self.advance(1)',
    'token = getToken()',
  ])('leaves %s alone', (input) => {
    expect(redactSecrets(input)).toEqual({ text: input, count: 0 })
  })
})

describe('a credential behind the token keyword stays hidden', () => {
  it.each([
    ['token = "abc123def456ghi789"', `token = "${GENERIC}"`],
    ['token: ghp_' + 'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8', 'token: [REDACTED:github_token]'],
    ['auth_token=abc123def456ghi789', `auth_token=${GENERIC}`],
    ['token=abcdefghijkl', `token=${GENERIC}`],
    ['MY_SERVICE_TOKEN=abc123def456', `MY_SERVICE_TOKEN=${GENERIC}`],
    ['token: string', `token: ${GENERIC}`],
    ['token=Zx9kQ(2mW7pLr', `token=${GENERIC}`],
    ['token=Zx9kQ2mW7pLr)', `token=${GENERIC}`],
    ['token=Zx9kQ(2mW7pLr)', `token=${GENERIC}`],
    ['token = getToken(ctx)', `token = ${GENERIC}`],
  ])('redacts the value of %s', (input, expected) => {
    expect(redactSecrets(input).text).toBe(expected)
  })

  it('a quoted value stays a secret even when it is call-shaped', () => {
    expect(redactSecrets('token = "lexer.next()"').text).toBe(`token = "${GENERIC}"`)
  })

  it('a bearer credential behind the token keyword is hidden and the fixed scheme word stays', () => {
    const out = redactSecrets('token: Bearer abcdef123456').text
    expect(out).not.toContain('abcdef123456')
    expect(out).toContain(GENERIC)
  })

  it('a base64 credential behind the scheme word is hidden whole', () => {
    const out = redactSecrets('token: Bearer dGhpcy1pcy1hLXNlY3JldA==').text
    expect(out).not.toContain('dGhpcy1')
    expect(out).not.toContain('Y3JldA')
    expect(out).toContain(GENERIC)
  })

  it('a value that only starts with the letters Bearer is a credential, hidden whole', () => {
    const out = redactSecrets('token: Bearerabcdef123456').text
    expect(out).not.toContain('Bearer')
    expect(out).not.toContain('abcdef123456')
    expect(out).toContain(GENERIC)
  })

  it('a value ends at whitespace the same way with and without the scheme word', () => {
    const plain = redactSecrets('token: abcdef123456 ghijkl789012').text
    const scheme = redactSecrets('token: Bearer abcdef123456 ghijkl789012').text
    expect(plain).not.toContain('abcdef')
    expect(scheme).not.toContain('abcdef')
    expect(scheme.replace('Bearer ', '')).toBe(plain)
  })

  it('a call-shaped value in a .env password line stays hidden', () => {
    expect(redactSecrets('password=correct(horse').text).not.toContain('horse')
  })

  it('a known key shape stays hidden in a code position, even as a call argument', () => {
    const key = ['ghp', 'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8'].join('_')
    expect(redactSecrets(`const token = login("${key}")`).text).not.toContain(key)
    expect(redactSecrets(`private token: ${key};`).text).not.toContain(key)
  })
})

describe('a type or call on a code line stays readable', () => {
  it.each([
    'private token: string;',
    'export function serve(token: string): void {',
    'let token: Session | null = null;',
    'function check(token: Session[]) {',
    'const password: string = loadPassword()',
    'const apiKey: ApiKey = readKey()',
    'const token = stripped.slice(0, -1)',
    'const token = client.getToken(req)',
    'const token = new Session(opts)',
    'const token = tokens[0]',
    'token = await client.getToken(',
  ])('shows %s', (input) => {
    expect(redactSecrets(input)).toEqual({ text: input, count: 0 })
  })
})

describe('a value on a code line that is neither a type nor a call stays hidden', () => {
  it.each([
    [`const token = ${KEY_SHAPED}`, `const token = ${GENERIC}`],
    ['const token = session.token', `const token = ${GENERIC}`],
    ['const token = "abc123def456ghi789"', `const token = "${GENERIC}"`],
    [`const token = login(abc))=${KEY_SHAPED}`, `const token = ${GENERIC}`],
    [`const token = login(x)\\n${KEY_SHAPED}`, `const token = ${GENERIC}`],
    [`const token: string|${KEY_SHAPED}`, `const token: ${GENERIC}`],
  ])('redacts the value of %s', (input, expected) => {
    expect(redactSecrets(input).text).toBe(expected)
  })

  it('a class field ending in a semicolon keeps its value hidden', () => {
    const typedKey = ['string9K', 'q2LmXz8Pq'].join('')
    const out = redactSecrets(`private token: ${typedKey};`).text
    expect(out).toContain(GENERIC)
    expect(out).not.toContain(typedKey)
  })
})
