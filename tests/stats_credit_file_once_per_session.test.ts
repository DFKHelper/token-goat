/** One file is credited as avoided once per session: the second `section` or `outline` of the same file in the same session books its event and no bytes (it was booking the whole file again each call, about 4.6 times too much on one measured day). A different file, a different session, and a call with no session known each still get a credit. Provenance: HAND-DERIVED. The sizes come from the generated document (fs.statSync of the file the test wrote) and from the text each call returned, never read off the code under test. */
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const recordStatMock = vi.fn()
vi.mock('../src/stats.js', async (importOriginal) => {
  const original = (await importOriginal()) as Record<string, unknown>
  return { ...original, recordStat: (...args: unknown[]) => recordStatMock(...args) }
})

import { runOutline } from '../src/read_outline.js'
import { runSection } from '../src/read_section.js'

const SESSION_VARS = ['CLAUDE_CODE_SESSION_ID', 'COPILOT_AGENT_SESSION_ID'] as const
const savedEnv: Record<string, string | undefined> = {}
const tmpFiles: string[] = []

function writeDoc(): string {
  const body = ['# Title', '', 'filler '.repeat(400), '', '## Alpha', '', 'alpha text', '', '## Beta', '', 'beta text', ''].join('\n')
  const file = path.join(os.tmpdir(), `tg-credit-once-${process.pid}-${Math.random().toString(36).slice(2)}.md`)
  fs.writeFileSync(file, body)
  tmpFiles.push(file)
  return file
}

/** The bytes_saved of every row the mock saw for `kind`, in call order. */
function booked(kind: string): number[] {
  return recordStatMock.mock.calls.filter((c) => c[0] === kind).map((c) => c[1] as number)
}

function newSession(): string {
  const id = `credit-once-${process.pid}-${Math.random().toString(36).slice(2)}`
  process.env['CLAUDE_CODE_SESSION_ID'] = id
  return id
}

beforeEach(() => {
  recordStatMock.mockReset()
  for (const v of SESSION_VARS) {
    savedEnv[v] = process.env[v]
    delete process.env[v]
  }
})

afterEach(() => {
  for (const v of SESSION_VARS) {
    if (savedEnv[v] === undefined) delete process.env[v]
    else process.env[v] = savedEnv[v]
  }
  for (const f of tmpFiles.splice(0)) fs.rmSync(f, { force: true })
})

describe('a file is credited once per session', () => {
  it('books the file once for two sections of it, and the second call books no bytes but its event', () => {
    newSession()
    const file = writeDoc()
    const size = fs.statSync(file).size
    const a = runSection({ spec: `${file}::Alpha` })
    runSection({ spec: `${file}::Beta` })
    const rows = booked('section_read')
    expect(rows).toHaveLength(2)
    expect(rows[0]).toBe(size - Buffer.byteLength(a.text, 'utf8'))
    expect(rows[1]).toBe(0)
  })

  it('credits the same file again in another session, and another file in the same session', () => {
    newSession()
    const first = writeDoc()
    runSection({ spec: `${first}::Alpha` })
    const second = writeDoc()
    runSection({ spec: `${second}::Alpha` })
    newSession()
    runSection({ spec: `${first}::Beta` })
    const rows = booked('section_read')
    expect(rows).toHaveLength(3)
    expect(rows.every((b) => b > 0)).toBe(true)
  })

  it('keeps one credit per call when no session is known', () => {
    const file = writeDoc()
    runSection({ spec: `${file}::Alpha` })
    runSection({ spec: `${file}::Beta` })
    const rows = booked('section_read')
    expect(rows).toHaveLength(2)
    expect(rows[1]).toBeGreaterThan(0)
  })

  it('shares the credit between two spellings of one file, one through a linked folder', () => {
    newSession()
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-credit-link-'))
    const real = path.join(dir, 'real')
    const link = path.join(dir, 'link')
    try {
      fs.mkdirSync(real)
      fs.symlinkSync(real, link, 'junction')
      fs.renameSync(writeDoc(), path.join(real, 'doc.md'))
      runSection({ spec: `${path.join(link, 'doc.md')}::Alpha` })
      runSection({ spec: `${path.join(real, 'doc.md')}::Beta` })
      const rows = booked('section_read')
      expect(rows).toHaveLength(2)
      expect(rows[0]).toBeGreaterThan(0)
      expect(rows[1]).toBe(0)
    } finally {
      fs.rmSync(link, { force: true, recursive: false })
      fs.rmSync(dir, { force: true, recursive: true })
    }
  })

  it('shares the credit between section and outline of one file', () => {
    newSession()
    const file = writeDoc()
    runSection({ spec: `${file}::Alpha` })
    runOutline({ file })
    const outlineRows = booked('outline')
    expect(outlineRows).toHaveLength(1)
    expect(outlineRows[0]).toBe(0)
  })
})
