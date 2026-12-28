/** `pack` reading the file list from stdin, fed by the real output of `git diff --name-only` run in a subfolder: git quotes a non-ASCII name and names every file from the repository root. */

import { execFileSync, spawnSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as path from 'node:path'

import { describe, expect, it } from 'vitest'

import { BUNDLE } from './helpers/bundle.js'
import { gitInitInto } from './helpers/git-repo.js'
import { indexableDir } from './helpers/temp-config.js'

const ACCENTED = 'caf\u00e9.ts'
const NOISE = ['-c', 'core.hooksPath=/dev/null', '-c', 'maintenance.auto=false', '-c', 'user.email=t@t.t', '-c', 'user.name=t']

function git(cwd: string, args: string[]): string {
  return execFileSync('git', [...NOISE, ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
}

// HAND-DERIVED layout; the stdin text is CAPTURE: real `git diff --name-only` output from the repository built here.
function repoWithEditedFiles(): { root: string; sub: string; diffNames: string } {
  const root = indexableDir()
  gitInitInto(root)
  fs.mkdirSync(path.join(root, 'sub'))
  fs.mkdirSync(path.join(root, 'lib'))
  fs.writeFileSync(path.join(root, 'sub', 'inner.ts'), 'export const inner = 1\n')
  fs.writeFileSync(path.join(root, 'lib', ACCENTED), 'export const accentedMarker = 1\n')
  fs.writeFileSync(path.join(root, 'lib', 'plain.ts'), 'export const plainMarker = 1\n')
  git(root, ['add', '.'])
  git(root, ['commit', '-q', '-m', 'init'])
  fs.writeFileSync(path.join(root, 'lib', ACCENTED), 'export const accentedMarker = 2\n')
  fs.writeFileSync(path.join(root, 'lib', 'plain.ts'), 'export const plainMarker = 2\n')
  const sub = path.join(root, 'sub')
  return { root, sub, diffNames: git(sub, ['diff', '--name-only']) }
}

function pack(cwd: string, input: string): { status: number | null; stdout: string; stderr: string } {
  const res = spawnSync(process.execPath, [BUNDLE, 'pack', '--format', 'text'], { cwd, encoding: 'utf8', timeout: 30000, input })
  return { status: res.status, stdout: res.stdout ?? '', stderr: res.stderr ?? '' }
}

describe('pack --stdin from git diff --name-only', () => {
  it('git really quotes the accented name, so the case is the one a user hits', () => {
    const { diffNames } = repoWithEditedFiles()
    expect(diffNames).toContain('"lib/caf\\303\\251.ts"')
  })

  it('finds a quoted accented name and a root-relative name from a subfolder', () => {
    const { sub, diffNames } = repoWithEditedFiles()
    const r = pack(sub, diffNames)
    expect(r.status, r.stderr).toBe(0)
    expect(r.stdout).toContain('accentedMarker = 2')
    expect(r.stdout).toContain('plainMarker = 2')
  })

  it('names a dropped path on stderr', () => {
    const { sub } = repoWithEditedFiles()
    const r = pack(sub, 'lib/plain.ts\nnowhere/gone.ts\n')
    expect(r.stdout).toContain('plainMarker = 2')
    expect(r.stderr).toContain('nowhere/gone.ts')
  })

  it('a name that exists under the current folder still wins over the same name at the root', () => {
    const { root, sub } = repoWithEditedFiles()
    fs.mkdirSync(path.join(sub, 'lib'))
    fs.writeFileSync(path.join(sub, 'lib', 'plain.ts'), 'export const nearMarker = 3\n')
    const r = pack(sub, 'lib/plain.ts\n')
    expect(r.stdout).toContain('nearMarker = 3')
    expect(r.stdout).not.toContain('plainMarker = 2')
    expect(fs.existsSync(path.join(root, 'lib', 'plain.ts'))).toBe(true)
  })
})
