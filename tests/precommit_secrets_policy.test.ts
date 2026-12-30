/** Secret scan run for real on temp repo. Provenance: HAND-DERIVED. Fake AWS key matching aws-access-token. */
import { spawnSync } from 'node:child_process'
import { spawnSyncOwned } from './helpers/spawn_owned.js'
import { copyFileSync, cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { scrubRepoLocalGitEnv } from './helpers/git-env.js'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const SCRIPTS = path.join(ROOT, '.lefthook-scripts')
const CONFIG = path.join(ROOT, '.gitleaks.toml')
// Git Bash on Windows: a bare `bash` may be WSL's, so the Windows path is spelled out.
const GIT_BASH = process.platform === 'win32' ? 'C:/Program Files/Git/bin/bash.exe' : 'bash'
const SPAWN_TIMEOUT_MS = 60_000
const slash = (p: string): string => p.replace(/\\/g, '/')
// The synthetic key, built here so the literal is not in source. Matches aws-access-token in the default rules.
const FAKE_KEY = `AKIA${'Q7WE3RTY5UIO2PAS'}`

const gitleaksOnPath = spawnSync('gitleaks', ['version'], { timeout: SPAWN_TIMEOUT_MS }).status === 0
const bashAvailable = process.platform !== 'win32' || existsSync(GIT_BASH)
const runnable = gitleaksOnPath && bashAvailable

const runEnv = (): NodeJS.ProcessEnv => {
  const env: NodeJS.ProcessEnv = { ...process.env }
  scrubRepoLocalGitEnv(env)
  return env
}

const git = (cwd: string, args: string[]): string => {
  // Not spawnSyncOwned: its first argument is the POSIX shell its reap runs, and git is not one. git starts no tree of its own in these fixtures (no hooks are installed), so a timeout here ends only git.
  const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'maintenance.auto=false', ...args], {
    cwd,
    env: runEnv(),
    encoding: 'utf8',
    timeout: SPAWN_TIMEOUT_MS,
  })
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`)
  return r.stdout.trim()
}

describe.skipIf(!runnable)('run-secrets.sh pre-commit scan', () => {
  it('blocks a staged secret when the working-copy config would allow it', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'tg-precommit-secrets-'))
    try {
      git(dir, ['init', '-q'])
      cpSync(SCRIPTS, path.join(dir, '.lefthook-scripts'), { recursive: true })
      copyFileSync(CONFIG, path.join(dir, '.gitleaks.toml'))
      writeFileSync(path.join(dir, 'base.txt'), 'base\n')
      git(dir, ['add', '-A'])
      git(dir, ['commit', '-q', '-m', 'base'])
      // The loosened copy stays in the working tree only, so the commit records the real config.
      const recorded = readFileSync(path.join(dir, '.gitleaks.toml'), 'utf8')
      writeFileSync(path.join(dir, '.gitleaks.toml'), `${recorded}\n[[allowlists]]\nregexes = ['''AKIA''']\n`)
      writeFileSync(path.join(dir, 'config.txt'), `aws = "${FAKE_KEY}"\n`)
      git(dir, ['add', 'config.txt'])
      const r = spawnSyncOwned(GIT_BASH, [slash(path.join(dir, '.lefthook-scripts', 'run-secrets.sh'))], {
        cwd: dir,
        env: runEnv(),
        encoding: 'utf8',
        timeout: SPAWN_TIMEOUT_MS,
        traceDir: dir,
        returnOnTimeout: true,
      })
      const out = `${r.stdout}${r.stderr}`
      expect(r.status, out).not.toBe(0)
      expect(out, 'the finding does not name the rule that matched').toContain('aws-access-token')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
