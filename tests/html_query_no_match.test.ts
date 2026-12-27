import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { runHtmlQuery } from '../src/read_structured_data.js'

// HAND-DERIVED: a page with one paragraph and no table or data-x attribute, so each selector below matches nothing.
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

describe('html-query no-match message', () => {
  let dir: string
  let file: string

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-html-no-match-'))
    file = path.join(dir, 'page.html')
    fs.writeFileSync(file, '<html><body><p>hello</p></body></html>\n', 'utf-8')
  })

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true })
  })

  it('prints on stderr and exits 1 when the selector matches no element, as the JSON, YAML and XML commands do', () => {
    const r = capturePrints(() => runHtmlQuery({ file, selector: 'table' }))
    expect(r.code).toBe(1)
    expect(r.out).toBe('')
    expect(r.err).toContain('No elements matched selector')
  })

  it('prints on stderr and exits 1 when the attribute selector matches no attribute', () => {
    const r = capturePrints(() => runHtmlQuery({ file, selector: 'p', attr: 'data-x' }))
    expect(r.code).toBe(1)
    expect(r.out).toBe('')
    expect(r.err).toContain('No attributes matched selector')
  })
})
