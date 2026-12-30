/** A relative path printed by a command that ran from the project root opens from a subfolder; a file under the current folder wins; a path out of the project and a denied file stay refused. Provenance: HAND-DERIVED. The layout (a project root with a `.git` folder, `src/a.ts`, a `sub` folder holding its own `a.ts`, and a `.env` file) is invented here; the expected paths are computed from it with path.join. */
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { resolveAgainstProjectRoot, runRead } from '../src/read_commands.js'
import { projectRootFallback, resolveSpecPath } from '../src/spec_path.js'

let root: string
let sub: string
let outside: string

beforeEach(() => {
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-root-fallback-')))
  outside = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-root-outside-')))
  fs.mkdirSync(path.join(root, '.git'))
  fs.mkdirSync(path.join(root, 'src'))
  sub = path.join(root, 'sub')
  fs.mkdirSync(sub)
  fs.writeFileSync(path.join(root, 'src', 'a.ts'), 'export const a = 1\n')
  fs.writeFileSync(path.join(root, 'only_root.txt'), 'x\n')
  fs.writeFileSync(path.join(sub, 'only_root.txt'), 'y\n')
  fs.writeFileSync(path.join(root, '.env'), 'SECRET=1\n')
  fs.writeFileSync(path.join(outside, 'o.txt'), 'z\n')
})

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 })
  fs.rmSync(outside, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 })
})

describe('a printed relative path read from a subfolder', () => {
  it('opens the file under the project root when the subfolder has none', () => {
    expect(projectRootFallback(path.join('src', 'a.ts'), sub)?.toLowerCase()).toBe(path.join(root, 'src', 'a.ts').toLowerCase())
    expect(fs.existsSync(resolveSpecPath(path.join('src', 'a.ts'), sub))).toBe(true)
  })

  it('read from the subfolder prints the file and still refuses a secret file under the root', () => {
    vi.spyOn(process, 'cwd').mockReturnValue(sub)
    try {
      const ok = runRead({ spec: 'src/a.ts@1-1' })
      expect(ok.text).toContain('export const a = 1')
      const denied = runRead({ spec: '.env@1-1' })
      expect(denied.text).not.toContain('SECRET=1')
    } finally {
      vi.restoreAllMocks()
    }
  })

  it('reads the file under the current folder before the one under the root', () => {
    expect(projectRootFallback('only_root.txt', sub)).toBeNull()
  })

  it('leaves an absolute path and a path that climbs out of the project alone', () => {
    expect(projectRootFallback(path.join(outside, 'o.txt'), sub)).toBeNull()
    expect(projectRootFallback(path.join('..', path.basename(outside), 'o.txt'), sub)).toBeNull()
  })

  it('resolveAgainstProjectRoot keeps an explicit project root as the base', () => {
    expect(resolveAgainstProjectRoot('src/a.ts', root)).toBe(path.join(root, 'src', 'a.ts'))
  })

  it('a missing file stays missing', () => {
    expect(projectRootFallback('nope.ts', sub)).toBeNull()
  })
})
