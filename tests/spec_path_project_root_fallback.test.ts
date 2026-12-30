/** A relative path printed by a command that ran from the project root opens from a subfolder; a file under the current folder wins; a path out of the project and a denied file stay refused. Provenance: HAND-DERIVED. The layout (a project root with a `.git` folder, `src/a.ts`, a `sub` folder holding its own `a.ts`, and a `.env` file) is invented here; the expected paths are computed from it with path.join. */
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { globalDbPath } from '../src/constants.js'
import { closeAllDbs } from '../src/db.js'
import { indexFileSync } from '../src/parser.js'
import { normalizePath } from '../src/paths.js'
import { resolveAgainstProjectRoot, runGrep, runRead } from '../src/read_commands.js'
import { runRefs } from '../src/read_refs.js'
import { projectRootFallback, resolveSpecPath } from '../src/spec_path.js'
import { captureStdout } from './helpers/capture-stdout.js'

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
  // Two files define `alpha`; only src/a.ts's is called. A hint that names src/a.ts narrows the callers to that one.
  fs.mkdirSync(path.join(root, 'other'))
  fs.writeFileSync(path.join(root, 'src', 'a.ts'), 'export const a = 1\nexport function alpha(): number {\n  return 1\n}\nexport function callsA(): number {\n  return alpha()\n}\n')
  fs.writeFileSync(path.join(root, 'other', 'b.ts'), 'export function alpha(): number {\n  return 2\n}\nexport function callsB(): number {\n  return alpha()\n}\n')
  for (const f of [path.join(root, 'src', 'a.ts'), path.join(root, 'other', 'b.ts')]) indexFileSync(normalizePath(f), globalDbPath())
  // The command line's own current folder is the subfolder; a root somebody named is any other folder.
  vi.spyOn(process, 'cwd').mockImplementation(() => sub)
})

afterEach(() => {
  vi.restoreAllMocks()
  closeAllDbs()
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

describe('a named root is the limit', () => {
  it('projectRootFallback answers only for the current folder: any other base is a root somebody named', () => {
    expect(projectRootFallback(path.join('src', 'a.ts'), sub)).not.toBeNull()
    vi.spyOn(process, 'cwd').mockImplementation(() => outside)
    expect(projectRootFallback(path.join('src', 'a.ts'), sub)).toBeNull()
    expect(fs.existsSync(resolveSpecPath(path.join('src', 'a.ts'), sub))).toBe(false)
  })

  it('resolveAgainstProjectRoot reads under the named root even when it is the current folder', () => {
    expect(resolveAgainstProjectRoot(path.join('src', 'a.ts'), sub)).toBe(path.join(sub, 'src', 'a.ts'))
  })
})

describe('grep and refs from a subfolder', () => {
  function grep(opts: { path: string; projectRoot?: string }): string {
    return captureStdout(() => {
      runGrep({ pattern: 'export const a', ...opts })
    })
  }

  it('grep searches a printed path under the project root, and a named root stays the limit', () => {
    expect(grep({ path: path.join('src', 'a.ts') })).toContain('export const a = 1')
    expect(grep({ path: path.join('src', 'a.ts'), projectRoot: sub })).not.toContain('export const a = 1')
  })

  it('refs names one file with a printed path from the subfolder and lists only that file callers', () => {
    const text = captureStdout(() => {
      runRefs({ spec: 'src/a.ts::alpha' })
    })
    expect(text).toContain('callsA')
    expect(text).not.toContain('callsB')
  })
})
