/** A name used in more than 50 files skips the type check; the answer must say its rows are name matches only. Provenance: HAND-DERIVED, 51 candidate files is one over the limit of 50 that ts_refs.ts holds. */
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { runCallChain, runImpact } from '../src/graph_commands.js'
import { runDead } from '../src/graph_inspection.js'
import { indexFileSync } from '../src/parser.js'
import { normalizePath } from '../src/paths.js'
import { nameOnlyNotice, setAsideJson } from '../src/graph_traversal.js'
import { resolveTypedRefs, type TypedSetAside } from '../src/ts_refs.js'

function candidates(files: number): Array<{ filePath: string; name: string; line: number; col: number; context: string }> {
  return Array.from({ length: files }, (_, i) => ({ filePath: `/nowhere426/f${i}.ts`, name: 'wbMany426', line: 1, col: 0, context: 'x' }))
}

describe('name-only match note', () => {
  it('records how many files a name was matched in when the type check is skipped', () => {
    const acc: TypedSetAside = { rows: 0 }
    const out = resolveTypedRefs({ defFile: '/nowhere426/def.ts', defLineStart: 1, defLineEnd: 1, symbolName: 'wbMany426', candidates: candidates(51) }, acc)
    expect(out).toBeNull()
    expect(acc.nameOnly).toBe(51)
    expect(acc.rows).toBe(0)
  })

  it('prints one line naming the narrower command, and carries a JSON field', () => {
    const acc: TypedSetAside = { rows: 0, nameOnly: 51 }
    expect(nameOnlyNotice(acc, 'wbMany426')).toMatch(/name matches only.*51 files.*--exclude-tests/)
    expect(setAsideJson(acc)).toEqual({ nameOnly: { files: 51 } })
    expect(nameOnlyNotice({ rows: 0 }, 'wbMany426')).toBe('')
    expect(setAsideJson({ rows: 0 })).toEqual({})
  })
})

// HAND-DERIVED: the source files are written here; which rows a command sets aside follows from where each call sits (a file that defines its own wbDup491 is set aside by the name rule), computed without the code.
describe('callchain, impact and dead carry the set-aside and name-only fields in --json', () => {
  let root: string
  let cwdSpy: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'tg-callers-note-'))
    cwdSpy = vi.spyOn(process, 'cwd').mockReturnValue(root)
  })

  afterEach(() => {
    cwdSpy.mockRestore()
    rmSync(root, { recursive: true, force: true })
  })

  function write(files: Record<string, string>): void {
    for (const [name, text] of Object.entries(files)) {
      const p = normalizePath(join(root, name))
      writeFileSync(p, text)
      indexFileSync(p)
    }
  }

  function run(fn: () => number): { code: number; stdout: string; stderr: string } {
    let stdout = ''
    let stderr = ''
    const outSpy = vi.spyOn(process.stdout, 'write').mockImplementation((c: unknown) => { stdout += String(c); return true })
    const errSpy = vi.spyOn(process.stderr, 'write').mockImplementation((c: unknown) => { stderr += String(c); return true })
    try {
      return { code: fn(), stdout, stderr }
    } finally {
      outSpy.mockRestore()
      errSpy.mockRestore()
    }
  }

  const dupFiles = {
    'one.js': 'function wbDup491() { return 1 }\n',
    'two.js': 'function wbDup491() { return 2 }\nfunction localUse491() { wbDup491() }\n',
    'three.js': 'function remoteUse491() { wbDup491() }\n',
  }

  it('callchain --json names the rows set aside', () => {
    write(dupFiles)
    const { stdout } = run(() => runCallChain({ symbol: `${normalizePath(join(root, 'one.js'))}::wbDup491`, json: true }))
    const parsed = JSON.parse(stdout) as { chains: string[][]; setAside?: unknown }
    expect(parsed.chains).toEqual([['wbDup491', 'remoteUse491']])
    expect(parsed.setAside).toEqual({ rows: 1, typed: 0, sameFile: 1, language: 0 })
  })

  it('impact --json names the rows set aside, and keeps its array shape when nothing was', () => {
    write(dupFiles)
    const withRows = run(() => runImpact({ symbol: `${normalizePath(join(root, 'one.js'))}::wbDup491`, json: true }))
    const parsed = JSON.parse(withRows.stdout) as { items: Array<{ symbol: string }>; setAside?: unknown }
    expect(parsed.items.map((i) => i.symbol)).toEqual(['remoteUse491'])
    expect(parsed.setAside).toEqual({ rows: 1, typed: 0, sameFile: 1, language: 0 })
    write({ 'solo.js': 'function wbSolo491() { return 1 }\nfunction soloUse491() { wbSolo491() }\n' })
    const clean = run(() => runImpact({ symbol: `${normalizePath(join(root, 'solo.js'))}::wbSolo491`, json: true }))
    expect(JSON.parse(clean.stdout)).toEqual([{ symbol: 'soloUse491', hops: 1 }])
  })

  it('callchain --json carries nameOnly for a name used in more files than the type check covers', () => {
    const files: Record<string, string> = { 'def.ts': 'export function wbMany491(): number { return 1 }\n' }
    for (let i = 0; i < 51; i++) files[`f${i}.ts`] = `export function g${i}(): number { return wbMany491() }\n`
    write(files)
    const { stdout, stderr } = run(() => runCallChain({ symbol: `${normalizePath(join(root, 'def.ts'))}::wbMany491`, json: true, depth: 1 }))
    const parsed = JSON.parse(stdout) as { nameOnly?: { files: number } }
    expect(parsed.nameOnly).toEqual({ files: 51 })
    expect(stderr).toMatch(/name matches only.*51 files/)
  })

  it('dead prints the name-only line once and carries nameOnly when a reported symbol could not be type checked', () => {
    write({
      'gone.ts': 'export function wbGone491(): number { return 1 }\n',
      'other.ts': 'export function wbGone491(): number { return 2 }\nexport function useOther491(): number { return wbGone491() }\n',
    })
    rmSync(join(root, 'gone.ts'))
    const text = run(() => runDead({}))
    expect(text.stderr.match(/name matches only/g)?.length ?? 0).toBe(1)
    const json = run(() => runDead({ json: true }))
    const parsed = JSON.parse(json.stdout) as { items: Array<{ name: string }>; nameOnly?: { files: number } }
    expect(parsed.items.map((i) => i.name)).toContain('wbGone491')
    expect(parsed.nameOnly).toEqual({ files: 1 })
  })
})
