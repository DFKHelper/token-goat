// Provenance: HAND-DERIVED. The rows record the order of the fs calls an atomic write makes (fsync, close, rename); they never cut power.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const calls = vi.hoisted(() => ({ order: [] as string[], refuseFsync: false }))

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof fs>()
  const wrapped = {
    ...actual,
    fsyncSync: (fd: number) => {
      calls.order.push('fsync')
      if (calls.refuseFsync) throw Object.assign(new Error('fsync refused'), { code: 'EINVAL' })
      return actual.fsyncSync(fd)
    },
    closeSync: (fd: number) => {
      calls.order.push('close')
      return actual.closeSync(fd)
    },
    renameSync: (a: fs.PathLike, b: fs.PathLike) => {
      calls.order.push('rename')
      return actual.renameSync(a, b)
    },
  }
  return { ...wrapped, default: wrapped }
})

const { atomicWriteText, atomicWriteBytes } = await import('../src/util.js')
const { backupFile } = await import('../src/backup_files.js')
const { writeJsonSettings, writeConfigText, writeIfDifferent } = await import('../src/util_config.js')

let dir: string

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-flush-'))
  calls.order.length = 0
  calls.refuseFsync = false
})

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true })
})

/** The calls that matter for the write itself, from the last fsync or close before the rename. */
function beforeRename(): string[] {
  const at = calls.order.indexOf('rename')
  return at < 0 ? [] : calls.order.slice(0, at)
}

describe('flush before rename for user-owned files', () => {
  it('writeJsonSettings flushes the temp file, closes it, then renames', () => {
    writeJsonSettings(path.join(dir, 'settings.json'), { a: 1 })
    expect(beforeRename().slice(-2)).toEqual(['fsync', 'close'])
    expect(calls.order).toContain('rename')
  })

  it('writeConfigText flushes before the rename', () => {
    writeConfigText(path.join(dir, 'config.toml'), 'a = 1\n')
    expect(beforeRename().slice(-2)).toEqual(['fsync', 'close'])
  })

  it('writeIfDifferent flushes before the rename', () => {
    writeIfDifferent(path.join(dir, 'AGENTS.md'), 'text\n')
    expect(beforeRename().slice(-2)).toEqual(['fsync', 'close'])
  })

  it('the .bak copy of a settings file is flushed too, and a plain backup is not', () => {
    const p = path.join(dir, 'settings.json')
    fs.writeFileSync(p, '{}')
    calls.order.length = 0
    backupFile(p)
    expect(calls.order).not.toContain('fsync')
    backupFile(p, { flush: true })
    expect(calls.order).toContain('fsync')
    calls.order.length = 0
    calls.refuseFsync = true
    expect(() => backupFile(p, { flush: true })).not.toThrow()
  })

  it('an fsync the file system refuses is ignored and the file still lands', () => {
    calls.refuseFsync = true
    const p = path.join(dir, 'settings.json')
    writeJsonSettings(p, { a: 1 })
    expect(JSON.parse(fs.readFileSync(p, 'utf-8'))).toEqual({ a: 1 })
  })
})

describe('no flush unless the caller asks', () => {
  it('atomicWriteText without the option (hook, session, cache writes) never calls fsync', () => {
    atomicWriteText(path.join(dir, 'session.json'), '{}')
    expect(calls.order).not.toContain('fsync')
    expect(calls.order).toContain('rename')
  })

  it('atomicWriteBytes without the option never calls fsync', () => {
    atomicWriteBytes(path.join(dir, 'cache.bin'), Buffer.from([1, 2, 3]))
    expect(calls.order).not.toContain('fsync')
  })

  it('atomicWriteText with the flush option calls fsync before the close', () => {
    atomicWriteText(path.join(dir, 'x.txt'), 'x', { flush: true })
    expect(beforeRename().slice(-2)).toEqual(['fsync', 'close'])
  })

  it('only the user-owned writers ask for a flush', () => {
    const root = path.resolve(import.meta.dirname, '..', 'src')
    const found: string[] = []
    const walk = (d: string): void => {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const full = path.join(d, e.name)
        if (e.isDirectory()) walk(full)
        else if (e.name.endsWith('.ts') && /flush:\s*true/.test(fs.readFileSync(full, 'utf-8'))) {
          found.push(path.relative(root, full).split(path.sep).join('/'))
        }
      }
    }
    walk(root)
    expect(found.sort()).toEqual([
      'bridges/hermes_install.ts',
      'bridges/neovim_install.ts',
      'bridges/vscode_install.ts',
      'config.ts',
      'util_config.ts',
    ])
  })
})
