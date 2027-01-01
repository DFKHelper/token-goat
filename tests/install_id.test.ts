// Provenance: HAND-DERIVED id shape (fw7 ruling) and rows; FORMAT-DERIVED argv from worker_lifecycle.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import type * as ChildProcessModule from 'node:child_process'
import type * as FsModule from 'node:fs'
import { ensureInstallId, installIdArgs, ownsInstallId, readInstallId } from '../src/resident_process.js'
import { removeTree } from './helpers/remove_tree.js'

const spies = vi.hoisted(() => ({ spawn: vi.fn() }))
const midWrite = vi.hoisted(() => ({ run: null as (() => void) | null }))
const rmFail = vi.hoisted(() => ({ armed: false }))
// Opens the file as asked, runs the armed probe once while it is open and unwritten, then writes.
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof FsModule>()
  const writeFileSync = ((target: FsModule.PathOrFileDescriptor, data: string, options?: { flag?: string }) => {
    const probe = midWrite.run
    if (probe === null || typeof target !== 'string') return actual.writeFileSync(target, data, options)
    midWrite.run = null
    const fd = actual.openSync(target, options?.flag ?? 'w')
    try {
      probe()
      actual.writeSync(fd, data)
    } finally {
      actual.closeSync(fd)
    }
  }) as typeof actual.writeFileSync
  // Fails the staged-name cleanup while armed, as Windows does while another process holds the name open.
  const rmSync = ((target: FsModule.PathLike, options?: FsModule.RmOptions) => {
    if (rmFail.armed) throw Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' })
    return actual.rmSync(target, options)
  }) as typeof actual.rmSync
  return { ...actual, writeFileSync, rmSync, default: { ...actual, writeFileSync, rmSync } }
})
vi.mock('node:child_process', async (importOriginal) => ({ ...(await importOriginal<typeof ChildProcessModule>()), spawn: spies.spawn }))

const ID = 'a1b2c3d4e5f60718293a4b5c6d7e8f90'
const OTHER = 'ffffffffffffffffffffffffffffffff'
const FAKE_PID = 4_200_099
const entry = '/opt/tg/dist/token-goat.mjs'

let dir: string
let idFile: string

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), '.tg-install-id-'))
  idFile = path.join(dir, 'install-id')
  spies.spawn.mockReset().mockReturnValue({ pid: FAKE_PID, on: () => undefined, unref: () => undefined })
})

afterEach(() => {
  removeTree(dir)
})

describe('install id file', () => {
  it('is created once, then reused and never overwritten', () => {
    const first = ensureInstallId(dir)
    expect(first.status).toBe('ok')
    const id = first.status === 'ok' ? first.id : ''
    expect(id).toMatch(/^[0-9a-f]{32}$/)
    expect(ensureInstallId(dir)).toEqual({ status: 'ok', id })
    expect(readInstallId(dir)).toEqual({ status: 'ok', id })
    expect(installIdArgs(dir)).toEqual(['--install-id', id])
  })

  it('keeps a valid id file exactly as it is', () => {
    fs.writeFileSync(idFile, `${ID}\n`)
    expect(ensureInstallId(dir)).toEqual({ status: 'ok', id: ID })
    expect(fs.readFileSync(idFile, 'utf8')).toBe(`${ID}\n`)
  })

  it('reads a malformed id file as unknown and leaves its bytes alone', () => {
    for (const bad of ['xyz', ID.toUpperCase(), `${ID}00`, ID.slice(0, 31)]) {
      fs.writeFileSync(idFile, bad)
      expect(readInstallId(dir).status, `content ${bad}`).toBe('unknown')
      expect(ensureInstallId(dir).status, `content ${bad}`).toBe('unknown')
      expect(fs.readFileSync(idFile, 'utf8'), `content ${bad}`).toBe(bad)
    }
  })

  it('reads an unreadable id file as unknown', () => {
    fs.mkdirSync(idFile)
    expect(readInstallId(dir).status).toBe('unknown')
    expect(ensureInstallId(dir).status).toBe('unknown')
  })
})

describe('install id creation is atomic', () => {
  // Provenance: HAND-DERIVED. The probe is a second process acting mid-create; only agreement is asserted.
  it('never lets a reader see an empty or partial id file while a creator is mid-write', () => {
    const seen: string[] = []
    midWrite.run = () => seen.push(fs.existsSync(idFile) ? JSON.stringify(fs.readFileSync(idFile, 'utf8')) : 'absent')
    const made = ensureInstallId(dir)
    expect(made.status).toBe('ok')
    expect(seen, 'the probe never ran, so the create path was not observed').toHaveLength(1)
    expect(seen[0], 'a reader saw the id file before it held a whole id').toBe('absent')
  })

  it('makes two creators that overlap agree on one id', () => {
    let second: ReturnType<typeof ensureInstallId> | null = null
    midWrite.run = () => {
      second = ensureInstallId(dir)
    }
    const first = ensureInstallId(dir)
    expect(first.status).toBe('ok')
    expect(second, 'the overlapping creator did not run').not.toBeNull()
    expect(second, 'the two creators ended with different ids').toEqual(first)
    expect(readInstallId(dir)).toEqual(first)
  })

  it('leaves no temporary file behind', () => {
    ensureInstallId(dir)
    expect(fs.readdirSync(dir)).toEqual(['install-id'])
  })

  // Provenance: HAND-DERIVED. EPERM is the Windows failure when another process holds the staged name open.
  it('keeps the id it linked when the staged name cannot be removed', () => {
    let result: ReturnType<typeof ensureInstallId> | null = null
    rmFail.armed = true
    try {
      expect(() => {
        result = ensureInstallId(dir)
      }, 'a staged name that will not delete must not fail the create').not.toThrow()
    } finally {
      rmFail.armed = false
    }
    expect(result).toEqual({ status: 'ok', id: expect.any(String) })
    expect(readInstallId(dir).status).toBe('ok')
  })

  // Provenance: HAND-DERIVED. FAKE_PID is no live process (kill(2) and libuv report ESRCH); own pid is live.
  it('removes a staged name whose writer is gone, and keeps one whose writer is still running', () => {
    const gone = path.join(dir, `install-id.${FAKE_PID}.0a1b2c3d.tmp`)
    const live = path.join(dir, `install-id.${process.pid}.0a1b2c3d.tmp`)
    fs.writeFileSync(gone, `${ID}\n`)
    fs.writeFileSync(live, `${ID}\n`)
    ensureInstallId(dir)
    expect(fs.existsSync(gone), 'a staged name an interrupted write left behind is swept at the next start').toBe(false)
    expect(fs.existsSync(live), 'a staged name whose writer is running is not ours to remove').toBe(true)
  })

  // Provenance: HAND-DERIVED. EPERM is the Windows failure when another process holds the staged name open.
  it('logs the cause when the staged name cannot be removed', () => {
    const write = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
    rmFail.armed = true
    try {
      ensureInstallId(dir)
      expect(write).toHaveBeenCalledWith(expect.stringContaining('EPERM'))
    } finally {
      rmFail.armed = false
      write.mockRestore()
    }
  })

  it('keeps an empty or partial file as it is, adds nothing beside it, and hands out no id', () => {
    for (const bad of ['', ID.slice(0, 7)]) {
      fs.writeFileSync(idFile, bad)
      expect(installIdArgs(dir), `content ${JSON.stringify(bad)}`).toEqual([])
      expect(fs.readFileSync(idFile, 'utf8')).toBe(bad)
      expect(fs.readdirSync(dir), `content ${JSON.stringify(bad)}`).toEqual(['install-id'])
    }
  })
})

describe('install id ownership', () => {
  it('is exact: the token, then the whole id followed by whitespace or the end of the line', () => {
    expect(ownsInstallId(`node ${entry} --worker-daemon --install-id ${ID}`, ID)).toBe(true)
    expect(ownsInstallId(`node ${entry} --worker-daemon --install-id=${ID}`, ID)).toBe(true)
    expect(ownsInstallId(`node ${entry} --worker-daemon --install-id ${ID} --data-dir /x`, ID)).toBe(true)
  })

  // HAND-DERIVED: argv of `--note "x <token> y"` is one argument, so the pair is not there; the quoted `--install-id=<id>` is one argument and is ours.
  it('owns the id only as its own argument, never as text inside another quoted argument', () => {
    expect(ownsInstallId(`node ${entry} --worker-daemon --note "x --install-id ${ID} y"`, ID)).toBe(false)
    expect(ownsInstallId(`node ${entry} --worker-daemon --note "--install-id ${ID}"`, ID)).toBe(false)
    expect(ownsInstallId(`node ${entry} --worker-daemon --note "--install-id=${ID}"`, ID)).toBe(true)
  })

  // HAND-DERIVED: a Windows path with an apostrophe is not a quote, so the id after it still counts.
  it('reads an apostrophe inside a double-quoted path as text, so the id after it still counts', () => {
    expect(ownsInstallId(`node ${entry} --worker-daemon --data-dir "C:/Users/O'Brien/.token-goat" --install-id ${ID}`, ID)).toBe(true)
  })

  it('refuses another install, a prefix of ours, our id followed by more hex, and a line with no token', () => {
    expect(ownsInstallId(`node ${entry} --worker-daemon --install-id ${OTHER}`, ID)).toBe(false)
    expect(ownsInstallId(`node ${entry} --worker-daemon --install-id ${ID.slice(0, 16)}${OTHER.slice(16)}`, ID)).toBe(false)
    expect(ownsInstallId(`node ${entry} --worker-daemon --install-id ${ID.slice(0, 31)}`, ID)).toBe(false)
    expect(ownsInstallId(`node ${entry} --worker-daemon --install-id ${ID}0`, ID)).toBe(false)
    expect(ownsInstallId(`node ${entry} --worker-daemon --install-id=${ID}9 --data-dir /x`, ID)).toBe(false)
    expect(ownsInstallId(`node ${entry} --worker-daemon`, ID)).toBe(false)
    expect(ownsInstallId(`node ${entry} --worker-daemon --note=--install-id ${ID}`, ID)).toBe(false)
  })

  it('finds the token in a Windows command line and a POSIX command line', () => {
    // FORMAT-DERIVED: the hook-server argv of hook_client.ts:142 with the id pair before --data-dir.
    const windows = `"C:\\Program Files\\nodejs\\node.exe" "C:\\Users\\dev\\AppData\\Roaming\\npm\\token-goat.mjs" hook-server run --slot 0 --install-id ${ID} --data-dir "C:\\Users\\dev\\AppData\\Local\\token-goat"`
    const posix = `/usr/bin/node /opt/tg/dist/token-goat.mjs hook-server run --slot 0 --install-id ${ID} --data-dir /home/dev/.token-goat`
    expect(ownsInstallId(windows, ID)).toBe(true)
    expect(ownsInstallId(posix, ID)).toBe(true)
    expect(ownsInstallId(posix, OTHER)).toBe(false)
  })
})

describe('resident spawn argv', () => {
  it('startDetachedWorker passes --install-id <id> as its own pair, with --data-dir last', async () => {
    const { startDetachedWorker } = await import('../src/worker_lifecycle.js')
    try {
      startDetachedWorker({ dataDir: dir })
    } catch {
      // The fake pid may refuse the pid-file claim; only the argv the spawn was given is asserted.
    }
    const id = readInstallId(dir)
    expect(id.status).toBe('ok')
    const argv = spies.spawn.mock.calls[0]?.[1] as string[] | undefined
    expect(argv).toBeDefined()
    expect(argv?.slice(-4)).toEqual(['--install-id', id.status === 'ok' ? id.id : '', '--data-dir', dir])
  })
})
