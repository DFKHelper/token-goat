/** A link whose stored target climbs above the filesystem root (`/../name`, `c:/../name`) was read relative to the working directory, so it counted as inside the project. Provenance: HAND-DERIVED from the kernel rule in path_resolution(7): `..` at the root is the root itself, so `/../name` names `/name`; the case is built on a real link and the working directory is the project root, the place the old reading lands. */
import { execFileSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { isInsideRoot } from '../src/path_containment.js'
import { CAN_SYMLINK } from './helpers/can-symlink.js'
import { scratchPair } from './helpers/containment_matrix.js'

const IS_WINDOWS = process.platform === 'win32'

/** A file link that keeps `target` exactly as written. Node resolves a Windows target to an absolute one before storing it, so `mklink` is the way to store a root-relative or drive-rooted spelling there. */
function plantLink(link: string, target: string): void {
  if (!IS_WINDOWS) {
    fs.symlinkSync(target, link, 'file')
    return
  }
  execFileSync('cmd.exe', ['/c', 'mklink', link, target.replace(/\//g, String.fromCharCode(92))], { stdio: 'ignore', windowsHide: true })
}

describe('a project link whose target climbs above the filesystem root', () => {
  let fx: ReturnType<typeof scratchPair>
  let savedCwd: string

  beforeEach(() => {
    savedCwd = process.cwd()
    fx = scratchPair('tg-climb-')
    fs.writeFileSync(path.join(fx.root, 'real.txt'), 'inside\n')
    process.chdir(fx.root)
  })

  afterEach(() => {
    process.chdir(savedCwd)
    fs.rmSync(fx.base, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 })
  })

  const name = (): string => path.basename(fx.root)

  it.runIf(CAN_SYMLINK)('refuses `/../<root name>/real.txt`, which is /<root name>/real.txt and not the project file', () => {
    const link = path.join(fx.root, 'climb.txt')
    plantLink(link, `/../${name()}/real.txt`)
    expect(isInsideRoot(link, fx.root)).toBe(false)
  })

  it.runIf(CAN_SYMLINK && IS_WINDOWS)('refuses `<drive>:/../<root name>/real.txt` (a bare drive letter is that drive root)', () => {
    const drive = path.parse(fx.root).root.slice(0, 2)
    const link = path.join(fx.root, 'climb-drive.txt')
    plantLink(link, `${drive}/../${name()}/real.txt`)
    expect(isInsideRoot(link, fx.root)).toBe(false)
  })

  it.runIf(CAN_SYMLINK)('keeps a link to a file inside the project readable, absolute and relative', () => {
    const abs = path.join(fx.root, 'abs.txt')
    const rel = path.join(fx.root, 'rel.txt')
    fs.symlinkSync(path.join(fx.root, 'real.txt'), abs, 'file')
    fs.symlinkSync('real.txt', rel, 'file')
    expect(isInsideRoot(abs, fx.root)).toBe(true)
    expect(isInsideRoot(rel, fx.root)).toBe(true)
  })

  it.runIf(CAN_SYMLINK)('keeps a link whose target climbs and returns to a project file readable', () => {
    fs.mkdirSync(path.join(fx.root, 'sub'))
    const link = path.join(fx.root, 'sub', 'up.txt')
    fs.symlinkSync('../real.txt', link, 'file')
    expect(isInsideRoot(link, fx.root)).toBe(true)
  })
})
