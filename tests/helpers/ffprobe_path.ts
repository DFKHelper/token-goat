import { mkdtempSync, writeFileSync } from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { removeTree } from './remove_tree.js'

/** PATH gets a scratch dir: `found` adds an empty ffprobe to it, `missing` none; returns the restore. */
export function pointPathAtFfprobe(state: 'found' | 'missing'): () => void {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'ffprobe-path-'))
  const saved = process.env['PATH']
  if (state === 'found') {
    // Written executable: on POSIX a PATH hit needs its execute bit (resolveOnPath checks X_OK).
    writeFileSync(path.join(dir, process.platform === 'win32' ? 'ffprobe.exe' : 'ffprobe'), '', { mode: 0o755 })
    process.env['PATH'] = saved === undefined ? dir : `${dir}${path.delimiter}${saved}`
  } else {
    process.env['PATH'] = dir
  }
  return () => {
    if (saved === undefined) delete process.env['PATH']
    else process.env['PATH'] = saved
    removeTree(dir)
  }
}
