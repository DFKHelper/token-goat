/** The move of a finished download into place tries again when Windows answers EPERM or EBUSY for a moment (src/pinned_fetch.ts::renameWithRetry). Provenance: FORMAT-DERIVED, the error codes are the ones Node documents for a rename that a scanner or indexer holds open (https://nodejs.org/api/errors.html#common-system-errors, EPERM and EBUSY). */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { renameWithRetry, setPinnedRetryDelayForTesting } from '../src/pinned_fetch.js'

function fsError(code: string): NodeJS.ErrnoException {
  return Object.assign(new Error(`${code}: rename failed`), { code })
}

// A rename that fails with each scripted code in turn, then succeeds; `calls` counts every attempt.
function scripted(codes: string[]): { rename: (from: string, to: string) => void; calls: () => number } {
  let n = 0
  return {
    rename: () => {
      const code = codes[n++]
      if (code) throw fsError(code)
    },
    calls: () => n,
  }
}

describe('renameWithRetry', () => {
  beforeEach(() => setPinnedRetryDelayForTesting(0))
  afterEach(() => setPinnedRetryDelayForTesting(null))

  it.each(['EPERM', 'EBUSY'])('tries again after %s and places the file when a later attempt succeeds', async (code) => {
    const run = scripted([code, code])
    await renameWithRetry('a', 'b', run.rename)
    expect(run.calls()).toBe(3)
  })

  it('gives up with the last error after the attempts are spent', async () => {
    const run = scripted(['EBUSY', 'EBUSY', 'EBUSY', 'EBUSY', 'EBUSY'])
    await expect(renameWithRetry('a', 'b', run.rename)).rejects.toMatchObject({ code: 'EBUSY' })
    expect(run.calls()).toBe(4)
  })

  it.each(['ENOENT', 'EACCES', 'ENOSPC'])('does not retry %s, which a second try cannot cure', async (code) => {
    const run = scripted([code, undefined as unknown as string])
    await expect(renameWithRetry('a', 'b', run.rename)).rejects.toMatchObject({ code })
    expect(run.calls()).toBe(1)
  })
})
