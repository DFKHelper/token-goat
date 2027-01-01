import { spawnSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { BUNDLE } from './helpers/bundle.js'
import { compileCacheEnv, removeLegacyCompileCache } from './setup/build-bundle.js'

const made: string[] = []

function makeTempBase(): string {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-cc-env-'))
  made.push(base)
  return base
}

afterEach(() => {
  for (const dir of made.splice(0)) {
    try {
      fs.rmSync(dir, { recursive: true, force: true })
    } catch {
      // best-effort
    }
  }
})

describe('compileCacheEnv', () => {
  const runRoot = path.join(os.tmpdir(), 'tg-run-cc-env-fixture')

  it('points the cache into the run root when an outer cache folder is set', () => {
    const outer = { NODE_COMPILE_CACHE: path.join(os.tmpdir(), 'outer-cache') }
    expect(compileCacheEnv(outer, runRoot)).toEqual({ NODE_COMPILE_CACHE: path.join(runRoot, 'node-compile-cache') })
  })

  it('points the cache into the run root when no outer cache folder is set', () => {
    expect(compileCacheEnv({}, runRoot)).toEqual({ NODE_COMPILE_CACHE: path.join(runRoot, 'node-compile-cache') })
  })

  it('sets nothing when an outer disable flag is set', () => {
    const outer = { NODE_DISABLE_COMPILE_CACHE: '1', NODE_COMPILE_CACHE: path.join(os.tmpdir(), 'outer-cache') }
    expect(compileCacheEnv(outer, runRoot)).toEqual({})
  })

  it('disables the cache when there is no run root, and never names an outer folder', () => {
    const outer = { NODE_COMPILE_CACHE: path.join(os.tmpdir(), 'outer-cache') }
    expect(compileCacheEnv(outer, undefined)).toEqual({ NODE_DISABLE_COMPILE_CACHE: '1' })
    expect(compileCacheEnv({}, undefined)).toEqual({ NODE_DISABLE_COMPILE_CACHE: '1' })
  })
})

describe('removeLegacyCompileCache', () => {
  function makeLegacy(base: string): string {
    const dir = path.join(base, 'tg-test-v8-compile-cache')
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'entry.bin'), 'x')
    return dir
  }

  it('removes the legacy folder when no outer cache folder is set', () => {
    const dir = makeLegacy(makeTempBase())
    removeLegacyCompileCache(dir, undefined)
    expect(fs.existsSync(dir)).toBe(false)
  })

  it('leaves the legacy folder alone when the outer cache folder is that exact folder', () => {
    const dir = makeLegacy(makeTempBase())
    removeLegacyCompileCache(dir, dir)
    expect(fs.existsSync(path.join(dir, 'entry.bin'))).toBe(true)
  })

  it('leaves the legacy folder alone when the outer cache folder sits inside it', () => {
    const dir = makeLegacy(makeTempBase())
    removeLegacyCompileCache(dir, path.join(dir, 'nested'))
    expect(fs.existsSync(path.join(dir, 'entry.bin'))).toBe(true)
  })

  it('leaves the legacy folder alone when the outer cache folder holds it', () => {
    const base = makeTempBase()
    const dir = makeLegacy(base)
    removeLegacyCompileCache(dir, base)
    expect(fs.existsSync(path.join(dir, 'entry.bin'))).toBe(true)
  })

  it('removes the legacy folder when the outer cache folder only shares its name as a prefix', () => {
    const base = makeTempBase()
    const dir = makeLegacy(base)
    removeLegacyCompileCache(dir, `${dir}-other`)
    expect(fs.existsSync(dir)).toBe(false)
  })

  it('does not throw when the legacy folder is absent', () => {
    const dir = path.join(makeTempBase(), 'tg-test-v8-compile-cache')
    expect(() => removeLegacyCompileCache(dir, undefined)).not.toThrow()
  })
})

describe('compile cache in a real suite run', () => {
  it('sets the cache under this run root and a bundle start writes entries there', () => {
    const runRoot = process.env['TG_TEST_RUN_ROOT']
    if (runRoot === undefined) {
      expect(process.env['NODE_DISABLE_COMPILE_CACHE']).toBe('1')
      return
    }
    const cache = process.env['NODE_COMPILE_CACHE'] ?? ''
    expect(path.dirname(cache)).toBe(runRoot)

    const run = spawnSync(process.execPath, [BUNDLE, '--version'], { encoding: 'utf8', timeout: 60_000 })
    expect(run.status, run.stderr).toBe(0)
    expect(fs.existsSync(cache) && fs.readdirSync(cache).length > 0).toBe(true)
  })
})
