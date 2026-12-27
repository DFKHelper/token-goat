import { describe, expect, it } from 'vitest'
import { DOTENV_VALUE_PLACEHOLDER, redactDotenvValues } from '../src/dotenv_redact.js'

// Provenance: HAND-DERIVED. A trailing backslash continues a shell-style value onto the next line, and an unquoted PEM body runs from its BEGIN line to its END line; the base64 text is made up (it is the encoding of "foobarbaz", padded with one equals sign at the end of a block).
const SECRET_LINE = 'Zm9vYmFyYmF6='

describe('redactDotenvValues treats a continued value and a key block as value', () => {
  it('hides the line after a trailing backslash, even one shaped like an assignment', () => {
    const out = redactDotenvValues(`KEY=abc\\\n${SECRET_LINE}\nNEXT=1\n`).split('\n')
    expect(out[0]).toBe(`KEY=${DOTENV_VALUE_PLACEHOLDER}`)
    expect(out[1]).toBe(DOTENV_VALUE_PLACEHOLDER)
    expect(out[2]).toBe(`NEXT=${DOTENV_VALUE_PLACEHOLDER}`)
    expect(out.join('\n')).not.toContain('Zm9v')
  })

  it('follows a chain of continued lines to the first one without a trailing backslash', () => {
    const out = redactDotenvValues(`KEY=a\\\nB=b\\\nC=c\nD=d`).split('\n')
    expect(out).toEqual([`KEY=${DOTENV_VALUE_PLACEHOLDER}`, DOTENV_VALUE_PLACEHOLDER, DOTENV_VALUE_PLACEHOLDER, `D=${DOTENV_VALUE_PLACEHOLDER}`])
  })

  it('hides every line of an unquoted PEM body, including a last line shaped like an assignment', () => {
    const text = `KEY=-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkq\n${SECRET_LINE}\n-----END PRIVATE KEY-----\nNEXT=1`
    const out = redactDotenvValues(text).split('\n')
    expect(out).toEqual([`KEY=${DOTENV_VALUE_PLACEHOLDER}`, DOTENV_VALUE_PLACEHOLDER, DOTENV_VALUE_PLACEHOLDER, DOTENV_VALUE_PLACEHOLDER, `NEXT=${DOTENV_VALUE_PLACEHOLDER}`])
  })

  it('keeps a CRLF file CRLF and still counts the same lines', () => {
    const out = redactDotenvValues(`KEY=abc\\\r\n${SECRET_LINE}\r\nNEXT=1\r\n`)
    expect(out.split('\n')).toHaveLength(4)
    expect(out).toContain(`${DOTENV_VALUE_PLACEHOLDER}\r\n`)
    expect(out).not.toContain('Zm9v')
  })

  it('leaves a comment, a blank line and the next key alone after a value without a trailing backslash', () => {
    const out = redactDotenvValues('A=1\n# note\n\nB=2').split('\n')
    expect(out).toEqual([`A=${DOTENV_VALUE_PLACEHOLDER}`, '# note', '', `B=${DOTENV_VALUE_PLACEHOLDER}`])
  })
})
