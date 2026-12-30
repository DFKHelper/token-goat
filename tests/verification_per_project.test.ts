// A check result belongs to the project it ran in. Every expected verdict is HAND-DERIVED from the order of the edits and runs each row performs; the repositories are real temp repos, and run times are explicit offsets from the edit so no row depends on the clock.

import { spawnSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { postBashHandler } from '../src/hooks_bash_post.js'
import { noteFailedVerificationHandler } from '../src/hooks_verification.js'
import { clearModuleCaches } from '../src/reset.js'
import { recordFileEdit, recordVerificationRun } from '../src/session.js'
import { loadSessionState, saveSessionState } from '../src/session_store.js'
import { makeHookEvent } from './helpers/hook-event.js'
import { evaluateVerification, noteFailedVerificationRun, noteVerificationRun, verificationScopeFor } from '../src/verification_state.js'

const newSession = (): string => `s-perproj-${process.pid}-${Math.random().toString(36).slice(2)}`

function inSession(key: string, work: () => void): void {
  loadSessionState(key)
  try {
    work()
  } finally {
    saveSessionState(key)
  }
}

const GIT_FLAGS = ['user.name=t', 'user.email=t@example.invalid', 'commit.gpgsign=false', 'gc.auto=0', 'maintenance.auto=false', 'core.hooksPath='].flatMap((s) => ['-c', s])

function git(dir: string, ...args: string[]): void {
  const env = { ...process.env }
  for (const name of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_CEILING_DIRECTORIES']) delete env[name]
  const res = spawnSync('git', [...GIT_FLAGS, ...args], { cwd: dir, env, encoding: 'utf8', timeout: 30000 })
  expect(res.status, `git ${args.join(' ')}: ${res.stderr}`).toBe(0)
}

const fwd = (p: string): string => p.replaceAll(path.sep, '/')
const CHECK = 'npx vitest run tests/a.test.ts'

describe('a check result is tied to the project it ran in', () => {
  let base: string
  let repoA: string
  let repoB: string
  // An offset past any edit this row makes, so a pass is always later than the edit without reading the clock.
  const LATER = 60_000

  beforeEach(() => {
    clearModuleCaches()
    vi.stubEnv('TOKEN_GOAT_HARNESS_OVERRIDE', 'claudecode')
    for (const name of ['GIT_DIR', 'GIT_CEILING_DIRECTORIES']) vi.stubEnv(name, undefined)
    // Under the working directory, not the OS temp dir, so the temp-dir dismissal of an edit cannot be what decides a row.
    base = fs.mkdtempSync(path.join(process.cwd(), 'tg-perproj-'))
    repoA = path.join(base, 'a')
    repoB = path.join(base, 'b')
    for (const repo of [repoA, repoB]) {
      fs.mkdirSync(path.join(repo, 'src'), { recursive: true })
      git(repo, 'init', '-q')
      git(repo, 'commit', '-q', '--allow-empty', '-m', 'one')
    }
  })
  afterEach(() => {
    vi.unstubAllEnvs()
    fs.rmSync(base, { recursive: true, force: true })
  })

  it('an edit in B stays unchecked after a passing check in A', () => {
    const sid = newSession()
    inSession(sid, () => recordFileEdit(fwd(path.join(repoB, 'src', 'x.ts'))))
    inSession(sid, () => noteVerificationRun(CHECK, 0, false, fwd(repoA), Date.now() + LATER))
    expect(evaluateVerification(sid, verificationScopeFor(fwd(repoA))).editedSinceLastPass).toEqual(['x.ts'])
    expect(evaluateVerification(sid).editedSinceLastPass).toEqual(['x.ts'])
  })

  it('a passing check in B clears an edit in B', () => {
    const sid = newSession()
    inSession(sid, () => recordFileEdit(fwd(path.join(repoB, 'src', 'x.ts'))))
    inSession(sid, () => noteVerificationRun(CHECK, 0, false, fwd(repoB), Date.now() + LATER))
    expect(evaluateVerification(sid, verificationScopeFor(fwd(repoB))).editedSinceLastPass).toEqual([])
  })

  it('a check run from a folder inside the project clears an edit anywhere in that project', () => {
    const sid = newSession()
    fs.mkdirSync(path.join(repoA, 'deep', 'er'), { recursive: true })
    inSession(sid, () => recordFileEdit(fwd(path.join(repoA, 'src', 'x.ts'))))
    inSession(sid, () => noteVerificationRun(CHECK, 0, false, fwd(path.join(repoA, 'deep', 'er')), Date.now() + LATER))
    expect(evaluateVerification(sid, verificationScopeFor(fwd(repoA))).editedSinceLastPass).toEqual([])
  })

  it('a failure in B survives a pass of the same command in A and a return to A', () => {
    const sid = newSession()
    inSession(sid, () => noteFailedVerificationRun(CHECK, 'Exit code 2\nFAIL', false, fwd(repoB), Date.now()))
    inSession(sid, () => noteVerificationRun(CHECK, 0, false, fwd(repoA), Date.now() + LATER))
    const state = evaluateVerification(sid, verificationScopeFor(fwd(repoA)))
    expect(state.failingUnresolved).toBe(true)
    expect(state.latestRun?.exitCode).toBe(2)
  })

  it('a pass of the same command in B clears that failure', () => {
    const sid = newSession()
    inSession(sid, () => noteFailedVerificationRun(CHECK, 'Exit code 2\nFAIL', false, fwd(repoB), Date.now()))
    inSession(sid, () => noteVerificationRun(CHECK, 0, false, fwd(repoB), Date.now() + LATER))
    expect(evaluateVerification(sid, verificationScopeFor(fwd(repoB))).failingUnresolved).toBe(false)
  })

  it('the post hook files a run under the folder its own cd reached, not the hook folder', async () => {
    const sid = newSession()
    inSession(sid, () => recordFileEdit(fwd(path.join(repoB, 'src', 'x.ts'))))
    const command = `cd "${fwd(repoA)}" && ${CHECK}`
    const event = makeHookEvent({ eventName: 'post_tool_use', toolName: 'Bash', sessionId: sid, toolInput: { command }, raw: { cwd: fwd(repoB), tool_name: 'Bash', tool_input: { command }, tool_response: { stdout: 'ok', stderr: '' } } })
    loadSessionState(sid)
    try {
      await postBashHandler(event)
    } finally {
      saveSessionState(sid)
    }
    const state = evaluateVerification(sid, verificationScopeFor(fwd(repoB)))
    expect(state.runs.map((r) => r.root === undefined ? undefined : fwd(r.root).toLowerCase())).toEqual([fwd(repoA).toLowerCase()])
    expect(state.editedSinceLastPass).toEqual(['x.ts'])
  })

  it('the failed-call hook files a failure under the folder its own cd reached', async () => {
    const sid = newSession()
    const command = `cd ${fwd(repoA)} && ${CHECK}`
    const event = makeHookEvent({ eventName: 'post_tool_use_failure', toolName: 'Bash', sessionId: sid, toolInput: { command }, raw: { cwd: fwd(repoB), tool_name: 'Bash', tool_input: { command }, error: 'Exit code 1\nFAIL' } })
    loadSessionState(sid)
    try {
      await noteFailedVerificationHandler(event)
    } finally {
      saveSessionState(sid)
    }
    const state = evaluateVerification(sid, verificationScopeFor(fwd(repoB)))
    expect(state.runs.map((r) => r.root === undefined ? undefined : fwd(r.root).toLowerCase())).toEqual([fwd(repoA).toLowerCase()])
  })

  it('a run stored without a root (an older build) clears an edit in any folder, as before', () => {
    const sid = newSession()
    inSession(sid, () => recordFileEdit(fwd(path.join(repoB, 'src', 'x.ts'))))
    inSession(sid, () => recordVerificationRun(CHECK, 0, Date.now() + LATER))
    expect(evaluateVerification(sid, verificationScopeFor(fwd(repoA))).editedSinceLastPass).toEqual([])
  })

  describe('one repository is one project', () => {
    // HAND-DERIVED: a repository with packages/a and packages/b (each with its own package.json) is one unit for a check, as before the per-project keying; a nested clone with its own .git is another.
    let pkgA: string
    let pkgB: string
    beforeEach(() => {
      for (const pkg of ['a', 'b']) {
        fs.mkdirSync(path.join(repoA, 'packages', pkg, 'src'), { recursive: true })
        fs.writeFileSync(path.join(repoA, 'packages', pkg, 'package.json'), '{}')
      }
      pkgA = path.join(repoA, 'packages', 'a')
      pkgB = path.join(repoA, 'packages', 'b')
    })

    it('a pass in packages/a clears an edit in packages/b of the same repository', () => {
      const sid = newSession()
      inSession(sid, () => recordFileEdit(fwd(path.join(pkgB, 'src', 'x.ts'))))
      inSession(sid, () => noteVerificationRun(CHECK, 0, false, fwd(pkgA), Date.now() + LATER))
      expect(evaluateVerification(sid, verificationScopeFor(fwd(pkgA))).editedSinceLastPass).toEqual([])
    })

    it('a pass from the top clears an edit in a package', () => {
      const sid = newSession()
      inSession(sid, () => recordFileEdit(fwd(path.join(pkgB, 'src', 'x.ts'))))
      inSession(sid, () => noteVerificationRun(CHECK, 0, false, fwd(repoA), Date.now() + LATER))
      expect(evaluateVerification(sid, verificationScopeFor(fwd(pkgB))).editedSinceLastPass).toEqual([])
    })

    it('a pass from the top replaces a failure of the same command in a package', () => {
      const sid = newSession()
      inSession(sid, () => noteFailedVerificationRun(CHECK, 'Exit code 2\nFAIL', false, fwd(pkgA), Date.now()))
      inSession(sid, () => noteVerificationRun(CHECK, 0, false, fwd(repoA), Date.now() + LATER))
      const state = evaluateVerification(sid, verificationScopeFor(fwd(pkgA)))
      expect(state.failingUnresolved).toBe(false)
      expect(state.runs.length).toBe(1)
    })

    it('a nested clone stays apart from the outer repository', () => {
      const inner = path.join(repoA, 'vendor', 'inner')
      fs.mkdirSync(path.join(inner, 'src'), { recursive: true })
      git(inner, 'init', '-q')
      git(inner, 'commit', '-q', '--allow-empty', '-m', 'one')
      const sid = newSession()
      inSession(sid, () => recordFileEdit(fwd(path.join(inner, 'src', 'x.ts'))))
      inSession(sid, () => noteVerificationRun(CHECK, 0, false, fwd(pkgA), Date.now() + LATER))
      expect(evaluateVerification(sid, verificationScopeFor(fwd(pkgA))).editedSinceLastPass).toEqual(['x.ts'])
    })

    it('a folder with no repository above it keeps its project root as the key', () => {
      const loose = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-perproj-loose-'))
      try {
        fs.mkdirSync(path.join(loose, 'p', 'src'), { recursive: true })
        fs.writeFileSync(path.join(loose, 'p', 'package.json'), '{}')
        const sid = newSession()
        inSession(sid, () => noteVerificationRun(CHECK, 0, false, fwd(path.join(loose, 'p', 'src')), Date.now()))
        const roots = evaluateVerification(sid).runs.map((r) => (r.root === undefined ? undefined : fwd(r.root).toLowerCase()))
        // The key is the real path: the temp folder is itself reached through a link on macOS and by a short name on a Windows runner.
        expect(roots).toEqual([fwd(fs.realpathSync.native(path.join(loose, 'p'))).toLowerCase()])
      } finally {
        fs.rmSync(loose, { recursive: true, force: true })
      }
    })

    // Provenance: HAND-DERIVED. The row makes its own link, so one project reached by two spellings is tried on every machine and not only where the temp folder is a link or a short name.
    it('a project with no repository reached by a link and by its real path has one key', () => {
      const loose = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-perproj-linked-'))
      try {
        const real = path.join(loose, 'real')
        const link = path.join(loose, 'link')
        fs.mkdirSync(path.join(real, 'src'), { recursive: true })
        fs.writeFileSync(path.join(real, 'package.json'), '{}')
        fs.symlinkSync(real, link, 'junction')
        const sid = newSession()
        inSession(sid, () => noteVerificationRun(CHECK, 0, false, fwd(path.join(link, 'src')), Date.now()))
        inSession(sid, () => noteVerificationRun(CHECK, 0, false, fwd(path.join(real, 'src')), Date.now() + 1))
        const roots = evaluateVerification(sid).runs.map((r) => (r.root === undefined ? undefined : fwd(r.root).toLowerCase()))
        expect(roots).toEqual([fwd(fs.realpathSync.native(real)).toLowerCase()])
      } finally {
        fs.rmSync(loose, { recursive: true, force: true })
      }
    })

    it('a repository reached by a link and by its real path has one key, and a pass under one covers an edit under the other', () => {
      const link = path.join(base, 'a-link')
      fs.symlinkSync(repoA, link, 'junction')
      const sid = newSession()
      inSession(sid, () => recordFileEdit(fwd(path.join(repoA, 'src', 'x.ts'))))
      inSession(sid, () => noteVerificationRun(CHECK, 0, false, fwd(path.join(link, 'src')), Date.now() + LATER))
      inSession(sid, () => noteVerificationRun(CHECK, 0, false, fwd(path.join(repoA, 'src')), Date.now() + LATER + 1))
      const state = evaluateVerification(sid, verificationScopeFor(fwd(repoA)))
      expect(state.runs.map((r) => (r.root === undefined ? undefined : fwd(r.root).toLowerCase()))).toEqual([fwd(fs.realpathSync.native(repoA)).toLowerCase()])
      expect(state.editedSinceLastPass).toEqual([])
    })
  })

  it('the stored runs stay bounded across many projects', () => {
    const sid = newSession()
    inSession(sid, () => {
      for (let i = 0; i < 20; i++) recordVerificationRun(CHECK, 0, 1000 + i, undefined, `${fwd(base)}/p${i}`)
    })
    expect(evaluateVerification(sid).runs.length).toBe(8)
  })
})
