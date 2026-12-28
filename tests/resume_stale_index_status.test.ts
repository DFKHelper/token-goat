/** A tracked file whose index timestamp is stale but whose content is unchanged is not a change. `git diff --stat` under `diff.autoRefreshIndex=false` still lists such a binary, so the resume packet printed an "Uncommitted changes" section for a clean tree, and the manifest counted it as a pending diff. Both now ask `git status --porcelain` first. Real repositories in temp folders; the git calls are recorded through a pass-through wrapper, never answered by it. */
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type * as util from '../src/util.js'

const seen = vi.hoisted(() => ({ calls: [] as string[][] }))
vi.mock('../src/util.js', async (importOriginal) => {
  const actual = await importOriginal<typeof util>()
  return {
    ...actual,
    // The product bounds the dirty-state probe at hints.git_hint_max_ms (50 ms), and a git that is killed there reads as unknown, which grants no room (the contract); a cold spawn on a loaded runner outlasts that, so the real git runs here with a long bound and every probe answers. The configured bound and the product default are untouched.
    runGit: (args: string[], opts?: Parameters<typeof actual.runGit>[1]) => {
      seen.calls.push(args)
      return actual.runGit(args, opts?.timeoutMs === undefined ? opts : { ...opts, timeoutMs: 120_000 })
    },
    runGitAsyncLazy: async (args: string[], opts?: Parameters<typeof actual.runGit>[1]) => {
      seen.calls.push(args)
      return actual.runGit(args, opts)
    },
  }
})

import { buildManifest, buildRecoveryManifest } from '../src/manifest.js'
import { saveSessionState } from '../src/session_store.js'
import { importSessionState, recordFileEdit } from '../src/session.js'
import { clearModuleCaches } from '../src/reset.js'

const { buildResumePacket } = await import('../src/resume.js')

// Provenance: FORMAT-DERIVED git-status(1) `--porcelain` (empty when nothing tracked changed) and git-config(1) `diff.autoRefreshIndex`; the NUL-bearing file is what git treats as binary. The stale timestamp is made with utimes, as in tests/git_stat_diff_spares_index.test.ts.
let repo: string
let seq = 0

function git(...args: string[]): void {
  execFileSync('git', ['-c', 'user.email=t@example.com', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', '-c', 'gc.auto=0', '-c', 'maintenance.auto=false', ...args], { cwd: repo, stdio: 'ignore' })
}

function session(): string {
  seq += 1
  const sid = `stale-index-${seq}`
  importSessionState({ files: [], hintsShown: [], webFetches: [], bashOutputs: [], curlDownloads: [] })
  recordFileEdit(join(repo, 'read_me.txt'))
  // Enough rows that the render outgrows the character cap, which is what makes the manifest ask git at all.
  for (let i = 0; i < 80; i += 1) recordFileEdit(join(repo, 'sub', `a_rather_long_file_name_for_the_row_that_pads_the_manifest_well_past_its_cap_${i}.ts`))
  saveSessionState(sid)
  return sid
}

beforeEach(() => {
  clearModuleCaches()
  seen.calls.length = 0
  repo = mkdtempSync(join(tmpdir(), 'tg-stale-index-'))
  git('init', '-q')
  mkdirSync(join(repo, 'sub'))
  writeFileSync(join(repo, 'blob.bin'), Buffer.from([0, 1, 2, 3, 0, 5, 6]))
  writeFileSync(join(repo, 'sub', 'real.txt'), 'one\n')
  writeFileSync(join(repo, 'read_me.txt'), 'x\n')
  git('add', '.')
  git('commit', '-q', '-m', 'init')
  const later = new Date(Date.now() + 60_000)
  utimesSync(join(repo, 'blob.bin'), later, later)
  vi.spyOn(process, 'cwd').mockReturnValue(repo)
})

afterEach(() => {
  vi.restoreAllMocks()
  rmSync(repo, { recursive: true, force: true })
})

describe('the resume packet and a file with only a stale index timestamp', () => {
  it('prints no uncommitted-changes section for it', async () => {
    const packet = (await buildResumePacket(session())) ?? ''
    expect(packet).not.toContain('Uncommitted changes')
    expect(packet).not.toContain('blob.bin')
  })

  it('lists a really changed file and not the stale one beside it', async () => {
    writeFileSync(join(repo, 'sub', 'real.txt'), 'one changed\n')
    const packet = (await buildResumePacket(session())) ?? ''
    expect(packet).toContain('## Uncommitted changes')
    expect(packet).toContain('real.txt')
    expect(packet).not.toContain('blob.bin')
  })
})

describe('the manifest and a file with only a stale index timestamp', () => {
  it('asks git once, with status, and runs no diff for a clean tree', () => {
    buildManifest(session(), repo)
    const asked = seen.calls.filter((a) => a[0] === 'status' || a[0] === 'diff')
    expect(asked.filter((a) => a[0] === 'status')).toHaveLength(1)
    expect(asked.filter((a) => a[0] === 'diff')).toHaveLength(0)
  })

  it('still reads a really changed file as dirty from the same single call', () => {
    writeFileSync(join(repo, 'sub', 'real.txt'), 'one changed\n')
    buildManifest(session(), repo)
    expect(seen.calls.filter((a) => a[0] === 'status' || a[0] === 'diff').map((a) => a[0])).toEqual(['status'])
  })
})

describe('the Copilot CLI recovery manifest and a file with only a stale index timestamp', () => {
  // Copilot CLI drops the pre-compact reply, so the manifest it gets is the recovery manifest queued for the next tool call.
  beforeEach(() => {
    vi.stubEnv('TOKEN_GOAT_HARNESS_OVERRIDE', 'copilot_cli')
  })
  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it('asks git once, with status, and runs no diff for a clean tree', () => {
    buildRecoveryManifest(session(), repo)
    const asked = seen.calls.filter((a) => a[0] === 'status' || a[0] === 'diff')
    expect(asked.map((a) => a[0])).toEqual(['status'])
  })

  it('still reads a really changed file as dirty from the same single call', () => {
    writeFileSync(join(repo, 'sub', 'real.txt'), 'one changed\n')
    buildRecoveryManifest(session(), repo)
    expect(seen.calls.filter((a) => a[0] === 'status' || a[0] === 'diff').map((a) => a[0])).toEqual(['status'])
  })

  it('gives a clean tree the base room and a changed file more', () => {
    const clean = buildRecoveryManifest(session(), repo)
    writeFileSync(join(repo, 'sub', 'real.txt'), 'one changed\n')
    const dirty = buildRecoveryManifest(session(), repo)
    // The room granted is the cap the notice names; the text length also depends on how many whole rows the extra room admits, which a long path can make none.
    const roomOf = (text: string): number => Number(/manifest truncated at (\d+) chars/.exec(text)?.[1])
    expect(roomOf(clean)).toBeGreaterThan(0)
    expect(roomOf(dirty)).toBeGreaterThan(roomOf(clean))
    expect(clean).not.toContain('git did not answer')
    expect(dirty).not.toContain('git did not answer')
  })
})
