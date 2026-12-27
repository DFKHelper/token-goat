import * as fs from 'node:fs'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'

import type * as NodeOs from 'node:os'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// vi.mock is hoisted: points `~` at a temp dir so no test touches the real ~/.claude.
vi.mock('node:os', async (importOriginal) => {
  const original = await importOriginal<typeof NodeOs>()
  return { ...original, homedir: vi.fn((...args: Parameters<typeof original.homedir>) => original.homedir(...args)) }
})

import * as os from 'node:os'

import { installHooks } from '../src/install.js'
import { setHookSelftestRunnerForTesting } from '../src/hook_selftest.js'
import { clearModuleCaches } from '../src/reset.js'

// PROVENANCE: FORMAT-DERIVED: the built bundle is the entry an install names (process.argv[1]); globalSetup builds it.
const BUNDLE = fileURLToPath(new URL('../dist/token-goat.mjs', import.meta.url))

let TMP = ''
let settingsFile = ''
let origCwd = ''
let argv1Before = ''

beforeEach(() => {
  TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-hooks-concurrent-'))
  ;(os.homedir as unknown as ReturnType<typeof vi.fn>).mockReturnValue(path.join(TMP, 'home'))
  settingsFile = path.join(TMP, 'home', '.claude', 'settings.json')
  fs.mkdirSync(path.dirname(settingsFile), { recursive: true })
  fs.writeFileSync(settingsFile, JSON.stringify({ theme: 'dark' }))
  origCwd = process.cwd()
  fs.mkdirSync(path.join(TMP, 'project'), { recursive: true })
  process.chdir(path.join(TMP, 'project'))
  argv1Before = process.argv[1] ?? ''
  process.argv[1] = BUNDLE
  clearModuleCaches()
})

afterEach(() => {
  setHookSelftestRunnerForTesting(undefined)
  process.argv[1] = argv1Before
  process.chdir(origCwd)
  fs.rmSync(TMP, { recursive: true, force: true })
})

/** A runner that passes every probe and, for the first `saves` calls, saves a new key into settings.json as another program would. */
function savingRunner(saves: number): void {
  let n = 0
  setHookSelftestRunnerForTesting(() => {
    if (n < saves) {
      n += 1
      const doc = JSON.parse(fs.readFileSync(settingsFile, 'utf8')) as Record<string, unknown>
      doc[`saved${String(n)}`] = true
      fs.writeFileSync(settingsFile, JSON.stringify(doc))
    }
    return { status: 0, stdout: '{}', stderr: '' }
  })
}

describe('installHooks when settings.json is saved by another program during the probe', () => {
  it('rebuilds from the new bytes and keeps the concurrent save', () => {
    savingRunner(1)
    installHooks('user', { dev: true })
    const doc = JSON.parse(fs.readFileSync(settingsFile, 'utf8')) as Record<string, unknown>
    expect(doc['saved1']).toBe(true)
    expect(doc['theme']).toBe('dark')
    expect(doc['hooks']).toBeTruthy()
  })

  it('refuses after bounded tries and leaves the saved file as it is', () => {
    savingRunner(100)
    expect(() => installHooks('user', { dev: true })).toThrow(/changed while|saved by another/)
    const doc = JSON.parse(fs.readFileSync(settingsFile, 'utf8')) as Record<string, unknown>
    expect(doc['hooks']).toBeUndefined()
    expect(doc['theme']).toBe('dark')
  })
})
