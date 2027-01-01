// Provenance: HAND-DERIVED. The marker file name comes from src/worker_lifecycle.ts; the stand-in npm is a node one-liner.
/** `upgrade` forgets the worker liveness throttle once npm has returned, so the next edit judges the pid file at once. */
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type * as ConstantsModule from '../src/constants.js'
import { performUpgrade } from '../src/cli_upgrade.js'
import { dataDir } from '../src/constants.js'
import { removeTree } from './helpers/remove_tree.js'

// The test data folder is a default one, which a build that may not raise the default index leaves alone; the row needs the liveness check to run.
vi.mock('../src/constants.js', async (importOriginal) => ({
  ...(await importOriginal<typeof ConstantsModule>()),
  buildMustAvoidDefaultFolder: () => false,
}))

const markerPath =(): string => path.join(dataDir(), 'worker-healthcheck.marker')
let scratch = ''

beforeEach(() => {
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-upgrade-marker-'))
  fs.mkdirSync(dataDir(), { recursive: true })
  fs.writeFileSync(markerPath(), '')
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
  vi.spyOn(console, 'log').mockImplementation(() => undefined)
})

afterEach(() => {
  vi.unstubAllEnvs()
  removeTree(scratch)
  vi.restoreAllMocks()
})

/** A stand-in npm that records whether the marker was still on disk while it ran, then exits with `code`. */
function standInNpm(code: number): { file: string; prefix: string[]; seen: () => string } {
  const seenFile = path.join(scratch, 'seen.txt')
  const script = `if(process.argv.includes('install'))require('node:fs').writeFileSync(${JSON.stringify(seenFile)}, String(require('node:fs').existsSync(${JSON.stringify(markerPath())})));process.exit(${code})`
  return { file: process.execPath, prefix: ['-e', script, '--'], seen: () => fs.readFileSync(seenFile, 'utf8') }
}

describe('performUpgrade and the worker health-check marker', () => {
  it('clears a fresh marker after npm succeeds, but not before npm runs', async () => {
    const npm = standInNpm(0)
    await performUpgrade(async () => undefined, npm)
    expect(npm.seen(), 'the marker was gone while npm ran, so a hook could start the old worker during the swap').toBe('true')
    expect(fs.existsSync(markerPath()), 'a fresh marker survived the upgrade').toBe(false)
  }, 30_000)

  it('lets the next edit look for a worker again', async () => {
    vi.stubEnv('TOKEN_GOAT_NO_WORKER_SPAWN', '')
    vi.stubEnv('TG_SESSION_START_DEFER_WORKER', '1')
    const wrote = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
    vi.resetModules()
    const { ensureWorkerAlive } = await import('../src/worker_lifecycle.js')
    const wakes = (): number => wrote.mock.calls.filter(([chunk]) => String(chunk).includes('TG_WORKER_WAKE_V1')).length
    ensureWorkerAlive(dataDir())
    expect(wakes(), 'a fresh marker did not hold the worker check off').toBe(0)
    fs.writeFileSync(markerPath(), '')
    await performUpgrade(async () => undefined, standInNpm(0))
    ensureWorkerAlive(dataDir())
    vi.unstubAllEnvs()
    expect(wakes(), 'the edit after the upgrade did not ask for a worker').toBe(1)
  }, 30_000)

  it('clears the marker after npm fails too', async () => {
    const npm = standInNpm(1)
    const result = await performUpgrade(async () => undefined, npm)
    expect(result.ok, 'the stand-in npm failure was not reported').toBe(false)
    expect(npm.seen(), 'the marker was gone while npm ran').toBe('true')
    expect(fs.existsSync(markerPath()), 'a fresh marker survived a failed upgrade').toBe(false)
  }, 30_000)
})
