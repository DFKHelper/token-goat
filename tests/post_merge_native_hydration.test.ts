import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { chooseInstallDecision, hydrateNativeHookClient, makeBundleExecutable } from '../scripts/post-merge.mjs'

const roots: string[] = []

function root(): string {
  const value = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-post-merge-native-'))
  roots.push(value)
  return value
}

function packageRoot(version: string = '2.9.39'): string {
  const value = root()
  fs.writeFileSync(path.join(value, 'package.json'), JSON.stringify({ name: 'token-goat', version }))
  return value
}

function nativePath(base: string, target: string, platform: string): string {
  return path.join(base, 'dist', 'native', target, platform === 'win32' ? 'tg-hook.exe' : 'tg-hook')
}

function installNative(base: string, target: string, platform: string, size: number = 1): string {
  const file = nativePath(base, target, platform)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, Buffer.alloc(size, 0x7a))
  return file
}

afterEach(() => {
  vi.restoreAllMocks()
  for (const value of roots.splice(0)) fs.rmSync(value, { recursive: true, force: true })
})

describe('post-merge native hook hydration', () => {
  it('copies and self-tests a missing binary from the same global version', () => {
    const checkout = packageRoot()
    const global = packageRoot()
    const source = installNative(global, 'win32-x64', 'win32')
    const selftest = vi.fn(() => ({ ok: true }))

    const result = hydrateNativeHookClient({ checkoutRoot: checkout, globalRoot: global, platform: 'win32', arch: 'x64', selftest })

    expect(result).toMatchObject({ status: 'hydrated', version: '2.9.39' })
    expect(selftest).toHaveBeenCalledOnce()
    expect(fs.readFileSync(nativePath(checkout, 'win32-x64', 'win32'))).toEqual(fs.readFileSync(source))
    expect(fs.readdirSync(path.dirname(nativePath(checkout, 'win32-x64', 'win32')))).toEqual(['tg-hook.exe'])
  })

  it('refuses a package version mismatch without testing or writing', () => {
    const checkout = packageRoot('2.9.40')
    const global = packageRoot('2.9.39')
    installNative(global, 'linux-x64', 'linux')
    const selftest = vi.fn(() => ({ ok: true }))

    const result = hydrateNativeHookClient({ checkoutRoot: checkout, globalRoot: global, platform: 'linux', arch: 'x64', selftest })

    expect(result).toMatchObject({ status: 'skipped' })
    expect(result.reason).toContain('differs')
    expect(selftest).not.toHaveBeenCalled()
    expect(fs.existsSync(nativePath(checkout, 'linux-x64', 'linux'))).toBe(false)
  })

  it('removes staging and does not install a binary that fails self-test', () => {
    const checkout = packageRoot()
    const global = packageRoot()
    installNative(global, 'linux-arm64', 'linux')

    const result = hydrateNativeHookClient({
      checkoutRoot: checkout,
      globalRoot: global,
      platform: 'linux',
      arch: 'arm64',
      selftest: () => ({ ok: false, reason: 'exit code 2' }),
    })

    const directory = path.dirname(nativePath(checkout, 'linux-arm64', 'linux'))
    expect(result).toMatchObject({ status: 'failed' })
    expect(result.reason).toContain('self-test failed')
    expect(fs.readdirSync(directory)).toEqual([])
  })

  it('leaves an existing destination byte-for-byte untouched', () => {
    const checkout = packageRoot()
    const global = packageRoot()
    installNative(global, 'win32-x64', 'win32')
    const existing = installNative(checkout, 'win32-x64', 'win32')
    fs.writeFileSync(existing, 'local-build')
    const selftest = vi.fn(() => ({ ok: true }))

    const result = hydrateNativeHookClient({ checkoutRoot: checkout, globalRoot: global, platform: 'win32', arch: 'x64', selftest })

    expect(result).toMatchObject({ status: 'present' })
    expect(fs.readFileSync(existing, 'utf8')).toBe('local-build')
    expect(selftest).toHaveBeenCalledOnce()
  })

  it('skips platforms that do not ship a native hook client', () => {
    const result = hydrateNativeHookClient({
      checkoutRoot: packageRoot(),
      globalRoot: packageRoot(),
      platform: 'darwin',
      arch: 'x64',
    })

    expect(result).toMatchObject({ status: 'skipped' })
    expect(result.reason).toContain('unsupported')
  })

  it('rejects an oversized global binary before reading or testing it', () => {
    const checkout = packageRoot()
    const global = packageRoot()
    const source = installNative(global, 'linux-x64', 'linux')
    fs.truncateSync(source, 16 * 1024 * 1024 + 1)
    const selftest = vi.fn(() => ({ ok: true }))

    const result = hydrateNativeHookClient({ checkoutRoot: checkout, globalRoot: global, platform: 'linux', arch: 'x64', selftest })

    expect(result).toMatchObject({ status: 'failed' })
    expect(result.reason).toContain('exceeds')
    expect(selftest).not.toHaveBeenCalled()
  })

  it.runIf(process.platform !== 'win32')('rejects a symlinked global binary', () => {
    const checkout = packageRoot()
    const global = packageRoot()
    const actual = path.join(global, 'actual-hook')
    fs.writeFileSync(actual, 'hook')
    const source = nativePath(global, 'linux-x64', 'linux')
    fs.mkdirSync(path.dirname(source), { recursive: true })
    fs.symlinkSync(actual, source)

    const result = hydrateNativeHookClient({ checkoutRoot: checkout, globalRoot: global, platform: 'linux', arch: 'x64' })

    expect(result).toMatchObject({ status: 'failed' })
    expect(result.reason).toContain('not a regular file')
  })
})

describe('post-merge bundle permissions', () => {
  it.runIf(process.platform !== 'win32')('makes a POSIX bundle executable without changing its contents', () => {
    const directory = root()
    const bundle = path.join(directory, 'token-goat.mjs')
    fs.writeFileSync(bundle, 'bundle')
    fs.chmodSync(bundle, 0o664)

    makeBundleExecutable(bundle)

    expect(fs.statSync(bundle).mode & 0o111).toBe(0o111)
    expect(fs.readFileSync(bundle, 'utf8')).toBe('bundle')
  })
})

describe('post-merge active install decision', () => {
  it('keeps a configured dev checkout active when the global registry install is elsewhere', () => {
    const checkout = root()
    const global = root()

    const result = chooseInstallDecision({
      found: { dir: global, reason: 'global package found' },
      checkoutRoot: checkout,
      hookStates: ['here', 'absent'],
    })

    expect(result.other).toBeNull()
    expect(result.reason).toContain('configured')
  })

  it('builds only when configured hooks all point elsewhere', () => {
    const checkout = root()
    const global = root()

    const result = chooseInstallDecision({
      found: { dir: global, reason: 'global package found' },
      checkoutRoot: checkout,
      hookStates: ['elsewhere', 'absent'],
    })

    expect(result.other).toBe(global)
  })

  it('builds only for mixed hook ownership rather than rewriting the other install', () => {
    const checkout = root()
    const global = root()

    const result = chooseInstallDecision({
      found: { dir: global, reason: 'global package found' },
      checkoutRoot: checkout,
      hookStates: ['here', 'elsewhere'],
    })

    expect(result.other).toBe(global)
  })
})
