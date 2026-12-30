/** The resume packet lists changes when the project root is a folder inside a larger repository, and keeps listing them when the changed paths together outgrow a Windows command line. `git status --porcelain` names paths from the top of the repository, so the diffstat must read them from the top too. Real repositories in temp folders; the git calls are recorded through a pass-through wrapper, never answered by it, except `rev-parse --show-toplevel`, which is made unfinished the way a git that timed out leaves it so the project root falls back to the marker folder. */
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type * as util from '../src/util.js'

const seen = vi.hoisted(() => ({ calls: [] as string[][] }))
vi.mock('../src/util.js', async (importOriginal) => {
  const actual = await importOriginal<typeof util>()
  return {
    ...actual,
    runGit: (args: string[], opts?: Parameters<typeof actual.runGit>[1]) => {
      seen.calls.push(args)
      if (args[0] === 'rev-parse' && args[1] === '--show-toplevel') return { stdout: '', stderr: 'timed out', exitCode: -1, unfinished: true, timedOut: true }
      return actual.runGit(args, opts)
    },
    runGitAsyncLazy: async (args: string[], opts?: Parameters<typeof actual.runGit>[1]) => {
      seen.calls.push(args)
      return actual.runGit(args, opts)
    },
  }
})

import { saveSessionState } from '../src/session_store.js'
import { importSessionState, recordFileEdit } from '../src/session.js'
import { clearModuleCaches } from '../src/reset.js'

const { buildResumePacket } = await import('../src/resume.js')

// Provenance: FORMAT-DERIVED git-status(1) `--porcelain=v1` ("paths are relative to the repository root") and gitglossary(7) pathspec magic `top` and `literal`. HAND-DERIVED sizes: each argument is the 14-character `:(top,literal)` prefix, the path and one separator.
const LIMIT = 16_000
const PREFIX = ':(top,literal)'.length
let repo: string
let sub: string
let seq = 0

function git(...args: string[]): void {
  execFileSync('git', ['-c', 'user.email=t@example.com', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', '-c', 'gc.auto=0', '-c', 'maintenance.auto=false', ...args], { cwd: repo, stdio: 'ignore' })
}

function session(): string {
  seq += 1
  const sid = `subfolder-changes-${seq}`
  importSessionState({ files: [], hintsShown: [], webFetches: [], bashOutputs: [], curlDownloads: [] })
  recordFileEdit(join(sub, 'a.txt'))
  saveSessionState(sid)
  return sid
}

function diffCalls(): string[][] {
  return seen.calls.filter((a) => a[0] === 'diff')
}

beforeEach(() => {
  clearModuleCaches()
  seen.calls.length = 0
  repo = mkdtempSync(join(tmpdir(), 'tg-resume-sub-'))
  sub = join(repo, 'proj')
  mkdirSync(sub)
  git('init', '-q')
  writeFileSync(join(sub, 'package.json'), '{}\n')
  writeFileSync(join(sub, 'a.txt'), 'one\n')
  writeFileSync(join(repo, 'outer.txt'), 'one\n')
  git('add', '.')
  git('commit', '-q', '-m', 'init')
  vi.spyOn(process, 'cwd').mockReturnValue(sub)
})

afterEach(() => {
  vi.restoreAllMocks()
  rmSync(repo, { recursive: true, force: true })
})

describe('the resume packet with the project root inside a larger repository', () => {
  it('lists the changed file in the project folder', async () => {
    writeFileSync(join(sub, 'a.txt'), 'one changed\n')
    const packet = (await buildResumePacket(session())) ?? ''
    expect(packet).toContain('## Uncommitted changes')
    expect(packet).toContain('a.txt')
  })

  it('still lists a change outside the project folder, as the plain diffstat did', async () => {
    writeFileSync(join(sub, 'a.txt'), 'one changed\n')
    writeFileSync(join(repo, 'outer.txt'), 'one changed\n')
    const packet = (await buildResumePacket(session())) ?? ''
    expect(packet).toContain('a.txt')
    expect(packet).toContain('outer.txt')
  })
})

describe('the resume packet with changed paths that outgrow a command line', () => {
  /** 100 tracked files whose changed paths come to `total` characters as arguments, then changed. */
  function manyChanged(total: number): void {
    const count = 100
    const per = Math.floor(total / count)
    let extra = total - per * count
    for (let i = 0; i < count; i += 1) {
      const room = per - PREFIX - 1 - 'proj/'.length - '.txt'.length
      const stem = `f${String(i).padStart(3, '0')}`.padEnd(room + (extra > 0 ? 1 : 0), 'x')
      if (extra > 0) extra -= 1
      writeFileSync(join(sub, `${stem}.txt`), 'one\n')
    }
    git('add', '.')
    git('commit', '-q', '-m', 'many')
  }

  function changeAll(): void {
    for (const name of execFileSync('git', ['ls-files', '--', 'proj/f*.txt'], { cwd: repo, encoding: 'utf8' }).split('\n')) {
      if (name.length > 0) writeFileSync(join(repo, name), 'one changed\n')
    }
  }

  it('hands git the changed paths as top-relative literals while they fit', async () => {
    manyChanged(LIMIT)
    changeAll()
    const packet = (await buildResumePacket(session())) ?? ''
    expect(packet).toContain('## Uncommitted changes')
    const asked = diffCalls()
    expect(asked).toHaveLength(1)
    expect(asked[0]?.slice(0, 4)).toEqual(['diff', '--stat', 'HEAD', '--'])
    expect(asked[0]?.[4]).toMatch(/^:\(top,literal\)proj\/f000/)
    expect(asked[0]?.slice(4).reduce((n, a) => n + a.length + 1, 0)).toBe(LIMIT)
  })

  it('runs the plain diffstat one character past the border', async () => {
    manyChanged(LIMIT + 1)
    changeAll()
    const packet = (await buildResumePacket(session())) ?? ''
    expect(packet).toContain('## Uncommitted changes')
    expect(diffCalls()).toEqual([['diff', '--stat', 'HEAD']])
  })
})
