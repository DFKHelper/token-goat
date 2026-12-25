/** The pre-push secret scan (.lefthook-scripts/secrets-push.sh) run for real on temp git repositories. Provenance: HAND-DERIVED. Each repository, its commits and the pushed ref lines are written here from the push rules in the script's header, not read from the script. The fake key is an AWS-shaped string built from a fixed suffix: it matches the default aws-access-token rule and is not a credential. */
import { spawnSync } from 'node:child_process'
import { spawnSyncOwned } from './helpers/spawn_owned.js'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const SCAN_SCRIPT = path.join(ROOT, '.lefthook-scripts', 'secrets-push.sh')
const CONFIG = path.join(ROOT, '.gitleaks.toml')
// Git Bash on Windows: a bare `bash` may be WSL's, so the Windows path is spelled out.
const GIT_BASH = process.platform === 'win32' ? 'C:/Program Files/Git/bin/bash.exe' : 'bash'
const SPAWN_TIMEOUT_MS = 60_000
const ZERO = '0000000000000000000000000000000000000000'
const slash = (p: string): string => p.replace(/\\/g, '/')
// The synthetic key: AWS-shaped, built here so the literal is not in source. Matches aws-access-token in the default rules.
const FAKE_KEY = `AKIA${'Q7WE3RTY5UIO2PAS'}`

const gitleaksOnPath = spawnSync('gitleaks', ['version'], { timeout: SPAWN_TIMEOUT_MS }).status === 0
const bashAvailable = process.platform !== 'win32' || existsSync(GIT_BASH)
const runnable = gitleaksOnPath && bashAvailable

const git = (cwd: string, args: string[]): string => {
  const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...args], {
    cwd,
    encoding: 'utf8',
    timeout: SPAWN_TIMEOUT_MS,
  })
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`)
  return r.stdout.trim()
}

interface Repo {
  dir: string
  base: string
  adds: string
  removes: string
}

// Three commits: a base, one that adds the fake key, and one that deletes it again. The final tree is clean.
const makeRepo = (dir: string): Repo => {
  mkdirSync(dir, { recursive: true })
  git(dir, ['init', '-q'])
  copyFileSync(CONFIG, path.join(dir, '.gitleaks.toml'))
  writeFileSync(path.join(dir, 'base.txt'), 'base\n')
  git(dir, ['add', '-A'])
  git(dir, ['commit', '-q', '-m', 'base'])
  const base = git(dir, ['rev-parse', 'HEAD'])
  writeFileSync(path.join(dir, 'config.txt'), `aws = "${FAKE_KEY}"\n`)
  git(dir, ['add', '-A'])
  git(dir, ['commit', '-q', '-m', 'adds the key'])
  const adds = git(dir, ['rev-parse', 'HEAD'])
  git(dir, ['rm', '-q', 'config.txt'])
  git(dir, ['commit', '-q', '-m', 'removes the key'])
  const removes = git(dir, ['rev-parse', 'HEAD'])
  return { dir, base, adds, removes }
}

// Runs the scan the way the pre-push leg does: ref lines on stdin, a repo and a scratch dir as arguments.
const scan = (repo: string, scratch: string, stdin: string): { status: number | null; out: string } => {
  // The scan's run directory is this row's own scratch directory, so a timed-out scan's trees are found by that path on Windows too.
  const r = spawnSyncOwned(GIT_BASH, [slash(SCAN_SCRIPT), slash(repo), slash(scratch)], {
    input: stdin,
    encoding: 'utf8',
    timeout: SPAWN_TIMEOUT_MS,
    traceDir: path.dirname(scratch),
    returnOnTimeout: true,
  })
  return { status: r.status, out: `${r.stdout}${r.stderr}` }
}

describe.skipIf(!runnable)('secrets-push.sh range scan', () => {
  let root = ''
  let repo: Repo
  let scratch = ''
  beforeAll(() => {
    root = mkdtempSync(path.join(tmpdir(), 'tg-secrets-push-'))
    repo = makeRepo(path.join(root, 'repo'))
    scratch = path.join(root, 'scratch')
    mkdirSync(scratch)
  })
  afterAll(() => {
    if (root !== '') rmSync(root, { recursive: true, force: true })
  })

  it('fails a push whose commit adds a secret a later commit deletes, and names that commit', () => {
    // The final tree is clean, so only the range scan can see the key: this row fails with the range scan removed.
    const r = scan(repo.dir, path.join(scratch, 'a'), `refs/heads/main ${repo.removes} refs/heads/main ${repo.base}\n`)
    expect(r.status, r.out).not.toBe(0)
    expect(r.out, 'the finding does not name the commit that added the key').toContain(repo.adds)
  })

  it('passes a push whose own range adds no secret, even though an earlier commit on the remote holds one', () => {
    const r = scan(repo.dir, path.join(scratch, 'b'), `refs/heads/main ${repo.removes} refs/heads/main ${repo.adds}\n`)
    expect(r.status, r.out).toBe(0)
  })

  it('treats a new branch as the commits its remote does not hold, so the key is found', () => {
    const r = scan(repo.dir, path.join(scratch, 'c'), `refs/heads/feature ${repo.removes} refs/heads/feature ${ZERO}\n`)
    expect(r.status, r.out).not.toBe(0)
    expect(r.out).toContain(repo.adds)
  })

  it('fails closed when the remote sha is not in the repository, rather than scanning nothing', () => {
    const unknown = '1'.repeat(40)
    const r = scan(repo.dir, path.join(scratch, 'd'), `refs/heads/main ${repo.removes} refs/heads/main ${unknown}\n`)
    expect(r.status, r.out).not.toBe(0)
    expect(r.out).toContain('cannot list the commits')
  })

  it('does not fail a push on a staged secret the push does not carry', () => {
    // Staged, never committed: the tree scan reads HEAD, so the index copy cannot fail the push.
    writeFileSync(path.join(repo.dir, 'staged.txt'), `aws = "${FAKE_KEY}"\n`)
    git(repo.dir, ['add', 'staged.txt'])
    try {
      const r = scan(repo.dir, path.join(scratch, 'e'), `refs/heads/main ${repo.removes} refs/heads/main ${repo.removes}\n`)
      expect(r.status, r.out).toBe(0)
    } finally {
      git(repo.dir, ['rm', '-q', '--cached', 'staged.txt'])
      rmSync(path.join(repo.dir, 'staged.txt'), { force: true })
    }
  })

  it('removes its scratch dir on a normal exit', () => {
    const dir = path.join(scratch, 'f')
    mkdirSync(dir)
    const r = scan(repo.dir, dir, `refs/heads/main ${repo.removes} refs/heads/main ${repo.removes}\n`)
    expect(r.status, r.out).toBe(0)
    expect(existsSync(dir), 'the scratch copy outlived the scan').toBe(false)
  })

  it('scans a new branch from its whole history, so a commit another remote holds is still scanned', () => {
    git(repo.dir, ['update-ref', 'refs/remotes/other/main', repo.adds])
    try {
      const r = scan(repo.dir, path.join(scratch, 'g'), `refs/heads/feature ${repo.removes} refs/heads/feature ${ZERO}\n`)
      expect(r.status, r.out).not.toBe(0)
      expect(r.out, 'the other remote hid the commit that adds the key').toContain(repo.adds)
    } finally {
      git(repo.dir, ['update-ref', '-d', 'refs/remotes/other/main'])
    }
  })

  it('scans with the config the pushed commit records, not a loosened working-copy copy', () => {
    const cfg = path.join(repo.dir, '.gitleaks.toml')
    const recorded = readFileSync(cfg, 'utf8')
    writeFileSync(cfg, `${recorded}\n[[allowlists]]\nregexes = ['''AKIA''']\n`)
    try {
      const r = scan(repo.dir, path.join(scratch, 'h'), `refs/heads/main ${repo.removes} refs/heads/main ${repo.base}\n`)
      expect(r.status, r.out).not.toBe(0)
      expect(r.out).toContain(repo.adds)
    } finally {
      writeFileSync(cfg, recorded)
    }
  })
})
