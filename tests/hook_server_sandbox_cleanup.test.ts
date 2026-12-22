// Provenance: HAND-DERIVED. A cleanup step that throws is simulated by an error pushed onto a sandbox's cleanup list; no file lock is held.
import * as fs from 'node:fs'

import { describe, expect, it } from 'vitest'

import { cleanupSandboxes, runNodeAsync, sandbox } from './helpers/hook_server_sandbox.js'

describe('hook server sandbox cleanup', () => {
  it('removes every sandbox and throws the failure once when one cleanup step throws', async () => {
    const first = sandbox()
    const second = sandbox()
    second.cleanup.push(() => {
      throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' })
    })
    await expect(cleanupSandboxes()).rejects.toThrow('EBUSY')
    expect(fs.existsSync(first.base)).toBe(false)
    expect(fs.existsSync(second.base)).toBe(false)
  })

  it('ends a child that runNodeAsync started and that is still alive', async () => {
    const sb = sandbox()
    // The script's own 10 s timer is the death condition if the cleanup never runs.
    const run = runNodeAsync(sb, ['-e', 'setTimeout(() => {}, 10000)'], {})
    const child = sb.children[0]
    try {
      expect(child).toBeDefined()
      await cleanupSandboxes()
      expect(child?.killed).toBe(true)
    } finally {
      child?.kill()
      await run
    }
  })
})
