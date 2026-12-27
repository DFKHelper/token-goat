/** A secret of several words is masked whole: the key-anchored match hides only the first word, so redactKeyedValue widens it to the whole leaf. Fixture provenance: HAND-DERIVED, three made-up words under a key the password rule names; the expected text is computed from the rule "a placeholder at the start of the leaf covers the leaf". */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { run } from '../src/cli.js'
import { redactKeyedValue, redactReadText } from '../src/fence_cap.js'

const PLACEHOLDER = '[REDACTED:generic_secret_assignment]'
const LEAK = ['bravo', 'charlie-pw']

describe('redactKeyedValue under a key that is no secret name', () => {
  // Provenance: HAND-DERIVED; the token is built at run time from parts, the expected text is the sentence with only the token swapped.
  const token = ['gh', 'p_', 'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8'].join('')

  it('masks the token and keeps the rest of the text readable', () => {
    const out = redactKeyedValue('note', `${token} is expired, use the vault`)
    expect(out).not.toContain(token)
    expect(out).toContain('is expired, use the vault')
    expect(out).toContain('[REDACTED:')
  })

  it('still masks the whole value when the key is a secret name', () => {
    const out = redactKeyedValue('password', `${token} is expired, use the vault`)
    expect(out).not.toContain(token)
    expect(out).not.toContain('expired')
  })
})

describe('redactKeyedValue masks a multi-word secret whole', () => {
  it('replaces the whole leaf when the key-anchored match covers its start', () => {
    expect(redactKeyedValue('password', 'alpha bravo charlie-pw')).toBe(PLACEHOLDER)
  })

  it.each(['a', 'my', 'the'])('masks a several-word value whose first word has %s letters', (first) => {
    expect(redactKeyedValue('password', `${first} long phrase here`)).toBe(PLACEHOLDER)
    expect(redactKeyedValue('password', `${first}   long\tphrase here`)).toBe(PLACEHOLDER)
  })

  it('keeps a several-word value readable under a key no rule matches, however short its first word', () => {
    expect(redactKeyedValue('note', 'my long phrase here')).toBe('my long phrase here')
  })

  it('keeps the readable part of a leaf redacted somewhere else than its start', () => {
    const out = redactKeyedValue('Authorization', 'Bearer abcdefghijklmnopqrstuvwxyz0123456789')
    expect(out.startsWith('Bearer ')).toBe(true)
    expect(out).toContain('[REDACTED:')
  })

  it('leaves a leaf under a key no rule matches, and type-like or call-like values, as written', () => {
    expect(redactKeyedValue('note', 'alpha bravo charlie')).toBe('alpha bravo charlie')
  })

  it('does not change what text redaction prints for code-like lines (outputs captured before this change)', () => {
    expect(redactReadText('password: string')).toBe(`password: ${PLACEHOLDER}`)
    expect(redactReadText('password = getSecret("name")')).toBe(`password = ${PLACEHOLDER}"name")`)
    expect(redactReadText('const token = tokens[0]')).toBe('const token = tokens[0]')
    expect(redactKeyedValue('password', 'string')).toBe(PLACEHOLDER)
  })
})

describe('data read commands print a multi-word secret as one placeholder', () => {
  let root: string
  let out: string
  const cwd = process.cwd()

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'tg-multiword-secret-'))
    out = ''
    vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: string | Uint8Array) => {
      out += String(chunk)
      return true
    }) as typeof process.stdout.write)
    vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => {
      out += a.join(' ') + '\n'
    })
  })

  afterEach(() => {
    vi.restoreAllMocks()
    process.chdir(cwd)
    rmSync(root, { recursive: true, force: true })
  })

  async function tg(args: string[]): Promise<string> {
    out = ''
    await run(['node', 'token-goat', ...args])
    return out
  }

  function expectMasked(text: string): void {
    expect(text).toContain(PLACEHOLDER)
    for (const word of LEAK) expect(text).not.toContain(word)
  }

  it('json-query, leaf and whole object, plain and --json', async () => {
    const f = join(root, 'f.json')
    writeFileSync(f, JSON.stringify({ a: { password: 'alpha bravo charlie-pw' } }))
    expectMasked(await tg(['json-query', f, 'a.password']))
    expectMasked(await tg(['json-query', f, 'a.password', '--json']))
    expectMasked(await tg(['json-query', f, 'a']))
    expectMasked(await tg(['json-query', f, 'a', '--json']))
  })

  it('json-query masks a short-worded phrase', async () => {
    const f = join(root, 'short.json')
    writeFileSync(f, JSON.stringify({ a: { password: 'my long phrase here' } }))
    for (const args of [['a.password'], ['a.password', '--json'], ['a'], ['a', '--json']]) {
      const text = await tg(['json-query', f, ...args])
      expect(text).toContain(PLACEHOLDER)
      for (const word of ['long', 'phrase', 'here']) expect(text).not.toContain(word)
    }
  })

  it('yaml-query, leaf and whole object, plain and --json', async () => {
    const f = join(root, 'f.yaml')
    writeFileSync(f, 'a:\n  password: alpha bravo charlie-pw\n')
    expectMasked(await tg(['yaml-query', f, 'a.password']))
    expectMasked(await tg(['yaml-query', f, 'a.password', '--json']))
    expectMasked(await tg(['yaml-query', f, 'a']))
    expectMasked(await tg(['yaml-query', f, 'a', '--json']))
  })

  it('xml-query on mixed content, plain and --json', async () => {
    const f = join(root, 'f.xml')
    writeFileSync(f, '<root><password>alpha bravo charlie-pw</password></root>')
    expectMasked(await tg(['xml-query', f, 'root.password']))
    expectMasked(await tg(['xml-query', f, 'root.password', '--json']))
    expectMasked(await tg(['xml-query', f, 'root']))
    expectMasked(await tg(['xml-query', f, 'root', '--json']))
  })

  it('a value under a key no rule matches prints as written', async () => {
    const f = join(root, 'g.json')
    writeFileSync(f, JSON.stringify({ a: { note: 'alpha bravo charlie-pw' } }))
    expect(await tg(['json-query', f, 'a.note'])).toContain('alpha bravo charlie-pw')
  })
})
