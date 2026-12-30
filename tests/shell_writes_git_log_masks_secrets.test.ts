/** When git runs past the Bash post hook's budget, the hook logs git's own words to the worker error log. Git echoes the remote address it was using, password included, and the log is a plain file on disk, so nothing may reach it unmasked. Every line the worker error log takes passes through appendWorkerErrorLog, which is where the mask belongs. Fixtures: the seam answer shape is the one tests/status_sweep_reconcile_fallback.test.ts uses (CAPTURE there, Node 24.12 spawnSync ETIMEDOUT); the stderr texts are HAND-DERIVED from git's "unable to access" and "Authentication failed" wording, and both secrets are planted fakes, not real credentials (url password: HAND-DERIVED; token shape ghp_ plus 36 alphanumerics: FORMAT-DERIVED from the github_token pattern in src/secret_redact.ts). */
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import type * as GitAsyncModule from '../src/git_async.js'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { dataDir } from '../src/constants.js'
import { reconcileRequestPathFor } from '../src/dirty_queue.js'
import { clearDirtyQueue } from '../src/hooks_index.js'
import { postBashHandler } from '../src/hooks_bash_post.js'
import { clearModuleCaches } from '../src/reset.js'
import { appendWorkerErrorLog, workerErrorLogPath } from '../src/worker_lifecycle.js'
import { gitRepoWithCommit } from './helpers/git-repo.js'
import { makeHookEvent } from './helpers/hook-event.js'

const FAKE_PASSWORD = 'planted-fake-pw-0123456789'
const FAKE_TOKEN = `ghp_${'a1B2c3D4e5'.repeat(3)}x1Y2z3`
const seam = vi.hoisted(() => ({ stderr: '' }))

vi.mock('../src/git_async.js', async (importOriginal) => {
  const actual = await importOriginal<typeof GitAsyncModule>()
  return {
    ...actual,
    runGitAsync: async (args: string[], opts?: Parameters<typeof actual.runGitAsync>[1]) =>
      args[0] === 'status' ? { stdout: '', stderr: seam.stderr, exitCode: -1, unfinished: true, timedOut: true } : actual.runGitAsync(args, opts?.timeoutMs === undefined ? opts : { ...opts, timeoutMs: 120_000 }),
  }
})

const workerLog = (): string => (existsSync(workerErrorLogPath(dataDir())) ? readFileSync(workerErrorLogPath(dataDir()), 'utf8') : '')

describe('git text in the worker error log is masked', () => {
  let dir: string

  beforeEach(() => {
    clearModuleCaches()
    clearDirtyQueue()
    rmSync(reconcileRequestPathFor(dataDir()), { force: true })
    rmSync(workerErrorLogPath(dataDir()), { force: true })
    dir = gitRepoWithCommit()
  })

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  async function timedOutStatus(stderr: string): Promise<string> {
    seam.stderr = stderr
    writeFileSync(join(dir, 'a.txt'), 'formatted\n')
    const command = 'npx prettier --write .'
    await postBashHandler(makeHookEvent({ eventName: 'post_tool_use', toolName: 'Bash', toolInput: { command }, sessionId: 'git-log-mask', raw: { tool_name: 'Bash', tool_input: { command }, tool_response: '', cwd: dir } }))
    return workerLog()
  }

  it('masks a password in a remote address that git repeats', async () => {
    const log = await timedOutStatus(`fatal: unable to access 'https://deploy:${FAKE_PASSWORD}@example.invalid/repo.git/': timed out`)
    expect(log, 'the hook did not log the timed-out status read, so this row proves nothing').toContain('did not answer in time')
    expect(log, 'a password in a git address reached the log').not.toContain(FAKE_PASSWORD)
    expect(log).toContain('[REDACTED:')
  })

  it('masks a token that git repeats from an option', async () => {
    const log = await timedOutStatus(`fatal: Authentication failed for 'https://example.invalid/repo.git/' using Authorization: token ${FAKE_TOKEN}`)
    expect(log, 'the hook did not log the timed-out status read, so this row proves nothing').toContain('did not answer in time')
    expect(log, 'a token in git text reached the log').not.toContain(FAKE_TOKEN)
    expect(log).toContain('[REDACTED:')
  })

  it('masks a token that sits across the 200 character cut of git text', async () => {
    const log = await timedOutStatus(`${'x'.repeat(190)} ${FAKE_TOKEN}`)
    expect(log, 'the hook did not log the timed-out status read, so this row proves nothing').toContain('did not answer in time')
    expect(log, 'the front of a cut token reached the log').not.toContain(FAKE_TOKEN.slice(0, 8))
  })

  it('masks a secret in any line handed to the error log, whoever writes it', () => {
    appendWorkerErrorLog(dataDir(), `${new Date().toISOString()} clone of https://u:${FAKE_PASSWORD}@example.invalid/r.git failed\n`)
    expect(workerLog()).not.toContain(FAKE_PASSWORD)
  })

  it('leaves an ordinary line as written', () => {
    appendWorkerErrorLog(dataDir(), 'plain note about git status in /some/project\n')
    expect(workerLog()).toContain('plain note about git status in /some/project')
  })
})
