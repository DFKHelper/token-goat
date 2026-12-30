/** `token-goat failures --delta` prints the delta before it replaces the saved baseline, so a print that fails (a closed pipe) leaves the baseline for the next run (src/cli_diagnostics.ts::cmdFailures). Provenance: FORMAT-DERIVED, the log is pytest's own short-summary layout as in tests/failures_secret_masking.test.ts; the closed pipe is HAND-DERIVED as a stdout write that throws. */
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { cmdFailures } from '../src/cli_diagnostics.js'
import { loadFailureSnapshot } from '../src/failures_state.js'
import { findProject } from '../src/project.js'

const LOG = ['=================================== FAILURES ===================================', '_______ test_login _______', 'E   AssertionError: no', '=========================== short test summary info ============================', 'FAILED tests/test_a.py::test_login - AssertionError: no', '========================= 1 failed, 2 passed in 0.12s =========================', ''].join('\n')

describe('cmdFailures --delta', () => {
  let dir: string
  let log: string
  let key: string

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-failures-order-'))
    log = path.join(dir, 'run.log')
    fs.writeFileSync(log, LOG)
    key = `order-${process.pid}-${Math.random().toString(36).slice(2)}`
  })

  afterEach(() => {
    vi.restoreAllMocks()
    fs.rmSync(dir, { recursive: true, force: true })
  })

  it('saves the baseline when the delta was printed', () => {
    const write = vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
    cmdFailures(log, { delta: true, key })
    expect(write).toHaveBeenCalled()
    const project = findProject(process.cwd())
    expect(project).not.toBeNull()
    expect(loadFailureSnapshot(project!.hash, key)).not.toBeNull()
  })

  it('keeps the old baseline when the print fails', () => {
    vi.spyOn(process.stdout, 'write').mockImplementation(() => {
      throw new Error('EPIPE: broken pipe')
    })
    expect(() => cmdFailures(log, { delta: true, key })).toThrow(/EPIPE/)
    const project = findProject(process.cwd())
    expect(loadFailureSnapshot(project!.hash, key), 'the baseline was replaced by a run whose delta never reached the reader').toBeNull()
  })
})
