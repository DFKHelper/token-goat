import { createHash } from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
// Importing relay registers every hook module, so runHook dispatches through the production registry.
import { buildEvent } from '../src/relay.js'
import { runHook } from '../src/hook_registry.js'
import { importSessionState } from '../src/session.js'
import { _resetDataDirCacheForTesting, dataDir, dataDirForHome, globalDbPath } from '../src/constants.js'
import { getDb } from '../src/db.js'
import { normalizePath } from '../src/paths.js'
import { recordIndexedRoot } from '../src/indexed_roots.js'
import { runWorkerLoop } from '../src/worker.js'
import { type CpuClock, DutyCycleThrottle } from '../src/duty_cycle.js'
import { sessionsDir } from '../src/sessions_dir.js'
import { loadSavedProjectMap, projectMapKey, pruneSavedProjectMaps, writeSavedProjectMap } from '../src/project_map_briefing.js'
import { servePendingProjectMapRequests } from '../src/project_map_refresh.js'

// Names one saved-entry path whose next open fails with EBUSY; every other open is the real one.
let failOpenOf: string | null = null
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof fs>()
  return {
    ...actual,
    openSync: (...args: Parameters<typeof actual.openSync>) => {
      if (failOpenOf !== null && String(args[0]) === failOpenOf) {
        failOpenOf = null
        throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' })
      }
      return actual.openSync(...args)
    },
  }
})

// Counts every map build in this file. A spawn must never build one; only the worker's cycle does.
let _buildCalls = 0
vi.mock('../src/baseline.js', async (importOriginal) => {
  const original = await importOriginal<Record<string, unknown>>()
  return {
    ...original,
    buildProjectMap: (...args: unknown[]) => {
      _buildCalls++
      return (original['buildProjectMap'] as (...a: unknown[]) => unknown)(...args)
    },
  }
})

// The on-disk entry format the spawn hook has always written: {v, createdAt, text} under cache/project-map-briefing/<hash>.json. PROVENANCE: FORMAT-DERIVED from the entry writer in src/hooks_agent_spawn.ts (the file this suite was written against).
const ENTRY_HASH_CHARS = 32
function cacheDir(): string {
  return path.join(dataDir(), 'cache', 'project-map-briefing')
}
function keyOf(root: string): string {
  return createHash('sha256').update(normalizePath(root)).digest('hex').slice(0, ENTRY_HASH_CHARS)
}
function seedEntry(root: string, createdAt: number, text: string): void {
  fs.mkdirSync(cacheDir(), { recursive: true })
  fs.writeFileSync(path.join(cacheDir(), `${keyOf(root)}.json`), JSON.stringify({ v: 1, createdAt, text }))
}
function requestFiles(): string[] {
  const dir = cacheDir()
  return fs.existsSync(dir) ? fs.readdirSync(dir).filter((name) => name.endsWith('.request.json')) : []
}
function seedHotFn(root: string, name: string): void {
  getDb(globalDbPath())
    .prepare('INSERT INTO symbols (file_path, name, kind, line_start, line_end, body, docstring) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(`${normalizePath(root)}/a.ts`, name, 'function', 1, 1, `export function ${name}() { return 1 }`, '')
}

// Sets the session-state directory's mtime, which the worker reads as foreground activity (see hasRecentForegroundActivity).
function setForegroundMtime(ageMs: number): void {
  fs.mkdirSync(sessionsDir(), { recursive: true })
  const at = new Date(Date.now() - ageMs)
  fs.utimesSync(sessionsDir(), at, at)
}

// One worker cycle on the real default path: no injected index callback. shouldStop is read once before the cycle and once after its work.
async function runWorkerCycle(dataRoot: string): Promise<void> {
  let reads = 0
  await runWorkerLoop(dataRoot, 1, () => {
    reads += 1
    return reads > 1
  })
}
// An idle cycle: the spawn just before wrote session state, which would otherwise read as a foreground turn.
async function runOneWorkerCycle(dataRoot: string): Promise<void> {
  setForegroundMtime(60_000)
  await runWorkerCycle(dataRoot)
}

// The hook reads the cache under dataDir(), so each test gets its own data root; mirrors hooks_agent_spawn.test.ts.
let tmpHome: string
let prevLocal: string | undefined
let prevXdg: string | undefined
let prevHome: string | undefined
let sessionId: string
let prevTestCwd = ''
let cwdSandbox = ''

beforeEach(() => {
  importSessionState({ files: [], hintsShown: [], webFetches: [], bashOutputs: [], curlDownloads: [], outstandingAgentSpawns: [] })
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-map-brief-'))
  prevHome = process.env['TOKEN_GOAT_HOME']
  prevLocal = process.env['LOCALAPPDATA']
  prevXdg = process.env['XDG_DATA_HOME']
  const dataRoot = dataDirForHome(tmpHome)
  const envRoot = process.platform === 'win32' ? path.dirname(path.dirname(dataRoot)) : path.dirname(dataRoot)
  process.env['LOCALAPPDATA'] = envRoot
  process.env['XDG_DATA_HOME'] = envRoot
  _resetDataDirCacheForTesting()
  sessionId = `map-brief-${path.basename(tmpHome)}`
  prevTestCwd = process.cwd()
  cwdSandbox = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-map-cwd-')))
  process.chdir(cwdSandbox)
  _buildCalls = 0
})

afterEach(() => {
  vi.restoreAllMocks()
  process.chdir(prevTestCwd)
  if (prevLocal === undefined) delete process.env['LOCALAPPDATA']
  else process.env['LOCALAPPDATA'] = prevLocal
  if (prevXdg === undefined) delete process.env['XDG_DATA_HOME']
  else process.env['XDG_DATA_HOME'] = prevXdg
  if (prevHome === undefined) delete process.env['TOKEN_GOAT_HOME']
  else process.env['TOKEN_GOAT_HOME'] = prevHome
  _resetDataDirCacheForTesting()
  for (const dir of [tmpHome, cwdSandbox]) {
    try {
      fs.rmSync(dir, { recursive: true, force: true })
    } catch {
      // best-effort cleanup
    }
  }
})

// The three spawn tools and the field each carries its brief in (Claude Code, Copilot CLI, Codex).
const HOST_SPAWNS = [
  ['Claude Code', 'Agent', 'prompt'],
  ['Copilot CLI', 'task', 'prompt'],
  ['Codex', 'spawn_agent', 'message'],
] as const

async function spawnBrief(toolName: string, field: string, brief: string): Promise<string> {
  const result = await runHook(buildEvent('pre_tool_use', { tool_name: toolName, tool_input: { [field]: brief }, session_id: sessionId }))
  expect(result.hookType).toBe('rewriteInput')
  return result.hookType === 'rewriteInput' ? String(result.updatedInput[field]) : ''
}

const MINUTES = 60_000
const DAYS = 24 * 60 * MINUTES

describe.each(HOST_SPAWNS)('spawn briefing, %s (%s)', (_host, toolName, field) => {
  it('serves an entry 301 seconds old with its age and a pointer, builds nothing, and leaves a refresh request', async () => {
    seedEntry(cwdSandbox, Date.now() - 301_000, 'Files: 640 (saved map)')
    const brief = await spawnBrief(toolName, field, `Map the repo ${toolName}.`)
    expect(brief).toContain('Files: 640 (saved map)')
    expect(brief).toContain('token-goat map --compact')
    expect(_buildCalls).toBe(0)
    expect(requestFiles()).toHaveLength(1)
  })

  it('names token-goat map --compact, builds nothing, and leaves a refresh request when no entry exists', async () => {
    const brief = await spawnBrief(toolName, field, `Find the entry points ${toolName}.`)
    expect(brief).toContain('token-goat map --compact')
    expect(brief).not.toContain('Files:')
    expect(_buildCalls).toBe(0)
    expect(requestFiles()).toHaveLength(1)
  })

  it('serves a fresh entry exactly, with no age line and no request', async () => {
    seedEntry(cwdSandbox, Date.now() - 10_000, 'Files: 12 (fresh map)')
    const brief = await spawnBrief(toolName, field, `Read the layout ${toolName}.`)
    expect(brief).toContain('Files: 12 (fresh map)')
    expect(brief).not.toContain('token-goat map --compact')
    expect(_buildCalls).toBe(0)
    expect(requestFiles()).toHaveLength(0)
  })

  it('serves no map and leaves a request for an entry older than seven days', async () => {
    seedEntry(cwdSandbox, Date.now() - 8 * DAYS, 'Files: 99 (ancient map)')
    const brief = await spawnBrief(toolName, field, `Survey the tree ${toolName}.`)
    expect(brief).not.toContain('Files: 99')
    expect(brief).toContain('token-goat map --compact')
    expect(_buildCalls).toBe(0)
    expect(requestFiles()).toHaveLength(1)
  })

  it('a root with more than 64 entries gets no map and leaves no request', async () => {
    for (let index = 0; index < 65; index++) fs.mkdirSync(path.join(cwdSandbox, `child-${index}`))
    const brief = await spawnBrief(toolName, field, `Scan the wide root ${toolName}.`)
    expect(brief).not.toContain('token-goat map --compact')
    expect(_buildCalls).toBe(0)
    expect(requestFiles()).toHaveLength(0)
  })
})

// Reads one wall second and one CPU second per call, so every CPU sample reports a full core busy.
function fullCoreClock(): CpuClock {
  let wallMs = 0
  let cpuMs = 0
  return {
    wallMs: () => (wallMs += 1000),
    cpuMs: () => (cpuMs += 1000),
  }
}

describe('a saved map build waits for the CPU and counts as worker work', () => {
  it('a saved map is not built while the CPU is saturated, and its request stays queued', async () => {
    seedHotFn(cwdSandbox, 'alphaFn')
    await spawnBrief('Agent', 'prompt', 'Look at the repo.')
    setForegroundMtime(60_000)
    const env = { TG_WORKER_CPU_SATURATION_WINDOW_MS: '1', TG_WORKER_CPU_SATURATION_THRESHOLD_PERCENT: '1', TG_WORKER_CPU_MAX_SLEEP_MS: '1' }
    const previous = Object.keys(env).map((key) => [key, process.env[key]] as const)
    Object.assign(process.env, env)
    try {
      let reads = 0
      await runWorkerLoop(dataDir(), 1, () => {
        reads += 1
        return reads > 1
      }, { cpuClock: fullCoreClock() })
    } finally {
      for (const [key, value] of previous) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
    }
    expect(_buildCalls).toBe(0)
    expect(requestFiles()).toHaveLength(1)
  })

  it('a cycle that builds a saved map rests like a cycle that indexed files', async () => {
    seedHotFn(cwdSandbox, 'alphaFn')
    await spawnBrief('Agent', 'prompt', 'Look at the repo.')
    setForegroundMtime(60_000)
    const throttle = new DutyCycleThrottle(1)
    const REST_MS = 7
    const restSpy = vi.spyOn(throttle, 'restMs').mockReturnValue(REST_MS)
    const timerSpy = vi.spyOn(globalThis, 'setTimeout')
    try {
      // Stops once the loop has scheduled a sleep (or after a bounded number of checks), so the sleep is observed.
      let reads = 0
      await runWorkerLoop(dataDir(), 1, () => {
        reads += 1
        return timerSpy.mock.calls.some((args) => args[1] === REST_MS) || reads > 20
      }, { drainThrottle: throttle })
      expect(_buildCalls).toBe(1)
      expect(restSpy).toHaveBeenCalled()
      // The cycle's sleep waits out the rest the build returned, not the poll interval alone.
      expect(timerSpy.mock.calls.some((args) => args[1] === REST_MS)).toBe(true)
    } finally {
      timerSpy.mockRestore()
    }
  })
})

describe('saved map entries: bounds, failed writes, pruning, keys', () => {
  it('a damaged saved entry gives no map, does not throw, and leaves a refresh request', async () => {
    fs.mkdirSync(cacheDir(), { recursive: true })
    fs.writeFileSync(path.join(cacheDir(), `${keyOf(cwdSandbox)}.json`), '{"v":1,"createdAt":')
    const brief = await spawnBrief('Agent', 'prompt', 'Look at the repo.')
    expect(brief).toContain('No saved project map')
    expect(brief).not.toContain('# Project map')
    expect(requestFiles()).toHaveLength(1)
  })

  it('an oversized saved entry on disk is not served', async () => {
    seedEntry(cwdSandbox, Date.now(), 'big '.repeat(300_000))
    const brief = await spawnBrief('Agent', 'prompt', 'Look at the repo.')
    expect(brief).not.toContain('big big big')
    expect(requestFiles()).toHaveLength(1)
  })

  it('an empty directory at a request path is removed, and a later request still builds the map', async () => {
    seedHotFn(cwdSandbox, 'alphaFn')
    const requestPath = path.join(cacheDir(), `${keyOf(cwdSandbox)}.request.json`)
    fs.mkdirSync(requestPath, { recursive: true })
    await spawnBrief('Agent', 'prompt', 'First look at the repo.')
    await runOneWorkerCycle(dataDir())
    expect(fs.existsSync(requestPath)).toBe(false)
    await spawnBrief('Agent', 'prompt', 'Second look at the repo.')
    await runOneWorkerCycle(dataDir())
    expect(_buildCalls).toBe(1)
    const brief = await spawnBrief('Agent', 'prompt', 'Third look at the repo.')
    expect(brief).toContain('- alphaFn (function)')
  })

  it('a failed entry write is not remembered and leaves no temp file', () => {
    fs.mkdirSync(path.join(cacheDir(), `${keyOf(cwdSandbox)}.json`), { recursive: true })
    writeSavedProjectMap(dataDir(), cwdSandbox, { createdAt: Date.now(), text: 'saved text' })
    expect(loadSavedProjectMap(dataDir(), cwdSandbox)).toBeUndefined()
    expect(fs.readdirSync(cacheDir()).filter((name) => name.endsWith('.tmp'))).toEqual([])
  })

  it('the key is the same for a root spelled with a lowercase drive letter', () => {
    expect(projectMapKey('c:/Proj/app')).toBe(projectMapKey('C:/Proj/app'))
    expect(projectMapKey('C:/Proj/app')).not.toBe(projectMapKey('C:/proj/app'))
  })

  it('one serve cycle drops saved maps that are too old, future-dated or damaged', async () => {
    await spawnBrief('Agent', 'prompt', 'Look at the repo.')
    // The clock is read after the spawn, so the request it left is not future-dated to the serve.
    const now = Date.now()
    const day = 24 * 3_600_000
    seedEntry('/tg-prune/old', now - 8 * day, 'old text')
    seedEntry('/tg-prune/future', now + day, 'future text')
    fs.writeFileSync(path.join(cacheDir(), `${keyOf('/tg-prune/damaged')}.json`), '{not json')
    seedEntry('/tg-prune/fresh', now - day, 'fresh text')
    servePendingProjectMapRequests(dataDir(), () => now)
    expect(fs.existsSync(path.join(cacheDir(), `${keyOf('/tg-prune/old')}.json`))).toBe(false)
    expect(fs.existsSync(path.join(cacheDir(), `${keyOf('/tg-prune/future')}.json`))).toBe(false)
    expect(fs.existsSync(path.join(cacheDir(), `${keyOf('/tg-prune/damaged')}.json`))).toBe(false)
    expect(fs.existsSync(path.join(cacheDir(), `${keyOf('/tg-prune/fresh')}.json`))).toBe(true)
  })

  it('a saved entry that fails to open once is kept, and a later pass still serves it', () => {
    const now = Date.now()
    const day = 24 * 3_600_000
    const root = '/tg-prune/busy'
    seedEntry(root, now - day, 'busy text')
    const file = path.join(cacheDir(), `${keyOf(root)}.json`)
    failOpenOf = file
    // Pruning runs from the serve path only with a pending request, so the test calls the pruning function itself.
    pruneSavedProjectMaps(dataDir(), now)
    expect(failOpenOf).toBeNull()
    expect(fs.existsSync(file)).toBe(true)
    pruneSavedProjectMaps(dataDir(), now)
    expect(fs.existsSync(file)).toBe(true)
    expect(loadSavedProjectMap(dataDir(), root)?.text).toBe('busy text')
  })
})

describe('spawn briefing: the saved entry and the worker', () => {
  it('a worker cycle during a foreground turn leaves the request for an idle cycle', async () => {
    seedHotFn(cwdSandbox, 'alphaFn')
    await spawnBrief('Agent', 'prompt', 'First look at the repo.')
    expect(requestFiles()).toHaveLength(1)
    setForegroundMtime(0)
    await runWorkerCycle(dataDir())
    expect(_buildCalls).toBe(0)
    expect(requestFiles()).toHaveLength(1)
    await runOneWorkerCycle(dataDir())
    expect(_buildCalls).toBe(1)
    expect(requestFiles()).toHaveLength(0)
  })

  it('after one worker cycle on the real default path, the next spawn gets a fresh map', async () => {
    seedHotFn(cwdSandbox, 'alphaFn')
    await spawnBrief('Agent', 'prompt', 'First look at the repo.')
    expect(requestFiles()).toHaveLength(1)
    await runOneWorkerCycle(dataDir())
    expect(_buildCalls).toBe(1)
    expect(requestFiles()).toHaveLength(0)
    const brief = await spawnBrief('Agent', 'prompt', 'Second look at the repo.')
    expect(brief).toContain('- alphaFn (function)')
    expect(brief).not.toContain('token-goat map --compact')
    expect(_buildCalls).toBe(1)
  })

  it('two projects each get their own map from the worker, one per cycle', async () => {
    const projectA = cwdSandbox
    const projectB = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-map-other-')))
    try {
      seedHotFn(projectA, 'alphaFn')
      seedHotFn(projectB, 'betaFn')
      await spawnBrief('Agent', 'prompt', 'Project A question.')
      process.chdir(projectB)
      await spawnBrief('Agent', 'prompt', 'Project B question.')
      expect(requestFiles()).toHaveLength(2)
      await runOneWorkerCycle(dataDir())
      expect(requestFiles()).toHaveLength(1)
      await runOneWorkerCycle(dataDir())
      expect(requestFiles()).toHaveLength(0)
      expect(_buildCalls).toBe(2)
      const briefB = await spawnBrief('Agent', 'prompt', 'Project B again.')
      expect(briefB).toContain('- betaFn (function)')
      expect(briefB).not.toContain('- alphaFn (function)')
      process.chdir(projectA)
      const briefA = await spawnBrief('Agent', 'prompt', 'Project A again.')
      expect(briefA).toContain('- alphaFn (function)')
      expect(briefA).not.toContain('- betaFn (function)')
    } finally {
      process.chdir(cwdSandbox)
      fs.rmSync(projectB, { recursive: true, force: true })
    }
  })

  it('an in-memory entry older than five minutes does not hide a newer entry on disk', async () => {
    const t0 = Date.now()
    seedEntry(cwdSandbox, t0 - 1_000, 'Files: 1 (older map)')
    const nowSpy = vi.spyOn(Date, 'now')
    nowSpy.mockReturnValue(t0)
    await spawnBrief('Agent', 'prompt', 'Warm the memory cache.')
    // Memory now holds the older entry; time moves past its window and a newer entry lands on disk.
    nowSpy.mockReturnValue(t0 + 301_000)
    seedEntry(cwdSandbox, t0 + 300_000, 'Files: 2 (newer map)')
    const brief = await spawnBrief('Agent', 'prompt', 'After the window.')
    expect(brief).toContain('Files: 2 (newer map)')
    expect(brief).not.toContain('Files: 1 (older map)')
    expect(_buildCalls).toBe(0)
  })

  it('a session start in an indexed project leaves a refresh request when its entry is missing', async () => {
    recordIndexedRoot(cwdSandbox)
    await runHook(buildEvent('session_start', { session_id: sessionId, cwd: cwdSandbox }))
    expect(requestFiles()).toHaveLength(1)
    expect(_buildCalls).toBe(0)
  })

  it('a session start in an indexed project with a fresh entry leaves no request', async () => {
    recordIndexedRoot(cwdSandbox)
    seedEntry(cwdSandbox, Date.now() - 10_000, 'Files: 3 (fresh)')
    await runHook(buildEvent('session_start', { session_id: sessionId, cwd: cwdSandbox }))
    expect(requestFiles()).toHaveLength(0)
  })

  it('a subagent start with a stale entry carries the same age line and pointer as a spawn', async () => {
    seedEntry(cwdSandbox, Date.now() - 301_000, 'Files: 7 (saved for start)')
    const result = await runHook(buildEvent('subagent_start', { session_id: sessionId, cwd: cwdSandbox }))
    expect(result.hookType).toBe('context')
    const text = result.hookType === 'context' ? String(result.context) : ''
    expect(text).toContain('Files: 7 (saved for start)')
    expect(text).toContain('token-goat map --compact')
    expect(_buildCalls).toBe(0)
  })

  it('a request naming the home folder makes the worker build nothing', async () => {
    // Requests are data on disk; the worker must refuse a drive root and the home folder even when a request names one.
    const home = os.homedir()
    fs.mkdirSync(cacheDir(), { recursive: true })
    const key = keyOf(home)
    fs.writeFileSync(path.join(cacheDir(), `${key}.request.json`), JSON.stringify({ v: 1, root: home, requestedAt: Date.now() }))
    await runOneWorkerCycle(dataDir())
    expect(_buildCalls).toBe(0)
    expect(fs.existsSync(path.join(cacheDir(), `${key}.json`))).toBe(false)
  })
})
