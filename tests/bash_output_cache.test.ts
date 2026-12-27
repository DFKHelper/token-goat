import { storedBashOutput } from './helpers/canned_git.js'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { execFileSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { getBashOutput, storeBashOutputResultSync, type BashOutputEntry,isGitMutableCommand, isDirListingCommand, isEnvProbeCommand, isDepListCommand, isNpxCommand, isScopedGitStatusOrDiffStatCommand, isGitPushCommand, isLintCommand, isNpmRunScriptCommand, isCatCommand, normalizeCommandForCacheKey, commandHash, commandHashSync, bashOutputIdSync, depLockfileFingerprint, computeBashFingerprints, isBashEntryStale, summarizeOutputDelta } from '../src/bash_output_cache.js'
import { getMonitoringRecallHint, isDevServerCommand, isTestRunnerCommand } from '../src/hints/lang_patterns.js'
import { clearModuleCaches } from '../src/reset.js'
import { DEFAULT_MAX_AGE_MS, tokenGoatHome } from '../src/disk_cache.js'
import { likeSearchForTesting } from '../src/recall_index.js'
import type * as DiskCacheModule from '../src/disk_cache.js'
import type * as UtilModule from '../src/util.js'
import { KILLED_GIT, STATUS_A_MODIFIED, cannedFingerprintAnswer, cannedGit, cannedNoRepository } from './helpers/canned_git.js'
import type { CannedGit } from './helpers/canned_git.js'

// Seam over the git calls that fingerprint a repository (src/bash_output_cache.ts::gitStateFingerprintSync): while `canned` holds a state, those two calls are answered from it (tests/helpers/canned_git.ts), so a row about what the cache does with a known repository state never waits on a real git finishing inside GIT_STATE_TIMEOUT_MS, which a killed git reads as 'unknown' and so as stale. `killed` answers every other git call as killed at its bound, so a canned row that still reached for a real git would fail at once instead of only on a loaded machine. With both unset every call runs for real.
const seam = vi.hoisted(() => ({ canned: null as CannedGit | null, killed: false }))

// Returns the boolean storeBlob returns when it refuses a write, so only the refusal is simulated (HAND-DERIVED).
const refusal = vi.hoisted(() => ({ blob: false }))

vi.mock('../src/disk_cache.js', async (importOriginal) => {
  const actual = await importOriginal<typeof DiskCacheModule>()
  return { ...actual, storeBlob: (...args: Parameters<typeof actual.storeBlob>) => (refusal.blob ? false : actual.storeBlob(...args)) }
})

describe('storeBashOutputResultSync when the store refuses the copy', () => {
  it('leaves no in-memory entry under an id that cannot recall', () => {
    refusal.blob = true
    try {
      const { id, persisted } = storeBashOutputResultSync('echo refused-copy-w96', 'refused body', 0, null)
      expect(persisted).toBe(false)
      expect(getBashOutput(id)).toBeNull()
    } finally {
      refusal.blob = false
    }
  })
})

vi.mock('../src/util.js', async (importOriginal) => {
  const actual = await importOriginal<typeof UtilModule>()
  return {
    ...actual,
    runGit: (args: string[], opts?: Parameters<typeof actual.runGit>[1]) => (seam.canned === null ? null : cannedFingerprintAnswer(seam.canned, opts?.cwd, args)) ?? (seam.killed ? KILLED_GIT : actual.runGit(args, opts)),
  }
})

// Provenance: FORMAT-DERIVED, the `?? b.txt` plus NUL entry that tests/helpers/canned_git.ts records as captured from `git status --porcelain -z --untracked-files=all` (git 2.53.0.windows.1), with the path of the file the row creates.
const STATUS_NEW_UNTRACKED = '?? new-file.txt\0'

function installCanned(state: CannedGit): CannedGit {
  seam.canned = state
  seam.killed = true
  return state
}

beforeEach(() => {
  clearModuleCaches()
})

afterEach(() => {
  clearModuleCaches()
  seam.canned = null
  seam.killed = false
})

describe('isGitMutableCommand', () => {
  it('detects git diff/status', () => {
    expect(isGitMutableCommand('git diff')).toBe(true)
    expect(isGitMutableCommand('git status')).toBe(true)
  })

  it('rejects immutable commands', () => {
    expect(isGitMutableCommand('git show abc123')).toBe(false)
  })
})

describe('isScopedGitStatusOrDiffStatCommand (Bug D regression)', () => {
  it('accepts a scoped git status', () => {
    expect(isScopedGitStatusOrDiffStatCommand('git status --porcelain -- a.txt')).toBe(true)
    expect(isScopedGitStatusOrDiffStatCommand('git status -- src/foo.ts')).toBe(true)
  })

  it('accepts a scoped git diff --stat', () => {
    expect(isScopedGitStatusOrDiffStatCommand('git diff --stat -- a.txt')).toBe(true)
    expect(isScopedGitStatusOrDiffStatCommand('git diff --stat HEAD -- a.txt')).toBe(true)
  })

  it('rejects an unscoped git status (no `-- <path>`)', () => {
    expect(isScopedGitStatusOrDiffStatCommand('git status')).toBe(false)
    expect(isScopedGitStatusOrDiffStatCommand('git status --porcelain')).toBe(false)
  })

  it('rejects a scoped git diff without --stat (full diff, not the compact summary)', () => {
    expect(isScopedGitStatusOrDiffStatCommand('git diff -- a.txt')).toBe(false)
    expect(isScopedGitStatusOrDiffStatCommand('git diff HEAD -- a.txt')).toBe(false)
  })

  it('rejects unrelated git subcommands', () => {
    expect(isScopedGitStatusOrDiffStatCommand('git log -- a.txt')).toBe(false)
    expect(isScopedGitStatusOrDiffStatCommand('git show HEAD -- a.txt')).toBe(false)
  })
})

describe('git leading options before the subcommand (git -C <dir>, git -c k=v)', () => {
  it('reads the push behind -C, repeated -C, quoted -C, -c, and --git-dir forms', () => {
    expect(isGitPushCommand('git push')).toBe(true)
    expect(isGitPushCommand('git -C dir push')).toBe(true)
    expect(isGitPushCommand('git -C a -C b push')).toBe(true)
    expect(isGitPushCommand('git -C "dir with space" push')).toBe(true)
    expect(isGitPushCommand('git -c x=y -C dir push --force')).toBe(true)
    expect(isGitPushCommand('git --git-dir=.git -C dir push origin main')).toBe(true)
    expect(isGitPushCommand('git --git-dir .git push')).toBe(true)
  })

  it('reads a status or diff behind -C as the same mutable command as the plain form', () => {
    expect(isGitMutableCommand('git status')).toBe(true)
    expect(isGitMutableCommand('git -C dir status')).toBe(true)
    expect(isGitMutableCommand('git -C dir diff --stat')).toBe(true)
    expect(isGitMutableCommand('git -c x=y -C "dir with space" status --porcelain')).toBe(true)
    expect(isGitPushCommand('git -C dir status')).toBe(false)
  })

  it('does not classify another subcommand, a longer word, or a bare -C behind -C', () => {
    expect(isGitPushCommand('git -C dir pull')).toBe(false)
    expect(isGitPushCommand('git -C dir pusher')).toBe(false)
    expect(isGitMutableCommand('git -C dir log')).toBe(false)
    expect(isGitMutableCommand('git -C dir statuses')).toBe(false)
    expect(isGitMutableCommand('git -C dir')).toBe(false)
    expect(isGitPushCommand('echo git -C dir push')).toBe(false)
  })

  it('reads the push and status behind leading environment assignments, quoted values included', () => {
    expect(isGitPushCommand('FOO=1 git push')).toBe(true)
    expect(isGitPushCommand('FOO=1 BAR="x y" git -C d push')).toBe(true)
    expect(isGitMutableCommand('FOO=1 git -C d status')).toBe(true)
    expect(isGitMutableCommand('FOO=1 git status')).toBe(true)
  })

  it('does not read a git word that an environment assignment merely precedes as the git command', () => {
    expect(isGitPushCommand('FOO=1 echo git push')).toBe(false)
    expect(isGitMutableCommand('FOO=1 echo git status')).toBe(false)
  })

  it('fingerprints the repository a -C named behind an environment assignment', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-git-env-'))
    try {
      const cwdRepo = path.join(root, 'cwd-repo')
      const otherRepo = path.join(root, 'other repo')
      for (const dir of [cwdRepo, otherRepo]) {
        fs.mkdirSync(dir)
        execFileSync('git', ['init', '-q'], { cwd: dir })
        fs.writeFileSync(path.join(dir, 'a.txt'), 'one\n')
        execFileSync('git', ['add', 'a.txt'], { cwd: dir })
        execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-q', '-m', 'init'], { cwd: dir })
      }
      const cmd = 'FOO=1 git -C "../other repo" status -- a.txt'
      const before = commandHashSync(cmd, cwdRepo)
      expect(commandHashSync(cmd, cwdRepo), 'an unchanged repository hashes the same command identically').toBe(before)
      fs.writeFileSync(path.join(otherRepo, 'a.txt'), 'two\n')
      expect(commandHashSync(cmd, cwdRepo)).not.toBe(before)
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

  it('scopes a status or --stat diff behind -C, and still rejects a full diff behind -C', () => {
    expect(isScopedGitStatusOrDiffStatCommand('git -C dir status -- a.txt')).toBe(true)
    expect(isScopedGitStatusOrDiffStatCommand('git -C dir diff --stat -- a.txt')).toBe(true)
    expect(isScopedGitStatusOrDiffStatCommand('git -C dir diff -- a.txt')).toBe(false)
    expect(isScopedGitStatusOrDiffStatCommand('git -C dir status')).toBe(false)
  })

  it('fingerprints the repository a relative -C names, not the cwd repository', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-git-c-'))
    try {
      const cwdRepo = path.join(root, 'cwd-repo')
      const otherRepo = path.join(root, 'other repo')
      for (const dir of [cwdRepo, otherRepo]) {
        fs.mkdirSync(dir)
        execFileSync('git', ['init', '-q'], { cwd: dir })
        fs.writeFileSync(path.join(dir, 'a.txt'), 'one\n')
        execFileSync('git', ['add', 'a.txt'], { cwd: dir })
        execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-q', '-m', 'init'], { cwd: dir })
      }
      const cmd = 'git -C "../other repo" status -- a.txt'
      const before = commandHashSync(cmd, cwdRepo)
      expect(commandHashSync(cmd, cwdRepo), 'an unchanged repository hashes the same command identically').toBe(before)
      fs.writeFileSync(path.join(otherRepo, 'a.txt'), 'two\n')
      expect(commandHashSync(cmd, cwdRepo)).not.toBe(before)
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })
})

describe('isDirListingCommand', () => {
  it('detects ls variants', () => {
    expect(isDirListingCommand('ls')).toBe(true)
    expect(isDirListingCommand('eza --long')).toBe(true)
    expect(isDirListingCommand('dir')).toBe(true)
  })
})

describe('isEnvProbeCommand', () => {
  it('detects version checks', () => {
    expect(isEnvProbeCommand('node --version')).toBe(true)
    expect(isEnvProbeCommand('python -V')).toBe(true)
    expect(isEnvProbeCommand('which node')).toBe(true)
  })
})

describe('isNpxCommand', () => {
  it('detects npx version checks', () => {
    expect(isNpxCommand('npx --version')).toBe(true)
    expect(isNpxCommand('npx tsc --version')).toBe(true)
    expect(isNpxCommand('npx eslint --version')).toBe(true)
  })

  it('detects npx with optional --yes flag', () => {
    expect(isNpxCommand('npx --yes tsc --version')).toBe(true)
    expect(isNpxCommand('npx -y prettier --check src/')).toBe(true)
  })

  it('detects npx command executions', () => {
    expect(isNpxCommand('npx prettier --check src/')).toBe(true)
    expect(isNpxCommand('npx eslint src/')).toBe(true)
  })

  it('rejects mutable npx commands', () => {
    expect(isNpxCommand('npx npm install')).toBe(false)
    expect(isNpxCommand('npx something install')).toBe(false)
    expect(isNpxCommand('npx package add')).toBe(false)
    expect(isNpxCommand('npx dep remove')).toBe(false)
    expect(isNpxCommand('npx pkg update')).toBe(false)
  })
})

describe('isDepListCommand', () => {
  it('detects dependency commands', () => {
    expect(isDepListCommand('npm list')).toBe(true)
    expect(isDepListCommand('pip freeze')).toBe(true)
  })

  it('rejects install/add variants', () => {
    expect(isDepListCommand('npm install')).toBe(false)
  })
})

describe('normalizeCommandForCacheKey', () => {
  it('strips whitespace', () => {
    expect(normalizeCommandForCacheKey('  cat file  ')).toBe('cat file')
  })

  it('normalizes path separators', () => {
    expect(normalizeCommandForCacheKey('cat C:\\foo\\bar', 'ps')).toBe('cat C:/foo/bar')
  })

  it('strips ./ prefix', () => {
    expect(normalizeCommandForCacheKey('cat ./file')).toBe('cat file')
  })

  it('strips trailing /', () => {
    expect(normalizeCommandForCacheKey('ls src/')).toBe('ls src')
  })
})

describe('commandHash', () => {
  it('returns 16-char hex', async () => {
    const hash = await commandHash('ls', null)
    expect(hash).toMatch(/^[0-9a-f]{16}$/)
  })

  it('produces consistent hashes', async () => {
    const hash1 = await commandHash('ls', null)
    const hash2 = await commandHash('ls', null)
    expect(hash1).toBe(hash2)
  })
})

describe('storeBashOutput', () => {
  // The id was the command hash alone until a rerun with different output was shown to overwrite the body an already-emitted recall pointer described (tests/bash_recall_pointer_survives_rerun.test.ts). It is now bashOutputIdSync -- the command hash folded with the output -- and the command hash keeps resolving, through a redirect, to the newest entry for callers that know only the command.
  it('returns the content-addressed id, and leaves the command hash resolving to the same entry', async () => {
    const id = await storedBashOutput('echo hi', 'hi\n', 0)
    expect(id).toBe(bashOutputIdSync('echo hi', 'hi\n', null))
    expect(id).not.toBe(await commandHash('echo hi', null))
    expect(getBashOutput(await commandHash('echo hi', null))?.id).toBe(id)
  })

  it('gives a rerun with different output its own id, leaving the earlier entry recallable', async () => {
    const first = await storedBashOutput('echo hi', 'first\n', 0)
    const second = await storedBashOutput('echo hi', 'second\n', 0)
    expect(second).not.toBe(first)
    expect(getBashOutput(first)?.output).toBe('first\n')
    expect(getBashOutput(second)?.output).toBe('second\n')
    expect(getBashOutput(await commandHash('echo hi', null))?.output).toBe('second\n')
  })

  // Regression (secret-redaction bypass): storeBashOutput indexed the raw, pre-redaction output into both the in-memory _byId cache and the cache_recall table even though storeBlob() redacted the same text before writing it to disk -- a same-process getBashOutput() read, or `token-goat recall`/FTS search, could surface a secret the blob-store redaction was specifically built to strip.
  it('never surfaces a raw secret via in-memory getBashOutput or the recall table', async () => {
    const secret = 'AKIAIOSFODNN7EXAMPLE'
    const id = await storedBashOutput('deploy', `before ${secret} after`, 0)
    expect(getBashOutput(id)?.output).not.toContain(secret)
    const hits = likeSearchForTesting(secret, 'bash')
    expect(hits).toHaveLength(0)
  })

  // Regression: the command line itself can carry a secret too (e.g. a curl -H "Authorization: Bearer sk-ant-..." header), not just its output. storeBlob()'s whole-JSON redaction strips it from the on-disk blob, but entry.command (in-memory) and the recall index's label/content both bypassed that pass entirely for the command text specifically -- only the output half of this fix was ever applied.
  it('never surfaces a raw secret embedded in the command itself', async () => {
    const secret = 'AKIAIOSFODNN7EXAMPLE'
    const id = await storedBashOutput(`curl -H "Authorization: Bearer ${secret}" https://example.com`, 'ok', 0)
    expect(getBashOutput(id)?.command).not.toContain(secret)
    const hits = likeSearchForTesting(secret, 'bash')
    expect(hits).toHaveLength(0)
  })
})

describe('retrieval', () => {
  it('getBashOutput retrieves the full entry by id', async () => {
    const id = await storedBashOutput('pytest', 'all passed', 0)
    const entry = getBashOutput(id)
    expect(entry).not.toBeNull()
    expect(entry?.command).toBe('pytest')
    expect(entry?.output).toBe('all passed')
    expect(entry?.exitCode).toBe(0)
    expect(entry?.sizeBytes).toBe(Buffer.byteLength('all passed', 'utf-8'))
    expect(entry?.storedAt).toBeGreaterThan(0)
  })

  it('getBashOutput returns null for an unknown id', () => {
    expect(getBashOutput('0000000000000000')).toBeNull()
  })

  it('captures a non-zero exit code', async () => {
    const id = await storedBashOutput('false', '', 1)
    expect(getBashOutput(id)?.exitCode).toBe(1)
  })
})

describe('TTL expiry (regression: getBashOutput had no read-time staleness check, unlike getWebOutput)', () => {
  it('getBashOutput returns null for stale disk entries beyond DEFAULT_MAX_AGE_MS', async () => {
    const id = await storedBashOutput('echo stale-check', 'stale-content', 0)

    const blobPath = path.join(tokenGoatHome(), 'bash_outputs', `${id}.json`)
    const expiredTime = (Date.now() - DEFAULT_MAX_AGE_MS - 1000) / 1000
    fs.utimesSync(blobPath, expiredTime, expiredTime)

    // Clear the in-memory cache so the next read must hit disk and re-check age.
    clearModuleCaches()

    expect(getBashOutput(id)).toBeNull()
  })
})

describe('coerceBashEntry disk-blob validation (mutation-testing gap)', () => {
  // Regression: loadBlob's own docstring says "the caller validates the parsed shape" -- coerceBashEntry is that validator, gating every field the disk blob must carry (id/command/output/exitCode/storedAt/sizeBytes) behind a typeof check before trusting it. No test exercised a blob missing one of those required fields (e.g. written by a stale on-disk format, or hand- corrupted), so a mutation dropping one field's check from the guard still passed the full suite. A blob missing a required field must be rejected (getBashOutput -> null), not silently coerced with an undefined field.
  it('getBashOutput returns null when the persisted blob is missing a required field', async () => {
    const id = await storedBashOutput('echo placeholder', 'placeholder', 0)
    const blobPath = path.join(tokenGoatHome(), 'bash_outputs', `${id}.json`)
    const malformed = JSON.parse(fs.readFileSync(blobPath, 'utf8')) as Record<string, unknown>
    delete malformed['sizeBytes']
    fs.writeFileSync(blobPath, JSON.stringify(malformed))

    clearModuleCaches()

    expect(getBashOutput(id)).toBeNull()
  })
})

describe('depLockfileFingerprint', () => {
  it('returns null when cwd is null', async () => {
    const result = await depLockfileFingerprint('npm ls', null)
    expect(result).toBeNull()
  })

  it('returns null when command has no leading token', async () => {
    const result = await depLockfileFingerprint('', '/path/to/project')
    expect(result).toBeNull()
  })

  it('returns null when first token is just whitespace', async () => {
    const result = await depLockfileFingerprint('   ', '/path/to/project')
    expect(result).toBeNull()
  })

  it('returns null when no matching lockfile found', async () => {
    const result = await depLockfileFingerprint('npm ls', '/nonexistent/path')
    expect(result).toBeNull()
  })

  // Regression (mutation-testing gap): DEP_LOCKFILES['npm'] lists two candidate lockfiles (package-lock.json, then yarn.lock as a fallback). No test exercised the fallback itself -- a mutation that returned null on the first missing candidate instead of trying the next one still passed the full suite.
  it('falls back to the next candidate lockfile when the first is absent', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-lockfile-fallback-'))
    try {
      // No package-lock.json here -- only the fallback candidate.
      fs.writeFileSync(path.join(tmpDir, 'yarn.lock'), '# yarn lockfile v1\n')
      const result = await depLockfileFingerprint('npm ls', tmpDir)
      expect(result).not.toBeNull()
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })
})

describe('reset', () => {
  it('clearModuleCaches drops in-memory entries; getBashOutput reads through to the persisted blob', async () => {
    const id = await storedBashOutput('echo gone', 'gone', 0)
    clearModuleCaches()
    // The in-memory map was cleared, but the content is intentionally persisted so a later (separate) process can recall it — getBashOutput reads through.
    expect(getBashOutput(id)?.output).toBe('gone')
    // A never-stored id stays null (no lingering state after the reset).
    expect(getBashOutput('ffffffffffffffff')).toBeNull()
  })
})

describe('extractLsTarget cwd resolution (m32 regression)', () => {
  it('resolves the ls target against the command cwd, not process.cwd()', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-lstarget-'))
    const subDir = path.join(tmpDir, 'sub')
    fs.mkdirSync(subDir)
    try {
      const hash1 = await commandHash('ls sub', tmpDir)
      expect(await commandHash('ls sub', tmpDir), 'an unchanged directory hashes the same command identically').toBe(hash1)

      // Add a file to the subdirectory. This is only observable in the hash if the dir-state fingerprint is computed against `resolve(tmpDir, 'sub')` (the command's own cwd) -- resolving against `process.cwd()` instead (the test runner's real cwd, which has no 'sub' dir) would fingerprint as null both times and the hash would stay identical regardless of what happens to `subDir`.
      fs.writeFileSync(path.join(subDir, 'new-file.txt'), 'new\n')

      const hash2 = await commandHash('ls sub', tmpDir)
      expect(hash2).not.toBe(hash1)
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })
})

describe('normalizeCommandForCacheKey — quote-aware normalization (M41 regression)', () => {
  it('does not collapse whitespace runs inside a double-quoted argument', () => {
    const a = normalizeCommandForCacheKey('echo "a   b"')
    const b = normalizeCommandForCacheKey('echo "a b"')
    // Two genuinely different commands (different quoted content) must not collapse to the same normalized cache key.
    expect(a).not.toBe(b)
    expect(a).toBe('echo "a   b"')
    expect(b).toBe('echo "a b"')
  })

  it('does not collapse whitespace runs inside a single-quoted argument', () => {
    const a = normalizeCommandForCacheKey("echo 'a   b'")
    const b = normalizeCommandForCacheKey("echo 'a b'")
    expect(a).not.toBe(b)
    expect(a).toBe("echo 'a   b'")
    expect(b).toBe("echo 'a b'")
  })

  it('does not rewrite a backslash to a forward slash inside a quoted argument', () => {
    const input = 'grep "a\\.b" file.txt'
    expect(normalizeCommandForCacheKey(input)).toBe(input)
  })

  it('still collapses whitespace and converts backslashes outside quotes', () => {
    expect(normalizeCommandForCacheKey('cat   C:\\foo\\bar', 'cmd')).toBe('cat C:/foo/bar')
  })

  it('still strips a leading ./ and trailing / from unquoted path tokens', () => {
    expect(normalizeCommandForCacheKey('cat ./file')).toBe('cat file')
    expect(normalizeCommandForCacheKey('ls src/')).toBe('ls src')
  })
})

describe('computeBashFingerprints / isBashEntryStale (M44 regression)', () => {
  it('never flags an entry with no stored fingerprints as stale', () => {
    const entry: BashOutputEntry = {
      id: 'x',
      command: 'echo hi',
      output: 'hi',
      exitCode: 0,
      storedAt: Date.now(),
      sizeBytes: 2,
    }
    expect(isBashEntryStale(entry, 'echo hi', null)).toBe(false)
  })

  // Regression (mutation-testing gap): computeBashFingerprints must return undefined, not an empty object, when no fingerprint kind matched. `{}` is truthy in JS, so storeBashOutput's `...(fingerprints ? { fingerprints } : {})` spread would still attach an empty `fingerprints: {}` to every entry -- a shape change no prior test caught because isBashEntryStale behaves identically for `{}` and `undefined`.
  it('returns undefined (not an empty object) for a command that matches no fingerprint kind', () => {
    expect(computeBashFingerprints('echo hi', null)).toBeUndefined()
    expect(computeBashFingerprints('echo hi', '/some/cwd')).toBeUndefined()
  })

  it('detects a stale dir-listing entry once the target directory changes', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-fp-dir-'))
    const subDir = path.join(tmpDir, 'sub')
    fs.mkdirSync(subDir)
    try {
      const fingerprints = computeBashFingerprints('ls sub', tmpDir)
      expect(fingerprints?.dir).toBeDefined()

      const entry: BashOutputEntry = {
        id: 'x',
        command: 'ls sub',
        output: 'file1\n',
        exitCode: 0,
        storedAt: Date.now(),
        sizeBytes: 6,
        fingerprints,
      }
      expect(isBashEntryStale(entry, 'ls sub', tmpDir)).toBe(false)

      fs.writeFileSync(path.join(subDir, 'new-file.txt'), 'new\n')

      expect(isBashEntryStale(entry, 'ls sub', tmpDir)).toBe(true)
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  it('detects a stale dep-list entry once the lockfile content changes', async () => {
    const git = installCanned(cannedNoRepository())
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-fp-lock-'))
    try {
      fs.writeFileSync(path.join(tmpDir, 'requirements.txt'), 'requests==2.0.0\n')
      const id = await storedBashOutput('pip freeze', 'requests==2.0.0\n', 0, tmpDir)
      const entry = getBashOutput(id)
      expect(entry?.fingerprints?.lockfile).toBeDefined()
      expect(git.served).toBeGreaterThan(0)
      expect(isBashEntryStale(entry!, 'pip freeze', tmpDir)).toBe(false)

      fs.writeFileSync(path.join(tmpDir, 'requirements.txt'), 'requests==3.0.0\n')
      expect(isBashEntryStale(entry!, 'pip freeze', tmpDir)).toBe(true)
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  // Regression: isNpmAuditCommand/isNpmOutdatedCommand (bash_output_cache.ts) had a purpose-built regex pattern and classifier each, but zero call sites anywhere -- npm audit/outdated results never got a lockfile fingerprint, so a cached `npm audit` run before `npm install` added a vulnerable package would be served as fresh forever after, with no invalidation signal.
  it.each(['npm audit', 'npm outdated'])(
    'detects a stale `%s` entry once package-lock.json changes',
    async (cmd) => {
      const git = installCanned(cannedNoRepository())
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-fp-npmaudit-'))
      try {
        fs.writeFileSync(path.join(tmpDir, 'package-lock.json'), '{"lockfileVersion": 1}\n')
        const id = await storedBashOutput(cmd, 'no issues found', 0, tmpDir)
        const entry = getBashOutput(id)
        expect(entry?.fingerprints?.lockfile).toBeDefined()
        expect(git.served).toBeGreaterThan(0)
        expect(isBashEntryStale(entry!, cmd, tmpDir)).toBe(false)

        fs.writeFileSync(path.join(tmpDir, 'package-lock.json'), '{"lockfileVersion": 2}\n')
        expect(isBashEntryStale(entry!, cmd, tmpDir)).toBe(true)
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true })
      }
    },
  )
})

let gitFixtureSeed: string

beforeAll(() => {
  gitFixtureSeed = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-fp-git-seed-'))
  fs.writeFileSync(path.join(gitFixtureSeed, 'a.txt'), 'one\n')
  const git = (args: string[]): void => {
    execFileSync('git', args, { cwd: gitFixtureSeed, stdio: 'ignore' })
  }
  git(['init'])
  git(['-c', 'core.hooksPath=/dev/null', 'add', '.'])
  // No auto-maintenance: it detaches and can still hold `.git/objects/maintenance.lock` when the seed is copied (see tests/helpers/git-repo.ts).
  git(['-c', 'user.email=t@t.t', '-c', 'user.name=t', '-c', 'core.hooksPath=/dev/null', '-c', 'maintenance.auto=false', 'commit', '-m', 'init'])
})

afterAll(() => {
  fs.rmSync(gitFixtureSeed, { recursive: true, force: true })
})

/** Clone a committed Git seed so each fingerprint case starts from isolated state. */
function initGitRepoWithFile(prefix: string): string {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  fs.cpSync(gitFixtureSeed, tmpDir, { recursive: true })
  return tmpDir
}

describe('gitStateFingerprintSync — uncommitted working-tree changes (M45 regression)', () => {
  it('flags a cached git-diff entry as stale once a tracked file is edited without staging', async () => {
    const git = installCanned(cannedGit())
    const tmpDir = initGitRepoWithFile('tg-fp-gitwt-')
    try {
      const id = await storedBashOutput('git diff', '', 0, tmpDir)
      const entry = getBashOutput(id)
      expect(entry?.fingerprints?.git).toBeDefined()
      expect(git.served).toBeGreaterThan(0)
      expect(isBashEntryStale(entry!, 'git diff', tmpDir)).toBe(false)

      // Edit a tracked file WITHOUT staging or committing -- HEAD sha and .git/index mtime are both untouched by this, so a fingerprint based only on those two never changes and the stale check misses the edit.
      fs.writeFileSync(path.join(tmpDir, 'a.txt'), 'two\n')
      git.status = STATUS_A_MODIFIED

      expect(isBashEntryStale(entry!, 'git diff', tmpDir)).toBe(true)
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  it('flags a cached git-status entry as stale once a new untracked file appears', async () => {
    const git = installCanned(cannedGit())
    const tmpDir = initGitRepoWithFile('tg-fp-gitwt-untracked-')
    try {
      const id = await storedBashOutput('git status', 'clean', 0, tmpDir)
      const entry = getBashOutput(id)
      expect(git.served).toBeGreaterThan(0)
      expect(isBashEntryStale(entry!, 'git status', tmpDir)).toBe(false)

      fs.writeFileSync(path.join(tmpDir, 'new-file.txt'), 'new\n')
      git.status = STATUS_NEW_UNTRACKED

      expect(isBashEntryStale(entry!, 'git status', tmpDir)).toBe(true)
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  // HAND-DERIVED: the porcelain each row's git answers with is what `git status --porcelain -z --untracked-files=all` prints for the files the row writes (the entry shape is the CAPTURE recorded in tests/helpers/canned_git.ts; tracked changes list before `??` entries). Rows 1, 3 and 4 leave it byte-identical, so only the content of the listed files tells the two trees apart; the second write differs in size, so the check holds whatever the filesystem's mtime granularity. Row 2 lists the second file, as the `=all` listing does. The two calls the fingerprint makes are answered from the canned state (a real git killed at GIT_STATE_TIMEOUT_MS reads as 'unknown', so as stale, which failed these rows on a loaded machine); the files are real and are stat'd for real.
  it.each([
    { name: 'an already-modified file is edited again', runIn: '.', status: ' M a.txt\0', statusAfter: ' M a.txt\0', before: (d: string) => fs.writeFileSync(path.join(d, 'a.txt'), 'two\n'), change: (d: string) => fs.writeFileSync(path.join(d, 'a.txt'), 'three three\n') },
    { name: 'a second file lands in an already-untracked folder', runIn: '.', status: '?? lib/one.ts\0', statusAfter: '?? lib/one.ts\0?? lib/two.ts\0', before: (d: string) => { fs.mkdirSync(path.join(d, 'lib')); fs.writeFileSync(path.join(d, 'lib', 'one.ts'), 'export const one = 1\n') }, change: (d: string) => fs.writeFileSync(path.join(d, 'lib', 'two.ts'), 'export const two = 2\n') },
    { name: 'a file in an already-untracked folder is edited again', runIn: '.', status: '?? lib/one.ts\0', statusAfter: '?? lib/one.ts\0', before: (d: string) => { fs.mkdirSync(path.join(d, 'lib')); fs.writeFileSync(path.join(d, 'lib', 'one.ts'), 'export const one = 1\n') }, change: (d: string) => fs.writeFileSync(path.join(d, 'lib', 'one.ts'), 'export const one = 11111\n') },
    { name: 'an already-modified file at the repository root is edited again while the command ran in a subfolder', runIn: 'sub', status: ' M a.txt\0?? sub/keep.txt\0', statusAfter: ' M a.txt\0?? sub/keep.txt\0', before: (d: string) => { fs.mkdirSync(path.join(d, 'sub')); fs.writeFileSync(path.join(d, 'sub', 'keep.txt'), 'k\n'); fs.writeFileSync(path.join(d, 'a.txt'), 'two\n') }, change: (d: string) => fs.writeFileSync(path.join(d, 'a.txt'), 'three three\n') },
  ])('flags a cached run of `npm test` as stale when $name', async ({ runIn, status, statusAfter, before, change }) => {
    const tmpDir = initGitRepoWithFile('tg-fp-gitwt-content-')
    const git = installCanned(cannedGit())
    git.root = tmpDir
    try {
      before(tmpDir)
      git.status = status
      const cwd = path.join(tmpDir, runIn)
      const id = await storedBashOutput('npm test', 'ok', 0, cwd)
      const entry = getBashOutput(id)
      expect(git.served, 'the canned git was never asked, so the row ran a real git').toBeGreaterThan(0)
      expect(isBashEntryStale(entry!, 'npm test', cwd)).toBe(false)

      change(tmpDir)
      git.status = statusAfter

      expect(isBashEntryStale(entry!, 'npm test', cwd)).toBe(true)
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })
})

describe('computeBashFingerprints coverage for common monitored commands (M46 regression)', () => {
  // The last four are FORMAT-DERIVED from each package manager's shipped source on this machine: npm's docs/content/commands/npm-test.md runs the package's "test" script, pnpm 10.33.0's help lists `test` as doing the same, and yarn 1.22.22's lib/cli.js hands a command it does not recognize to `run`, so `yarn test` is `yarn run test`. hooks_bash_post.ts stores a failing run of each for `token-goat failures`, and an entry stored with no fingerprint is never stale.
  it.each(['pytest', 'vitest run', 'jest', 'go test ./...', 'eslint src', 'ruff check', 'npm run build', 'git push origin main', 'tsc', 'npx tsc', 'make', 'cargo build', 'dotnet build', 'mvn package', 'vite build', 'npm test', 'yarn test', 'yarn run test', 'pnpm test', 'prettier --check .', 'npx prettier --write src', 'node scripts/lock-consistency.mjs', 'node ./scripts/merge-comments.mjs --check src/a.ts'])(
    'computes a git fingerprint for %s and flags it stale once a tracked file is edited',
    async (cmd) => {
      const git = installCanned(cannedGit())
      const tmpDir = initGitRepoWithFile('tg-fp-cov-')
      try {
        const id = await storedBashOutput(cmd, 'output', 0, tmpDir)
        const entry = getBashOutput(id)
        expect(entry?.fingerprints?.git).toBeDefined()
        expect(git.served).toBeGreaterThan(0)
        expect(isBashEntryStale(entry!, cmd, tmpDir)).toBe(false)

        fs.writeFileSync(path.join(tmpDir, 'a.txt'), 'two\n')
        git.status = STATUS_A_MODIFIED

        expect(isBashEntryStale(entry!, cmd, tmpDir)).toBe(true)
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true })
      }
    },
  )

  it('computes a file fingerprint for `cat <file>` and flags it stale once the file changes', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-fp-cat-'))
    try {
      const target = path.join(tmpDir, 'notes.txt')
      fs.writeFileSync(target, 'v1\n')
      const id = await storedBashOutput('cat notes.txt', 'v1\n', 0, tmpDir)
      const entry = getBashOutput(id)
      expect(entry?.fingerprints?.file).toBeDefined()
      expect(isBashEntryStale(entry!, 'cat notes.txt', tmpDir)).toBe(false)

      fs.writeFileSync(target, 'v2\n')

      expect(isBashEntryStale(entry!, 'cat notes.txt', tmpDir)).toBe(true)
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  // Regression: extractCatTarget/extractLsTarget naively split on whitespace, so a quoted path with a space (e.g. `cat "release notes.txt"`) resolved to the literal token `"release` -- a nonexistent path. Fingerprinting that bogus path fails silently, leaving the entry with NO file fingerprint at all, and isBashEntryStale treats a fingerprint-less entry as unconditionally fresh -- so the stale pre-edit content would be served forever.
  it('computes a file fingerprint for `cat "<quoted path with a space>"` and flags it stale once the file changes', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-fp-cat-quoted-'))
    try {
      const target = path.join(tmpDir, 'release notes.txt')
      fs.writeFileSync(target, 'v1\n')
      const id = await storedBashOutput('cat "release notes.txt"', 'v1\n', 0, tmpDir)
      const entry = getBashOutput(id)
      expect(entry?.fingerprints?.file).toBeDefined()
      expect(isBashEntryStale(entry!, 'cat "release notes.txt"', tmpDir)).toBe(false)

      fs.writeFileSync(target, 'v2\n')

      expect(isBashEntryStale(entry!, 'cat "release notes.txt"', tmpDir)).toBe(true)
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  // Regression (mutation-testing gap): tokenizeShellArgs handles both `"` and `'` as quote delimiters, but every existing quoted-path test here used double quotes only, so a mutation that dropped single-quote handling entirely still passed the full suite. A single-quoted path (a common POSIX-shell quoting style, e.g. `cat 'release notes.txt'`) must resolve identically to the double-quoted case.
  it('computes a file fingerprint for `cat \'<single-quoted path with a space>\'` and flags it stale once the file changes', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-fp-cat-squoted-'))
    try {
      const target = path.join(tmpDir, 'release notes.txt')
      fs.writeFileSync(target, 'v1\n')
      const id = await storedBashOutput("cat 'release notes.txt'", 'v1\n', 0, tmpDir)
      const entry = getBashOutput(id)
      expect(entry?.fingerprints?.file).toBeDefined()
      expect(isBashEntryStale(entry!, "cat 'release notes.txt'", tmpDir)).toBe(false)

      fs.writeFileSync(target, 'v2\n')

      expect(isBashEntryStale(entry!, "cat 'release notes.txt'", tmpDir)).toBe(true)
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  it('computes a dir fingerprint for `ls "<quoted dir with a space>"` and flags it stale once the dir changes', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-fp-ls-quoted-'))
    try {
      const target = path.join(tmpDir, 'my stuff')
      fs.mkdirSync(target)
      const id = await storedBashOutput('ls "my stuff"', '', 0, tmpDir)
      const entry = getBashOutput(id)
      expect(entry?.fingerprints?.dir).toBeDefined()
      expect(isBashEntryStale(entry!, 'ls "my stuff"', tmpDir)).toBe(false)

      fs.writeFileSync(path.join(target, 'new-file.txt'), 'new\n')

      expect(isBashEntryStale(entry!, 'ls "my stuff"', tmpDir)).toBe(true)
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  it('flags a dir stale for a new entry landing at the same mtime tick as the original listing (regression: the old mtime-only dir fingerprint silently kept serving the stale listing once two writes shared a dir mtime)', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-fp-ls-samemtime-'))
    try {
      const target = path.join(tmpDir, 'watched')
      fs.mkdirSync(target)
      const pinnedMtime = new Date('2026-01-01T00:00:00.000Z')
      fs.utimesSync(target, pinnedMtime, pinnedMtime)

      const id = await storedBashOutput('ls watched', '', 0, tmpDir)
      const entry = getBashOutput(id)
      expect(entry?.fingerprints?.dir).toBeDefined()
      expect(isBashEntryStale(entry!, 'ls watched', tmpDir)).toBe(false)

      fs.writeFileSync(path.join(target, 'new-file.txt'), 'new\n')
      fs.utimesSync(target, pinnedMtime, pinnedMtime)

      expect(isBashEntryStale(entry!, 'ls watched', tmpDir)).toBe(true)
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  it('detects the new command classes', () => {
    expect(isTestRunnerCommand('pytest')).toBe(true)
    expect(isTestRunnerCommand('vitest run')).toBe(true)
    expect(isTestRunnerCommand('jest')).toBe(true)
    expect(isTestRunnerCommand('go test ./...')).toBe(true)
    expect(isTestRunnerCommand('cat file')).toBe(false)

    expect(isLintCommand('eslint src')).toBe(true)
    expect(isLintCommand('ruff check')).toBe(true)
    expect(isLintCommand('cat file')).toBe(false)

    expect(isNpmRunScriptCommand('npm run build')).toBe(true)
    expect(isNpmRunScriptCommand('npm install')).toBe(false)

    expect(isGitPushCommand('git push origin main')).toBe(true)
    expect(isGitPushCommand('git pull')).toBe(false)

    expect(isCatCommand('cat file.txt')).toBe(true)
    expect(isCatCommand('catalog')).toBe(false)
  })
})

describe('a monitored dev-server run goes stale once the code changes (BE-17)', () => {
  // getMonitoringRecallHint offers a saved run of any command MONITORING_COMMAND_PATTERNS admits, and isBashEntryStale retires one only by a fingerprint computeBashFingerprints recorded, so a monitored command with no fingerprint is offered as fresh however much the code has changed since it ran.
  it.each([
    // PROVENANCE: FORMAT-DERIVED, vitejs/vite docs/guide/cli.md: `vite` (alias `vite dev`, `vite serve`), `vite build` and `vite optimize`, and the npx spelling the CAPTURE note in tests/monitoring_patterns.test.ts records for every jest/vitest run on this machine.
    'vite',
    'npx vite',
    'npx vite build',
    'vite optimize',
    'vite serve',
    // PROVENANCE: FORMAT-DERIVED, vercel/next.js docs/01-app/03-api-reference/06-cli/next.mdx (`next dev`, `next build`), nuxt/cli packages/nuxt-cli/src/commands/dev.ts, the Remix v2 CLI reference (`remix dev`) and withastro/astro packages/astro/src/cli/index.ts (`astro dev`).
    'npx next dev',
    'npx next build',
    'npx nuxt dev',
    'remix dev',
    'astro dev',
    // PROVENANCE: HAND-DERIVED, getMonitoringRecallHint trims before matching but storeBashOutputSync hands computeBashFingerprints the command as typed, so a space-led run is monitored and would reach the fingerprint gate untrimmed.
    '  npx vite',
  ])('%s is monitored and carries a git fingerprint that moves when a tracked file is edited', async (cmd) => {
    expect(getMonitoringRecallHint(cmd)).not.toBeNull()
    const git = installCanned(cannedGit())
    const tmpDir = initGitRepoWithFile('tg-fp-devserver-')
    try {
      const id = await storedBashOutput(cmd, 'ready in 312 ms', 0, tmpDir)
      const entry = getBashOutput(id)
      expect(entry?.fingerprints?.git).toBeDefined()
      expect(git.served).toBeGreaterThan(0)
      expect(isBashEntryStale(entry!, cmd, tmpDir)).toBe(false)

      fs.writeFileSync(path.join(tmpDir, 'a.txt'), 'two\n')
      git.status = STATUS_A_MODIFIED

      expect(isBashEntryStale(entry!, cmd, tmpDir)).toBe(true)
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  it.each([
    // PROVENANCE: FORMAT-DERIVED, `npm view vite-node bin` (a separate package from vite) and nuxt/cli packages/nuxt-cli/src/commands/devtools.ts: other tools whose names begin with a dev server's, which neither the monitoring list nor the fingerprint admits.
    'npx vite-node src/main.ts',
    'nuxt devtools enable',
  ])('%s is neither monitored nor fingerprinted as a dev server', (cmd) => {
    expect(getMonitoringRecallHint(cmd)).toBeNull()
    expect(isDevServerCommand(cmd)).toBe(false)
  })
})

describe('summarizeOutputDelta', () => {
  it('returns null when the outputs are byte-identical', () => {
    expect(summarizeOutputDelta('all good\n', 'all good\n')).toBeNull()
  })

  it('reports resolved/remaining counts when the prior output had issue lines', () => {
    const oldOutput = ['running suite', 'error: foo.ts:10 unexpected token', 'error: bar.ts:5 missing semicolon', ''].join('\n')
    const newOutput = ['running suite', 'error: bar.ts:5 missing semicolon', ''].join('\n')
    const delta = summarizeOutputDelta(oldOutput, newOutput)
    expect(delta).toBe('[token-goat: delta] 1 of 2 prior issues resolved; remaining: 1')
  })

  it('reports zero resolved when every issue line persists verbatim', () => {
    const oldOutput = ['error: still broken', ''].join('\n')
    const newOutput = ['error: still broken', 'an extra unrelated line', ''].join('\n')
    const delta = summarizeOutputDelta(oldOutput, newOutput)
    expect(delta).toBe('[token-goat: delta] 0 of 1 prior issues resolved; remaining: 1')
  })

  it('reports all resolved with zero remaining when every issue line is gone', () => {
    const oldOutput = ['warning: deprecated call', 'FAILED test_foo', ''].join('\n')
    const newOutput = ['all clean', ''].join('\n')
    const delta = summarizeOutputDelta(oldOutput, newOutput)
    expect(delta).toBe('[token-goat: delta] 2 of 2 prior issues resolved; remaining: 0')
  })

  it('counts resolved/remaining as a multiset, not a Set, when an issue line is duplicated', () => {
    const oldOutput = ['error: dup.ts:1 unexpected token', 'error: dup.ts:1 unexpected token', 'error: dup.ts:1 unexpected token', ''].join('\n')
    const newOutput = ['error: dup.ts:1 unexpected token', ''].join('\n')
    const delta = summarizeOutputDelta(oldOutput, newOutput)
    expect(delta).toBe('[token-goat: delta] 2 of 3 prior issues resolved; remaining: 1')
  })

  it('falls back to a line-count delta when the prior output has no issue-shaped lines', () => {
    const oldOutput = ['build complete', 'line2', ''].join('\n')
    const newOutput = ['build complete', 'line2', 'line3', ''].join('\n')
    const delta = summarizeOutputDelta(oldOutput, newOutput)
    expect(delta).toBe('[token-goat: delta] output changed: 3 -> 4 lines')
  })
})
