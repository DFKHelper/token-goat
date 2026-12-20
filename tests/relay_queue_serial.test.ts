import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { registerHook } from '../src/hook_registry.js'
import { relayInProcess, RELAY_QUEUE_WAIT_MS, relayQueueWorkForTesting, resetRelayQueueWorkForTesting } from '../src/relay.js'
import { recordFileRead } from '../src/session.js'
import { readSessionStateFile } from '../src/session_store.js'
import type { HookOutput } from '../src/types.js'

/** A promise a test opens from outside, so the test waits on the event itself rather than on a clock. */
interface Gate {
  promise: Promise<void>
  open: () => void
}

function gate(): Gate {
  let open: () => void = () => {}
  const promise = new Promise<void>((resolve) => {
    open = resolve
  })
  return { promise, open }
}

/** One turn of the event loop: every promise already ready has run by the time it resolves. Real setImmediate, never faked, so it is not a clock. */
function flush(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve))
}

describe('relayInProcess runs calls one at a time', () => {
  let toolName = ''
  let registered = 0
  const started: string[] = []
  const entered = new Map<string, Gate>()
  const finishers = new Map<string, () => void>()
  const enteredGate = (n: string): Gate => {
    let opened = entered.get(n)
    if (opened === undefined) {
      opened = gate()
      entered.set(n, opened)
    }
    return opened
  }
  // A call whose handler holds (hold: true) stays in flight until its finisher runs; the others return at once.
  const call = (n: string, hold: boolean, sessionId = `serial-${n}`, file = `probe-${n}.txt`): Promise<string> =>
    relayInProcess('pre_tool_use', { session_id: sessionId, tool_name: toolName, tool_input: { n, hold, file } })

  beforeEach(() => {
    started.length = 0
    entered.clear()
    // The registry outlives a test, so each test filters on its own tool name.
    toolName = `TgSerialProbe${++registered}`
    registerHook('pre_tool_use', (event) => {
      const n = String(event.toolInput['n'])
      started.push(n)
      enteredGate(n).open()
      recordFileRead(String(event.toolInput['file']))
      if (event.toolInput['hold'] !== true) return { hookType: 'pass' }
      return new Promise<HookOutput>((resolve) => {
        finishers.set(n, () => resolve({ hookType: 'pass' }))
      })
    }, { toolName })
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  })

  afterEach(async () => {
    for (const finish of finishers.values()) finish()
    finishers.clear()
    await flush()
    vi.useRealTimers()
  })

  it('never starts a call beside an earlier call that is still in flight and has not run out its wait', async () => {
    const x = call('x', true)
    await enteredGate('x').promise
    await vi.advanceTimersByTimeAsync(RELAY_QUEUE_WAIT_MS)
    const y = call('y', true)
    await enteredGate('y').promise
    const z = call('z', false)
    await flush()
    expect(started).toEqual(['x', 'y'])
    finishers.get('y')?.()
    await y
    await enteredGate('z').promise
    expect(started).toEqual(['x', 'y', 'z'])
    await z
    finishers.get('x')?.()
    await x
  })

  it('saves each session only its own state when a call runs beside another session', async () => {
    const x = call('x', true, 'serial-x')
    await enteredGate('x').promise
    await vi.advanceTimersByTimeAsync(RELAY_QUEUE_WAIT_MS)
    const y = call('y', true, 'serial-a', 'probe-a-file.txt')
    await enteredGate('y').promise
    const z = call('z', false, 'serial-b', 'probe-b-file.txt')
    await flush()
    finishers.get('y')?.()
    await y
    await z
    finishers.get('x')?.()
    await x
    const savedA = JSON.stringify(readSessionStateFile('serial-a'))
    const savedB = JSON.stringify(readSessionStateFile('serial-b'))
    expect(savedA).toContain('probe-a-file.txt')
    expect(savedA).not.toContain('probe-b-file.txt')
    expect(savedB).toContain('probe-b-file.txt')
    expect(savedB).not.toContain('probe-a-file.txt')
  })

  it('does linear queue work in the number of calls queued behind one hung call', async () => {
    const work: Record<string, number> = {}
    for (const size of [10, 100, 1000]) {
      const headName = `head${size}`
      const head = call(headName, true)
      await enteredGate(headName).promise
      resetRelayQueueWorkForTesting()
      const queued: Array<Promise<string>> = []
      for (let i = 0; i < size; i++) queued.push(relayInProcess('not_a_hook_event', { i }))
      await vi.advanceTimersByTimeAsync(RELAY_QUEUE_WAIT_MS)
      await Promise.all(queued)
      work[String(size)] = relayQueueWorkForTesting()
      finishers.get(headName)?.()
      await head
    }
    // Eight queue operations per queued call is the bound. Every size is measured before the check, so a failure lists each size's count.
    expect(Object.entries(work).filter(([size, count]) => count > 8 * Number(size))).toEqual([])
  })

  it('starts a healthy call within one wait of its enqueue when three calls ahead of it hang', async () => {
    const hung = [call('h1', true), call('h2', true), call('h3', true)]
    await enteredGate('h1').promise
    const healthy = call('ok', false)
    // Fake time: the healthy call must not start one tick early, and must start when its own wait runs out.
    await vi.advanceTimersByTimeAsync(RELAY_QUEUE_WAIT_MS - 1)
    await flush()
    expect(started).not.toContain('ok')
    await vi.advanceTimersByTimeAsync(1)
    await flush()
    expect(started).toContain('ok')
    await healthy
    for (const n of ['h1', 'h2', 'h3']) finishers.get(n)?.()
    await Promise.all(hung)
  })
})
