/** `listTrackedFiles` names a conflicted file once: `git ls-files` prints one line per merge stage (up to three). Fixture provenance: HAND-DERIVED. A real temporary repository is merged by real git commands so that both branches edit the same line; the three-lines-per-file listing is git's own (git-scm.com/docs/git-ls-files, "--stage" and "--unmerged"). */
import { execFileSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { listTrackedFiles } from '../src/repomap.js'

let root = ''

const git = (args: string[]): void => {
  execFileSync('git', ['-c', 'core.hooksPath=', '-c', 'core.autocrlf=false', ...args], { cwd: root, stdio: 'ignore', timeout: 30000 })
}

afterEach(() => {
  if (root !== '') fs.rmSync(root, { recursive: true, force: true })
  root = ''
})

describe('listTrackedFiles with an open merge conflict', () => {
  it('lists a conflicted file once and every other file once', () => {
    root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-tracked-once-')))
    git(['init', '-q', '-b', 'main'])
    git(['config', 'user.email', 'scratch@example.invalid'])
    git(['config', 'user.name', 'Scratch Tester'])
    fs.writeFileSync(path.join(root, 'c.ts'), 'a\nb\n')
    fs.writeFileSync(path.join(root, 'other.ts'), 'x\n')
    git(['add', '-A'])
    git(['commit', '-q', '-m', 'base'])
    git(['checkout', '-q', '-b', 'topic'])
    fs.writeFileSync(path.join(root, 'c.ts'), 'a\ntopic\n')
    git(['commit', '-q', '-am', 'topic'])
    git(['checkout', '-q', 'main'])
    fs.writeFileSync(path.join(root, 'c.ts'), 'a\nmain\n')
    git(['commit', '-q', '-am', 'main'])
    try {
      git(['merge', 'topic'])
    } catch {
      // A conflicting merge exits 1 and leaves the conflict in the index, which is the state under test.
    }
    const { files } = listTrackedFiles(root)
    const names = files.map((f) => path.basename(f)).sort()
    expect(names).toEqual(['c.ts', 'other.ts'])
  })
})
