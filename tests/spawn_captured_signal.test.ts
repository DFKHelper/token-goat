/** spawnCaptured hands a row what an aborted child left behind: the signal that ended it beside its exit status and both streams, so a failure text names the abort instead of a bare null. Provenance: HAND-DERIVED, the child is `node -e` writing to stderr and exiting with a chosen status, which is what node documents for a process that exits on its own. */
import { describe, expect, it } from 'vitest'

import { spawnCaptured } from './helpers/spawn_captured.js'

describe('spawnCaptured reports how the child ended', () => {
  it('gives the exit status, a null signal and both streams for a child that exits on its own', async () => {
    const r = await spawnCaptured(process.execPath, ['-e', "process.stdout.write('out'); process.stderr.write('err'); process.exit(134)"], process.env)
    expect(r).toEqual({ status: 134, signal: null, stdout: 'out', stderr: 'err' })
  })

  it.runIf(process.platform !== 'win32')('gives the signal and what the child printed before it ended by one', async () => {
    const r = await spawnCaptured(process.execPath, ['-e', "process.stderr.write('last words\\n', () => process.kill(process.pid, 'SIGABRT'))"], process.env)
    expect(r.status).toBeNull()
    expect(r.signal).toBe('SIGABRT')
    expect(r.stderr).toBe('last words\n')
  })
})
