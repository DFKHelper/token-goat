// Provenance: FORMAT-DERIVED. The repository layout the stamp reads is git's own: HEAD holds `ref: refs/heads/<name>` or a sha, a loose ref file holds the sha, packed-refs holds `<sha> <ref>` lines, a linked worktree's `.git` is a file `gitdir: <dir>` whose directory carries HEAD, index and a `commondir` file naming the main git directory (https://git-scm.com/docs/gitrepository-layout, https://git-scm.com/docs/git-worktree). The shas are HAND-DERIVED.
/** A recent complete sweep stands in for a new one only while the commit HEAD names and the git index file are the ones the sweep started from. */
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { closeAllDbs } from '../src/db.js'
import { readGitMark, sweptRecently, writeSweepStamp } from '../src/reconcile_stamp.js'

const SHA_A = 'a'.repeat(40)
const SHA_B = 'b'.repeat(40)

let tmp = ''
let dbPath = ''

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-stamp-git-'))
  dbPath = path.join(tmp, 'global.db')
})
afterEach(() => {
  closeAllDbs()
  fs.rmSync(tmp, { recursive: true, force: true })
})

/** A repository on `branch` at `sha`, its index stamped at `indexMs`. */
function makeRepo(name: string, branch: string, sha: string, indexMs: number): { root: string; gitDir: string } {
  const root = path.join(tmp, name)
  const gitDir = path.join(root, '.git')
  fs.mkdirSync(path.join(gitDir, 'refs', 'heads'), { recursive: true })
  fs.writeFileSync(path.join(gitDir, 'HEAD'), `ref: refs/heads/${branch}\n`)
  fs.writeFileSync(path.join(gitDir, 'refs', 'heads', branch), sha + '\n')
  fs.writeFileSync(path.join(gitDir, 'index'), 'x')
  fs.utimesSync(path.join(gitDir, 'index'), indexMs / 1000, indexMs / 1000)
  return { root, gitDir }
}

const switchTo = (gitDir: string, branch: string, sha: string): void => {
  fs.mkdirSync(path.join(gitDir, 'refs', 'heads'), { recursive: true })
  fs.writeFileSync(path.join(gitDir, 'refs', 'heads', branch), sha + '\n')
  fs.writeFileSync(path.join(gitDir, 'HEAD'), `ref: refs/heads/${branch}\n`)
}

describe('the sweep stamp and the git state', () => {
  it('is reused when nothing changed since the sweep started', () => {
    const { root } = makeRepo('repo', 'main', SHA_A, 1_700_000_000_000)
    writeSweepStamp(dbPath, root, 1000)
    expect(sweptRecently(root, dbPath, 2000)).toBe(true)
  })

  it('is not reused after a branch switch inside the window', () => {
    const { root, gitDir } = makeRepo('repo', 'main', SHA_A, 1_700_000_000_000)
    writeSweepStamp(dbPath, root, 1000)
    switchTo(gitDir, 'feature', SHA_B)
    expect(sweptRecently(root, dbPath, 2000)).toBe(false)
  })

  it('is not reused after a commit on the same branch', () => {
    const { root, gitDir } = makeRepo('repo', 'main', SHA_A, 1_700_000_000_000)
    writeSweepStamp(dbPath, root, 1000)
    switchTo(gitDir, 'main', SHA_B)
    expect(sweptRecently(root, dbPath, 2000)).toBe(false)
  })

  it('is not reused when only the index file changed', () => {
    const { root, gitDir } = makeRepo('repo', 'main', SHA_A, 1_700_000_000_000)
    writeSweepStamp(dbPath, root, 1000)
    const later = 1_700_000_100
    fs.utimesSync(path.join(gitDir, 'index'), later, later)
    expect(sweptRecently(root, dbPath, 2000)).toBe(false)
  })

  it('is not reused when the state read before the listing differs from the one now', () => {
    const { root, gitDir } = makeRepo('repo', 'main', SHA_A, 1_700_000_000_000)
    const before = readGitMark(root)
    switchTo(gitDir, 'feature', SHA_B)
    writeSweepStamp(dbPath, root, 1000, before)
    expect(sweptRecently(root, dbPath, 2000)).toBe(false)
  })

  it('reads a packed ref and a detached HEAD', () => {
    const { root, gitDir } = makeRepo('repo', 'main', SHA_A, 1_700_000_000_000)
    fs.rmSync(path.join(gitDir, 'refs', 'heads', 'main'))
    fs.writeFileSync(path.join(gitDir, 'packed-refs'), `# pack-refs\n${SHA_A} refs/heads/main\n`)
    expect(readGitMark(root)).toContain(SHA_A)
    fs.writeFileSync(path.join(gitDir, 'HEAD'), SHA_B + '\n')
    expect(readGitMark(root)).toContain(SHA_B)
  })

  it('sweeps again when the git state cannot be read', () => {
    const { root, gitDir } = makeRepo('repo', 'main', SHA_A, 1_700_000_000_000)
    writeSweepStamp(dbPath, root, 1000)
    fs.rmSync(path.join(gitDir, 'refs', 'heads', 'main'))
    expect(readGitMark(root)).toBeNull()
    expect(sweptRecently(root, dbPath, 2000)).toBe(false)
    writeSweepStamp(dbPath, root, 1000, null)
    switchTo(gitDir, 'main', SHA_A)
    expect(sweptRecently(root, dbPath, 2000)).toBe(false)
  })

  it('follows a linked worktree to its own HEAD and index', () => {
    const main = makeRepo('main-repo', 'main', SHA_A, 1_700_000_000_000)
    const wtGit = path.join(main.gitDir, 'worktrees', 'wt')
    fs.mkdirSync(wtGit, { recursive: true })
    fs.writeFileSync(path.join(wtGit, 'HEAD'), 'ref: refs/heads/main\n')
    fs.writeFileSync(path.join(wtGit, 'commondir'), '../..\n')
    fs.writeFileSync(path.join(wtGit, 'index'), 'x')
    const wtRoot = path.join(tmp, 'wt')
    fs.mkdirSync(wtRoot)
    fs.writeFileSync(path.join(wtRoot, '.git'), `gitdir: ${wtGit}\n`)
    writeSweepStamp(dbPath, wtRoot, 1000)
    expect(sweptRecently(wtRoot, dbPath, 2000)).toBe(true)
    fs.writeFileSync(path.join(wtGit, 'HEAD'), 'ref: refs/heads/other\n')
    fs.writeFileSync(path.join(main.gitDir, 'refs', 'heads', 'other'), SHA_B + '\n')
    expect(sweptRecently(wtRoot, dbPath, 2000)).toBe(false)
  })

  it('behaves as before outside a repository', () => {
    const root = path.join(tmp, 'plain')
    fs.mkdirSync(root)
    writeSweepStamp(dbPath, root, 1000)
    expect(sweptRecently(root, dbPath, 2000)).toBe(true)
    expect(sweptRecently(root, dbPath, 1000 + 6 * 60 * 1000)).toBe(false)
  })
})
