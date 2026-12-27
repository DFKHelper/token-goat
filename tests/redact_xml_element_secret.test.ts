/** A secret held in an XML element is masked whole by the text redactor, in `read` output and in `html-query` text. Fixture provenance: HAND-DERIVED, the element shape of a Maven settings.xml server entry (https://maven.apache.org/settings.html#servers) with made-up words. */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { run } from '../src/cli.js'
import { redactSecrets } from '../src/secret_redact.js'

const MASK = '[REDACTED:generic_secret_assignment]'
const redact = (text: string): string => redactSecrets(text).text

describe('XML element secret rule', () => {
  it('masks the text of a secret-named leaf element whole, tags kept', () => {
    expect(redact('<password>alpha bravo charlie-pw</password>')).toBe(`<password>${MASK}</password>`)
    expect(redact('<password>my</password>')).toBe(`<password>${MASK}</password>`)
  })

  it('reads the element name under a namespace prefix, with attributes, and in other spellings', () => {
    expect(redact('<ns:password>alpha bravo</ns:password>')).toBe(`<ns:password>${MASK}</ns:password>`)
    expect(redact('<password type="plain">alpha bravo</password>')).toBe(`<password type="plain">${MASK}</password>`)
    expect(redact('<dbPassword>alpha bravo</dbPassword>')).toBe(`<dbPassword>${MASK}</dbPassword>`)
    expect(redact('<API_KEY>alpha bravo</API_KEY>')).toBe(`<API_KEY>${MASK}</API_KEY>`)
    expect(redact('<token>alpha bravo</token>')).toBe(`<token>${MASK}</token>`)
  })

  it('keeps each line break of a multi-line value when asked to keep line counts', () => {
    const out = redactSecrets('<secret>one two\nthree four\nfive</secret>', undefined, { keepLineCount: true }).text
    expect(out.split('\n')).toHaveLength(3)
    expect(out).not.toMatch(/two|four|five/)
  })

  it('leaves elements that are not secret-named, empty or whitespace-only, and placeholders, as written', () => {
    expect(redact('<name>alpha bravo</name>')).toBe('<name>alpha bravo</name>')
    expect(redact('<tokens>alpha bravo</tokens>')).toBe('<tokens>alpha bravo</tokens>')
    expect(redact('<p class="password">alpha bravo</p>')).toBe('<p class="password">alpha bravo</p>')
    expect(redact('<password></password>')).toBe('<password></password>')
    expect(redact('<password>  \n </password>')).toBe('<password>  \n </password>')
    expect(redact('<password>${env.PASS}</password>')).toBe('<password>${env.PASS}</password>')
    expect(redact('<password/>')).toBe('<password/>')
  })

  it('does not reach into a parent element that holds child elements', () => {
    const text = '<password>\n  <value>alpha</value>\n</password>'
    expect(redact(text)).toBe(text)
  })

  it('stays linear on a long run of opening tags and of attribute text', () => {
    const tags = '<password '.repeat(20000)
    const attrs = `<password ${'a'.repeat(200000)}>x`
    const start = process.hrtime.bigint()
    redact(tags)
    redact(attrs)
    expect(Number(process.hrtime.bigint() - start) / 1e6).toBeLessThan(5000)
  })
})

describe('commands print an XML element secret masked', () => {
  let root: string
  let out: string
  const cwd = process.cwd()

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'tg-xml-secret-'))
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

  const SETTINGS = '<settings>\n  <servers>\n    <server>\n      <id>central</id>\n      <password>alpha bravo charlie-pw</password>\n    </server>\n  </servers>\n</settings>\n'

  it('read prints the element masked, even the first word', async () => {
    const f = join(root, 'settings.xml')
    writeFileSync(f, SETTINGS)
    const text = await tg(['read', f, '1-9'])
    expect(text).toContain(`<password>${MASK}</password>`)
    for (const word of ['alpha', 'bravo', 'charlie-pw']) expect(text).not.toContain(word)
  })

  it('html-query text output prints the element masked', async () => {
    const f = join(root, 'settings.html')
    writeFileSync(f, `<html><body>${SETTINGS}</body></html>`)
    for (const args of [['password'], ['password', '--json'], ['password', '--text'], ['password', '--content'], ['password', '--content', '--json'], ['server']]) {
      const text = await tg(['html-query', f, ...args])
      for (const word of ['alpha', 'bravo', 'charlie-pw']) expect(text).not.toContain(word)
    }
  })
})
