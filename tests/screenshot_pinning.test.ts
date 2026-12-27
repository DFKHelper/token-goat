/** The half of the DNS-rebinding fix that a real-Chrome test cannot observe: that the address the policy validated is *pinned* into Chromium's resolver, so Chromium cannot perform a second, independent lookup whose answer differs. That gap between two resolutions IS the rebinding attack, and closing it is invisible from the outside -- both a pinned and an unpinned capture simply succeed. So this drives the real takeScreenshot with puppeteer and node:dns stubbed, and asserts on the launch flags and the request decisions the production code actually makes. Chrome's own resolver rules are also the reason the e2e tests can be hermetic; here they are the artefact under test rather than the harness. */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { takeScreenshot } from '../src/screenshot.js'
import { clearModuleCaches } from '../src/reset.js'
import { invalidateConfigCache } from '../src/config.js'
import { allowNetworkInDescribe } from './helpers/network_opt_out.js'

interface ScriptedRequest {
  url: string
  isNav: boolean
  mainFrame?: boolean
}

interface ScriptedResponse {
  url: string
  isNav?: boolean
  /** The address Chromium reports as connected: a string, null for no address, or 'throws' for a lookup that throws. */
  peer: string | null | 'throws'
}

const state = vi.hoisted(() => ({
  launchArgs: [] as string[][],
  /** The `ignoreDefaultArgs` each launch asked for. */
  ignoredDefaults: [] as string[][],
  /** The functions each page was told to run in every new document, per launch. */
  initScripts: [] as Array<Array<() => void>>,
  /** Requests the fake page replays through the real interception handler, per launch. */
  scripts: [] as ScriptedRequest[][],
  /** Responses the fake page replays through its `response` listeners after the requests, per launch. */
  responses: [] as ScriptedResponse[][],
  decisions: [] as Array<{ url: string; action: string }>,
  /** hostname -> addresses the stubbed resolver answers with. */
  dns: new Map<string, string[]>(),
}))

vi.mock('node:dns/promises', () => ({
  default: {
    lookup: async (host: string) => {
      const addresses = state.dns.get(host.toLowerCase())
      if (!addresses) throw new Error(`getaddrinfo ENOTFOUND ${host}`)
      return addresses.map((address) => ({ address, family: address.includes(':') ? 6 : 4 }))
    },
  },
}))

vi.mock('puppeteer-core', () => ({
  launch: vi.fn(async (opts: { args?: string[]; ignoreDefaultArgs?: string[] }) => {
    const launchIndex = state.launchArgs.length
    state.launchArgs.push(opts.args ?? [])
    state.ignoredDefaults.push(opts.ignoreDefaultArgs ?? [])
    state.initScripts.push([])
    const handlers: Record<string, Array<(arg: unknown) => void>> = {}
    return {
      newPage: vi.fn(async () => ({
        setViewport: vi.fn(async () => {}),
        setRequestInterception: vi.fn(async () => {}),
        evaluateOnNewDocument: vi.fn(async (fn: () => void) => {
          state.initScripts[launchIndex]?.push(fn)
        }),
        on: vi.fn((event: string, handler: (arg: unknown) => void) => {
          handlers[event] = [...(handlers[event] ?? []), handler]
        }),
        mainFrame: () => 'main-frame',
        goto: vi.fn(async () => {
          for (const spec of state.scripts[launchIndex] ?? []) {
            const outcome = { action: '' }
            const req = {
              url: () => spec.url,
              isNavigationRequest: () => spec.isNav,
              frame: () => (spec.mainFrame === false ? 'sub-frame' : 'main-frame'),
              abort: async () => {
                outcome.action = 'abort'
              },
              continue: async () => {
                outcome.action = 'continue'
              },
            }
            for (const handler of handlers.request ?? []) handler(req)
            // The handler is async (it may resolve DNS); give it bounded time to decide.
            for (let tick = 0; tick < 200 && outcome.action === ''; tick++) {
              await new Promise((resolve) => setTimeout(resolve, 1))
            }
            state.decisions.push({ url: spec.url, action: outcome.action })
          }
          for (const spec of state.responses[launchIndex] ?? []) {
            const response = {
              url: () => spec.url,
              request: () => ({ isNavigationRequest: () => spec.isNav === true, frame: () => 'main-frame' }),
              remoteAddress: () => {
                if (spec.peer === 'throws') throw new Error('no socket for this response')
                return spec.peer === null ? {} : { ip: spec.peer, port: 443 }
              },
            }
            for (const handler of handlers.response ?? []) handler(response)
          }
        }),
        screenshot: vi.fn(async () => Buffer.from('fake-png-bytes')),
      })),
      close: vi.fn(async () => {}),
    }
  }),
}))

const tmpDirs: string[] = []

function makeTmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-pin-'))
  tmpDirs.push(dir)
  return dir
}

/** A file that exists, so resolveBrowserExecutablePath accepts it without a real Chrome. */
function fakeChrome(dir: string): string {
  const p = path.join(dir, 'chrome.exe')
  fs.writeFileSync(p, '')
  return p
}

function resolverRules(args: string[]): string {
  return args.find((a) => a.startsWith('--host-resolver-rules=')) ?? ''
}

beforeEach(() => {
  clearModuleCaches()
  state.launchArgs.length = 0
  state.ignoredDefaults.length = 0
  state.initScripts.length = 0
  state.scripts.length = 0
  state.decisions.length = 0
  state.dns.clear()
  state.responses.length = 0
})

afterEach(() => {
  clearModuleCaches()
  for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

describe('takeScreenshot address pinning', () => {
  // Both the resolver (node:dns/promises) and the browser (puppeteer-core) are stubbed above, so nothing leaves the machine; offline mode (the suite default) would refuse before the stubs are reached.
  allowNetworkInDescribe()
  it('pins the validated address into Chromium so it cannot resolve the host a second time', async () => {
    const dir = makeTmpDir()
    state.dns.set('public.example', ['93.184.216.34'])
    state.scripts[0] = []
    await takeScreenshot('https://public.example/page', path.join(dir, 'a.png'), {
      executablePath: fakeChrome(dir),
    })
    expect(state.launchArgs).toHaveLength(1)
    expect(resolverRules(state.launchArgs[0] as string[])).toBe(
      '--host-resolver-rules=MAP public.example 93.184.216.34',
    )
  })

  it('brackets an IPv6 pin and keeps caller-supplied rules ahead of it', async () => {
    const dir = makeTmpDir()
    state.dns.set('v6.example', ['2606:2800:220:1:248:1893:25c8:1946'])
    state.scripts[0] = []
    await takeScreenshot('https://v6.example/page', path.join(dir, 'a.png'), {
      executablePath: fakeChrome(dir),
      extraLaunchArgs: ['--host-resolver-rules=MAP other.example 93.184.216.34', '--headless=new'],
    })
    const args = state.launchArgs[0] as string[]
    expect(resolverRules(args)).toBe(
      '--host-resolver-rules=MAP other.example 93.184.216.34,MAP v6.example [2606:2800:220:1:248:1893:25c8:1946]',
    )
    expect(args).toContain('--headless=new')
    // Exactly one --host-resolver-rules flag: Chromium honours one, so appending a second would silently drop either the caller's mapping or our pin.
    expect(args.filter((a) => a.startsWith('--host-resolver-rules=')).length).toBe(1)
  })

  it('refuses a host whose record set mixes a public and a private address', async () => {
    const dir = makeTmpDir()
    state.dns.set('mixed.example', ['93.184.216.34', '169.254.169.254'])
    await expect(
      takeScreenshot('https://mixed.example/page', path.join(dir, 'a.png'), { executablePath: fakeChrome(dir) }),
    ).rejects.toThrow(/resolves to 169\.254\.169\.254/)
    expect(state.launchArgs).toHaveLength(0)
  })

  it('re-launches with a fresh pin when the main frame is redirected to another host', async () => {
    const dir = makeTmpDir()
    state.dns.set('first.example', ['93.184.216.34'])
    state.dns.set('second.example', ['198.51.100.7'])
    // Launch 0 sees the redirect hop to an unpinned host; launch 1 is the pinned retry.
    state.scripts[0] = [{ url: 'https://second.example/landing', isNav: true, mainFrame: true }]
    state.scripts[1] = []
    await takeScreenshot('https://first.example/r', path.join(dir, 'a.png'), { executablePath: fakeChrome(dir) })
    expect(state.decisions).toEqual([{ url: 'https://second.example/landing', action: 'abort' }])
    expect(state.launchArgs).toHaveLength(2)
    // The hop is not merely re-validated -- it is pinned, so the retry's connection goes to the address that was checked rather than to whatever a second lookup would have returned.
    expect(resolverRules(state.launchArgs[1] as string[])).toBe(
      '--host-resolver-rules=MAP first.example 93.184.216.34,MAP second.example 198.51.100.7',
    )
  })

  it('aborts a redirect hop whose host resolves private, and reports why', async () => {
    const dir = makeTmpDir()
    state.dns.set('first.example', ['93.184.216.34'])
    state.dns.set('rebound.example', ['127.0.0.1'])
    state.scripts[0] = [{ url: 'https://rebound.example/x', isNav: true, mainFrame: true }]
    state.scripts[1] = []
    await expect(
      takeScreenshot('https://first.example/r', path.join(dir, 'a.png'), { executablePath: fakeChrome(dir) }),
    ).rejects.toThrow(/rebound\.example.*resolves to 127\.0\.0\.1/)
    expect(state.decisions).toEqual([{ url: 'https://rebound.example/x', action: 'abort' }])
  })

  it('drops a rebinding sub-resource but lets an allowed one through', async () => {
    const dir = makeTmpDir()
    state.dns.set('first.example', ['93.184.216.34'])
    state.dns.set('cdn.example', ['198.51.100.9'])
    state.dns.set('sneaky.example', ['169.254.169.254'])
    state.scripts[0] = [
      { url: 'https://cdn.example/style.css', isNav: false },
      { url: 'https://sneaky.example/pixel.png', isNav: false },
      { url: 'data:image/png;base64,AAAA', isNav: false },
    ]
    await takeScreenshot('https://first.example/p', path.join(dir, 'a.png'), { executablePath: fakeChrome(dir) })
    expect(state.decisions).toEqual([
      { url: 'https://cdn.example/style.css', action: 'continue' },
      { url: 'https://sneaky.example/pixel.png', action: 'abort' },
      { url: 'data:image/png;base64,AAAA', action: 'continue' },
    ])
  })

  it('aborts a sub-resource whose host does not resolve at all', async () => {
    const dir = makeTmpDir()
    state.dns.set('first.example', ['93.184.216.34'])
    state.scripts[0] = [{ url: 'https://nowhere.example/x.js', isNav: false }]
    await takeScreenshot('https://first.example/p', path.join(dir, 'a.png'), { executablePath: fakeChrome(dir) })
    expect(state.decisions).toEqual([{ url: 'https://nowhere.example/x.js', action: 'abort' }])
  })

  it('gives up after a bounded number of cross-host hops instead of looping forever', async () => {
    const dir = makeTmpDir()
    state.dns.set('first.example', ['93.184.216.34'])
    for (let i = 0; i < 8; i++) {
      state.dns.set(`hop${i}.example`, ['198.51.100.20'])
      state.scripts[i] = [{ url: `https://hop${i}.example/`, isNav: true, mainFrame: true }]
    }
    await expect(
      takeScreenshot('https://first.example/r', path.join(dir, 'a.png'), { executablePath: fakeChrome(dir) }),
    ).rejects.toThrow(/cross-host redirect hops/)
  })

  it('does not resolve or pin anything when the private-target policy is opted out', async () => {
    const dir = makeTmpDir()
    process.env['TOKEN_GOAT_SCREENSHOT_BLOCK_PRIVATE_TARGETS'] = 'false'
    clearModuleCaches()
    state.scripts[0] = [{ url: 'http://169.254.169.254/latest/meta-data/', isNav: false }]
    try {
      await takeScreenshot('https://unresolvable.example/p', path.join(dir, 'a.png'), {
        executablePath: fakeChrome(dir),
      })
    } finally {
      delete process.env['TOKEN_GOAT_SCREENSHOT_BLOCK_PRIVATE_TARGETS']
      clearModuleCaches()
    }
    expect(resolverRules(state.launchArgs[0] as string[])).toBe('')
    expect(state.decisions).toEqual([{ url: 'http://169.254.169.254/latest/meta-data/', action: 'continue' }])
  })
})

describe('takeScreenshot connected-address check', () => {
  allowNetworkInDescribe()

  it('refuses a sub-resource whose name resolves public but whose connection goes to 169.254.169.254, and writes no file', async () => {
    const dir = makeTmpDir()
    const dest = path.join(dir, 'a.png')
    state.dns.set('first.example', ['93.184.216.34'])
    state.dns.set('cdn.example', ['198.51.100.9'])
    state.scripts[0] = [{ url: 'https://cdn.example/x.js', isNav: false }]
    state.responses[0] = [
      { url: 'https://first.example/p', isNav: true, peer: '93.184.216.34' },
      { url: 'https://cdn.example/x.js', peer: '169.254.169.254' },
    ]
    await expect(takeScreenshot('https://first.example/p', dest, { executablePath: fakeChrome(dir) })).rejects.toThrow(
      /cdn\.example.*169\.254\.169\.254/,
    )
    expect(fs.existsSync(dest)).toBe(false)
  })

  it('does not read a main document reported as ::ffff:93.184.216.34 as a proxy, so a 169.254.169.254 sub-resource is still refused', async () => {
    const dir = makeTmpDir()
    const dest = path.join(dir, 'a.png')
    state.dns.set('first.example', ['93.184.216.34'])
    state.dns.set('cdn.example', ['198.51.100.9'])
    state.scripts[0] = [{ url: 'https://cdn.example/x.js', isNav: false }]
    state.responses[0] = [
      { url: 'https://first.example/p', isNav: true, peer: '::ffff:93.184.216.34' },
      { url: 'https://cdn.example/x.js', peer: '169.254.169.254' },
    ]
    await expect(takeScreenshot('https://first.example/p', dest, { executablePath: fakeChrome(dir) })).rejects.toThrow(
      /cdn\.example.*169\.254\.169\.254/,
    )
    expect(fs.existsSync(dest)).toBe(false)
  })

  // CAPTURE: the local probe (real Chrome, puppeteer-core request interception on) showed a WebSocket upgrade, a window.open or a programmatic target=_blank popup, and a service worker fetch all reaching a loopback server that the interceptor aborted for page fetches.
  it('keeps Chromium popup blocker on and runs one init script that withdraws WebSocket and service workers', async () => {
    const dir = makeTmpDir()
    state.dns.set('first.example', ['93.184.216.34'])
    state.responses[0] = [{ url: 'https://first.example/p', isNav: true, peer: '93.184.216.34' }]
    await takeScreenshot('https://first.example/p', path.join(dir, 'a.png'), { executablePath: fakeChrome(dir) })
    // Puppeteer passes --disable-popup-blocking by default, which lets a page open a window that request interception never sees.
    expect(state.ignoredDefaults[0]).toContain('--disable-popup-blocking')
    expect(state.initScripts[0]).toHaveLength(1)

    class FakeNavigator {}
    Object.defineProperty(FakeNavigator.prototype, 'serviceWorker', { value: {}, configurable: true })
    const fakeWindow: Record<string, unknown> = {}
    vi.stubGlobal('window', fakeWindow)
    vi.stubGlobal('Navigator', FakeNavigator)
    vi.stubGlobal('DOMException', class extends Error {})
    try {
      state.initScripts[0]![0]!()
      await expect((new FakeNavigator() as unknown as { serviceWorker: { register: () => Promise<unknown> } }).serviceWorker.register()).rejects.toBeInstanceOf(Error)
      expect(fakeWindow['WebSocket']).toBeTypeOf('function')
    } finally {
      vi.unstubAllGlobals()
    }
  })

  // HAND-DERIVED from the WHATWG WebSocket interface (constants, readyState, error then close 1006 for a failed connection); a page script that opens a socket at start must not stop.
  describe('withdrawn sockets and workers stay inert instead of throwing', () => {
    type Stub = new (url: string) => {
      readyState: number
      url: string
      onerror: unknown
      send: (d: string) => void
      close: () => void
      addEventListener: (t: string, f: (e: { type: string; code?: number }) => void) => void
    }
    async function initWindow(): Promise<{ win: Record<string, unknown>; nav: Record<string, unknown> }> {
      const dir = makeTmpDir()
      state.dns.set('first.example', ['93.184.216.34'])
      state.responses[0] = [{ url: 'https://first.example/p', isNav: true, peer: '93.184.216.34' }]
      await takeScreenshot('https://first.example/p', path.join(dir, 'a.png'), { executablePath: fakeChrome(dir) })
      class FakeNavigator {}
      Object.defineProperty(FakeNavigator.prototype, 'serviceWorker', { value: {}, configurable: true })
      const win: Record<string, unknown> = {}
      vi.stubGlobal('window', win)
      vi.stubGlobal('Navigator', FakeNavigator)
      vi.stubGlobal('DOMException', class extends Error {})
      state.initScripts[0]![0]!()
      return { win, nav: new FakeNavigator() as unknown as Record<string, unknown> }
    }

    afterEach(() => {
      vi.unstubAllGlobals()
    })

    it('hands a page a socket that opens nothing and reports error then close 1006 in a later task', async () => {
      const { win } = await initWindow()
      const Socket = win['WebSocket'] as Stub & Record<string, number>
      expect([Socket['CONNECTING'], Socket['OPEN'], Socket['CLOSING'], Socket['CLOSED']]).toEqual([0, 1, 2, 3])
      let socket!: InstanceType<Stub>
      expect(() => {
        socket = new Socket('ws://169.254.169.254/')
      }).not.toThrow()
      const seen: string[] = []
      let code: number | undefined
      const closed = new Promise<void>((resolve) => {
        socket.addEventListener('error', (e) => seen.push(e.type))
        socket.addEventListener('close', (e) => {
          seen.push(e.type)
          code = e.code
          resolve()
        })
      })
      expect(seen).toEqual([])
      expect(() => socket.send('x')).not.toThrow()
      expect(() => socket.close()).not.toThrow()
      expect(socket.url).toBe('ws://169.254.169.254/')
      await closed
      expect(seen).toEqual(['error', 'close'])
      expect(code).toBe(1006)
      expect(socket.readyState).toBe(3)
    })

    it.each(['Worker', 'SharedWorker'])('replaces %s with a stub that opens nothing and fires error later', async (name) => {
      const { win } = await initWindow()
      const Ctor = win[name] as new (url: string) => {
        addEventListener: (t: string, f: (e: { type: string }) => void) => void
        postMessage: (m: unknown) => void
        terminate?: () => void
      }
      let worker!: InstanceType<typeof Ctor>
      expect(() => {
        worker = new Ctor('blob:https://first.example/abc')
      }).not.toThrow()
      const fired = new Promise<string>((resolve) => worker.addEventListener('error', (e) => resolve(e.type)))
      expect(() => worker.postMessage(1)).not.toThrow()
      await expect(fired).resolves.toBe('error')
    })

    it('makes navigator.serviceWorker.register reject rather than throw', async () => {
      const { nav } = await initWindow()
      const sw = nav['serviceWorker'] as { register: (u: string) => Promise<unknown> }
      let pending!: Promise<unknown>
      expect(() => {
        pending = sw.register('/sw.js')
      }).not.toThrow()
      await expect(pending).rejects.toBeInstanceOf(Error)
    })
  })

  it('leaves the popup blocker and sockets alone when the private-target block is opted out', async () => {
    process.env['TOKEN_GOAT_SCREENSHOT_BLOCK_PRIVATE_TARGETS'] = 'false'
    invalidateConfigCache()
    try {
      const dir = makeTmpDir()
      state.dns.set('first.example', ['93.184.216.34'])
      state.responses[0] = [{ url: 'https://first.example/p', isNav: true, peer: '93.184.216.34' }]
      await takeScreenshot('https://first.example/p', path.join(dir, 'a.png'), { executablePath: fakeChrome(dir) })
      expect(state.ignoredDefaults[0]).toEqual([])
      expect(state.initScripts[0]).toHaveLength(0)
    } finally {
      delete process.env['TOKEN_GOAT_SCREENSHOT_BLOCK_PRIVATE_TARGETS']
      invalidateConfigCache()
    }
  })

  it.each([
    ['::1', '::1'],
    ['::ffff:10.0.0.1', '::ffff:10.0.0.1'],
    ['[fd00::1]', 'fd00::1'],
  ])('refuses a sub-resource connected to %s and names %s in the error', async (peer, bare) => {
    const dir = makeTmpDir()
    const dest = path.join(dir, 'a.png')
    state.dns.set('first.example', ['93.184.216.34'])
    state.dns.set('cdn.example', ['198.51.100.9'])
    state.scripts[0] = [{ url: 'https://cdn.example/x.js', isNav: false }]
    state.responses[0] = [
      { url: 'https://first.example/p', isNav: true, peer: '93.184.216.34' },
      { url: 'https://cdn.example/x.js', peer },
    ]
    await expect(takeScreenshot('https://first.example/p', dest, { executablePath: fakeChrome(dir) })).rejects.toThrow(
      new RegExp(`cdn\\.example.*${bare}`),
    )
    expect(fs.existsSync(dest)).toBe(false)
  })

  it('judges a sub-resource response that arrives before the main document, once the main document has answered', async () => {
    const dir = makeTmpDir()
    state.dns.set('first.example', ['93.184.216.34'])
    state.responses[0] = [
      { url: 'https://cdn.example/x.js', peer: '169.254.169.254' },
      { url: 'https://first.example/p', isNav: true, peer: '93.184.216.34' },
    ]
    await expect(
      takeScreenshot('https://first.example/p', path.join(dir, 'a.png'), { executablePath: fakeChrome(dir) }),
    ).rejects.toThrow(/cdn\.example.*169\.254\.169\.254/)
  })

  it('lets a sub-resource connected to a public address through', async () => {
    const dir = makeTmpDir()
    const dest = path.join(dir, 'a.png')
    state.dns.set('first.example', ['93.184.216.34'])
    state.responses[0] = [
      { url: 'https://first.example/p', isNav: true, peer: '93.184.216.34' },
      { url: 'https://cdn.example/x.js', peer: '198.51.100.9' },
    ]
    await takeScreenshot('https://first.example/p', dest, { executablePath: fakeChrome(dir) })
    expect(fs.existsSync(dest)).toBe(true)
  })

  it('lets a host the caller mapped through a resolver rule connect to a private address', async () => {
    const dir = makeTmpDir()
    const dest = path.join(dir, 'a.png')
    state.responses[0] = [
      { url: 'https://mapped.example/p', isNav: true, peer: '93.184.216.34' },
      { url: 'https://mapped.example/x.js', peer: '10.0.0.5' },
    ]
    await takeScreenshot('https://mapped.example/p', dest, {
      executablePath: fakeChrome(dir),
      extraLaunchArgs: ['--host-resolver-rules=MAP mapped.example 93.184.216.34'],
    })
    expect(fs.existsSync(dest)).toBe(true)
  })

  it('skips the check when the main document answers from another address, because the browser is proxied', async () => {
    const dir = makeTmpDir()
    const dest = path.join(dir, 'a.png')
    state.dns.set('first.example', ['93.184.216.34'])
    state.responses[0] = [
      { url: 'https://cdn.example/x.js', peer: '169.254.169.254' },
      { url: 'https://first.example/p', isNav: true, peer: '10.9.9.9' },
    ]
    await takeScreenshot('https://first.example/p', dest, { executablePath: fakeChrome(dir) })
    expect(fs.existsSync(dest)).toBe(true)
  })

  it('does not judge a response with no connected address (data URL, cache, throwing lookup)', async () => {
    const dir = makeTmpDir()
    const dest = path.join(dir, 'a.png')
    state.dns.set('first.example', ['93.184.216.34'])
    state.responses[0] = [
      { url: 'https://first.example/p', isNav: true, peer: '93.184.216.34' },
      { url: 'data:image/png;base64,AAAA', peer: null },
      { url: 'https://cdn.example/x.js', peer: 'throws' },
    ]
    await takeScreenshot('https://first.example/p', dest, { executablePath: fakeChrome(dir) })
    expect(fs.existsSync(dest)).toBe(true)
  })

  it('does not refuse a private connected address when the private-target policy is opted out', async () => {
    const dir = makeTmpDir()
    const dest = path.join(dir, 'a.png')
    process.env['TOKEN_GOAT_SCREENSHOT_BLOCK_PRIVATE_TARGETS'] = 'false'
    clearModuleCaches()
    state.responses[0] = [
      { url: 'https://first.example/p', isNav: true, peer: '93.184.216.34' },
      { url: 'https://cdn.example/x.js', peer: '169.254.169.254' },
    ]
    try {
      await takeScreenshot('https://first.example/p', dest, { executablePath: fakeChrome(dir) })
    } finally {
      delete process.env['TOKEN_GOAT_SCREENSHOT_BLOCK_PRIVATE_TARGETS']
      clearModuleCaches()
    }
    expect(fs.existsSync(dest)).toBe(true)
  })
})
