import type * as NativeHook from '../src/native_hook.js'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { hermesHookCommandFor } from '../src/bridges/hermes.js'
import { nativeHookCommandLine } from '../src/native_hook.js'

// The native client is forced present; the spy records the shell name hermesHookCommandFor passes.
vi.mock('../src/native_hook.js', async (importOriginal) => {
  const actual = await importOriginal<typeof NativeHook>()
  const spy = vi.fn((...args: Parameters<typeof actual.nativeHookCommandLine>) => actual.nativeHookCommandLine(...args))
  return { ...actual, nativeHookBinary: (): string => '/x/tg-hook', nativeHookCommandLine: spy }
})

const realPlatform = Object.getOwnPropertyDescriptor(process, 'platform')

function setPlatform(value: NodeJS.Platform): void {
  Object.defineProperty(process, 'platform', { value })
}

beforeEach(() => {
  vi.mocked(nativeHookCommandLine).mockClear()
})

afterEach(() => {
  if (realPlatform !== undefined) Object.defineProperty(process, 'platform', realPlatform)
})

describe('hermesHookCommandFor names the shell its native client is built for', () => {
  // Provenance: HAND-DERIVED from hermes.ts's platform rule: pins the shell name passed, not cmd parsing.
  it('on win32 the native hook line is built for cmd', () => {
    setPlatform('win32')
    expect(hermesHookCommandFor('/x/shim.cjs', 'pre_tool_use')).toEqual(expect.any(String))
    expect(vi.mocked(nativeHookCommandLine).mock.calls.at(-1)?.[0]).toBe('cmd')
  })

  it('off win32 the native hook line is built for sh', () => {
    setPlatform('linux')
    expect(hermesHookCommandFor('/x/shim.cjs', 'pre_tool_use')).toEqual(expect.any(String))
    expect(vi.mocked(nativeHookCommandLine).mock.calls.at(-1)?.[0]).toBe('sh')
  })
})
