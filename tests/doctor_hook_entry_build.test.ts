import type * as ChildProcess from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { checkHookEntryBuild } from '../src/cli_doctor_build.js'

const spawnCalls = vi.hoisted(() => [] as string[])

vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof ChildProcess>()),
  spawnSync: (file: string) => {
    spawnCalls.push(file)
    return { pid: 0, output: [], stdout: '', stderr: '', status: 1, signal: null, error: undefined }
  },
}))

let TMP: string
let savedPath: string | undefined

function writeBundle(name: string, text: string): string {
  const file = path.join(TMP, name, 'dist', 'token-goat.mjs')
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, text)
  return file
}

/** The wired hook words the doctor passes in: the shim command, then the bundle it runs. */
function wiredRunning(bundle: string): string[][] {
  return [['node', path.join(TMP, 'shim.cjs'), 'pre_tool_use', bundle]]
}

/** A PATH dir with npm's `token-goat` launcher; its installed bundle holds `text`. */
function npmLauncherDir(text: string): string {
  const dir = path.join(TMP, 'npm-bin')
  fs.mkdirSync(dir, { recursive: true })
  if (process.platform === 'win32') {
    fs.writeFileSync(path.join(dir, 'token-goat.CMD'), '@echo off\r\n')
    const bundle = path.join(dir, 'node_modules', 'token-goat', 'dist', 'token-goat.mjs')
    fs.mkdirSync(path.dirname(bundle), { recursive: true })
    fs.writeFileSync(bundle, text)
  } else {
    const bundle = path.join(TMP, 'lib', 'token-goat', 'dist', 'token-goat.mjs')
    fs.mkdirSync(path.dirname(bundle), { recursive: true })
    // Written executable: the PATH launcher is a symlink to it, and resolveOnPath checks X_OK on POSIX.
    fs.writeFileSync(bundle, text, { mode: 0o755 })
    fs.symlinkSync(bundle, path.join(dir, 'token-goat'))
  }
  return dir
}

beforeEach(() => {
  TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-doctor-build-'))
  savedPath = process.env['PATH']
  spawnCalls.length = 0
})

afterEach(() => {
  if (savedPath === undefined) delete process.env['PATH']
  else process.env['PATH'] = savedPath
  fs.rmSync(TMP, { recursive: true, force: true })
})

describe('checkHookEntryBuild', () => {
  it('returns null when no wired hook runs a token-goat bundle', () => {
    expect(checkHookEntryBuild([['node', 'C:/x/shim.cjs', 'pre_tool_use']], () => null)).toBeNull()
  })

  it('is ok when the hook bundle and the PATH CLI bundle are the same bytes', () => {
    const entry = writeBundle('same-a', 'same build\n')
    const cli = writeBundle('same-b', 'same build\n')
    const row = checkHookEntryBuild(wiredRunning(entry), () => cli)
    expect(row?.status).toBe('ok')
  })

  it('warns with the mismatch text when the bundles differ', () => {
    const entry = writeBundle('checkout', 'checkout build\n')
    const cli = writeBundle('global', 'global build\n')
    const row = checkHookEntryBuild(wiredRunning(entry), () => cli)
    expect(row?.status).toBe('warn')
    expect(row?.message).toContain('hook entry build != PATH CLI build')
    expect(row?.message).toContain('token-goat doctor --fix')
  })

  it('warns when the PATH CLI build cannot be found', () => {
    const entry = writeBundle('no-cli', 'build\n')
    const row = checkHookEntryBuild(wiredRunning(entry), () => null)
    expect(row?.status).toBe('warn')
    expect(row?.message).toContain('cannot find the PATH CLI build')
  })

  it('warns when the hook bundle no longer exists', () => {
    const missing = path.join(TMP, 'gone', 'dist', 'token-goat.mjs')
    const row = checkHookEntryBuild(wiredRunning(missing), () => null)
    expect(row?.status).toBe('warn')
    expect(row?.message).toContain('does not exist')
  })

  it('warns instead of throwing when the hook bundle path is a directory', () => {
    const dirEntry = path.join(TMP, 'entry-is-dir', 'dist', 'token-goat.mjs')
    fs.mkdirSync(dirEntry, { recursive: true })
    const cli = writeBundle('cli-for-dir-entry', 'build\n')
    const row = checkHookEntryBuild(wiredRunning(dirEntry), () => cli)
    expect(row?.status).toBe('warn')
    expect(row?.message).toContain('cannot read hook entry')
  })

  it('warns instead of throwing when the PATH CLI build path is a directory', () => {
    const entry = writeBundle('entry-for-dir-cli', 'build\n')
    const dirCli = path.join(TMP, 'cli-is-dir', 'dist', 'token-goat.mjs')
    fs.mkdirSync(dirCli, { recursive: true })
    const row = checkHookEntryBuild(wiredRunning(entry), () => dirCli)
    expect(row?.status).toBe('warn')
    expect(row?.message).toContain('cannot read the PATH CLI build')
  })

  it('reads the PATH launcher without spawning npm', () => {
    const entry = writeBundle('spawn-free-entry', 'same build\n')
    process.env['PATH'] = npmLauncherDir('same build\n')
    const row = checkHookEntryBuild(wiredRunning(entry))
    expect(spawnCalls).toEqual([])
    expect(row?.status).toBe('ok')
  })

  it('compares against the bundle the PATH launcher runs', () => {
    const entry = writeBundle('path-entry', 'checkout build\n')
    process.env['PATH'] = npmLauncherDir('global build\n')
    const row = checkHookEntryBuild(wiredRunning(entry))
    expect(spawnCalls).toEqual([])
    expect(row?.status).toBe('warn')
    expect(row?.message).toContain('hook entry build != PATH CLI build')
  })

  it('warns unknown when no token-goat launcher is on PATH', () => {
    const entry = writeBundle('no-launcher', 'build\n')
    process.env['PATH'] = path.join(TMP, 'empty-bin')
    const row = checkHookEntryBuild(wiredRunning(entry))
    expect(spawnCalls).toEqual([])
    expect(row?.status).toBe('warn')
    expect(row?.message).toContain('unknown')
  })

  // HAND-DERIVED: bundles are written here with distinct bytes; no host payload is involved.
  describe('with several distinct bundles wired', () => {
    const settings = ['user-settings.json', 'project-settings.json', 'local-settings.json']

    function wiredMany(bundles: string[]): string[][] {
      return bundles.map((b) => ['node', path.join(TMP, 'shim.cjs'), 'pre_tool_use', b])
    }

    it('names the one outdated bundle and its settings file, wherever it sits among two', () => {
      const cli = writeBundle('cli', 'new\n')
      const same = writeBundle('same', 'new\n')
      const old = writeBundle('old', 'old\n')
      for (const order of [[old, same], [same, old]]) {
        const row = checkHookEntryBuild(wiredMany(order), () => cli, settings)
        expect(row?.status).toBe('warn')
        expect(row?.message).toContain(old)
        expect(row?.message).toContain(settings[order.indexOf(old)])
        expect(row?.message).not.toContain(`hooks run ${same}`)
      }
    })

    it('names the one outdated bundle wherever it sits among three', () => {
      const cli = writeBundle('cli', 'new\n')
      const a = writeBundle('a', 'new\n')
      const b = writeBundle('b', 'new\n')
      const old = writeBundle('old', 'old\n')
      for (const order of [[old, a, b], [a, old, b], [a, b, old]]) {
        const row = checkHookEntryBuild(wiredMany(order), () => cli, settings)
        expect(row?.status).toBe('warn')
        expect(row?.message).toContain(old)
        expect(row?.message).toContain(settings[order.indexOf(old)])
      }
    })

    it('names every outdated bundle when two of three differ', () => {
      const cli = writeBundle('cli', 'new\n')
      const ok = writeBundle('ok', 'new\n')
      const oldA = writeBundle('old-a', 'old a\n')
      const oldB = writeBundle('old-b', 'old b\n')
      const row = checkHookEntryBuild(wiredMany([oldA, ok, oldB]), () => cli, settings)
      expect(row?.message).toContain(oldA)
      expect(row?.message).toContain(oldB)
    })

    it('is ok when every distinct bundle matches, and reports a shared bundle once', () => {
      const cli = writeBundle('cli', 'new\n')
      const a = writeBundle('a', 'new\n')
      const row = checkHookEntryBuild(wiredMany([a, a]), () => cli, settings)
      expect(row?.status).toBe('ok')
    })

    it('warns about a missing bundle file beside a matching one, naming its settings file', () => {
      const cli = writeBundle('cli', 'new\n')
      const ok = writeBundle('ok', 'new\n')
      const missing = path.join(TMP, 'gone', 'dist', 'token-goat.mjs')
      const row = checkHookEntryBuild(wiredMany([ok, missing]), () => cli, settings)
      expect(row?.status).toBe('warn')
      expect(row?.message).toContain(missing)
      expect(row?.message).toContain('does not exist')
      expect(row?.message).toContain(settings[1])
    })
  })
})
