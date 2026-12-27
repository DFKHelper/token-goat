import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { invalidateConfigCache } from '../src/config.js'
import { globalDbPath } from '../src/constants.js'
import type { HookEvent } from '../src/hook_registry.js'
import { preReadHandler } from './helpers/delivered_pre_read.js'
import { postReadHandler } from '../src/hooks_read_post.js'
import { truncatedReadDenyMessage } from '../src/hooks_read_slice.js'
import { normalizePath } from '../src/paths.js'
import { getDb } from '../src/db.js'
import { indexFileSync } from '../src/parser.js'
import { clearModuleCaches } from '../src/reset.js'
import { recordFileRead } from '../src/session.js'
import { makeHookEvent } from './helpers/hook-event.js'

// A Read the hook refuses hands the model nothing, so the ledger must stay as it was and the retry must not be told the model already holds the file. Every fixture is HAND-DERIVED: synthetic files sized from the documented gates (LARGE_FILE_BYTES 100000, the 500KB default large-file deny, first_read_symbol_bytes 50000), with Read payloads in the host's shape (file_path, offset, limit).

const tmpDirs: string[] = []
const indexedFiles: string[] = []

function indexScratch(filePath: string): void {
  indexFileSync(normalizePath(filePath), globalDbPath())
  indexedFiles.push(normalizePath(filePath))
}
let sid = ''

function scratch(name: string, content: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-refused-read-'))
  tmpDirs.push(dir)
  const filePath = path.join(dir, name)
  fs.writeFileSync(filePath, content, 'utf8')
  return filePath
}

function lines(count: number, make: (i: number) => string): string {
  return Array.from({ length: count }, (_, i) => make(i)).join('\n') + '\n'
}

function readEvent(filePath: string, window?: { offset: number; limit: number }): HookEvent {
  return makeHookEvent({ toolName: 'Read', toolInput: { file_path: filePath, ...(window ?? {}) }, sessionId: sid })
}

function textOf(out: ReturnType<typeof preReadHandler>): string {
  if (out.hookType === 'deny') return out.message
  if (out.hookType === 'context') return out.context
  return ''
}

/** A slice Read the way the host runs it: the pre hook, then the post hook once the read is delivered. */
function readSlice(filePath: string, offset: number, limit: number): string {
  const ev = readEvent(filePath, { offset, limit })
  const out = textOf(preReadHandler(ev))
  postReadHandler(ev)
  return out
}

beforeEach(() => {
  sid = `refused-read-${process.pid}-${Math.random().toString(36).slice(2)}`
  clearModuleCaches()
})

afterEach(() => {
  vi.unstubAllEnvs()
  invalidateConfigCache()
  clearModuleCaches()
  if (indexedFiles.length > 0) {
    const db = getDb(globalDbPath())
    for (const p of indexedFiles.splice(0)) {
      db.prepare('DELETE FROM symbols WHERE file_path = ?').run(p)
      db.prepare('DELETE FROM files WHERE path = ?').run(p)
    }
  }
  for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

describe('a whole Read the first-read gates refuse is not booked as delivered', () => {
  it('the large-file deny, retried after a slice-only history, never says the file was already read', () => {
    const p = scratch('huge.bin', lines(30000, (i) => `line ${i} ${'x'.repeat(24)}`))
    expect(fs.statSync(p).size).toBeGreaterThan(600 * 1024)
    readSlice(p, 1, 40)

    const first = preReadHandler(readEvent(p))
    expect(first.hookType).toBe('deny')
    const retry = preReadHandler(readEvent(p))
    expect(retry.hookType).toBe('deny')
    expect(textOf(retry)).toContain('is very large')
    expect(textOf(retry)).not.toContain('You already have the whole file')
    expect(textOf(retry)).not.toContain('already read this session')
  })

  it('first_read_symbol_policy=deny, retried after a slice-only history, never says the file was already read', () => {
    vi.stubEnv('TOKEN_GOAT_FIRST_READ_SYMBOL_POLICY', 'deny')
    invalidateConfigCache()
    const p = scratch('mod.ts', lines(1200, (i) => `export function alphaEntry${i}(value: number): number { return value + ${i} }`))
    expect(fs.statSync(p).size).toBeGreaterThan(50_000)
    expect(fs.statSync(p).size).toBeLessThan(100_000)
    indexScratch(p)
    readSlice(p, 1, 40)

    const first = preReadHandler(readEvent(p))
    expect(first.hookType).toBe('deny')
    expect(textOf(first)).toContain('Whole-file first read denied by first_read_symbol_policy')
    const retry = preReadHandler(readEvent(p))
    expect(textOf(retry)).not.toContain('You already have the whole file')
    expect(textOf(retry)).not.toContain('already read this session')
  })

  it('control: a whole Read that is allowed is still booked, so its re-read draws the already-read verdict', () => {
    const p = scratch('mid.bin', lines(1300, (i) => `line ${i} ${'x'.repeat(24)}`))
    expect(fs.statSync(p).size).toBeLessThan(50_000)
    readSlice(p, 1, 40)

    const whole = readEvent(p)
    expect(preReadHandler(whole).hookType).toBe('pass')
    const again = textOf(preReadHandler(readEvent(p)))
    expect(again).toContain('already read this session')  })
})

describe('every suggested command is runnable as printed', () => {
  it('a truncated-read deny for a file with no symbol extractor suggests its first lines, not skeleton or outline (both exit 1 there) or a ::SymbolName placeholder', () => {
    const p = scratch('plain.bin', 'no symbols here\n')
    const msg = truncatedReadDenyMessage(p)
    expect(msg).not.toContain('SymbolName')
    expect(msg).not.toContain('outline')
    expect(msg).not.toContain('skeleton')
    expect(msg).toMatch(/token-goat read "[^"]*plain\.bin::1-80"/)
  })

  it('the xml pre-read nudge suggests xml-outline alone, not an xml-query with a <selector> placeholder', () => {
    const p = scratch('Package.dtsx', '<root>\n' + lines(400, (i) => `  <node id="${i}">value ${i}</node>`) + '</root>\n')
    const out = textOf(preReadHandler(readEvent(p)))
    expect(out).toContain('token-goat xml-outline')
    expect(out).not.toContain('<selector>')
    expect(out).not.toContain('xml-query')
  })

  it('a heading-less markdown re-read note reads its first lines instead of printing ::SectionName or a section --list that exits 1', () => {
    const p = scratch('plain.md', lines(300, (i) => `plain prose line ${i} with enough words to fill the line`))
    recordFileRead(normalizePath(p))
    const note = textOf(preReadHandler(readEvent(p)))
    expect(note).toContain('already read this session')
    expect(note).not.toContain('SectionName')
    expect(note).not.toContain('section --list')
    expect(note).toContain('token-goat read "' + normalizePath(p) + '::1-80"')
  })

  it('an oversized symbol hint offers a line slice, not a grep with a <pattern> placeholder', () => {
    const body = lines(400, (i) => `  step${i}()`)
    const p = scratch('bigfn.js', `function bigFn() {\n${body}}\n// ${'x'.repeat(150 * 1024)}\n`)
    indexScratch(p)
    const out = textOf(preReadHandler(readEvent(p)))
    expect(out).not.toContain('<pattern>')
    expect(out).toMatch(/token-goat read "[^"]*bigfn\.js@1-100"/)
    expect(out).toContain('token-goat scope')
  })

  it('a ranged deny inside an oversized symbol offers a line slice of that window, not a <pattern> grep', () => {
    const body = lines(400, (i) => `  step${i}()`)
    const p = scratch('rangefn.js', `function bigFn() {\n${body}}\n`)
    indexScratch(p)
    readSlice(p, 10, 30)
    const again = textOf(preReadHandler(readEvent(p, { offset: 12, limit: 10 })))
    expect(again).toContain('already read this session')
    expect(again).not.toContain('<pattern>')
    expect(again).toMatch(/token-goat read "[^"]*rangefn\.js@12-/)
  })
})
