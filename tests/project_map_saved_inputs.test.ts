import { spawnSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { loadSavedProjectMap, projectMapBriefingText, projectMapCacheDir, projectMapKey, projectMapRequestFile, pruneSavedProjectMaps } from '../src/project_map_briefing.js'
import { servePendingProjectMapRequests } from '../src/project_map_refresh.js'

// Paths the test refuses to open for a blocking read: a FIFO waits for a writer, so the wrapper records the attempt and throws instead of waiting.
const blockingPaths = vi.hoisted(() => new Set<string>())
const blockedOpens = vi.hoisted(() => [] as string[])
const blockedReads = vi.hoisted(() => [] as string[])
// Every path handed to openSync, in call order, so a row can count the entries one call opened.
const openLog = vi.hoisted(() => [] as string[])

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof fs>()
  const blockedAt = (p: unknown): string | undefined => (typeof p === 'string' && blockingPaths.has(p) ? p : undefined)
  return {
    ...actual,
    openSync: ((...args: Parameters<typeof actual.openSync>) => {
      const [p, flags] = args
      if (typeof p === 'string') openLog.push(p)
      const blocked = blockedAt(p)
      // A numeric flag set with O_NONBLOCK, or any numeric flag on Windows (where a FIFO does not exist), cannot block.
      const cannotBlock = typeof flags === 'number' && (process.platform === 'win32' || (flags & actual.constants.O_NONBLOCK) !== 0)
      if (blocked !== undefined && !cannotBlock) {
        blockedOpens.push(blocked)
        throw new Error(`would block: ${blocked}`)
      }
      return actual.openSync(...args)
    }) as typeof actual.openSync,
    readFileSync: ((...args: Parameters<typeof actual.readFileSync>) => {
      const blocked = blockedAt(args[0])
      if (blocked !== undefined) {
        blockedReads.push(blocked)
        throw new Error(`would block: ${blocked}`)
      }
      return actual.readFileSync(...args)
    }) as typeof actual.readFileSync,
  }
})

const DAY = 24 * 60 * 60 * 1000
const ENTRY_NAME = /^[0-9a-f]{32}\.json$/

let tmpRoot: string
let dataRoot: string
let roots: string[] = []

beforeEach(() => {
  tmpRoot = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-map-inputs-')))
  dataRoot = path.join(tmpRoot, 'data')
  roots = []
  blockingPaths.clear()
  blockedOpens.length = 0
  blockedReads.length = 0
  openLog.length = 0
})

afterEach(() => {
  blockingPaths.clear()
  vi.restoreAllMocks()
  fs.rmSync(tmpRoot, { recursive: true, force: true })
})

// A fresh project folder that the map may be built for; it holds two files so it is never empty.
function projectRoot(): string {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(tmpRoot, 'proj-')))
  roots.push(root)
  fs.writeFileSync(path.join(root, 'a.ts'), 'export const a = 1\n')
  return root
}

function makeFifo(file: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const made = spawnSync('mkfifo', [file], { encoding: 'utf8' })
  expect(made.status, made.stderr).toBe(0)
}

function hex2(n: number): string {
  return n.toString(16).padStart(2, '0')
}

describe('a saved map input that is not a regular file is refused without blocking', () => {
  it.skipIf(process.platform === 'win32')('a FIFO saved entry is never opened for a blocking read', () => {
    const root = projectRoot()
    const entry = path.join(projectMapCacheDir(dataRoot), `${projectMapKey(root)}.json`)
    makeFifo(entry)
    blockingPaths.add(entry)
    const text = projectMapBriefingText(dataRoot, root, Date.now())
    expect(blockedOpens, 'a blocking open of the FIFO entry').toEqual([])
    expect(text).toContain('No saved project map')
  })

  it('a plain-mode open of a saved entry that blocks is never made (simulated FIFO on every host)', () => {
    const root = projectRoot()
    const entry = path.join(projectMapCacheDir(dataRoot), `${projectMapKey(root)}.json`)
    fs.mkdirSync(path.dirname(entry), { recursive: true })
    fs.writeFileSync(entry, JSON.stringify({ v: 1, createdAt: Date.now(), text: 'saved' }))
    blockingPaths.add(entry)
    projectMapBriefingText(dataRoot, root, Date.now())
    expect(blockedOpens, 'a plain-mode open of the entry').toEqual([])
  })

  it.skipIf(process.platform === 'win32')('a FIFO request file is removed without being read', () => {
    const root = projectRoot()
    const request = projectMapRequestFile(dataRoot, root)
    makeFifo(request)
    blockingPaths.add(request)
    servePendingProjectMapRequests(dataRoot, () => Date.now())
    expect(blockedReads, 'a read of the FIFO request').toEqual([])
    expect(blockedOpens, 'a blocking open of the FIFO request').toEqual([])
    expect(fs.existsSync(request)).toBe(false)
  })

  it('an oversized request file is refused and no map is built from it', () => {
    const root = projectRoot()
    const request = projectMapRequestFile(dataRoot, root)
    fs.mkdirSync(path.dirname(request), { recursive: true })
    fs.writeFileSync(request, JSON.stringify({ v: 1, root, requestedAt: Date.now(), pad: 'x'.repeat(1024 * 1024) }))
    servePendingProjectMapRequests(dataRoot, () => Date.now())
    expect(loadSavedProjectMap(dataRoot, root), 'a map was built from an oversized request').toBeUndefined()
  })

  it('a directory at the saved entry path is no entry and does not throw', () => {
    const root = projectRoot()
    fs.mkdirSync(path.join(projectMapCacheDir(dataRoot), `${projectMapKey(root)}.json`), { recursive: true })
    const text = projectMapBriefingText(dataRoot, root, Date.now())
    expect(text).toContain('No saved project map')
  })

  it('a directory at a request path is removed, and the next request is still served', () => {
    const denied = projectRoot()
    const served = projectRoot()
    fs.mkdirSync(projectMapRequestFile(dataRoot, denied), { recursive: true })
    fs.mkdirSync(projectMapCacheDir(dataRoot), { recursive: true })
    fs.writeFileSync(projectMapRequestFile(dataRoot, served), JSON.stringify({ v: 1, root: served, requestedAt: Date.now() }))
    servePendingProjectMapRequests(dataRoot, () => Date.now())
    expect(fs.existsSync(projectMapRequestFile(dataRoot, denied))).toBe(false)
    // The served root is not indexed, so its map is built and dropped, not stored; the request file going away shows it was served.
    expect(fs.existsSync(projectMapRequestFile(dataRoot, served))).toBe(false)
    expect(loadSavedProjectMap(dataRoot, served)).toBeUndefined()
  })
})

describe('pruning saved maps reaches every entry', () => {
  it('removes stale entries whose names sort after the first 32 valid ones', () => {
    const now = Date.now()
    const dir = projectMapCacheDir(dataRoot)
    fs.mkdirSync(dir, { recursive: true })
    for (let i = 0; i < 40; i++) {
      fs.writeFileSync(path.join(dir, `${'0'.repeat(30)}${hex2(i)}.json`), JSON.stringify({ v: 1, createdAt: now, text: 'fresh' }))
    }
    for (let j = 0; j < 5; j++) {
      fs.writeFileSync(path.join(dir, `${'f'.repeat(30)}${hex2(j)}.json`), JSON.stringify({ v: 1, createdAt: now - 8 * DAY, text: 'old' }))
    }
    pruneSavedProjectMaps(dataRoot, now)
    pruneSavedProjectMaps(dataRoot, now)
    const left = fs.readdirSync(dir).filter((n) => ENTRY_NAME.test(n))
    expect(left.filter((n) => n.startsWith('f')), 'stale entries left after two prunes').toEqual([])
    expect(left).toHaveLength(40)
  })

  it('each prune call opens at most 32 saved entries', () => {
    const now = Date.now()
    const dir = projectMapCacheDir(dataRoot)
    fs.mkdirSync(dir, { recursive: true })
    for (let i = 0; i < 40; i++) {
      fs.writeFileSync(path.join(dir, `${'0'.repeat(30)}${hex2(i)}.json`), JSON.stringify({ v: 1, createdAt: now, text: 'fresh' }))
    }
    openLog.length = 0
    pruneSavedProjectMaps(dataRoot, now)
    const opened = openLog.filter((p) => path.dirname(p) === dir)
    expect(opened.length).toBeLessThanOrEqual(32)
  })
})
