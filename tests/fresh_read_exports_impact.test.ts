/** `exports` and `impact` answered from index rows for a file edited (or deleted) after its last index, with no sign of it. They now self-heal the named file before the query (exports) and warn through warnIfFilesStale on the files the answer names (impact), the check `locate` and `refs` use. An unchanged file gets neither a notice nor a reindex. */
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { runImpact } from '../src/graph_commands.js'
import { indexFileSync } from '../src/parser.js'
import { normalizePath } from '../src/paths.js'
import { runExports } from '../src/read_inspect.js'
import { runParallelSearch } from '../src/search/search_cli.js'
import { captureStdout } from './helpers/capture-stdout.js'

let root: string
let origCwd: string
let warnSpy: ReturnType<typeof vi.spyOn>

beforeEach(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), 'tg-fresh-read-')))
  origCwd = process.cwd()
  process.chdir(root)
  warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
})

afterEach(() => {
  vi.restoreAllMocks()
  process.chdir(origCwd)
  rmSync(root, { recursive: true, force: true })
})

function warnings(): string {
  return warnSpy.mock.calls.map((c: unknown[]) => String(c[0])).join('\n')
}

function indexed(name: string, text: string): string {
  const file = join(root, name)
  writeFileSync(file, text)
  indexFileSync(normalizePath(file))
  return file
}

function run(fn: () => number): { out: string; code: number } {
  let code = -1
  const out = captureStdout(() => {
    code = fn()
  })
  return { out, code }
}

describe('exports on a file edited after its last index', () => {
  it('answers with the current line span, not the indexed one', () => {
    const file = indexed('exp_edit_fresh.ts', 'export function expEditA(): number {\n  return 1\n}\n')
    writeFileSync(file, '// added\n// added\nexport function expEditA(): number {\n  return 1\n}\n')
    const r = run(() => runExports({ file: 'exp_edit_fresh.ts', projectRoot: root }))
    expect(r.code).toBe(0)
    expect(r.out).toContain('(3-5)')
    expect(r.out).not.toContain('(1-3)')
  })

  it('adds no notice for an unchanged file', () => {
    indexed('exp_same_fresh.ts', 'export function expSameA(): number {\n  return 1\n}\n')
    const r = run(() => runExports({ file: 'exp_same_fresh.ts', projectRoot: root }))
    expect(r.out).toContain('(1-3)')
    expect(warnings()).toBe('')
  })

  it('names a deleted file on stderr', () => {
    const file = indexed('exp_gone_fresh.ts', 'export function expGoneA(): number {\n  return 1\n}\n')
    rmSync(file)
    run(() => runExports({ file: 'exp_gone_fresh.ts', projectRoot: root }))
    expect(warnings()).toMatch(/1 file behind these results is no longer on disk/)
  })
})

describe('impact on a caller edited or deleted after its last index', () => {
  const target = 'export function impTargetA(): number {\n  return 1\n}\n'
  const caller = "import { impTargetA } from './imp_target_fresh.js'\nexport function impCallerA(): number {\n  return impTargetA()\n}\n"

  it('warns that the caller changed, and the repeat answers from the current file', () => {
    indexed('imp_target_fresh.ts', target)
    const callerFile = indexed('imp_caller_fresh.ts', caller)
    writeFileSync(callerFile, 'export function impCallerA(): number {\n  return 2\n}\n')
    const first = run(() => runImpact({ symbol: 'impTargetA' }))
    expect(first.out).toContain('impCallerA')
    expect(warnings()).toMatch(/1 file behind these results changed on disk/)
    warnSpy.mockClear()
    const second = run(() => runImpact({ symbol: 'impTargetA' }))
    expect(second.out).not.toContain('impCallerA')
    expect(warnings()).toBe('')
  })

  it('names a deleted caller on stderr', () => {
    indexed('imp_target_fresh.ts', target)
    rmSync(indexed('imp_caller_gone.ts', caller))
    run(() => runImpact({ symbol: 'impTargetA' }))
    expect(warnings()).toMatch(/1 file behind these results is no longer on disk/)
  })

  it('adds no notice for an unchanged caller', () => {
    indexed('imp_target_fresh.ts', target)
    indexed('imp_caller_same.ts', caller)
    const r = run(() => runImpact({ symbol: 'impTargetA' }))
    expect(r.out).toContain('impCallerA')
    expect(warnings()).toBe('')
  })
})

describe('search on a file edited or deleted after its last index', () => {
  const search = async (query: string): Promise<string> => (await runParallelSearch({ query, projectRoot: root, channels: ['symbol'] })).text

  it('warns that the hit changed, and the repeat shows the current lines', async () => {
    const file = indexed('srch_edit_fresh.ts', 'export function srchEditA(): number {\n  return 1\n}\n')
    writeFileSync(file, '// added\n// added\nexport function srchEditA(): number {\n  return 1\n}\n')
    const first = await search('srchEditA')
    expect(first).toContain('srch_edit_fresh.ts')
    expect(warnings()).toMatch(/1 file behind these results changed on disk/)
    warnSpy.mockClear()
    const second = await search('srchEditA')
    expect(second).toMatch(/3-5/)
    expect(warnings()).toBe('')
  })

  it('names a deleted hit on stderr', async () => {
    rmSync(indexed('srch_gone_fresh.ts', 'export function srchGoneA(): number {\n  return 1\n}\n'))
    await search('srchGoneA')
    expect(warnings()).toMatch(/1 file behind these results is no longer on disk/)
  })

  it('adds no notice for an unchanged hit', async () => {
    indexed('srch_same_fresh.ts', 'export function srchSameA(): number {\n  return 1\n}\n')
    const text = await search('srchSameA')
    expect(text).toContain('srch_same_fresh.ts')
    expect(warnings()).toBe('')
  })
})
