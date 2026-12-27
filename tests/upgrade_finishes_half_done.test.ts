import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as fs from 'node:fs'
import { performUpgrade, syncHooksIfPointerStale } from '../src/cli_upgrade.js'
import { hookPointerPath } from '../src/hook_pointer.js'
import { VERSION } from '../src/version.js'
import { dataDir } from '../src/constants.js'

// HAND-DERIVED: the pointer file carries a `version` string (src/hook_pointer.ts HookPointer); only that field is read here.
function writePointer(version: unknown): void {
  fs.mkdirSync(dataDir(), { recursive: true })
  fs.writeFileSync(hookPointerPath(), JSON.stringify({ schema: 1, version }))
}

describe('a half-done upgrade is finished', () => {
  beforeEach(() => { vi.spyOn(console, 'log').mockImplementation(() => undefined); vi.spyOn(console, 'error').mockImplementation(() => undefined) })
  afterEach(() => { vi.restoreAllMocks(); fs.rmSync(hookPointerPath(), { force: true }) })

  it('syncs the hooks when the pointer names another version than the running one', async () => {
    writePointer('0.0.1')
    const sync = vi.fn(async () => undefined)
    await syncHooksIfPointerStale(sync)
    expect(sync).toHaveBeenCalledTimes(1)
  })

  it('starts nothing when the pointer names the running version', async () => {
    writePointer(VERSION)
    const sync = vi.fn(async () => undefined)
    await syncHooksIfPointerStale(sync)
    expect(sync).not.toHaveBeenCalled()
  })

  it('does nothing without a pointer, with an unreadable one, or without a callback', async () => {
    const sync = vi.fn(async () => undefined)
    await syncHooksIfPointerStale(sync)
    fs.mkdirSync(dataDir(), { recursive: true })
    fs.writeFileSync(hookPointerPath(), '{ not json')
    await syncHooksIfPointerStale(sync)
    writePointer(7)
    await syncHooksIfPointerStale(sync)
    writePointer('0.0.1')
    await syncHooksIfPointerStale(undefined)
    expect(sync).not.toHaveBeenCalled()
  })

  it('both npm failure messages tell the user to run the install step afterwards', async () => {
    const noNpm = await performUpgrade(undefined, null)
    expect(noNpm.ok === false && noNpm.message).toContain('`token-goat install`')
    const failing = await performUpgrade(undefined, { file: process.execPath, prefix: ['-e', 'process.exit(1)', '--'] })
    expect(failing.ok === false && failing.message).toContain('`token-goat install`')
  })
})
