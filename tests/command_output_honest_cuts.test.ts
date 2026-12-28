// A list a command cut is reported as cut: refs -C --json caps the rows with their context, log counts past its limit, symbol --sig --json caps the rows it prints, and a cut section names the next window as a command that runs. Provenance: HAND-DERIVED. The fixtures are generated files whose line layout, call-site counts and commit counts follow from the loops that write them; the commands run against a real index and real git, and the only expectations are the envelope's own keys and the printed window.
import { execFileSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { invalidateConfigCache } from '../src/config.js'
import { globalDbPath } from '../src/constants.js'
import { closeAllDbs } from '../src/db.js'
import { indexFileSync } from '../src/parser.js'
import { runRead } from '../src/read_commands.js'
import { runLog } from '../src/read_git.js'
import { runRefs } from '../src/read_refs.js'
import { runSection } from '../src/read_section.js'
import { runSymbol } from '../src/read_symbol.js'
import { captureStdout } from './helpers/capture-stdout.js'

let root: string
let cwdSpy: ReturnType<typeof vi.spyOn>

function git(...args: string[]): void {
  execFileSync('git', ['-c', 'core.hooksPath=', ...args], { cwd: root, stdio: 'ignore' })
}

function put(rel: string, text: string): string {
  const full = path.join(root, rel)
  fs.mkdirSync(path.dirname(full), { recursive: true })
  fs.writeFileSync(full, text)
  indexFileSync(full, globalDbPath())
  return full
}

function setBudget(tokens: number): void {
  process.env['TOKEN_GOAT_OVERFLOW_MAX_TOKENS'] = String(tokens)
  invalidateConfigCache()
}

beforeEach(() => {
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-honest-cuts-')))
  fs.writeFileSync(path.join(root, 'package.json'), '{}')
  cwdSpy = vi.spyOn(process, 'cwd').mockReturnValue(root)
})

afterEach(() => {
  cwdSpy.mockRestore()
  delete process.env['TOKEN_GOAT_OVERFLOW_MAX_TOKENS']
  invalidateConfigCache()
  closeAllDbs()
  fs.rmSync(root, { recursive: true, force: true })
})

describe('refs -C --json caps the rows with their context', () => {
  it('drops trailing rows and says truncated when the windows push the page past the budget', () => {
    put('target.ts', 'export function target(): number {\n  return 1\n}\n')
    const calls = Array.from({ length: 12 }, (_, i) => `export function caller${i}(): number {\n  // padding line above the call site number ${i}\n  const v = target()\n  // padding line below the call site number ${i}\n  return v + ${i}\n}\n`)
    put('callers.ts', `import { target } from './target'\n${calls.join('\n')}`)
    setBudget(1500)
    const out = captureStdout(() => {
      expect(runRefs({ spec: `${path.join(root, 'target.ts')}::target`, json: true, context: 5, limit: 100, projectRoot: root })).toBe(0)
    })
    const bare = JSON.parse(captureStdout(() => { runRefs({ spec: `${path.join(root, 'target.ts')}::target`, json: true, limit: 100, projectRoot: root }) })) as { items: unknown[]; truncated: boolean }
    expect(bare.truncated, 'without the windows the page fits').toBe(false)
    const doc = JSON.parse(out) as { items: Array<{ contextLines?: unknown[] }>; truncated: boolean; totalCount: number }
    expect(doc.totalCount).toBe(12)
    expect(doc.items.length, 'the window text counts against the budget').toBeLessThan(doc.totalCount)
    expect(doc.truncated).toBe(true)
    expect(doc.items.every((r) => Array.isArray(r.contextLines))).toBe(true)
  })

  it('leaves a page that fits, with its windows, whole and not truncated', () => {
    put('target.ts', 'export function target(): number {\n  return 1\n}\n')
    put('one.ts', "import { target } from './target'\nexport function one(): number {\n  return target()\n}\n")
    const out = captureStdout(() => {
      expect(runRefs({ spec: `${path.join(root, 'target.ts')}::target`, json: true, context: 1, projectRoot: root })).toBe(0)
    })
    const doc = JSON.parse(out) as { items: Array<{ contextLines?: unknown[] }>; truncated: boolean }
    expect(doc.truncated).toBe(false)
    expect(doc.items.length).toBeGreaterThan(0)
  })
})

describe('log counts past its limit', () => {
  function repoWithCommits(n: number): string {
    git('init')
    git('config', 'user.email', 'fixture@example.invalid')
    git('config', 'user.name', 'Fixture')
    git('config', 'gc.auto', '0')
    const file = path.join(root, 'a.ts')
    for (let i = 0; i < n; i++) {
      fs.writeFileSync(file, `export function history(): number {\n  return ${i}\n}\n`)
      git('add', '-A')
      git('commit', '-m', `commit ${i}`)
    }
    indexFileSync(file, globalDbPath())
    return file
  }

  it('sets truncated and names --max-count when the history is longer than the limit', () => {
    const file = repoWithCommits(5)
    const out = captureStdout(() => {
      expect(runLog({ spec: `${file}::history`, projectRoot: root, json: true, maxCount: 3 })).toBe(0)
    })
    const doc = JSON.parse(out) as { commits: unknown[]; truncated: boolean; totalCount: number }
    expect(doc.commits).toHaveLength(3)
    expect(doc.truncated).toBe(true)
    const text = captureStdout(() => {
      expect(runLog({ spec: `${file}::history`, projectRoot: root, maxCount: 3 })).toBe(0)
    })
    expect(text).toContain('--max-count')
    expect(text).not.toContain('commit 0')
  })

  it('says nothing when the history is exactly as long as the limit', () => {
    const file = repoWithCommits(3)
    const doc = JSON.parse(
      captureStdout(() => {
        expect(runLog({ spec: `${file}::history`, projectRoot: root, json: true, maxCount: 3 })).toBe(0)
      }),
    ) as { commits: unknown[]; truncated: boolean }
    expect(doc.commits).toHaveLength(3)
    expect(doc.truncated).toBe(false)
    const text = captureStdout(() => {
      expect(runLog({ spec: `${file}::history`, projectRoot: root, maxCount: 3 })).toBe(0)
    })
    expect(text).not.toContain('--max-count')
    expect(text).toContain('commit 0')
  })
})

describe('symbol --sig --json caps the rows it prints', () => {
  it('keeps every signature row when the bodies it never prints are what would not fit', () => {
    const fns = Array.from({ length: 30 }, (_, i) => `export function sigRow${i}(a: number): number {\n${Array.from({ length: 25 }, (_, k) => `  const filler${k} = a + ${k} // body text the signature form never prints`).join('\n')}\n  return a\n}\n`)
    const file = put('many.ts', fns.join('\n'))
    setBudget(3500)
    const sig = JSON.parse(runSymbol({ grep: '^sigRow', file, sig: true, json: true, limit: 100, projectRoot: root }).text) as { items: Array<{ body?: string }>; truncated: boolean; totalCount: number }
    expect(sig.totalCount).toBe(30)
    expect(sig.items).toHaveLength(30)
    expect(sig.truncated).toBe(false)
    const full = JSON.parse(runSymbol({ grep: '^sigRow', file, json: true, limit: 100, projectRoot: root }).text) as { items: unknown[]; truncated: boolean }
    expect(full.truncated, 'the same page with bodies still has to be cut').toBe(true)
  })
})

describe('a cut section names the next window as a command that runs', () => {
  it('prints a read command for the lines after the cut and running it returns them', () => {
    const body = Array.from({ length: 400 }, (_, i) => `line number ${i + 1} of the long section body`)
    const doc = path.join(root, 'doc.md')
    fs.writeFileSync(doc, `# Long Section\n${body.join('\n')}\n`)
    setBudget(200)
    const res = runSection({ spec: `${doc}::Long Section`, projectRoot: root })
    expect(res.code).toBe(0)
    expect(res.text).not.toContain('Section#2')
    const m = /token-goat read "([^"]+)"/.exec(res.text)
    expect(m, res.text.slice(-400)).not.toBeNull()
    const printed = [...res.text.matchAll(/line number (\d+) of the long section body/g)].map((x) => Number(x[1]))
    const last = printed[printed.length - 1]!
    expect(last).toBeGreaterThan(1)
    const spec = m![1]!
    const range = /@(\d+)-(\d+)$/.exec(spec)
    expect(range).not.toBeNull()
    // Body line N of the section sits on file line N + 1 (the heading is line 1).
    expect(Number(range![1])).toBe(last + 2)
    setBudget(100000)
    const next = runRead({ spec })
    expect(next.code).toBe(0)
    expect(next.text).toContain(`line number ${last + 1} of the long section body`)
    expect(next.text).not.toContain(`line number ${last} of the long section body`)
  })
})
