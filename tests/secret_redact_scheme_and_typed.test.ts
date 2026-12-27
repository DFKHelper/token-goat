// Provenance: HAND-DERIVED. Every value is made up; the inputs are written from the brief's cases, not read off the matcher.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { redactSecrets } from '../src/secret_redact.js'

const MASK = '[REDACTED:generic_secret_assignment]'
const cred = 'abcdef' + '123456'
const typedValue = 'correcthorse' + '9x'

describe('a credential after a scheme word is masked, the scheme word stays', () => {
  it.each([
    ['token: Bearer ', 'Bearer'],
    ['token: Basic ', 'Basic'],
    ['token=Bearer ', 'Bearer'],
    ['token = Basic ', 'Basic'],
    ['password: Bearer ', 'Bearer'],
    ['secret=Basic ', 'Basic'],
    ['api_key: Bearer ', 'Bearer'],
    ['access_token: Bearer ', 'Bearer'],
    ['let token: Bearer ', 'Bearer'],
    ['const headers = { token: Bearer ', 'Bearer'],
  ])('%s', (head) => {
    const { text, count } = redactSecrets(head + cred)
    expect(text).not.toContain(cred)
    expect(text).toBe(head + MASK)
    expect(count).toBe(1)
  })
})

describe('a typed declaration with a value judges that value', () => {
  it.each([
    ['const token: string = ', typedValue, ''],
    ['let password: str = ', 'hunter2' + 'abcd', ''],
    ['password: str = ', 'hunter2' + 'abcd', ''],
    ['let password: &str = ', '"hunter2' + 'abcd"', ';'],
    ['let secret: String = ', '"hunter2' + 'abcd".to_string()', ''],
    ['const apiKey: string = ', "'" + 'hunter2' + "abcd'", ';'],
  ])('masks the literal in %s', (head, value, tail) => {
    const { text } = redactSecrets(head + value + tail)
    expect(text).not.toContain('hunter2')
    expect(text).not.toContain('correcthorse')
    expect(text.startsWith(head)).toBe(true)
  })

  it.each([
    'const token: string = lexer.next()',
    'const token: string = readToken(cfg)',
    'const token: string = tokens[idx]',
    'let password: str = read_password(prompt)',
    'const token: string = process.env.APP_TOKEN',
    'let token: Token',
    'const token: Token = getToken()',
  ])('keeps %s readable', (line) => {
    expect(redactSecrets(line).text).toBe(line)
  })
})

describe('the code-line check runs its cheap tests first', () => {
  afterEach(() => vi.restoreAllMocks())

  it.each(['None', 'null', 'nil', 'undefined', 'true', 'false'])('leaves a typed %s visible', (word) => {
    const line = `password: str = ${word}`
    expect(redactSecrets(line).text).toBe(line)
  })

  it('still masks a value that only starts with a no-value word', () => {
    const { text } = redactSecrets('password: str = Nonesuch' + '123abc')
    expect(text).not.toContain('Nonesuch')
  })

  it('runs no expression test for a line with no declaration word', () => {
    const lines = Array.from({ length: 50 }, (_, i) => `token: xyzw${1000 + i}`).join('\n')
    const real = RegExp.prototype.exec
    let expressionTests = 0
    vi.spyOn(RegExp.prototype, 'exec').mockImplementation(function (this: RegExp, s: string) {
      if (this.source.startsWith('^(?:(?:await|new)[ \\t]+)?')) expressionTests++
      return real.call(this, s)
    })
    const { text, count } = redactSecrets(lines)
    expect(count).toBe(50)
    expect(text).not.toContain('xyzw')
    expect(expressionTests).toBe(0)
  })
})
