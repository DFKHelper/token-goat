import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { rmInSandbox, sandboxRmRefusal } from './helpers/sandbox-rm.js'

// HAND-DERIVED: the env objects below are built by hand to put each target on one side of each boundary; the real-home layout (run root under the real home's Temp) mirrors a Windows run, where TG_TEST_RUN_ROOT lands under %LOCALAPPDATA%\Temp.
const realHome = path.resolve('/users/dev')
const runRoot = path.join(realHome, 'AppData', 'Local', 'Temp', 'tg-test-run-x')
const env = { TG_TEST_RUN_ROOT: runRoot, TG_REAL_HOME: realHome, TG_REAL_USERPROFILE: realHome }

describe('sandboxRmRefusal', () => {
  it('admits a path strictly inside the run root', () => {
    expect(sandboxRmRefusal(path.join(runRoot, 'tg-test-data-1', '.claude'), env)).toBeNull()
  })

  it.each([
    ['the real home .claude', path.join(realHome, '.claude')],
    ['the real home itself', realHome],
    ['an ancestor of the real home', path.dirname(realHome)],
    ['the run root itself', runRoot],
    ['a sibling that shares the run root as a string prefix', `${runRoot}-other`],
    ['a dot-dot escape', path.join(runRoot, '..', 'elsewhere')],
  ])('refuses %s', (_label, target) => {
    expect(sandboxRmRefusal(target, env)).toMatch(/^refusing to delete/)
  })

  it('refuses everything when the run root is unset (setup did not run)', () => {
    expect(sandboxRmRefusal(path.join(runRoot, 'x'), { TG_REAL_HOME: realHome })).toMatch(/TG_TEST_RUN_ROOT is unset/)
  })

  it('refuses a target that contains the real home even when it sits under the run root', () => {
    const nestedHome = path.join(runRoot, 'home')
    expect(sandboxRmRefusal(runRoot + path.sep + 'x', { ...env, TG_REAL_HOME: path.join(runRoot, 'x', 'me') })).toMatch(/real HOME/)
    expect(sandboxRmRefusal(nestedHome, { ...env, TG_REAL_USERPROFILE: nestedHome })).toMatch(/real USERPROFILE/)
  })
})

describe('sandboxRmRefusal with a link on the path', () => {
  // A junction on Windows (no admin needed), a directory symlink elsewhere.
  const linkType = process.platform === 'win32' ? 'junction' : 'dir'
  const undo: Array<() => void> = []
  afterEach(() => {
    for (const step of undo.splice(0).reverse()) step()
  })
  // A folder under the OS temp dir, returned by its physical spelling; removed after the test.
  const folder = (prefix: string): string => {
    const fresh = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
    undo.push(() => fs.rmSync(fresh, { recursive: true, force: true }))
    return fs.realpathSync.native(fresh)
  }
  // A link at `at` to `to`; removed as a link, never through it, before its folders go.
  const link = (to: string, at: string): void => {
    fs.symlinkSync(to, at, linkType)
    undo.push(() => (process.platform === 'win32' ? fs.rmdirSync(at) : fs.unlinkSync(at)))
  }

  it('admits a target spelled by its real path when the run root is reached through a link', () => {
    const physical = folder('tg-sandbox-rm-real-')
    const root = path.join(folder('tg-sandbox-rm-base-'), 'root-link')
    link(physical, root)
    expect(sandboxRmRefusal(path.join(physical, 'tg-test-data-1'), { ...env, TG_TEST_RUN_ROOT: root })).toBeNull()
  })

  it('admits a target spelled through the link when the run root is spelled by its real path', () => {
    const physical = folder('tg-sandbox-rm-real-')
    const viaLink = path.join(folder('tg-sandbox-rm-base-'), 'root-link')
    link(physical, viaLink)
    expect(sandboxRmRefusal(path.join(viaLink, 'tg-test-data-1'), { ...env, TG_TEST_RUN_ROOT: physical })).toBeNull()
  })

  it('refuses a child reached through a link inside the run root whose target is outside it', () => {
    const physical = folder('tg-sandbox-rm-real-')
    const outside = folder('tg-sandbox-rm-out-')
    link(outside, path.join(physical, 'escape'))
    expect(sandboxRmRefusal(path.join(physical, 'escape', 'child'), { ...env, TG_TEST_RUN_ROOT: physical })).toMatch(/^refusing to delete/)
  })

  it('refuses a dangling link inside the run root whose target is outside it', () => {
    const physical = folder('tg-sandbox-rm-real-')
    const outside = folder('tg-sandbox-rm-out-')
    link(path.join(outside, 'not-yet-there'), path.join(physical, 'dangle'))
    expect(sandboxRmRefusal(path.join(physical, 'dangle'), { ...env, TG_TEST_RUN_ROOT: physical })).toMatch(/^refusing to delete/)
  })

  it('refuses the run root itself when it is reached through a link', () => {
    const physical = folder('tg-sandbox-rm-real-')
    const root = path.join(folder('tg-sandbox-rm-base-'), 'root-link')
    link(physical, root)
    expect(sandboxRmRefusal(root, { ...env, TG_TEST_RUN_ROOT: root })).toMatch(/^refusing to delete/)
  })
})

describe('rmInSandbox under the live suite setup', () => {
  it('deletes the sandboxed ~/.claude the tests write into', () => {
    const dir = path.join(os.homedir(), '.claude', 'sandbox-rm-probe')
    fs.mkdirSync(dir, { recursive: true })
    rmInSandbox(path.join(os.homedir(), '.claude'))
    expect(fs.existsSync(path.join(os.homedir(), '.claude'))).toBe(false)
  })

  const real = process.env['TG_REAL_HOME'] ?? process.env['TG_REAL_USERPROFILE']
  it.skipIf(!real)('throws, deleting nothing, for the real home', () => {
    expect(() => rmInSandbox(path.join(real!, '.claude-token-goat-never-exists'))).toThrow(/refusing to delete/)
  })
})
