/** The text form of read, symbol FILE, outline, skeleton and brief prints staleWarning's line when the file changed and the reparse could not land; the JSON form must say so with `stale: true`, as `read "file:N" --json` already does. */
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type * as Parser from '../src/parser.js'

// A changed file's rows stay stale past the read's own self-heal only when the reparse fails; this fails the parser only while `heal.fail` is set, so the fixture still indexes first.
const heal = vi.hoisted(() => ({ fail: false }))
vi.mock('../src/parser.js', async (importOriginal) => {
  const actual = await importOriginal<typeof Parser>()
  return {
    ...actual,
    indexFileSync: (...args: Parameters<typeof actual.indexFileSync>) => {
      if (heal.fail) throw new Error('simulated reparse failure')
      return actual.indexFileSync(...args)
    },
  }
})

import { indexFileSync } from '../src/parser.js'
import { normalizePath } from '../src/paths.js'
import { runRead } from '../src/read_commands.js'
import { runBriefCore } from '../src/read_brief.js'
import { runOutline, runSkeleton } from '../src/read_outline.js'
import { runSymbol } from '../src/read_symbol.js'

let root: string

beforeEach(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), 'tg-json-stale-')))
  heal.fail = false
})

afterEach(() => {
  heal.fail = false
  rmSync(root, { recursive: true, force: true })
})

// HAND-DERIVED: one three-line function, rewritten on disk after indexing.
function indexedModule(changed: boolean): string {
  const file = join(root, 'stale_mod9q.ts')
  writeFileSync(file, 'export function staleTarget9q(): number {\n  return 1\n}\n')
  indexFileSync(normalizePath(file))
  if (changed) {
    writeFileSync(file, 'export function staleTarget9q(): number {\n  return 2\n}\n')
    heal.fail = true
  }
  return file
}

const commands: Array<[string, (file: string) => { text: string; code: number }]> = [
  ['read file::symbol', (file) => runRead({ spec: `${file}::staleTarget9q`, json: true })],
  ['symbol --file', (file) => runSymbol({ name: 'staleTarget9q', file, json: true })],
  ['outline', (file) => runOutline({ file, json: true })],
  ['skeleton', (file) => runSkeleton({ file, json: true })],
  ['brief', (file) => runBriefCore({ spec: `${file}::staleTarget9q`, json: true })],
]

describe('--json answers carry the stale mark the text form prints', () => {
  it.each(commands)('%s: stale: true when the reparse did not land', (_name, run) => {
    const file = indexedModule(true)
    const r = run(file)
    expect(r.code).toBe(0)
    const payload = JSON.parse(r.text) as { stale?: boolean; items?: Array<{ stale?: boolean }> }
    const marked = payload.stale === true || (payload.items ?? []).some((i) => i.stale === true)
    expect(marked).toBe(true)
  })

  it.each(commands)('%s: no stale key when the rows match the file', (_name, run) => {
    const file = indexedModule(false)
    const r = run(file)
    expect(r.code).toBe(0)
    expect(r.text).not.toContain('"stale"')
  })
})
