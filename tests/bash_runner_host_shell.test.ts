// The wrapped command's runner tells wrappedShell which host it runs for. PROVENANCE: HAND-DERIVED; the host comes from detectHarness's own override variable (src/bridges/registry.ts), the shell choice per host is pinned in tests/shell_choice.test.ts.
import { afterEach, describe, expect, it, vi } from 'vitest'

const asked = vi.hoisted(() => ({ inputs: [] as unknown[] }))

vi.mock('../src/shell.js', async (importOriginal) => {
  const original = await importOriginal<Record<string, unknown>>()
  return { ...original, wrappedShell: (inputs?: unknown) => { asked.inputs.push(inputs); return '/x/bash' } }
})

import { spawnTarget } from '../src/bash_runner.js'

const saved = process.env['TOKEN_GOAT_HARNESS_OVERRIDE']
afterEach(() => {
  if (saved === undefined) delete process.env['TOKEN_GOAT_HARNESS_OVERRIDE']
  else process.env['TOKEN_GOAT_HARNESS_OVERRIDE'] = saved
  asked.inputs.length = 0
})

describe('spawnTarget names the running host to wrappedShell', () => {
  it.each(['copilot_cli', 'claudecode'])('%s', (host) => {
    process.env['TOKEN_GOAT_HARNESS_OVERRIDE'] = host
    const target = spawnTarget('ls', undefined)
    expect(target.file).toBe('/x/bash')
    expect(asked.inputs).toEqual([{ host }])
  })
})
