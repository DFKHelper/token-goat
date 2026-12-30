/** `diff` asks the repository the file lives in, so a changed file of a nested clone shows its change. */
// Provenance: HAND-DERIVED. Real temporary git repos, one inside the other; git runs in the folder it is given.
import { execFileSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { indexFileSync } from '../src/parser.js'
import { normalizePath } from '../src/paths.js'
import { runDiff } from '../src/read_git.js'

let outer: string
let inner: string
let cwdSpy: ReturnType<typeof vi.spyOn>

const GIT_SPAWN_TIMEOUT_MS = 30000
const git = (cwd: string, args: string[]): void => {
  execFileSync('git', ['-c', 'core.hooksPath=', ...args], { cwd, stdio: 'ignore', timeout: GIT_SPAWN_TIMEOUT_MS })
}
const body = (ret: string): string => `export function target(): string {\n  return '${ret}'\n}\n`

function capture(fn: () => number): { code: number; out: string } {
  let out = ''
  const o = process.stdout.write.bind(process.stdout)
  process.stdout.write = ((c: unknown) => { out += String(c); return true }) as typeof process.stdout.write
  try {
    return { code: fn(), out }
  } finally {
    process.stdout.write = o
  }
}

function initRepo(dir: string): void {
  git(dir, ['init'])
  git(dir, ['config', 'user.email', 'test@example.com'])
  git(dir, ['config', 'user.name', 'Test'])
  git(dir, ['config', 'core.autocrlf', 'false'])
}

beforeEach(() => {
  outer = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-nest-')))
  inner = path.join(outer, 'inner')
  fs.mkdirSync(inner)
  initRepo(outer)
  initRepo(inner)
  fs.writeFileSync(path.join(inner, 'nested.ts'), body('old'))
  git(inner, ['add', '.'])
  git(inner, ['commit', '-m', 'initial'])
  cwdSpy = vi.spyOn(process, 'cwd').mockReturnValue(outer)
})

afterEach(() => {
  cwdSpy.mockRestore()
  fs.rmSync(outer, { recursive: true, force: true })
})

describe('diff in a nested clone', () => {
  it('shows the change of a changed file of the clone', () => {
    fs.writeFileSync(path.join(inner, 'nested.ts'), body('CHANGED'))
    indexFileSync(normalizePath(path.join(inner, 'nested.ts')))
    const r = capture(() => runDiff({ spec: 'nested.ts::target', projectRoot: outer }))
    expect(r.out).toContain('CHANGED')
    expect(r.out).not.toContain('No changes')
  })

  it('still says "No changes" for an unchanged file of the clone', () => {
    indexFileSync(normalizePath(path.join(inner, 'nested.ts')))
    const r = capture(() => runDiff({ spec: 'nested.ts::target', projectRoot: outer }))
    expect(r.out).toContain('No changes')
  })
})
