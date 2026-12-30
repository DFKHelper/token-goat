import { EventEmitter } from 'node:events'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type * as ProcessTree from '../src/process_tree.js'
import type { OwnedChild } from '../src/process_tree.js'

// HAND-DERIVED: the stand-in child is the part of ChildProcess the query reads (stdout, exitCode, the close event, kill through OwnedChild). The path lines are one path per line, as the query prints them; the `N/A:` lead text is the shape the owner's report gave for an unelevated query, not captured from a run (unverified against Microsoft's documentation).
const spawned = vi.hoisted(() => ({ owned: undefined as unknown }))

vi.mock('../src/process_tree.js', async (importOriginal) => {
  const real = await importOriginal<typeof ProcessTree>()
  return { ...real, spawnOwned: () => spawned.owned as OwnedChild }
})

import { startWindowsDefenderExclusionQuery } from '../src/cli_doctor_harness_perf.js'

class FakeChild extends EventEmitter {
  stdout = Object.assign(new EventEmitter(), { setEncoding: () => this.stdout })
  exitCode: number | null = null
  signalCode: NodeJS.Signals | null = null
}

let child: FakeChild
let kill: ReturnType<typeof vi.fn>
const realPlatform = Object.getOwnPropertyDescriptor(process, 'platform')

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  Object.defineProperty(process, 'platform', { value: 'win32' })
  child = new FakeChild()
  kill = vi.fn(() => ({ ok: true }))
  spawned.owned = { child, kill, endLeftovers: () => {}, release: () => {} }
})

afterEach(() => {
  vi.useRealTimers()
  if (realPlatform) Object.defineProperty(process, 'platform', realPlatform)
})

/** Runs the query with the child's events queued behind the limit: the limit fires first, as it does when synchronous rows hold the loop, and `deliver` runs on the next loop turn. */
async function queryWithLimitFirst(deliver: () => void): Promise<string[] | null> {
  const answer = startWindowsDefenderExclusionQuery()
  setImmediate(deliver)
  vi.runAllTimers()
  return answer
}

describe('the Defender exclusion query when its limit is reached before the child is heard', () => {
  it('keeps the answer of a child that finished, read when its output arrives', async () => {
    const paths = await queryWithLimitFirst(() => {
      child.stdout.emit('data', 'C:\\Projects\n D:\\Work \n')
      child.exitCode = 0
    })
    expect(paths).toEqual(['c:\\projects', 'd:\\work'])
    expect(kill).not.toHaveBeenCalled()
  })

  it('keeps it also when the close event arrives first', async () => {
    const paths = await queryWithLimitFirst(() => {
      child.stdout.emit('data', 'C:\\Projects\n')
      child.exitCode = 0
      child.emit('close', 0)
    })
    expect(paths).toEqual(['c:\\projects'])
    expect(kill).not.toHaveBeenCalled()
  })

  it('ends the tree of a child that never answers and reports unknown', async () => {
    const paths = await queryWithLimitFirst(() => {})
    expect(paths).toBeNull()
    expect(kill).toHaveBeenCalledTimes(1)
  })

  it('reports unknown for a child that finished with a failure code', async () => {
    const paths = await queryWithLimitFirst(() => {
      child.stdout.emit('data', 'C:\\Projects\n')
      child.exitCode = 1
    })
    expect(paths).toBeNull()
  })
})

describe('an answer that starts with N/A:', () => {
  it('is unknown, never an exclusion list', async () => {
    const answer = startWindowsDefenderExclusionQuery()
    child.stdout.emit('data', 'N/A: Must be an administrator to view exclusions\n')
    child.exitCode = 0
    child.emit('close', 0)
    expect(await answer).toBeNull()
  })

  it('is unknown even when the lead line is padded and in lower case', async () => {
    const answer = startWindowsDefenderExclusionQuery()
    child.stdout.emit('data', '  n/a: must be an administrator to view exclusions\r\n')
    child.exitCode = 0
    child.emit('close', 0)
    expect(await answer).toBeNull()
  })

  it('does not hide a real path that merely contains n/a', async () => {
    const answer = startWindowsDefenderExclusionQuery()
    child.stdout.emit('data', 'C:\\n\\a\n')
    child.exitCode = 0
    child.emit('close', 0)
    expect(await answer).toEqual(['c:\\n\\a'])
  })
})
