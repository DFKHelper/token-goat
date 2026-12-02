/** `refresh-dependabot-lock.mjs --audit-commit` end to end in a sandbox git repo, through its default registry lookup: the script is run for real and `npm view` is a stub npm-cli.js answering from a table, so no network is touched and the shipping lookup path (not an injected one) is what runs. */
import { spawnSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

/** FORMAT-DERIVED from `npm view lefthook@2.1.15 dist.integrity time --json` as captured in tests/lock_audit.test.ts: a flat object with the `dist.integrity` key and a `time` map keyed by version. */
const STUB_NPM = `
const fs = require('node:fs')
const table = JSON.parse(fs.readFileSync(process.env.STUB_REGISTRY, 'utf8'))
const spec = process.argv[3]
const cut = spec.lastIndexOf('@')
const name = spec.slice(0, cut)
const version = spec.slice(cut + 1)
fs.appendFileSync(process.env.STUB_LOG, spec + '\\n')
const hit = table[spec]
if (process.argv[2] !== 'view' || !hit) { process.stderr.write('npm error code E404\\n'); process.exit(1) }
const out = { 'dist.integrity': hit.integrity, time: { [version]: hit.publishedAt } }
if (hit.libc) out.libc = hit.libc
process.stdout.write(JSON.stringify(out))
`

let sandbox: string
let home: string

function git(args: string[]): string {
  const result = spawnSync('git', ['-c', `core.hooksPath=${path.join(home, 'no-hooks')}`, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd: sandbox, env: gitEnv(), encoding: 'utf8' })
  if (result.status !== 0) throw new Error(`git ${args.join(' ')}: ${result.stderr}`)
  return result.stdout
}

function gitEnv(): NodeJS.ProcessEnv {
  return { ...process.env, HOME: home, USERPROFILE: home, GIT_CONFIG_GLOBAL: path.join(home, 'gitconfig'), GIT_CONFIG_NOSYSTEM: '1' }
}

function commitLock(lock: unknown, message: string, date: string, file = 'package-lock.json'): string {
  fs.mkdirSync(path.dirname(path.join(sandbox, file)), { recursive: true })
  fs.writeFileSync(path.join(sandbox, file), JSON.stringify(lock))
  git(['add', '.'])
  const env = { GIT_COMMITTER_DATE: date, GIT_AUTHOR_DATE: date }
  const result = spawnSync('git', ['-c', `core.hooksPath=${path.join(home, 'no-hooks')}`, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', message], { cwd: sandbox, env: { ...gitEnv(), ...env }, encoding: 'utf8' })
  if (result.status !== 0) throw new Error(result.stderr)
  return git(['rev-parse', 'HEAD']).trim()
}

/** Under vitest on Windows process.env carries the key as NPM_EXECPATH (measured: Object.keys(process.env) lists only that spelling), and a spread copy is a case-sensitive object, so adding npm_execpath beside it hands the child both; the child's case-insensitive lookup of npm_execpath then finds NPM_EXECPATH first and runs the real npm. The key is therefore removed in every case before the stub's is set, and the assertions on the stub's call log show the stub ran. */
function stubEnv(): NodeJS.ProcessEnv {
  const env = Object.fromEntries(Object.entries(gitEnv()).filter(([key]) => key.toLowerCase() !== 'npm_execpath'))
  return { ...env, npm_execpath: path.join(sandbox, 'stub', 'npm-cli.js'), STUB_REGISTRY: path.join(sandbox, 'registry.json'), STUB_LOG: path.join(sandbox, 'npm-calls.log') }
}

function audit(revision: string[]): { status: number | null; stdout: string; stderr: string } {
  const r = spawnSync(process.execPath, [path.join(sandbox, 'scripts', 'refresh-dependabot-lock.mjs'), ...revision], { cwd: sandbox, encoding: 'utf8', env: stubEnv() })
  return { status: r.status, stdout: r.stdout, stderr: r.stderr }
}

const entry = (version: string, integrity: string, extra: Record<string, unknown> = {}) => ({ version, resolved: `https://registry.npmjs.org/x/-/x-${version}.tgz`, integrity, ...extra })
const lockOf = (packages: Record<string, unknown>) => ({ lockfileVersion: 3, packages: { '': { name: 'sandbox', version: '1.0.0' }, ...packages } })

beforeEach(() => {
  sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-audit-commit-'))
  home = path.join(sandbox, 'home')
  fs.mkdirSync(home)
  fs.writeFileSync(path.join(home, 'gitconfig'), '')
  fs.mkdirSync(path.join(sandbox, 'scripts'))
  for (const name of ['refresh-dependabot-lock.mjs', 'dependabot-body.mjs', 'lock-consistency.mjs', 'lock-audit.mjs', 'lock-libc.mjs', 'atomic-write.mjs']) fs.copyFileSync(path.join(repoRoot, 'scripts', name), path.join(sandbox, 'scripts', name))
  fs.mkdirSync(path.join(sandbox, 'node_modules', 'js-yaml'), { recursive: true })
  fs.writeFileSync(path.join(sandbox, 'node_modules', 'js-yaml', 'package.json'), JSON.stringify({ name: 'js-yaml', type: 'module', main: 'index.js' }))
  fs.writeFileSync(path.join(sandbox, 'node_modules', 'js-yaml', 'index.js'), "export function load() { return { updates: [{ 'package-ecosystem': 'npm', cooldown: { 'default-days': 7 } }] } }\n")
  fs.mkdirSync(path.join(sandbox, '.github'))
  fs.writeFileSync(path.join(sandbox, '.github', 'dependabot.yml'), 'unused: the stub js-yaml answers\n')
  fs.mkdirSync(path.join(sandbox, 'stub'))
  fs.writeFileSync(path.join(sandbox, 'stub', 'npm-cli.js'), STUB_NPM)
  fs.writeFileSync(path.join(sandbox, 'package.json'), JSON.stringify({ name: 'sandbox', version: '1.0.0' }))
  fs.writeFileSync(path.join(sandbox, '.gitignore'), 'node_modules\nhome\nstub\nregistry.json\nnpm-calls.log\n')
  git(['init', '-q', '-b', 'main'])
})

afterEach(() => {
  fs.rmSync(sandbox, { recursive: true, force: true })
})

/** A base lock with one package, then a commit on 2026-10-07 bumping it to 1.1.0. */
function bump(registry: Record<string, { integrity: string; publishedAt: string; libc?: string[] }>, newLock = lockOf({ 'node_modules/a': entry('1.1.0', 'sha512-new') })): string {
  fs.writeFileSync(path.join(sandbox, 'registry.json'), JSON.stringify(registry))
  commitLock(lockOf({ 'node_modules/a': entry('1.0.0', 'sha512-old') }), 'base', '2026-09-01T00:00:00Z')
  return commitLock(newLock, 'chore(deps): bump a', '2026-10-07T00:00:00Z')
}

describe('refresh-dependabot-lock --audit-commit', () => {
  it('passes a bump published before the cooldown with the integrity the registry serves, asking npm view once', () => {
    const sha = bump({ 'a@1.1.0': { integrity: 'sha512-new', publishedAt: '2026-09-20T00:00:00.000Z' } })
    const r = audit(['--audit-commit', sha])
    expect(r.stderr).toBe('')
    expect(r.status).toBe(0)
    expect(r.stdout).toContain('1 change(s) to package-lock.json, cooldown 7 days')
    expect(r.stdout).toContain('changed  node_modules/a 1.0.0 -> 1.1.0 (integrity changed)')
    expect(r.stdout).toContain('no violations')
    expect(fs.readFileSync(path.join(sandbox, 'npm-calls.log'), 'utf8')).toBe('a@1.1.0\n')
  })

  it('exits 1 naming a release published inside the cooldown', () => {
    const sha = bump({ 'a@1.1.0': { integrity: 'sha512-new', publishedAt: '2026-10-05T00:00:00.000Z' } })
    const r = audit(['--audit-commit', sha])
    expect(r.status).toBe(1)
    expect(r.stderr).toMatch(/cooldown: a@1\.1\.0 was published 2026-10-05/)
  })

  it('exits 1 naming an integrity the registry does not serve', () => {
    const sha = bump({ 'a@1.1.0': { integrity: 'sha512-other', publishedAt: '2026-09-20T00:00:00.000Z' } })
    const r = audit(['--audit-commit', sha])
    expect(r.status).toBe(1)
    expect(r.stderr).toContain('integrity: a@1.1.0 has integrity sha512-new in the lock but the registry serves sha512-other')
  })

  it('exits 1 when npm view fails for a package, rather than passing it unchecked', () => {
    const sha = bump({})
    const r = audit(['--audit-commit', sha])
    expect(r.status).toBe(1)
    expect(r.stderr).toContain('lookup: a@1.1.0 could not be checked against the registry')
    expect(fs.readFileSync(path.join(sandbox, 'npm-calls.log'), 'utf8')).toBe('a@1.1.0\n')
  })

  it('exits 1 for a lock that disagrees with itself even when every registry answer is fine', () => {
    const stale = lockOf({ 'node_modules/p': entry('2.0.0', 'sha512-p', { optionalDependencies: { c: '1.0.0' } }), 'node_modules/c': entry('2.0.0', 'sha512-c') })
    const sha = bump({ 'p@2.0.0': { integrity: 'sha512-p', publishedAt: '2026-09-20T00:00:00.000Z' }, 'c@2.0.0': { integrity: 'sha512-c', publishedAt: '2026-09-20T00:00:00.000Z' } }, stale)
    const r = audit(['--audit-commit', sha])
    expect(r.status).toBe(1)
    expect(r.stderr).toContain('inconsistent: node_modules/p declares optionalDependencies c@1.0.0')
  })

  describe('a commit that only touches libc', () => {
    // FORMAT-DERIVED from the b479903b/ab6545a34 pair in this repo's history: a Linux platform package whose entry differs between parent and commit only by the libc key.
    const linux = (extra: Record<string, unknown>) => lockOf({ 'node_modules/p': entry('1.0.0', 'sha512-p', { cpu: ['x64'], optional: true, os: ['linux'], ...extra }) })
    const registry = { 'p@1.0.0': { integrity: 'sha512-p', publishedAt: '2026-09-01T00:00:00.000Z', libc: ['glibc'] } }
    const commitPair = (before: unknown, after: unknown): string => {
      fs.writeFileSync(path.join(sandbox, 'registry.json'), JSON.stringify(registry))
      commitLock(before, 'base', '2026-09-01T00:00:00Z')
      return commitLock(after, 'chore(deps): touch libc', '2026-10-07T00:00:00Z')
    }

    it('exits 1 for a strip of libc the registry declares, naming it', () => {
      const r = audit(['--audit-commit', commitPair(linux({ libc: ['glibc'] }), linux({}))])
      expect(r.status).toBe(1)
      expect(r.stdout).toContain('1 change(s) to package-lock.json')
      expect(r.stdout).toContain('libc     node_modules/p 1.0.0: ["glibc"] -> (none)')
      expect(r.stderr).toContain('libc-missing: p@1.0.0 lost its libc ["glibc"]')
    })

    it('exits 0 for a restore and does not call it unchanged', () => {
      const r = audit(['--audit-commit', commitPair(linux({}), linux({ libc: ['glibc'] }))])
      expect(r.status).toBe(0)
      expect(r.stdout).toContain('1 change(s) to package-lock.json')
      expect(r.stdout).not.toContain('unchanged')
      expect(r.stdout).toContain('libc     node_modules/p 1.0.0: (none) -> ["glibc"]')
    })

    it('says unchanged only for a commit that changed nothing', () => {
      fs.writeFileSync(path.join(sandbox, 'registry.json'), JSON.stringify(registry))
      commitLock(linux({ libc: ['glibc'] }), 'base', '2026-09-01T00:00:00Z')
      fs.writeFileSync(path.join(sandbox, 'package.json'), JSON.stringify({ name: 'sandbox', version: '1.0.1' }))
      const r = audit(['--audit-commit', commitLock(linux({ libc: ['glibc'] }), 'chore(deps): bump the root version', '2026-10-07T00:00:00Z')])
      expect(r.status).toBe(0)
      expect(r.stdout).toContain('package-lock.json is unchanged')
    })
  })

  it('refuses a missing revision and an option-shaped one without running anything', () => {
    bump({})
    expect(audit(['--audit-commit']).stderr).toContain('--audit-commit needs a commit')
    expect(audit(['--audit-commit', '--help']).status).toBe(1)
    const unknown = audit(['--audit-commit', 'no-such-ref'])
    expect(unknown.status).toBe(1)
    expect(unknown.stderr).toContain('cannot read package-lock.json at no-such-ref')
    expect(fs.existsSync(path.join(sandbox, 'npm-calls.log'))).toBe(false)
  })

  // CAPTURE: review line copied from commit 378497776 body; other bodies HAND-DERIVED.
  describe('a cooldown-young package whose commit body records its advisory review', () => {
    const REVIEW = 'cross-spawn 7.0.6 to 7.1.0 fixes GHSA-ghv9-86vm-4v8m (Windows batch-file argument escape); it arrives through eslint.'
    /** Base lock at cross-spawn 7.0.6; the commit moves it to 7.1.0, published at `publishedAt`. */
    function reviewed(publishedAt: string, message: string): string {
      fs.writeFileSync(path.join(sandbox, 'registry.json'), JSON.stringify({ 'cross-spawn@7.1.0': { integrity: 'sha512-cs', publishedAt } }))
      commitLock(lockOf({ 'node_modules/cross-spawn': entry('7.0.6', 'sha512-old') }), 'base', '2026-11-01T00:00:00Z')
      return commitLock(lockOf({ 'node_modules/cross-spawn': entry('7.1.0', 'sha512-cs') }), message, '2026-12-01T12:00:00Z')
    }

    it('accepts a release at least two days old whose body names a GHSA or CVE id, and prints the line', () => {
      const sha = reviewed('2026-11-28T18:48:48.179Z', `chore(deps): take cross-spawn 7.1.0\n\n${REVIEW}`)
      const r = audit(['--audit-commit', sha])
      expect(r.stderr).toBe('')
      expect(r.status).toBe(0)
      expect(r.stdout).toContain(`review cross-spawn@7.1.0 published 2026-11-28T18:48:48.179Z, accepted by: ${REVIEW}`)
      expect(r.stdout).toContain('no violations')
      const cve = reviewed('2026-11-28T18:48:48.179Z', 'chore(deps): take cross-spawn 7.1.0\n\ncross-spawn 7.1.0 fixes CVE-2026-40123')
      expect(audit(['--audit-commit', cve]).status).toBe(0)
    })

    it('accepts exactly two days old and still refuses one second younger', () => {
      expect(audit(['--audit-commit', reviewed('2026-11-29T12:00:00.000Z', REVIEW)]).status).toBe(0)
      const younger = audit(['--audit-commit', reviewed('2026-11-29T12:00:01.000Z', REVIEW)])
      expect(younger.status).toBe(1)
      expect(younger.stderr).toContain('cooldown: cross-spawn@7.1.0 was published 2026-11-29T12:00:01.000Z')
    })

    it('still refuses a young release with no advisory id, an id naming another package, or a short id', () => {
      expect(audit(['--audit-commit', reviewed('2026-11-28T18:48:48.179Z', 'chore(deps): bump cross-spawn')]).status).toBe(1)
      const other = reviewed('2026-11-28T18:48:48.179Z', 'chore(deps): bump cross-spawn\n\nws 8.21.3 to 8.23.0 fixes GHSA-37g9-w4hg-h9qr')
      expect(audit(['--audit-commit', other]).status).toBe(1)
      const short = reviewed('2026-11-28T18:48:48.179Z', 'chore(deps): bump cross-spawn\n\ncross-spawn 7.1.0 fixes GHSA-ghv9-86vm')
      expect(audit(['--audit-commit', short]).status).toBe(1)
    })
  })

  describe('a package-lock.json the commit changes below the root', () => {
    // HAND-DERIVED: dates set per row; expected lines follow the cooldown rule, not captured npm output.
    /** Empty root lock; the commit moves sub/'s lock to cross-spawn 7.1.0 published at `publishedAt`. */
    function nestedBump(publishedAt: string): string {
      fs.writeFileSync(path.join(sandbox, 'registry.json'), JSON.stringify({ 'cross-spawn@7.1.0': { integrity: 'sha512-cs', publishedAt } }))
      commitLock(lockOf({}), 'base root', '2026-11-01T00:00:00Z')
      commitLock(lockOf({ 'node_modules/cross-spawn': entry('7.0.6', 'sha512-old') }), 'base nested', '2026-11-01T00:00:00Z', 'sub/package-lock.json')
      fs.writeFileSync(path.join(sandbox, 'sub', 'package.json'), JSON.stringify({ name: 'sub', version: '1.0.0' }))
      return commitLock(lockOf({ 'node_modules/cross-spawn': entry('7.1.0', 'sha512-cs') }), 'chore(deps): bump cross-spawn in sub', '2026-12-01T12:00:00Z', 'sub/package-lock.json')
    }

    it('judges a young package in the nested lock, naming the lock in the violation', () => {
      const r = audit(['--audit-commit', nestedBump('2026-11-28T18:48:48.179Z')])
      expect(r.status).toBe(1)
      expect(r.stderr).toContain('cooldown: sub/package-lock.json: cross-spawn@7.1.0 was published 2026-11-28T18:48:48.179Z')
    })

    it('passes an old nested bump and reports the nested lock as changed', () => {
      const r = audit(['--audit-commit', nestedBump('2026-09-20T00:00:00.000Z')])
      expect(r.status).toBe(0)
      expect(r.stdout).toContain('1 change(s) to sub/package-lock.json, cooldown 7 days')
      expect(fs.readFileSync(path.join(sandbox, 'npm-calls.log'), 'utf8')).toBe('cross-spawn@7.1.0\n')
    })

    /** Commits the removal of `file` and returns the new sha; the same commit shape as commitLock. */
    function commitDeletion(file: string, message: string, date: string): string {
      git(['rm', '-q', file])
      const result = spawnSync('git', ['-c', `core.hooksPath=${path.join(home, 'no-hooks')}`, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', message], { cwd: sandbox, env: { ...gitEnv(), GIT_COMMITTER_DATE: date, GIT_AUTHOR_DATE: date }, encoding: 'utf8' })
      if (result.status !== 0) throw new Error(`commit ${message}: ${result.stderr}`)
      return git(['rev-parse', 'HEAD']).trim()
    }

    // Provenance: HAND-DERIVED: a deleted lock (status D) removes packages and adds none, so no version is judged and no lookup runs.
    it('skips a nested lock that the commit deletes, naming it, with no registry lookup', () => {
      commitLock(lockOf({}), 'base root', '2026-11-01T00:00:00Z')
      commitLock(lockOf({ 'node_modules/cross-spawn': entry('7.0.6', 'sha512-old') }), 'base nested', '2026-11-01T00:00:00Z', 'sub/package-lock.json')
      const deleted = commitDeletion('sub/package-lock.json', 'chore(deps): drop sub lock', '2026-12-01T12:00:00Z')
      const r = audit(['--audit-commit', deleted])
      expect(r.status).toBe(0)
      expect(r.stdout).toContain('sub/package-lock.json was deleted, not audited')
      expect(fs.existsSync(path.join(sandbox, 'npm-calls.log'))).toBe(false)
    })
  })
})
