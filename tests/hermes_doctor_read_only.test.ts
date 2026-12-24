/** A read-only doctor run writes no native copy or hook pointer and clears no broken marker. */
// PROVENANCE: HAND-DERIVED: assertions are written here; installHermes only seeds the config under test.
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type * as HermesModule from '../src/bridges/hermes.js'
import * as hermes from '../src/bridges/hermes.js'
import { installHermes, uninstallHermes, wiredHermesHookWords } from '../src/bridges/hermes_install.js'
import type * as HookPointerModule from '../src/hook_pointer.js'

vi.mock('../src/bridges/hermes.js', async (importOriginal) => {
  const actual = await importOriginal<typeof HermesModule>()
  return { ...actual, hermesHookCommandFor: vi.fn(actual.hermesHookCommandFor) }
})

vi.mock('../src/hook_pointer.js', async (importOriginal) => {
  const actual = await importOriginal<typeof HookPointerModule>()
  return { ...actual, writeHookPointer: vi.fn(() => true), clearHookBroken: vi.fn() }
})

describe('a read-only doctor run writes nothing', () => {
  let tmp = ''
  let savedHome: string | undefined

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-hermes-doctor-'))
    savedHome = process.env.HERMES_HOME
    process.env.HERMES_HOME = path.join(tmp, 'hermes')
  })

  afterEach(() => {
    if (savedHome === undefined) delete process.env.HERMES_HOME
    else process.env.HERMES_HOME = savedHome
    fs.rmSync(tmp, { recursive: true, force: true })
  })

  it('the hook commands a doctor run builds pass sync false', () => {
    installHermes()
    vi.mocked(hermes.hermesHookCommandFor).mockClear()
    wiredHermesHookWords()
    const calls = vi.mocked(hermes.hermesHookCommandFor).mock.calls
    expect(calls.length).toBeGreaterThan(0)
    expect(calls.map((call) => call[2])).toEqual(calls.map(() => ({ sync: false })))
  })

  it('an uninstall that restores the pre-install config builds its comparison with sync false', () => {
    const config = path.join(tmp, 'hermes', 'config.yaml')
    fs.mkdirSync(path.dirname(config), { recursive: true })
    fs.writeFileSync(config, 'model: example\n')
    installHermes()
    vi.mocked(hermes.hermesHookCommandFor).mockClear()
    expect(uninstallHermes()).toBe(true)
    const calls = vi.mocked(hermes.hermesHookCommandFor).mock.calls
    expect(calls.length).toBeGreaterThan(0)
    expect(calls.map((call) => call[2])).toEqual(calls.map(() => ({ sync: false })))
    expect(fs.readFileSync(config, 'utf8')).toBe('model: example\n')
  })

  it('a doctor run on a fresh module registry writes no hook pointer and clears no broken marker', async () => {
    installHermes()
    vi.resetModules()
    const pointer = await import('../src/hook_pointer.js')
    const doctor = await import('../src/bridges/hermes_install.js')
    vi.mocked(pointer.writeHookPointer).mockClear()
    vi.mocked(pointer.clearHookBroken).mockClear()
    doctor.wiredHermesHookWords()
    expect(vi.mocked(pointer.writeHookPointer)).not.toHaveBeenCalled()
    expect(vi.mocked(pointer.clearHookBroken)).not.toHaveBeenCalled()
  })
})
