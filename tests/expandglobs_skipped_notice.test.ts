// Provenance: HAND-DERIVED. The tree is built below; each expectation follows from the rule in the case text (a pattern whose every hit lies in a folder the indexer skips says so and names the folder, a pattern with no hit at all still says that nothing matched), not from the code under test.
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

import { cmdBudget, cmdPack, cmdTokens, expandGlobs } from '../src/cli_diagnostics.js'
import { runGrep } from '../src/read_commands.js'

let root = ''
let prevCwd = ''

function write(rel: string, text = 'export const x = 1\n'): void {
  const full = path.join(root, rel)
  fs.mkdirSync(path.dirname(full), { recursive: true })
  fs.writeFileSync(full, text)
}

function capture(run: () => unknown): { stdout: string; stderr: string; error: string } {
  let stdout = ''
  let stderr = ''
  let error = ''
  const o = vi.spyOn(process.stdout, 'write').mockImplementation(((s: string | Uint8Array) => {
    stdout += String(s)
    return true
  }) as typeof process.stdout.write)
  const e = vi.spyOn(process.stderr, 'write').mockImplementation(((s: string | Uint8Array) => {
    stderr += String(s)
    return true
  }) as typeof process.stderr.write)
  try {
    run()
  } catch (caught) {
    error = caught instanceof Error ? caught.message : String(caught)
  } finally {
    o.mockRestore()
    e.mockRestore()
  }
  return { stdout, stderr, error }
}

beforeAll(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-glob-notice-'))
  write('node_modules/dep/index.ts')
  write('node_modules/dep/util.ts')
  write('src/real.ts')
  prevCwd = process.cwd()
  process.chdir(root)
})

afterEach(() => {
  vi.restoreAllMocks()
})

afterAll(() => {
  process.chdir(prevCwd)
  fs.rmSync(root, { recursive: true, force: true })
})

const SAYS_SKIPPED = /left out as installed packages or build output/
const NAMES_FOLDER = /node_modules/
const SAYS_INCLUDE = /naming the folder in the pattern includes it/

describe('a pattern whose only hits lie in a skipped folder', () => {
  it('pack says why nothing came back', () => {
    const r = capture(() => cmdPack(['**/index.ts'], {}))
    expect(r.error).toMatch(SAYS_SKIPPED)
    expect(r.error).toMatch(NAMES_FOLDER)
    expect(r.error).toMatch(SAYS_INCLUDE)
    expect(r.error).not.toMatch(/^no files matched/)
  })

  it('tokens says why nothing came back', () => {
    const r = capture(() => cmdTokens(['**/index.ts'], {}))
    expect(r.stdout).toMatch(SAYS_SKIPPED)
    expect(r.stdout).toMatch(NAMES_FOLDER)
    expect(r.stdout).toMatch(SAYS_INCLUDE)
    expect(r.stdout).not.toContain('No files matched.')
  })

  it('budget says why nothing came back', () => {
    const r = capture(() => cmdBudget(['**/index.ts'], {}))
    expect(r.stdout).toMatch(SAYS_SKIPPED)
    expect(r.stdout).toMatch(NAMES_FOLDER)
    expect(r.stdout).not.toContain('No files matched.')
  })

  it('grep with that path glob does not claim the path is missing', () => {
    const r = capture(() => runGrep({ pattern: 'export', path: '**/index.ts' }))
    expect(r.stderr).toMatch(SAYS_SKIPPED)
    expect(r.stderr).not.toContain('Path not found')
  })

  it('naming the folder in the pattern includes it', () => {
    const r = capture(() => cmdTokens(['node_modules/**/index.ts'], {}))
    expect(r.stdout).toContain('index.ts')
    expect(r.stdout).not.toMatch(SAYS_SKIPPED)
  })

  it('expandGlobs keeps its string[] result and reports the dropped hits through the optional list', () => {
    const dropped: string[] = []
    const hits = expandGlobs(root, ['**/index.ts'], undefined, dropped)
    expect(hits).toEqual([])
    expect(dropped.map((d) => d.split(/[\\/]/).join('/'))).toEqual(['node_modules/dep/index.ts'])
  })
})

describe('a pattern with no hit at all', () => {
  it('pack still says that no files matched', () => {
    const r = capture(() => cmdPack(['**/nothing-here.ts'], {}))
    expect(r.error).toBe('no files matched: **/nothing-here.ts')
  })

  it('tokens and budget still say that no files matched', () => {
    expect(capture(() => cmdTokens(['**/nothing-here.ts'], {})).stdout).toContain('No files matched.')
    expect(capture(() => cmdBudget(['**/nothing-here.ts'], {})).stdout).toContain('No files matched.')
  })

  it('grep still says the path was not found', () => {
    const r = capture(() => runGrep({ pattern: 'export', path: '**/nothing-here.ts' }))
    expect(r.stderr).toContain('Path not found')
    expect(r.stderr).not.toMatch(SAYS_SKIPPED)
  })
})
