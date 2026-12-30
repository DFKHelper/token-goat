/** The pre-push gate (.lefthook-scripts/run-all-checks.sh) in a sandbox repo: a push that only deletes refs skips every check and says why, while a mixed push and an empty stdin still start the legs. */
import { execFileSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { resolveWindowsBash } from '../src/shell.js'
import { scrubRepoLocalGitEnv } from './helpers/git-env.js'
import { spawnSyncOwned } from './helpers/spawn_owned.js'

const ZERO = '0'.repeat(40)
// Git Bash on Windows, never the WSL launcher that a bare bash resolves to there; null skips the suite where no bash exists
const BASH = process.platform === 'win32' ? resolveWindowsBash() : '/bin/bash'
// Every leg the gate can start; each stub records its own file name in legs-started.txt instead of running its suite
const LEGS = ['run-typecheck.sh', 'run-ts-checks.sh', 'secrets-push.sh', 'run-test.sh', 'wsl-test.sh']
const dirs: string[] = []

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

// The environment for every git and gate run: no repository location inherited from a hook, and no pre-push override from the caller.
function cleanEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env }
  scrubRepoLocalGitEnv(env)
  for (const name of Object.keys(env)) if (/^(?:TG_)?PREPUSH_/.test(name)) delete env[name]
  return env
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', '-c', 'maintenance.auto=false', ...args], { cwd, env: cleanEnv(), encoding: 'utf8' }).trim()
}

// A repository with two commits, the gate's scripts copied in, and every leg replaced by a stub.
function sandbox(): { dir: string; base: string; head: string } {
  const dir = mkdtempSync(path.join(tmpdir(), 'tg-prepush-delete-'))
  dirs.push(dir)
  git(dir, 'init', '-q', '-b', 'main')
  writeFileSync(path.join(dir, 'a.txt'), 'one\n')
  git(dir, 'add', 'a.txt')
  git(dir, 'commit', '-q', '-m', 'one')
  const base = git(dir, 'rev-parse', 'HEAD')
  writeFileSync(path.join(dir, 'a.txt'), 'two\n')
  git(dir, 'commit', '-q', '-am', 'two')
  const head = git(dir, 'rev-parse', 'HEAD')
  const scripts = path.join(dir, '.lefthook-scripts')
  cpSync(path.join(process.cwd(), '.lefthook-scripts'), scripts, { recursive: true })
  // The gate reads its hard-stop limits from scripts/prepush-budget.mjs before any leg starts, so the sandbox needs that script.
  mkdirSync(path.join(dir, 'scripts'))
  for (const file of ['is-main-module.mjs', 'prepush-budget.mjs']) cpSync(path.join(process.cwd(), 'scripts', file), path.join(dir, 'scripts', file))
  const marker = path.join(dir, 'legs-started.txt').replace(/\\/g, '/')
  for (const leg of LEGS) writeFileSync(path.join(scripts, leg), ['#!/usr/bin/env bash', `printf '%s\\n' '${leg}' >> '${marker}'`, ''].join('\n'))
  return { dir, base, head }
}

// The environment for a gate run: on Windows the launcher is told which Git Bash runs the gate, never a WSL bash.
function gateEnv(): NodeJS.ProcessEnv {
  const env = cleanEnv()
  if (process.platform === 'win32') env['TG_PREPUSH_BASH'] = BASH as string
  return env
}

// Runs the gate as lefthook does: through run-with-bash-5.sh, which picks Bash 5.1 or later.
function runGate(dir: string, stdin: string): { status: number | null; output: string; diag: string } {
  const started = Date.now()
  const r = spawnSyncOwned(BASH as string, ['.lefthook-scripts/run-with-bash-5.sh', '.lefthook-scripts/run-all-checks.sh', 'origin'], { cwd: dir, env: gateEnv(), input: stdin, encoding: 'utf8', timeout: 120_000, traceDir: dir })
  // Passed as each assertion's message, so a timeout or spawn failure names its cause rather than a bare status.
  const errCode = r.error !== undefined && 'code' in r.error ? String(r.error.code) : 'undefined'
  const diag = `error.code=${errCode} signal=${String(r.signal)} status=${String(r.status)} elapsed_ms=${Date.now() - started}`
  return { status: r.status, output: `${r.stdout}${r.stderr}`, diag }
}

function legsStarted(dir: string): string[] {
  const file = path.join(dir, 'legs-started.txt')
  return existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean) : []
}

describe.skipIf(BASH === null)('the pre-push gate on a push that only deletes refs', () => {
  it('skips every check and names the deleted ref on one line', () => {
    const { dir, head } = sandbox()
    const result = runGate(dir, `(delete) ${ZERO} refs/heads/adoptfix ${head}\n`)
    expect(result.status, result.diag).toBe(0)
    expect(result.output, result.diag).toContain('pre-push: skipped every check, the push only deletes refs/heads/adoptfix and publishes no commits')
    expect(legsStarted(dir)).toEqual([])
  })

  it('names every deleted ref when one push deletes several', () => {
    const { dir, base, head } = sandbox()
    const result = runGate(dir, `(delete) ${ZERO} refs/heads/adoptfix ${head}\n(delete) ${ZERO} refs/heads/macfix2 ${base}\n`)
    expect(result.status, result.diag).toBe(0)
    expect(result.output, result.diag).toContain('the push only deletes refs/heads/adoptfix, refs/heads/macfix2 and publishes no commits')
    expect(legsStarted(dir)).toEqual([])
  })

  it('still starts the legs when a push also updates a ref', () => {
    const { dir, base, head } = sandbox()
    const result = runGate(dir, `refs/heads/main ${head} refs/heads/main ${base}\n(delete) ${ZERO} refs/heads/adoptfix ${base}\n`)
    expect(result.output, result.diag).not.toContain('skipped every check')
    expect(legsStarted(dir)).toContain('run-test.sh')
  })

  it('still starts the legs for an empty stdin, as a run by hand', () => {
    const { dir } = sandbox()
    const result = runGate(dir, '')
    expect(result.output, result.diag).not.toContain('skipped every check')
    expect(legsStarted(dir)).toContain('run-test.sh')
  })
})
