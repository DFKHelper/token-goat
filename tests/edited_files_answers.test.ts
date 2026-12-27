/** A file edited behind the index's back is refreshed before the commands that answer from its rows print line numbers, ranges and names: callers, brief, scope, types, symbol with a filter, find and note list. */
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { globalDbPath } from '../src/constants.js'
import { closeAllDbs } from '../src/db.js'
import { runCallers } from '../src/graph_commands.js'
import { runScope, runTypes } from '../src/graph_inspection.js'
import { computeFileFingerprint, upsertNote, WHOLE_FILE_NOTE_SYMBOL } from '../src/notes.js'
import { indexFileSync } from '../src/parser.js'
import { runBriefCore } from '../src/read_brief.js'
import { runFind, runNoteList } from '../src/read_inspect.js'
import { runSymbol } from '../src/read_symbol.js'
import { clearModuleCaches } from '../src/reset.js'

let root: string
let cwdSpy: ReturnType<typeof vi.spyOn>

function run(fn: () => number): { code: number; stdout: string; stderr: string } {
  let stdout = ''
  let stderr = ''
  const outW = process.stdout.write.bind(process.stdout)
  const errW = process.stderr.write.bind(process.stderr)
  process.stdout.write = ((c: string | Uint8Array) => ((stdout += String(c)), true)) as typeof process.stdout.write
  process.stderr.write = ((c: string | Uint8Array) => ((stderr += String(c)), true)) as typeof process.stderr.write
  try {
    return { code: fn(), stdout, stderr }
  } finally {
    process.stdout.write = outW
    process.stderr.write = errW
  }
}

function put(rel: string, text: string, index = true): string {
  const full = path.join(root, rel)
  fs.writeFileSync(full, text)
  if (index) indexFileSync(full, globalDbPath())
  return full
}

// Two comment lines pushed in front of a file move everything below it down by two; the index is not told.
const SHIFT = '// one\n// two\n'

// FIXTURE HAND-DERIVED: `user` calls `target` on line 3 of c.ts; after SHIFT is written in front of c.ts the call is on line 5, the function spans 4-6.
const TARGET = 'export function target(): number {\n  return 1\n}\n'
const CALLER = "import { target } from './t'\nexport function user(): number {\n  return target()\n}\n"

beforeEach(() => {
  clearModuleCaches()
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-edited-answers-')))
  fs.writeFileSync(path.join(root, 'package.json'), '{}')
  cwdSpy = vi.spyOn(process, 'cwd').mockReturnValue(root)
})

afterEach(() => {
  cwdSpy.mockRestore()
  closeAllDbs()
  fs.rmSync(root, { recursive: true, force: true })
  clearModuleCaches()
})

describe('callers and brief after an edit', () => {
  it('callers prints the caller where the file now has it', () => {
    put('t.ts', TARGET)
    const c = put('c.ts', CALLER)
    fs.writeFileSync(c, SHIFT + CALLER)
    const r = run(() => runCallers({ symbol: 't.ts::target' }))
    expect(r.stdout).toContain('c.ts:5')
    expect(r.stdout).not.toContain('c.ts:3')
  })

  it('brief prints its caller block where the file now has it', () => {
    put('t.ts', TARGET)
    const c = put('c.ts', CALLER)
    fs.writeFileSync(c, SHIFT + CALLER)
    const { text } = runBriefCore({ spec: 't.ts::target', projectRoot: root })
    expect(text).toContain('c.ts:5')
    expect(text).not.toContain('c.ts:3')
  })
})

describe('scope and types after an edit', () => {
  it('scope resolves a line against the file as it is now', () => {
    const c = put('c.ts', CALLER)
    fs.writeFileSync(c, SHIFT + CALLER)
    const r = run(() => runScope({ spec: 'c.ts:5', projectRoot: root }))
    expect(r.code).toBe(0)
    expect(r.stdout).toContain('user')
    expect(r.stdout).toContain('4-6')
  })

  it('types reports the declaration where the file now has it', () => {
    const s = put('s.ts', 'export interface Shape {\n  a: number\n}\n')
    fs.writeFileSync(s, SHIFT + 'export interface Shape {\n  a: number\n}\n')
    const r = run(() => runTypes({ file: 's.ts', json: true }))
    expect(JSON.parse(r.stdout).items[0].lineStart).toBe(3)
  })
})

describe('symbol with a filter after an edit', () => {
  it('refreshes the file it shows, however many filtered-away files come first', () => {
    for (let i = 0; i < 30; i++) put(`f${String(i).padStart(2, '0')}.ts`, `export function noise_${i}(): number {\n  return ${i}\n}\n`)
    const z = put('zz.ts', 'export function wanted_fn(): number {\n  return 1\n}\n')
    fs.writeFileSync(z, SHIFT + 'export function wanted_fn(): number {\n  return 1\n}\n')
    const { text } = runSymbol({ grep: 'wanted', projectRoot: root })
    expect(text).toContain('zz.ts:3')
  })
})

describe('find and notes after an edit', () => {
  it('find no longer lists a file whose symbol was renamed', () => {
    const x = put('x.ts', 'export function alphaname(): number {\n  return 1\n}\n')
    fs.writeFileSync(x, 'export function qqqq(): number {\n  return 1\n}\n')
    const r = run(() => runFind({ pattern: 'alphaname' }))
    expect(r.stdout).not.toContain('x.ts')
    expect(r.code).toBe(1)
  })

  it('note list marks a note stale when the file changed behind the index', () => {
    const n = put('n.ts', 'export function noted(): number {\n  return 1\n}\n')
    upsertNote(n, WHOLE_FILE_NOTE_SYMBOL, 'remember this', computeFileFingerprint(n))
    fs.writeFileSync(n, 'export function noted(): number {\n  return 2\n}\nexport function added(): number {\n  return 3\n}\n')
    expect(runNoteList({}).text).toContain('[STALE]')
  })
})
