import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { configPath } from '../src/constants.js'
import { browserCandidatePaths, resolveBrowserExecutablePath, takeScreenshot } from '../src/screenshot.js'
import { clearModuleCaches } from '../src/reset.js'
import { shrinkImage } from '../src/image_shrink.js'
import { allowNetworkInDescribe } from './helpers/network_opt_out.js'

// Stub out the real browser drive so takeScreenshot's own extension/path-correction logic can be exercised without an actual Chrome install or network access. The captured "PNG" bytes are arbitrary; what matters is that shrinkImage (mocked below) reports a format change and takeScreenshot reacts to it correctly.
vi.mock('puppeteer-core', () => ({
  launch: vi.fn(async () => ({
    newPage: vi.fn(async () => ({
      setViewport: vi.fn(async () => {}),
      // takeScreenshot now re-validates every navigation/sub-resource via request interception (the redirect-SSRF fix); these fakes just have to exist. The real interception behaviour is covered end-to-end in screenshot_redirect_ssrf.test.ts.
      setRequestInterception: vi.fn(async () => {}),
      on: vi.fn(() => {}),
      goto: vi.fn(async () => {}),
      screenshot: vi.fn(async () => Buffer.from('fake-png-bytes')),
    })),
    close: vi.fn(async () => {}),
  })),
}))

vi.mock('../src/image_shrink.js', () => ({
  shrinkImage: vi.fn(),
}))

const tmpDirs: string[] = []

function makeTmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-screenshot-'))
  tmpDirs.push(dir)
  return dir
}

beforeEach(() => {
  clearModuleCaches()
})

afterEach(() => {
  clearModuleCaches()
  for (const dir of tmpDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

describe('resolveBrowserExecutablePath', () => {
  // Isolates the Windows-candidate env vars so tests are deterministic even on a machine (like this project's own dev box) that has a real Chrome install under Program Files. localAppData defaults to a dir with nothing in it; pass an override to test the Playwright-cache-under-LOCALAPPDATA discovery path specifically.
  function withIsolatedWindowsCandidates<T>(dir: string, fn: () => T, localAppData?: string): T {
    const saved = {
      LOCALAPPDATA: process.env['LOCALAPPDATA'],
      PROGRAMFILES: process.env['PROGRAMFILES'],
      'PROGRAMFILES(X86)': process.env['PROGRAMFILES(X86)'],
    }
    const savedPlatform = process.platform
    Object.defineProperty(process, 'platform', { value: 'win32' })
    process.env['LOCALAPPDATA'] = localAppData ?? path.join(dir, 'no-local-app-data')
    process.env['PROGRAMFILES'] = path.join(dir, 'no-program-files')
    process.env['PROGRAMFILES(X86)'] = path.join(dir, 'no-program-files-x86')
    try {
      return fn()
    } finally {
      Object.defineProperty(process, 'platform', { value: savedPlatform })
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k]
        else process.env[k] = v
      }
    }
  }

  it('returns null when nothing resolves (no explicit path, no config, no env, no real install found)', () => {
    const dir = makeTmpDir()
    withIsolatedWindowsCandidates(dir, () => {
      expect(resolveBrowserExecutablePath()).toBeNull()
    })
  })

  it('prefers an explicit path that actually exists over everything else', () => {
    const dir = makeTmpDir()
    const fakeChrome = path.join(dir, 'chrome.exe')
    fs.writeFileSync(fakeChrome, 'not a real binary, just needs to exist')

    expect(resolveBrowserExecutablePath(fakeChrome)).toBe(fakeChrome)
  })

  // The user named a browser: starting another one would drive clicks in a browser they did not choose, so a named path that is missing stops the command and says where it was set.
  it('stops with an error naming an explicit path that does not exist, never falling through to another browser', () => {
    const dir = makeTmpDir()
    const missing = path.join(dir, 'missing-chrome.exe')
    const real = path.join(dir, 'ms-playwright', 'chromium-1223', 'chrome-win64')
    fs.mkdirSync(real, { recursive: true })
    fs.writeFileSync(path.join(real, 'chrome.exe'), 'would be found')

    withIsolatedWindowsCandidates(dir, () => {
      expect(() => resolveBrowserExecutablePath(missing)).toThrow(new RegExp(`${missing.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&')}.*--executable-path`))
    }, dir)
  })

  it('stops with an error naming TOKEN_GOAT_CHROME_PATH when the path set there does not exist', () => {
    const dir = makeTmpDir()
    const missing = path.join(dir, 'missing-env-chrome.exe')
    const prev = process.env['TOKEN_GOAT_CHROME_PATH']
    process.env['TOKEN_GOAT_CHROME_PATH'] = missing
    try {
      withIsolatedWindowsCandidates(dir, () => {
        expect(() => resolveBrowserExecutablePath()).toThrow(/missing-env-chrome\.exe.*TOKEN_GOAT_CHROME_PATH/)
      })
    } finally {
      if (prev === undefined) delete process.env['TOKEN_GOAT_CHROME_PATH']
      else process.env['TOKEN_GOAT_CHROME_PATH'] = prev
    }
  })

  it('stops with an error naming screenshot.chrome_path when the path set in the config does not exist', () => {
    const dir = makeTmpDir()
    const cfg = configPath()
    fs.mkdirSync(path.dirname(cfg), { recursive: true })
    const before = fs.existsSync(cfg) ? fs.readFileSync(cfg, 'utf8') : null
    fs.writeFileSync(cfg, '[screenshot]\nchrome_path = "missing-config-chrome.exe"\n')
    clearModuleCaches()
    try {
      withIsolatedWindowsCandidates(dir, () => {
        expect(() => resolveBrowserExecutablePath()).toThrow(/missing-config-chrome\.exe.*screenshot\.chrome_path/)
      })
    } finally {
      if (before === null) fs.rmSync(cfg, { force: true })
      else fs.writeFileSync(cfg, before)
      clearModuleCaches()
    }
  })

  // FORMAT-DERIVED: playwright-core 1.61.0-alpha coreBundle.js, EXECUTABLE_PATHS.chromium (linux-x64 chrome-linux64/chrome, linux-arm64 chrome-linux/chrome, mac-x64 and mac-arm64 chrome-mac-*/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing, win-x64 chrome-win64/chrome.exe) and defaultCacheDirectory (linux XDG_CACHE_HOME or ~/.cache, darwin ~/Library/Caches, win32 LOCALAPPDATA), each joined with ms-playwright/chromium-<revision>.
  describe('the Playwright Chromium folders of each platform', () => {
    const dir = path.join(os.tmpdir(), 'tg-pw-candidates')
    const rows: Array<[NodeJS.Platform, NodeJS.ProcessEnv, string[]]> = [
      ['win32', { LOCALAPPDATA: dir }, [path.join(dir, 'ms-playwright', 'chromium-1223', 'chrome-win64', 'chrome.exe')]],
      ['darwin', { HOME: dir }, [path.join(dir, 'Library', 'Caches', 'ms-playwright', 'chromium-1223', 'chrome-mac-arm64', 'Google Chrome for Testing.app', 'Contents', 'MacOS', 'Google Chrome for Testing'), path.join(dir, 'Library', 'Caches', 'ms-playwright', 'chromium-1223', 'chrome-mac-x64', 'Google Chrome for Testing.app', 'Contents', 'MacOS', 'Google Chrome for Testing')]],
      ['linux', { HOME: dir }, [path.join(dir, '.cache', 'ms-playwright', 'chromium-1223', 'chrome-linux64', 'chrome'), path.join(dir, '.cache', 'ms-playwright', 'chromium-1223', 'chrome-linux', 'chrome')]],
      ['linux', { HOME: dir, XDG_CACHE_HOME: path.join(dir, 'xdg') }, [path.join(dir, 'xdg', 'ms-playwright', 'chromium-1223', 'chrome-linux64', 'chrome')]],
    ]
    for (const [platform, env, expected] of rows) {
      it(`${platform}${env['XDG_CACHE_HOME'] === undefined ? '' : ' with XDG_CACHE_HOME'} lists its own folder and file names`, () => {
        const root = platform === 'win32' ? path.join(dir, 'ms-playwright') : platform === 'darwin' ? path.join(dir, 'Library', 'Caches', 'ms-playwright') : path.join(env['XDG_CACHE_HOME'] ?? path.join(dir, '.cache'), 'ms-playwright')
        fs.mkdirSync(path.join(root, 'chromium-1223'), { recursive: true })
        try {
          const found = browserCandidatePaths(platform, env)
          for (const want of expected) expect(found).toContain(want)
          expect(found.some((c) => c.endsWith('chrome.exe'))).toBe(platform === 'win32')
        } finally {
          fs.rmSync(dir, { recursive: true, force: true })
        }
      })
    }
  })

  it('finds a Playwright Chrome-for-Testing cache install and prefers the highest version dir', () => {
    const dir = makeTmpDir()
    const msPlaywright = path.join(dir, 'ms-playwright')
    const older = path.join(msPlaywright, 'chromium-1000', 'chrome-win64')
    const newer = path.join(msPlaywright, 'chromium-1223', 'chrome-win64')
    fs.mkdirSync(older, { recursive: true })
    fs.mkdirSync(newer, { recursive: true })
    fs.writeFileSync(path.join(older, 'chrome.exe'), 'old')
    fs.writeFileSync(path.join(newer, 'chrome.exe'), 'new')

    withIsolatedWindowsCandidates(
      dir,
      () => {
        const result = resolveBrowserExecutablePath()
        expect(result).toBe(path.join(newer, 'chrome.exe'))
      },
      dir,
    )
  })
})

describe('takeScreenshot', () => {
  // The browser is the puppeteer-core stub above and the host is pinned to a literal, so nothing leaves the machine; offline mode (the suite default) would refuse before the stub is reached.
  allowNetworkInDescribe()
  // Regression: shrinkImage may re-encode the PNG capture to JPEG/WebP when it exceeds the shrink threshold, but the shrunk bytes were written verbatim under the originally requested (e.g. `.png`) destPath -- silently mislabeling the file's real format -- and the success result still reported that same requested path.
  it('renames the destination extension to match a format-changing shrink and reports the actual saved path', async () => {
    const dir = makeTmpDir()
    const fakeChrome = path.join(dir, 'chrome.exe')
    fs.writeFileSync(fakeChrome, 'not a real binary, just needs to exist')

    vi.mocked(shrinkImage).mockResolvedValueOnce({
      data: Buffer.from('fake-jpeg-bytes'),
      format: 'jpeg',
      shrunkBytes: 15,
      width: 10,
      height: 10,
    } as Awaited<ReturnType<typeof shrinkImage>>)

    const destPath = path.join(dir, 'out.png')
    const result = await takeScreenshot('https://example.com', destPath, {
      executablePath: fakeChrome,
      // Pins example.com to a literal so the new address-level policy needs no real DNS lookup.
      extraLaunchArgs: ['--host-resolver-rules=MAP example.com 93.184.216.34'],
    })

    const expectedPath = path.join(dir, 'out.jpg')
    expect(result.path).toBe(expectedPath)
    expect(fs.existsSync(expectedPath)).toBe(true)
    expect(fs.existsSync(destPath)).toBe(false)
    expect(fs.readFileSync(expectedPath).toString()).toBe('fake-jpeg-bytes')
  })

  it('keeps the requested destPath extension when shrinkImage does not change the format (null result)', async () => {
    const dir = makeTmpDir()
    const fakeChrome = path.join(dir, 'chrome.exe')
    fs.writeFileSync(fakeChrome, 'not a real binary, just needs to exist')

    vi.mocked(shrinkImage).mockResolvedValueOnce(null)

    const destPath = path.join(dir, 'out.png')
    const result = await takeScreenshot('https://example.com', destPath, {
      executablePath: fakeChrome,
      // Pins example.com to a literal so the new address-level policy needs no real DNS lookup.
      extraLaunchArgs: ['--host-resolver-rules=MAP example.com 93.184.216.34'],
    })

    expect(result.path).toBe(destPath)
    expect(fs.existsSync(destPath)).toBe(true)
  })

  // Provenance: FORMAT-DERIVED: src/screenshot.ts captures with type 'png', so an unshrunk result is PNG whatever name the caller asked for.
  it('names an unshrunk capture by its real PNG format when the requested name says jpg', async () => {
    const dir = makeTmpDir()
    const fakeChrome = path.join(dir, 'chrome.exe')
    fs.writeFileSync(fakeChrome, 'not a real binary, just needs to exist')
    vi.mocked(shrinkImage).mockResolvedValueOnce(null)

    const result = await takeScreenshot('https://example.com', path.join(dir, 'out.jpg'), {
      executablePath: fakeChrome,
      extraLaunchArgs: ['--host-resolver-rules=MAP example.com 93.184.216.34'],
    })

    const expectedPath = path.join(dir, 'out.png')
    expect(result.path).toBe(expectedPath)
    expect(fs.existsSync(expectedPath)).toBe(true)
    expect(fs.existsSync(path.join(dir, 'out.jpg'))).toBe(false)
  })

  // Regression: the format-corrected name was written without checking for a file already there, so a screenshot to out.png whose capture came back as JPEG silently replaced an unrelated out.jpg. The fetch-image path refuses that case (config_commands.ts); this one must too.
  it('refuses a corrected extension that names an existing file, and leaves that file unchanged', async () => {
    const dir = makeTmpDir()
    const fakeChrome = path.join(dir, 'chrome.exe')
    fs.writeFileSync(fakeChrome, 'not a real binary, just needs to exist')
    const existing = path.join(dir, 'out.jpg')
    fs.writeFileSync(existing, 'existing-logo-bytes')

    vi.mocked(shrinkImage).mockResolvedValueOnce({
      data: Buffer.from('fake-jpeg-bytes'),
      format: 'jpeg',
      shrunkBytes: 15,
      width: 10,
      height: 10,
    } as Awaited<ReturnType<typeof shrinkImage>>)

    const destPath = path.join(dir, 'out.png')
    await expect(
      takeScreenshot('https://example.com', destPath, {
        executablePath: fakeChrome,
        // Pins example.com to a literal so the new address-level policy needs no real DNS lookup.
        extraLaunchArgs: ['--host-resolver-rules=MAP example.com 93.184.216.34'],
      }),
    ).rejects.toThrow(/out\.jpg.*already exists/)
    expect(fs.readFileSync(existing).toString()).toBe('existing-logo-bytes')
    expect(fs.existsSync(destPath)).toBe(false)
  })

  it('overwrites an existing file when the requested path is the corrected name itself', async () => {
    const dir = makeTmpDir()
    const fakeChrome = path.join(dir, 'chrome.exe')
    fs.writeFileSync(fakeChrome, 'not a real binary, just needs to exist')
    const destPath = path.join(dir, 'out.jpg')
    fs.writeFileSync(destPath, 'older-capture-bytes')

    vi.mocked(shrinkImage).mockResolvedValueOnce({
      data: Buffer.from('fake-jpeg-bytes'),
      format: 'jpeg',
      shrunkBytes: 15,
      width: 10,
      height: 10,
    } as Awaited<ReturnType<typeof shrinkImage>>)

    const result = await takeScreenshot('https://example.com', destPath, {
      executablePath: fakeChrome,
      // Pins example.com to a literal so the new address-level policy needs no real DNS lookup.
      extraLaunchArgs: ['--host-resolver-rules=MAP example.com 93.184.216.34'],
    })

    expect(result.path).toBe(destPath)
    expect(fs.readFileSync(destPath).toString()).toBe('fake-jpeg-bytes')
  })
})
