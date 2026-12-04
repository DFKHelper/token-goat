/** HAND-DERIVED from src/hook_server.ts resolveIdleExitMs: defaults 30 min primary, 3 min overflow. */
import { describe, expect, it } from 'vitest'

import { resolveIdleExitMs } from '../src/hook_server.js'

const PRIMARY_MS = 30 * 60_000
const OVERFLOW_MS = 3 * 60_000

describe('resolveIdleExitMs', () => {
  it('is exported and uses the slot default when the variable is unset', () => {
    expect(typeof resolveIdleExitMs).toBe('function')
    expect(resolveIdleExitMs(0, {})).toBe(PRIMARY_MS)
    expect(resolveIdleExitMs(1, {})).toBe(OVERFLOW_MS)
  })

  it('lowers the idle period to a smaller positive whole number, on either slot', () => {
    expect(resolveIdleExitMs(0, { TG_HOOK_SERVER_IDLE_EXIT_MS: '5000' })).toBe(5000)
    expect(resolveIdleExitMs(1, { TG_HOOK_SERVER_IDLE_EXIT_MS: ' 5000 ' })).toBe(5000)
  })

  it('never lengthens the default', () => {
    expect(resolveIdleExitMs(0, { TG_HOOK_SERVER_IDLE_EXIT_MS: String(PRIMARY_MS + 1) })).toBe(PRIMARY_MS)
    expect(resolveIdleExitMs(1, { TG_HOOK_SERVER_IDLE_EXIT_MS: String(OVERFLOW_MS * 2) })).toBe(OVERFLOW_MS)
  })

  it('ignores anything that is not a positive whole number of milliseconds', () => {
    for (const given of ['', '0', '-5', '1.5', '1e3', 'soon', '9007199254740993']) {
      expect(resolveIdleExitMs(0, { TG_HOOK_SERVER_IDLE_EXIT_MS: given })).toBe(PRIMARY_MS)
    }
  })
})
