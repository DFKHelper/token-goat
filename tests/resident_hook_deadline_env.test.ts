// Provenance: HAND-DERIVED env tables.
import { describe, expect, it } from 'vitest'

import { clearInheritedHookDeadline, withoutHookDeadline } from '../src/resident_process.js'

describe('hook deadline helpers', () => {
  it('withoutHookDeadline drops only the deadline from a copy', () => {
    const env = { TOKEN_GOAT_HOOK_DEADLINE_AT: '1', KEEP: 'x' }
    expect(withoutHookDeadline(env)).toEqual({ KEEP: 'x' })
    expect(env.TOKEN_GOAT_HOOK_DEADLINE_AT).toBe('1')
  })

  it('clearInheritedHookDeadline drops it from the given environment in place', () => {
    const env: NodeJS.ProcessEnv = { TOKEN_GOAT_HOOK_DEADLINE_AT: '1', KEEP: 'x' }
    clearInheritedHookDeadline(env)
    expect(env).toEqual({ KEEP: 'x' })
  })
})
