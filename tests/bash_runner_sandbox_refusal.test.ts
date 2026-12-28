import { ChildProcess } from 'node:child_process'
import { PassThrough } from 'node:stream'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { run } from '../src/bash_runner.js'
import type * as ProcessTreeModule from '../src/process_tree.js'
import type { spawnOwned as SpawnOwnedFn } from '../src/process_tree.js'

// Provenance: HAND-DERIVED. Node's spawn throws, or emits 'error' with no pid, an errno EPERM/EACCES when a Windows sandbox refuses piped output (P30 report, bug 1).
const spawnState = vi.hoisted(() => ({ spawnOwned: vi.fn<typeof SpawnOwnedFn>() }))

vi.mock('../src/process_tree.js', async (importOriginal) => {
  const original = await importOriginal<typeof ProcessTreeModule>()
  return { ...original, spawnOwned: spawnState.spawnOwned }
})

function errno(code: string): NodeJS.ErrnoException {
  return Object.assign(new Error(`spawn ${code}`), { code })
}

type Fake = { child: ChildProcess; owned: ReturnType<typeof SpawnOwnedFn> }

function fakeChild(outcome: { pid?: number; error?: Error; exit?: number }): Fake {
  const child = new ChildProcess()
  const stdout = new PassThrough()
  const stderr = new PassThrough()
  child.stdout = stdout
  child.stderr = stderr
  if (outcome.pid !== undefined) (child as { pid?: number }).pid = outcome.pid
  setImmediate(() => {
    if (outcome.error) child.emit('error', outcome.error)
    else {
      stdout.end()
      stderr.end()
      child.emit('close', outcome.exit ?? 0, null)
    }
  })
  return { child, owned: { child, kill: vi.fn(() => ({ ok: true })), endLeftovers: vi.fn(), release: vi.fn() } as unknown as ReturnType<typeof SpawnOwnedFn> }
}

async function runIt(): Promise<{ code: number; out: string; err: string }> {
  let out = ''
  let err = ''
  const code = await run('echo hi', { filterName: 'generic', timeout: 30, writeStdout: (s) => (out += s), writeStderr: (s) => (err += s) })
  return { code, out, err }
}

afterEach(() => {
  spawnState.spawnOwned.mockReset()
  vi.restoreAllMocks()
})

describe('a sandbox that refuses piped output', () => {
  it('runs the command as typed once when spawn throws EPERM', async () => {
    spawnState.spawnOwned.mockImplementationOnce(() => {
      throw errno('EPERM')
    })
    spawnState.spawnOwned.mockImplementationOnce(() => fakeChild({ pid: 11, exit: 0 }).owned)
    const r = await runIt()
    expect(r.code).toBe(0)
    expect(spawnState.spawnOwned).toHaveBeenCalledTimes(2)
    expect(spawnState.spawnOwned.mock.calls[1]?.[2]?.stdio).toEqual([expect.anything(), 'inherit', 'inherit'])
  })

  it('runs the command as typed once when spawn emits EACCES with no pid, and returns its exit code', async () => {
    spawnState.spawnOwned.mockImplementationOnce(() => fakeChild({ error: errno('EACCES') }).owned)
    spawnState.spawnOwned.mockImplementationOnce(() => fakeChild({ pid: 12, exit: 3 }).owned)
    const r = await runIt()
    expect(r.code).toBe(3)
    expect(spawnState.spawnOwned).toHaveBeenCalledTimes(2)
  })

  it('never runs a command that started and then failed a second time', async () => {
    spawnState.spawnOwned.mockImplementationOnce(() => fakeChild({ pid: 13, error: errno('EPERM') }).owned)
    const r = await runIt()
    expect(spawnState.spawnOwned).toHaveBeenCalledTimes(1)
    expect(r.code).not.toBe(0)
  })

  it('keeps the present ENOENT message and runs nothing twice', async () => {
    spawnState.spawnOwned.mockImplementationOnce(() => fakeChild({ error: errno('ENOENT') }).owned)
    const r = await runIt()
    expect(spawnState.spawnOwned).toHaveBeenCalledTimes(1)
    expect(r.code).toBe(127)
    expect(r.out + r.err).toContain('spawn ENOENT')
  })

  it('names the command to run without the wrapper when inherited output is refused too', async () => {
    spawnState.spawnOwned.mockImplementationOnce(() => {
      throw errno('EPERM')
    })
    spawnState.spawnOwned.mockImplementationOnce(() => {
      throw errno('EPERM')
    })
    const errWrite = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
    const r = await runIt()
    const written = errWrite.mock.calls.map((c) => String(c[0])).join('')
    expect(r.code).not.toBe(0)
    expect(spawnState.spawnOwned).toHaveBeenCalledTimes(2)
    expect(written).toContain('echo hi')
    expect(written).toContain('without the wrapper')
  })
})
