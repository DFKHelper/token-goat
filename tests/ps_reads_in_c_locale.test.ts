import type * as ChildProcessModule from 'node:child_process'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type * as ProcessGoneModule from '../src/process_gone.js'

// Provenance: HAND-DERIVED. The stub ps prints one row in the shape of `ps -o pid=,ppid=,lstart=,args=` on a POSIX host; the language setting a user carries is set by hand.
const calls: Array<{ file: string; env: NodeJS.ProcessEnv | undefined }> = []
const ROW = '  42     1 Mon Dec 14 10:11:12 2026 /usr/bin/node worker\n'

vi.mock('node:child_process', async (orig) => {
  const real = await orig<typeof ChildProcessModule>()
  return {
    ...real,
    spawnSync: (file: string, _args: readonly string[], opts?: { env?: NodeJS.ProcessEnv }) => {
      calls.push({ file, env: opts?.env })
      return { status: 0, stdout: ROW, stderr: '', error: undefined, pid: 1, output: [], signal: null }
    },
  }
})
vi.mock('../src/process_gone.js', async (orig) => ({ ...(await orig<typeof ProcessGoneModule>()), psBinary: () => '/bin/ps' }))

import { readPosixProcesses } from '../src/cli_doctor_process.js'
import { queryProcessStartTime } from '../src/resident_process.js'

describe('ps reads that parse dates run in the C locale', () => {
  beforeEach(() => {
    calls.length = 0
    vi.stubEnv('LANG', 'de_DE.UTF-8')
    vi.stubEnv('LC_ALL', 'fr_FR.UTF-8')
    vi.stubEnv('LC_TIME', 'fr_FR.UTF-8')
  })

  it('doctor process table', () => {
    readPosixProcesses()
    expect(calls).toHaveLength(1)
    expect(calls[0]?.env?.LC_ALL).toBe('C')
    expect(calls[0]?.env?.PATH).toBe(process.env.PATH)
  })

  it('resident start time', () => {
    const real = Object.getOwnPropertyDescriptor(process, 'platform')!
    Object.defineProperty(process, 'platform', { value: 'linux' })
    try {
      queryProcessStartTime(42)
    } finally {
      Object.defineProperty(process, 'platform', real)
    }
    expect(calls[0]?.env?.LC_ALL).toBe('C')
  })
})
