// Provenance: HAND-DERIVED from the psBinary contract (ps is spawned by the absolute path PATH resolves to).
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import * as path from 'node:path'
import { removeTree } from './remove_tree.js'

export interface PosixPsSeam {
  /** The absolute path psBinary resolves to: the placeholder ps in the private directory. */
  target: string
  /** Restores the platform and PATH, then removes the private directory. */
  restore: () => void
}

/** Makes ps resolvable on any host: a placeholder ps on a private PATH, with the platform reported as linux. */
export function installPosixPs(): PosixPsSeam {
  const savedPlatform = Object.getOwnPropertyDescriptor(process, 'platform')
  const savedPath = process.env['PATH']
  const dir = mkdtempSync(path.join(tmpdir(), 'tg-ps-seam-'))
  writeFileSync(path.join(dir, 'ps'), '', { mode: 0o755 })
  // Not realpath'd: psBinary spawns the PATH entry as given (macOS tmpdir is a /var to /private/var link).
  const target = path.join(dir, 'ps')
  process.env['PATH'] = dir
  Object.defineProperty(process, 'platform', { value: 'linux' })
  return {
    target,
    restore: () => {
      if (savedPlatform !== undefined) Object.defineProperty(process, 'platform', savedPlatform)
      if (savedPath === undefined) delete process.env['PATH']
      else process.env['PATH'] = savedPath
      removeTree(dir)
    },
  }
}
