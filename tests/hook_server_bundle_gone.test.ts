/** A hook server retires on its next key-check tick once the build it loaded is gone or replaced. */
import * as fs from 'node:fs'
import * as net from 'node:net'
import * as os from 'node:os'
import * as path from 'node:path'

import type * as HookIpcModule from '../src/hook_ipc.js'
import type * as HookServerModule from '../src/hook_server.js'
import type * as RewritePermissionModule from '../src/rewrite_permission.js'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const seam = vi.hoisted(() => ({ bundle: [] as string[] }))

vi.mock('../src/hook_ipc.js', async (importOriginal) => {
  const actual = await importOriginal<typeof HookIpcModule>()
  return { ...actual, bundleEntryFiles: () => seam.bundle }
})

// The registry read and its refresh timer are not under test here.
vi.mock('../src/rewrite_permission.js', async (importOriginal) => {
  const actual = await importOriginal<typeof RewritePermissionModule>()
  return { ...actual, primeManagedPolicyAhead: () => undefined }
})

// While `fsFault.statFailsFor` names a path, a stat of it is refused (EPERM): the file may exist, the OS just will not say.
const fsFault = vi.hoisted(() => ({ statFailsFor: undefined as string | undefined }))

vi.mock('node:fs', async (importOriginal) => {
  const real = await importOriginal<typeof fs>()
  const statSync = ((p: fs.PathLike, ...rest: unknown[]) => {
    if (fsFault.statFailsFor !== undefined && String(p) === fsFault.statFailsFor) {
      throw Object.assign(new Error(`EPERM: operation not permitted, stat '${fsFault.statFailsFor}'`), { code: 'EPERM' })
    }
    return (real.statSync as (...args: unknown[]) => unknown)(p, ...rest)
  }) as typeof real.statSync
  return { ...real, statSync, default: { ...real, statSync } }
})

import { endpointFor, serverKeyPath } from '../src/hook_ipc.js'

let dir: string
let bundleFile: string
let cwd: string
let runHookServer: typeof HookServerModule.runHookServer

const stubExit = () => vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never)
// One turn of the event loop: promise callbacks, including an exit, run before the next macrotask.
const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve))
// A real connection to the slot's endpoint: true only while that server is listening.
const listening = (slot: number): Promise<boolean> =>
  new Promise((resolve) => {
    const socket = net.connect(endpointFor(slot))
    socket.once('connect', () => {
      socket.destroy()
      resolve(true)
    })
    socket.once('error', () => resolve(false))
  })

// Loads the server module afresh, so its build stamp is taken now, against the bundle `seam.bundle` names.
const loadServerModule = async (): Promise<void> => {
  vi.resetModules()
  runHookServer = (await import('../src/hook_server.js')).runHookServer
}

beforeEach(async () => {
  vi.stubEnv('TOKEN_GOAT_HOOK_SERVER', '1')
  cwd = process.cwd()
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-bundle-gone-'))
  bundleFile = path.join(dir, 'token-goat.core.mjs')
  fs.writeFileSync(bundleFile, 'export {}\n')
  seam.bundle = [bundleFile]
  fsFault.statFailsFor = undefined
  // Each row loads the module after its bundle is in place, so the stamp it takes at load is the row's own build.
  await loadServerModule()
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'] })
  // Keeps the resident-memory retirement out of these rows, whatever the test process holds.
  vi.spyOn(process, 'memoryUsage').mockReturnValue({
    rss: 0,
    heapTotal: 0,
    heapUsed: 0,
    external: 0,
    arrayBuffers: 0,
  })
})

afterEach(async () => {
  // Retire the server a row left running: without its key file, the next tick stops it.
  fs.rmSync(serverKeyPath(), { force: true })
  vi.advanceTimersToNextTimer()
  await settle()
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  process.chdir(cwd)
  fs.rmSync(dir, { recursive: true, force: true })
})

describe('the resident hook server against the build it loaded', () => {
  it('keeps serving on a tick while that build is still in place', async () => {
    const exit = stubExit()
    await runHookServer(0, async () => undefined)
    expect(await listening(0), 'the server is listening before the tick').toBe(true)
    vi.advanceTimersToNextTimer()
    await settle()
    expect(exit, 'a tick with the bundle unchanged leaves the server serving').not.toHaveBeenCalled()
    expect(await listening(0), 'the server still listens after the tick').toBe(true)
  })

  it('retires on the next tick once the bundle is gone', async () => {
    const exit = stubExit()
    await runHookServer(1, async () => undefined)
    expect(await listening(1), 'the server is listening before the bundle goes').toBe(true)
    fs.rmSync(bundleFile)
    expect(fs.existsSync(serverKeyPath()), 'the key file survives, so only the bundle can stop it').toBe(true)
    vi.advanceTimersToNextTimer()
    await settle()
    expect(exit, 'the tick retires the server once its bundle is gone').toHaveBeenCalledWith(0)
  })

  it('retires on the next tick once the bundle is replaced with different bytes', async () => {
    const exit = stubExit()
    await runHookServer(2, async () => undefined)
    expect(await listening(2), 'the server is listening before the bundle is replaced').toBe(true)
    fs.writeFileSync(bundleFile, 'export const replaced = true\n')
    vi.advanceTimersToNextTimer()
    await settle()
    expect(exit, 'the tick retires the server once its bundle is replaced').toHaveBeenCalledWith(0)
  })

  it('retires on the next tick once the bundle is replaced after the module loaded, before the server starts', async () => {
    fs.writeFileSync(bundleFile, 'export const replaced = true\n')
    const exit = stubExit()
    await runHookServer(0, async () => undefined)
    expect(await listening(0), 'the server is listening before the tick').toBe(true)
    vi.advanceTimersToNextTimer()
    await settle()
    expect(exit, 'the build it loaded is no longer on disk, so the tick retires the server').toHaveBeenCalledWith(0)
  })

  it('keeps serving through a tick whose stat of the bundle is refused, and again once it reads', async () => {
    const exit = stubExit()
    await runHookServer(0, async () => undefined)
    expect(await listening(0), 'the server is listening before the unreadable tick').toBe(true)
    fsFault.statFailsFor = bundleFile
    vi.advanceTimersToNextTimer()
    await settle()
    expect(exit, 'a refused stat is no verdict on the build, so the tick leaves the server serving').not.toHaveBeenCalled()
    expect(await listening(0), 'the server still listens after the refused stat').toBe(true)
    fsFault.statFailsFor = undefined
    vi.advanceTimersToNextTimer()
    await settle()
    expect(exit, 'a later tick that reads the unchanged bundle still leaves the server serving').not.toHaveBeenCalled()
  })

  it('does not start serving when the bundle cannot be read at startup', async () => {
    stubExit()
    fsFault.statFailsFor = bundleFile
    await loadServerModule()
    await runHookServer(1, async () => undefined)
    expect(await listening(1), 'a server that cannot tell which build it loaded does not listen').toBe(false)
  })
})
