// html-query masks an attribute value by the attribute's name as xml-query does, in the text, --json and --attr forms, and exits 1 when nothing matches in --json as in text. Provenance: HAND-DERIVED; the page, the attribute names and the values are written here, and the expected masking is the key-anchored rule redactKeyedValue applies to the same name in xml-query.
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { runHtmlQuery } from '../src/read_structured_data.js'

const SECRET = 'Zx9fQ2mLk7Vb3NpR8sTw'

function capturePrints(fn: () => number): { code: number; out: string; err: string } {
  let out = ''
  let err = ''
  vi.spyOn(process.stdout, 'write').mockImplementation(((s: string) => { out += s; return true }) as typeof process.stdout.write)
  vi.spyOn(process.stderr, 'write').mockImplementation(((s: string) => { err += s; return true }) as typeof process.stderr.write)
  try {
    const code = fn()
    return { code, out, err }
  } finally {
    vi.restoreAllMocks()
  }
}

describe('html-query attribute values', () => {
  let dir: string
  let file: string

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-html-attr-'))
    file = path.join(dir, 'page.html')
    fs.writeFileSync(file, `<html><body><div id="box" class="wide" data-api-key="${SECRET}" data-token="${SECRET}x"><a href="https://example.com/docs" data-note="hello there">link</a></div></body></html>\n`, 'utf-8')
  })

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true })
  })

  it('--json masks a credential attribute and keeps an ordinary one', () => {
    const r = capturePrints(() => runHtmlQuery({ file, selector: 'div', json: true }))
    expect(r.code).toBe(0)
    expect(r.out).not.toContain(SECRET)
    expect(r.out).toContain('"class": "wide"')
    expect(r.out).toContain('"id": "box"')
  })

  it('--json on a nested element keeps an href and a plain data attribute', () => {
    const r = capturePrints(() => runHtmlQuery({ file, selector: 'a', json: true }))
    expect(r.code).toBe(0)
    expect(r.out).toContain('https://example.com/docs')
    expect(r.out).toContain('hello there')
  })

  it('--attr data-api-key masks the value in text and in --json', () => {
    const text = capturePrints(() => runHtmlQuery({ file, selector: 'div', attr: 'data-api-key' }))
    expect(text.code).toBe(0)
    expect(text.out).not.toContain(SECRET)
    expect(text.out).toContain('REDACTED')
    const json = capturePrints(() => runHtmlQuery({ file, selector: 'div', attr: 'data-api-key', json: true }))
    expect(json.code).toBe(0)
    expect(json.out).not.toContain(SECRET)
    expect(json.out).toContain('REDACTED')
  })

  it('a selector written with @attr masks as --attr does', () => {
    const r = capturePrints(() => runHtmlQuery({ file, selector: 'div@data-token', json: true }))
    expect(r.out).not.toContain(SECRET)
  })

  it('--attr href and class print as before', () => {
    expect(capturePrints(() => runHtmlQuery({ file, selector: 'a', attr: 'href' })).out).toContain('https://example.com/docs')
    expect(capturePrints(() => runHtmlQuery({ file, selector: 'div', attr: 'class', json: true })).out).toContain('wide')
  })

  it('the plain element form still hides the credential', () => {
    const r = capturePrints(() => runHtmlQuery({ file, selector: 'div' }))
    expect(r.out).not.toContain(SECRET)
  })

  it('--json exits 1 when no element matches, and when no attribute matches', () => {
    const none = capturePrints(() => runHtmlQuery({ file, selector: 'table', json: true }))
    expect(none.code).toBe(1)
    expect(none.out).toContain('"totalCount":0')
    const noAttr = capturePrints(() => runHtmlQuery({ file, selector: 'a', attr: 'data-missing', json: true }))
    expect(noAttr.code).toBe(1)
    expect(noAttr.out).toContain('"totalCount":0')
  })
})
