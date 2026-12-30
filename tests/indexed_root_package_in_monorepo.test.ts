/** A folder inside a project that was indexed at its git top level counts as indexed, and session start sweeps that top level; a separate repository nested under an indexed folder does not count. Fixture provenance: HAND-DERIVED. The layouts are the ones the cases name (a monorepo package with its own package.json, a repository cloned under another); the reminder wording is read from the shipped session-start output of the tree under test, asserted only by the phrase that asks the reader to index. */
import { execFileSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { closeAllDbs } from '../src/db.js'
import { normalizePath } from '../src/paths.js'
import { isIndexedRoot, recordIndexedRoot, recordedRootOf } from '../src/indexed_roots.js'
import { bundleTg, makeBundleProject, runBundle } from './helpers/bundle.js'

const GIT = ['-c', 'gc.auto=0', '-c', 'maintenance.auto=false']

function git(cwd: string, ...args: string[]): void {
  execFileSync('git', [...GIT, '-c', 'core.autocrlf=false', ...args], { cwd, stdio: 'ignore' })
}

function write(file: string, text = 'export function f(): number {\n  return 1\n}\n'): void {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, text)
}

describe('isIndexedRoot for a folder under a recorded root', () => {
  let top: string

  beforeEach(() => {
    top = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-indexed-pkg-')))
    git(top, 'init', '-q')
    write(path.join(top, 'packages', 'a', 'package.json'), '{"name":"a"}\n')
    write(path.join(top, 'packages', 'a', 'src', 'x.ts'))
    write(path.join(top, 'vendor', 'lib', 'y.ts'))
    git(path.join(top, 'vendor', 'lib'), 'init', '-q')
  })

  afterEach(() => {
    closeAllDbs()
    fs.rmSync(top, { recursive: true, force: true })
  })

  it('counts a package, and a folder in it, as indexed once the git top level is recorded', () => {
    expect(isIndexedRoot(path.join(top, 'packages', 'a'))).toBe(false)
    recordIndexedRoot(top)
    expect(isIndexedRoot(path.join(top, 'packages', 'a'))).toBe(true)
    expect(isIndexedRoot(path.join(top, 'packages', 'a', 'src'))).toBe(true)
    expect(recordedRootOf(path.join(top, 'packages', 'a'))).toBe(normalizePath(top))
  })

  it('does not count a separate repository nested inside the indexed folder', () => {
    recordIndexedRoot(top)
    expect(isIndexedRoot(path.join(top, 'vendor', 'lib'))).toBe(false)
    expect(recordedRootOf(path.join(top, 'vendor', 'lib'))).toBeUndefined()
  })

  it('does not count the top level because a package under it was recorded', () => {
    recordIndexedRoot(path.join(top, 'packages', 'a'))
    expect(isIndexedRoot(path.join(top, 'packages', 'a'))).toBe(true)
    expect(isIndexedRoot(top)).toBe(false)
  })

  it('does not count a package under a recorded top level when the package or the top level is blocked', () => {
    recordIndexedRoot(top)
    const pkg = path.join(top, 'packages', 'a')
    expect(isIndexedRoot(pkg, undefined, [])).toBe(true)
    expect(isIndexedRoot(pkg, undefined, [normalizePath(pkg)])).toBe(false)
    expect(isIndexedRoot(pkg, undefined, [normalizePath(top)])).toBe(false)
    expect(recordedRootOf(pkg, undefined, [normalizePath(top)])).toBeUndefined()
    expect(isIndexedRoot(pkg, undefined, [normalizePath(path.join(top, 'vendor'))])).toBe(true)
  })

  it('does not count an unindexed project, nor an undefined folder', () => {
    expect(isIndexedRoot(top)).toBe(false)
    expect(isIndexedRoot(undefined)).toBe(false)
  })
})

describe('session start in a package of an indexed monorepo (shipped bundle)', () => {
  function sessionStart(project: string, env: NodeJS.ProcessEnv, cwd: string): string {
    const input = JSON.stringify({ cwd, hook_event_name: 'SessionStart', source: 'startup' })
    const res = runBundle(['hook', 'session_start'], { cwd, env: { ...env, TOKEN_GOAT_RECONCILE_LISTING_DEADLINE_MS: '60000' }, input, timeout: 60000 })
    expect(res.status, 'the session_start hook must never fail the session').toBe(0)
    const parsed = JSON.parse(res.stdout === '' ? '{}' : res.stdout) as { hookSpecificOutput?: { additionalContext?: string } }
    return parsed.hookSpecificOutput?.additionalContext ?? ''
  }

  it('does not ask for an index and sweeps the top level, while an unindexed package still gets the reminder', () => {
    const { root, project, env } = makeBundleProject('tg-ss-pkg-')
    try {
      git(project, 'init', '-q')
      write(path.join(project, 'packages', 'a', 'package.json'), '{"name":"a"}\n')
      write(path.join(project, 'packages', 'a', 'a.ts'))
      write(path.join(project, 'packages', 'b', 'b.ts'))
      git(project, 'add', '.')
      expect(bundleTg(project, env, ['index', '.']).status).toBe(0)
      // A tracked file the index has not seen, outside the package: only a sweep of the top level can find it.
      write(path.join(project, 'packages', 'b', 'late.ts'), 'export function late(): number {\n  return 3\n}\n')
      git(project, 'add', '.')
      const inPackage = sessionStart(project, env, path.join(project, 'packages', 'a'))
      expect(inPackage).not.toContain('not indexed yet')
      expect(inPackage).toMatch(/1 file|late\.ts|reindex/i)

      const stranger = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-ss-pkg-other-')))
      try {
        write(path.join(stranger, 'package.json'), '{"name":"o"}\n')
        git(stranger, 'init', '-q')
        expect(sessionStart(stranger, env, stranger)).toContain('not indexed yet')
      } finally {
        fs.rmSync(stranger, { recursive: true, force: true })
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })
})
