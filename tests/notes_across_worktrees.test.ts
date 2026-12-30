/** Project notes belong to the repository, not to the folder a session happens to start in: a linked worktree and a nested package read and write the notes of the main checkout, while a nested repository, a submodule and a folder without git keep their own, and notes stored earlier under a worktree or nested root are still read. Provenance: FORMAT-DERIVED. A linked worktree's `.git` is a file `gitdir: <main>/.git/worktrees/<name>` whose `commondir` file names the shared `.git` directory (git-worktree(1), "DETAILS" and gitrepository-layout(5), `commondir`); a submodule's `.git` file points at `.git/modules/<name>`, which has no `commondir` (gitsubmodules(7)). The layouts are written by hand, since a hook must not start git. */
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { captureStdout } from './helpers/capture-stdout.js'
import { findProject } from '../src/project.js'
import { projectNotesFor, setEntry } from '../src/project_memory.js'
import { clearModuleCaches } from '../src/reset.js'
import { measurePayloads } from '../src/cli_payloads.js'
import { cmdNote } from '../src/text_commands.js'

let tmp: string

function dir(...parts: string[]): string {
  const p = path.join(tmp, ...parts)
  fs.mkdirSync(p, { recursive: true })
  return p
}

function file(p: string, text: string): void {
  fs.mkdirSync(path.dirname(p), { recursive: true })
  fs.writeFileSync(p, text)
}

/** A main checkout holding a `.git` directory, as `git init` leaves it. */
function mainCheckout(name: string): string {
  const root = dir(name)
  dir(name, '.git')
  return root
}

/** A linked worktree of `main`, laid out as `git worktree add` leaves it. */
function linkedWorktree(main: string, name: string): string {
  const wt = dir(name)
  const admin = dir(path.relative(tmp, main), '.git', 'worktrees', name)
  file(path.join(admin, 'commondir'), '../..\n')
  file(path.join(wt, '.git'), `gitdir: ${admin.replace(/\\/g, '/')}\n`)
  return wt
}

function hashOf(root: string): string {
  return findProject(root)!.hash
}

function inCwd<T>(cwd: string, fn: () => T): T {
  const spy = vi.spyOn(process, 'cwd').mockReturnValue(cwd)
  try {
    return fn()
  } finally {
    spy.mockRestore()
  }
}

function note(cwd: string, action: string, key?: string, value?: string): string {
  return inCwd(cwd, () => captureStdout(() => cmdNote(action, key, value, {})))
}

beforeEach(() => {
  clearModuleCaches()
  tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-notes-wt-')))
})

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true })
})

describe('notes of a linked worktree', () => {
  it('shows a note set in the main checkout at session start in a worktree', () => {
    const main = mainCheckout('main')
    const wt = linkedWorktree(main, 'wt1')
    note(main, 'set', 'finding', 'main checkout lesson')
    expect(projectNotesFor(wt)).toContain('main checkout lesson')
  })

  it('shows a note set in the worktree in the main checkout', () => {
    const main = mainCheckout('main')
    const wt = linkedWorktree(main, 'wt1')
    note(wt, 'set', 'finding', 'worktree lesson')
    expect(projectNotesFor(main)).toContain('worktree lesson')
  })

  it('keeps a main checkout\'s notes when the folder is moved, in the hook and in the note commands', () => {
    const before = mainCheckout('before')
    note(before, 'set', 'moved-lesson', 'kept after the move')
    const after = path.join(tmp, 'after')
    fs.renameSync(before, after)
    expect(projectNotesFor(after)).toContain('kept after the move')
    expect(note(after, 'get', 'moved-lesson').trim()).toBe('kept after the move')
  })

  it('keeps a moved folder\'s notes when only the note commands see it first', () => {
    const before = mainCheckout('before2')
    note(before, 'set', 'moved-lesson', 'kept for the command')
    const after = path.join(tmp, 'after2')
    fs.renameSync(before, after)
    expect(note(after, 'list')).toContain('kept for the command')
    expect(projectNotesFor(after)).toContain('kept for the command')
  })

  it('lists, gets and deletes the same notes the hook shows', () => {
    const main = mainCheckout('main')
    const wt = linkedWorktree(main, 'wt1')
    note(main, 'set', 'alpha', 'first lesson')
    expect(note(wt, 'list')).toContain('first lesson')
    expect(note(wt, 'get', 'alpha').trim()).toBe('first lesson')
    note(wt, 'unset', 'alpha')
    expect(projectNotesFor(main)).toBeNull()
    expect(note(main, 'list')).toContain('(no notes set)')
  })

  it('still reads a note stored earlier under the worktree root, and deletes it', () => {
    const main = mainCheckout('main')
    const wt = linkedWorktree(main, 'wt1')
    setEntry(hashOf(wt), 'old', 'stored under the worktree')
    expect(projectNotesFor(wt)).toContain('stored under the worktree')
    expect(note(wt, 'get', 'old').trim()).toBe('stored under the worktree')
    note(wt, 'unset', 'old')
    expect(projectNotesFor(wt)).toBeNull()
  })

  it('falls back to the worktree itself when its .git file is broken', () => {
    const main = mainCheckout('main')
    const wt = dir('wt-broken')
    file(path.join(wt, '.git'), 'gitdir: ' + path.join(tmp, 'missing').replace(/\\/g, '/') + '\n')
    note(main, 'set', 'finding', 'main only')
    expect(projectNotesFor(wt)).toBeNull()
    note(wt, 'set', 'own', 'worktree own')
    expect(projectNotesFor(wt)).toContain('worktree own')
    expect(projectNotesFor(main)).not.toContain('worktree own')
  })
})

describe('notes of a nested package', () => {
  it('shows a note set in a nested package at the repository root, and the reverse', () => {
    const main = mainCheckout('main')
    const pkg = dir('main', 'packages', 'app')
    file(path.join(pkg, 'package.json'), '{}')
    note(pkg, 'set', 'pkgnote', 'set inside the package')
    expect(projectNotesFor(main)).toContain('set inside the package')
    note(main, 'set', 'rootnote', 'set at the root')
    expect(projectNotesFor(pkg)).toContain('set at the root')
  })

  it('still reads a note stored earlier under the package root', () => {
    mainCheckout('main')
    const pkg = dir('main', 'packages', 'app')
    file(path.join(pkg, 'package.json'), '{}')
    setEntry(hashOf(pkg), 'old', 'stored under the package')
    expect(projectNotesFor(pkg)).toContain('stored under the package')
    expect(note(pkg, 'list')).toContain('stored under the package')
  })
})

describe('repositories that keep their own notes', () => {
  it('keeps a nested repository apart from the repository around it', () => {
    const main = mainCheckout('main')
    const inner = mainCheckout(path.join('main', 'vendor', 'inner'))
    note(main, 'set', 'outer', 'outer lesson')
    note(inner, 'set', 'inner', 'inner lesson')
    expect(projectNotesFor(inner)).toContain('inner lesson')
    expect(projectNotesFor(inner)).not.toContain('outer lesson')
    expect(projectNotesFor(main)).not.toContain('inner lesson')
  })

  it('keeps a submodule apart from its superproject', () => {
    const main = mainCheckout('main')
    const sub = dir('main', 'libs', 'sub')
    const modules = dir('main', '.git', 'modules', 'sub')
    file(path.join(sub, '.git'), `gitdir: ${modules.replace(/\\/g, '/')}\n`)
    note(main, 'set', 'outer', 'superproject lesson')
    note(sub, 'set', 'inner', 'submodule lesson')
    expect(projectNotesFor(sub)).toContain('submodule lesson')
    expect(projectNotesFor(sub)).not.toContain('superproject lesson')
    expect(projectNotesFor(main)).not.toContain('submodule lesson')
  })

  it('treats a folder without git as before', () => {
    const plain = dir('plain')
    file(path.join(plain, 'package.json'), '{}')
    note(plain, 'set', 'finding', 'plain lesson')
    expect(projectNotesFor(plain)).toContain('plain lesson')
    expect(note(plain, 'get', 'finding').trim()).toBe('plain lesson')
  })
})

describe('a root holding three cloned repositories', () => {
  for (const marker of ['.git', 'package.json']) {
    it(`keeps notes set before the clones appeared, root marked by ${marker}`, () => {
      const root = dir('workspace')
      if (marker === '.git') dir('workspace', '.git')
      else file(path.join(root, 'package.json'), '{}')
      note(root, 'set', 'early', 'set before the clones')
      for (const name of ['one', 'two', 'three']) mainCheckout(path.join('workspace', name))
      expect(projectNotesFor(root)).toContain('set before the clones')
      expect(note(root, 'get', 'early').trim()).toBe('set before the clones')
      const clone = path.join(root, 'two')
      expect(projectNotesFor(clone)).toBeNull()
      note(clone, 'set', 'own', 'clone lesson')
      expect(projectNotesFor(clone)).toContain('clone lesson')
      expect(projectNotesFor(clone)).not.toContain('set before the clones')
    })
  }
})

// HAND-DERIVED layouts as above; the reference is the notes block a session start in the same folder receives.
describe('the payload report reads the notes scope of note list', () => {
  const sessions = (): string => dir('sessions-empty')

  it('counts and probes a main-checkout note from a linked worktree', () => {
    const main = mainCheckout('main')
    file(path.join(main, 'src', 'a.ts'), 'export {}\n')
    const wt = linkedWorktree(main, 'wt1')
    note(main, 'set', 'finding', 'the parser lives in src/a.ts')
    const report = measurePayloads(wt, sessions())
    expect(report.sessionStart[1]?.note).toBe('1 note, every session start')
    expect(report.notes.map((n) => n.key)).toEqual(['finding'])
  })

  it('counts and probes a main-checkout note from a nested package', () => {
    const main = mainCheckout('main')
    file(path.join(main, 'src', 'a.ts'), 'export {}\n')
    const pkg = dir('main', 'packages', 'app')
    file(path.join(pkg, 'package.json'), '{}\n')
    note(main, 'set', 'finding', 'the parser lives in src/a.ts')
    const report = measurePayloads(pkg, sessions())
    expect(report.sessionStart[1]?.note).toBe('1 note, every session start')
    expect(report.notes.map((n) => n.key)).toEqual(['finding'])
  })
})
