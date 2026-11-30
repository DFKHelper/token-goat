/** installHookFailOpenHandlers: when err() throws, the safe `{}` answer must still go out before exit 0. HAND-DERIVED: stderr is stubbed to throw, and the uncaughtException listener is captured rather than registered, so no real process event fires. */
import { afterEach, describe, expect, it, vi } from 'vitest'

import { installHookFailOpenHandlers } from '../src/cli.js'

const bytesWritten = (): number => (process.stdout as { bytesWritten?: number }).bytesWritten ?? 0

describe('installHookFailOpenHandlers when stderr is gone', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('still answers {} and exits 0 when err() throws', () => {
    let handler: ((e: unknown) => void) | undefined
    vi.spyOn(process, 'on').mockImplementation(((event: string, listener: (e: unknown) => void) => {
      if (event === 'uncaughtException') handler = listener
      return process
    }) as unknown as typeof process.on)
    vi.spyOn(process.stderr, 'write').mockImplementation(() => {
      throw new Error('stderr closed')
    })
    const stdoutWrites: unknown[] = []
    vi.spyOn(process.stdout, 'write').mockImplementation(((text: unknown, done?: () => void) => {
      stdoutWrites.push(text)
      done?.()
      return true
    }) as unknown as typeof process.stdout.write)
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as unknown as typeof process.exit)

    installHookFailOpenHandlers(bytesWritten())
    if (handler === undefined) throw new Error('no uncaughtException listener was registered')
    handler(new Error('boom'))

    expect(stdoutWrites, 'the safe {} answer was not written when err() threw').toEqual(['{}'])
    expect(exit).toHaveBeenCalledWith(0)
  })
})
