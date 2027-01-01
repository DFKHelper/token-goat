import fs from 'node:fs'

// Node 22's rmSync does not retry a folder in use, so maxRetries does nothing there; this waits and retries instead.
const RETRY_CODES = new Set(['EBUSY', 'EPERM', 'ENOTEMPTY', 'EMFILE', 'ENFILE'])
const FIRST_WAIT_MS = 50
const MAX_WAIT_MS = 500
const TOTAL_MS = 20_000

/** Removes a folder tree, waiting while another process holds a file in it. Throws the last error when it gives up. */
export function removeTree(target: string): void {
  const started = Date.now()
  let wait = FIRST_WAIT_MS
  for (;;) {
    try {
      fs.rmSync(target, { recursive: true, force: true })
      return
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code
      if (code === undefined || !RETRY_CODES.has(code) || Date.now() - started >= TOTAL_MS) throw err
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, wait)
      wait = Math.min(wait * 2, MAX_WAIT_MS)
    }
  }
}
