/** The shrunk image copies written to the OS temp dir for a host that can only point a Read at another path, and the age sweep that removes them. A leaf module so the worker can sweep without loading the hook bridges; the host-injected twins (MATERIALIZE_SHRUNK_IMAGE_JS in bridges/shrink_block.ts and the pi extension) are source text and repeat the prefix as a literal. */
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

/** File-name prefix of every temp copy; the sweep touches nothing without it. */
export const SHRINK_COPY_PREFIX = 'token-goat-shrink-'

/** How long a copy is kept. The copy only has to outlive the one Read it was written for, so anything older is past its delivery window. */
export const SHRINK_COPY_MAX_AGE_MS = 60 * 60 * 1000

/** Delete regular files in `dir` named with {@link SHRINK_COPY_PREFIX} whose mtime is more than {@link SHRINK_COPY_MAX_AGE_MS} before `now`, and return how many went. Never throws: one bad entry or an unreadable dir leaves the rest of the sweep, and the caller, unaffected. */
export function sweepStaleShrinkCopies(now: number = Date.now(), dir: string = os.tmpdir()): number {
  let removed = 0
  let names: string[]
  try {
    names = fs.readdirSync(dir)
  } catch {
    return 0
  }
  for (const name of names) {
    if (!name.startsWith(SHRINK_COPY_PREFIX)) continue
    const full = path.join(dir, name)
    try {
      const st = fs.statSync(full)
      if (st.isFile() && now - st.mtimeMs > SHRINK_COPY_MAX_AGE_MS) {
        fs.unlinkSync(full)
        removed++
      }
    } catch {
      // One bad entry must not stop the sweep.
    }
  }
  return removed
}

/** How long the shrink re-encode cache under the data folder keeps a copy: the day the sibling blob caches use. */
export const SHRINK_CACHE_MAX_AGE_MS = 24 * 60 * 60 * 1000

/** The shrink re-encode cache folder under a token-goat home. */
export function shrinkCacheDirIn(home: string): string {
  return path.join(home, 'image_shrink_cache')
}

/** Total bytes the shrink re-encode cache may hold before the oldest copies go. */
export const SHRINK_CACHE_MAX_BYTES = 256 * 1024 * 1024

/** Delete regular files named with {@link SHRINK_COPY_PREFIX} in the shrink cache folder `dir` that are older than `maxAgeMs`, then the oldest of the rest until the folder fits `maxBytes`; return how many went. Reads each entry with lstat, so a link is neither followed nor removed, and nothing outside `dir` is touched. Never throws: a locked or vanished file is skipped. */
export function pruneShrinkCacheDir(dir: string, now: number = Date.now(), maxAgeMs: number = SHRINK_CACHE_MAX_AGE_MS, maxBytes: number = SHRINK_CACHE_MAX_BYTES): number {
  let names: string[]
  try {
    names = fs.readdirSync(dir)
  } catch {
    return 0
  }
  const kept: { full: string; mtimeMs: number; size: number }[] = []
  let removed = 0
  const drop = (full: string): boolean => {
    try {
      fs.unlinkSync(full)
      return true
    } catch {
      return false
    }
  }
  for (const name of names) {
    if (!name.startsWith(SHRINK_COPY_PREFIX)) continue
    const full = path.join(dir, name)
    try {
      const st = fs.lstatSync(full)
      if (!st.isFile()) continue
      if (now - st.mtimeMs > maxAgeMs) {
        if (drop(full)) removed++
        continue
      }
      kept.push({ full, mtimeMs: st.mtimeMs, size: st.size })
    } catch {
      // One bad entry must not stop the sweep.
    }
  }
  let total = kept.reduce((sum, f) => sum + f.size, 0)
  kept.sort((a, b) => a.mtimeMs - b.mtimeMs)
  for (const f of kept) {
    if (total <= maxBytes) break
    if (drop(f.full)) {
      removed++
      total -= f.size
    }
  }
  return removed
}
