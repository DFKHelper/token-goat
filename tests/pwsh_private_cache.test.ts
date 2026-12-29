import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { canRunPowerShell, resolvePowerShell } from '../src/shell.js'
import { spawnCaptured } from './helpers/spawn_captured.js'
import { withPrivateCache } from './helpers/pwsh_private_cache.js'

const DAMAGED = path.join(__dirname, 'fixtures', 'pwsh_damaged_startup_profile.bin')

describe('a pwsh a row starts has a cache folder of its own', () => {
  it('gives two starts that overlap two different, empty folders and removes both afterwards', async () => {
    let release: () => void = () => {}
    const gate = new Promise<void>((resolve) => { release = resolve })
    let first = ''
    let second = ''
    const a = withPrivateCache(async (env) => { first = env['XDG_CACHE_HOME'] ?? ''; await gate })
    const b = withPrivateCache(async (env) => { second = env['XDG_CACHE_HOME'] ?? ''; await gate })
    await new Promise((resolve) => setImmediate(resolve))
    expect(first).not.toBe('')
    expect(second).not.toBe('')
    expect(first).not.toBe(second)
    expect(fs.readdirSync(first)).toEqual([])
    expect(fs.readdirSync(second)).toEqual([])
    release()
    await Promise.all([a, b])
    expect(fs.existsSync(first)).toBe(false)
    expect(fs.existsSync(second)).toBe(false)
  })

  it('removes the folder when the run throws and passes the error on', async () => {
    let seen = ''
    await expect(withPrivateCache(async (env) => { seen = env['XDG_CACHE_HOME'] ?? ''; throw new Error('boom') })).rejects.toThrow('boom')
    expect(seen).not.toBe('')
    expect(fs.existsSync(seen)).toBe(false)
  })

  // Provenance: CAPTURE, a StartupProfileData-NonInteractive file that PowerShell 7.6.7 on Linux left in a test worker home (tests/fixtures/PROVENANCE.tsv). With it in the inherited cache folder a plain pwsh aborted on every start; only the Linux runtime reads it from XDG_CACHE_HOME.
  it.runIf(process.platform !== 'win32' && canRunPowerShell())('starts and answers although the inherited cache folder holds a damaged start-up profile', async () => {
    const inherited = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-pwsh-damaged-'))
    const prev = process.env['XDG_CACHE_HOME']
    try {
      fs.mkdirSync(path.join(inherited, 'powershell'), { recursive: true })
      fs.copyFileSync(DAMAGED, path.join(inherited, 'powershell', 'StartupProfileData-NonInteractive'))
      process.env['XDG_CACHE_HOME'] = inherited
      const r = await withPrivateCache((env) => spawnCaptured(resolvePowerShell(), ['-NoProfile', '-NonInteractive', '-Command', 'Write-Output hi'], env))
      expect(r.stderr).not.toContain('FileLoadException')
      expect(r.stdout.trim()).toBe('hi')
      expect(r.status).toBe(0)
    } finally {
      if (prev === undefined) delete process.env['XDG_CACHE_HOME']
      else process.env['XDG_CACHE_HOME'] = prev
      fs.rmSync(inherited, { recursive: true, force: true })
    }
  })
})
