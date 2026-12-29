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
    await syncHooksIfPointerStale(sync, false)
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

describe('the pointer sync follows the pointer, not a difference', () => {
  beforeEach(() => { vi.spyOn(console, 'log').mockImplementation(() => undefined); vi.spyOn(console, 'error').mockImplementation(() => undefined); process.exitCode = undefined })
  afterEach(() => { vi.restoreAllMocks(); fs.rmSync(hookPointerPath(), { force: true }); process.exitCode = undefined })

  // HAND-DERIVED: 999.0.0 outranks any real release by its numbers, and a prerelease of 999.0.0 outranks every 998.x.
  it.each(['999.0.0', '999.0.0-rc.1'])('leaves every file alone when the pointer names the newer version %s', async (newer) => {
    writePointer(newer)
    const sync = vi.fn(async () => undefined)
    await syncHooksIfPointerStale(sync, false)
    expect(sync).not.toHaveBeenCalled()
    expect(JSON.parse(fs.readFileSync(hookPointerPath(), 'utf8')).version).toBe(newer)
    expect(process.exitCode).toBeUndefined()
  })

  it('still syncs when the pointer names an older version, in an installed package', async () => {
    writePointer('0.0.1')
    const sync = vi.fn(async () => undefined)
    await syncHooksIfPointerStale(sync, false)
    expect(sync).toHaveBeenCalledTimes(1)
  })

  it('from a development checkout with an older pointer exits 0, changes nothing and names the dev install', async () => {
    writePointer('0.0.1')
    const sync = vi.fn(async () => undefined)
    const log = vi.mocked(console.log)
    await syncHooksIfPointerStale(sync, true)
    expect(sync).not.toHaveBeenCalled()
    expect(process.exitCode).toBeUndefined()
    expect(JSON.parse(fs.readFileSync(hookPointerPath(), 'utf8')).version).toBe('0.0.1')
    expect(log.mock.calls.map((c) => String(c[0])).join('\n')).toContain('token-goat install --dev')
  })

  it('from a development checkout with a newer pointer stays silent', async () => {
    writePointer('999.0.0')
    const sync = vi.fn(async () => undefined)
    await syncHooksIfPointerStale(sync, true)
    expect(sync).not.toHaveBeenCalled()
    expect(vi.mocked(console.log)).not.toHaveBeenCalled()
  })
})
