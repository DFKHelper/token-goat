/** `log "file::symbol"` reads the symbol's lines at the revision with `git show`; a git that failed there says so, and only a file the revision does not hold is "does not exist at". */
// Provenance: FORMAT-DERIVED. A real temporary git repo; the failed show is a GitResult built as src/util.ts::runGit returns a killed git (exitCode -1, unfinished, timedOut) and a refused one (git-scm.com/docs/git-show: "fatal: path ... does not exist in ...").
import { execFileSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { indexFileSync } from '../src/parser.js'
import { normalizePath } from '../src/paths.js'
import { runLog } from '../src/read_git.js'
import type { GitResult } from '../src/types.js'
import type { runGit as RealRunGit } from '../src/util.js'

const seam = vi.hoisted(() => ({ show: null as unknown }))
vi.mock('../src/util.js', async (importOriginal) => {
  const real = await importOriginal<{ runGit: typeof RealRunGit }>()
  return {
    ...real,
    runGit: (...a: Parameters<typeof RealRunGit>): ReturnType<typeof RealRunGit> => (a[0][0] === 'show' && seam.show !== null ? (seam.show as GitResult) : real.runGit(...a)),
  }
})

const KILLED: GitResult = { stdout: '', stderr: 'spawnSync git ETIMEDOUT', exitCode: -1, unfinished: true, timedOut: true }
const MISSING_PATH: GitResult = { stdout: '', stderr: "fatal: path 'a.ts' does not exist in 'HEAD'\n", exitCode: 128, unfinished: false }
const BAD_REVISION: GitResult = { stdout: '', stderr: "fatal: invalid object name 'HEAD'.\n", exitCode: 128, unfinished: false }

let root: string
let cwdSpy: ReturnType<typeof vi.spyOn>

const git = (args: string[]): void => {
  execFileSync('git', ['-c', 'core.hooksPath=', ...args], { cwd: root, stdio: 'ignore', timeout: 30000 })
}

function run(): { code: number; err: string } {
  let err = ''
  const e = process.stderr.write.bind(process.stderr)
  const o = process.stdout.write.bind(process.stdout)
  process.stderr.write = ((c: unknown) => { err += String(c); return true }) as typeof process.stderr.write
  process.stdout.write = (() => true) as typeof process.stdout.write
  try {
    return { code: runLog({ spec: `${path.join(root, 'a.ts')}::fn`, ref: 'HEAD', projectRoot: root }), err }
  } finally {
    process.stderr.write = e
    process.stdout.write = o
  }
}

beforeEach(() => {
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-show-fail-')))
  git(['init'])
  git(['config', 'user.email', 'test@example.com'])
  git(['config', 'user.name', 'Test'])
  fs.writeFileSync(path.join(root, 'a.ts'), "export function fn(): string {\n  return 'x'\n}\n")
  git(['add', '.'])
  git(['commit', '-m', 'initial'])
  indexFileSync(normalizePath(path.join(root, 'a.ts')))
  cwdSpy = vi.spyOn(process, 'cwd').mockReturnValue(root)
})

afterEach(() => {
  cwdSpy.mockRestore()
  seam.show = null
  fs.rmSync(root, { recursive: true, force: true })
})

describe('symbolLinesAtRevision through log, when git show does not give the file', () => {
  it('says git failed, not that the file does not exist, when git was killed', () => {
    seam.show = KILLED
    const r = run()
    expect(r.code).toBe(1)
    expect(r.err).toContain('git log failed')
    expect(r.err).not.toContain('does not exist at')
  })

  it('says git failed with its own message for a revision it cannot read', () => {
    seam.show = BAD_REVISION
    const r = run()
    expect(r.code).toBe(1)
    expect(r.err).toContain('invalid object name')
    expect(r.err).not.toContain('does not exist at')
  })

  it('still says the file does not exist at the revision when git says the path is not there', () => {
    seam.show = MISSING_PATH
    const r = run()
    expect(r.code).toBe(1)
    expect(r.err).toContain('does not exist at')
  })
})
