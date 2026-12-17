import * as fs from 'node:fs'
import * as net from 'node:net'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { responseTimeoutFor } from '../src/hook_client.js'
import { PROTOCOL_VERSION, mac, nonce, readFrames, writeFrame } from '../src/hook_ipc.js'
import type { ServerRequest } from '../src/hook_ipc.js'

// Lets a case observe a slot's own socket error: the only event that says the slot is absent.
const seam = vi.hoisted(() => ({
  onConnect: undefined as ((socket: net.Socket, endpoint: string) => void) | undefined,
}))

vi.mock('node:net', async (importOriginal) => {
  const actual = await importOriginal<typeof net>()
  return {
    ...actual,
    connect: (...args: Parameters<typeof actual.connect>): net.Socket => {
      const socket = actual.connect(...args)
      seam.onConnect?.(socket, String(args[0]))
      return socket
    },
  }
})

function hookRequest(harness: string): ServerRequest {
  return {
    kind: 'hook',
    event: 'pre_tool_use',
    input: '{}',
    elapsedMs: 0,
    env: { TOKEN_GOAT_HARNESS_OVERRIDE: harness },
    cwd: process.cwd(),
  }
}

afterEach(() => vi.unstubAllEnvs())

describe('Copilot hook client response timeout', () => {
  it('uses a fast default, honors a configured timeout, and stays below the harness limit', () => {
    vi.stubEnv('TOKEN_GOAT_COPILOT_HOOK_CLIENT_TIMEOUT_MS', '')
    expect(responseTimeoutFor(hookRequest('copilot_cli'))).toBe(12_000)

    vi.stubEnv('TOKEN_GOAT_COPILOT_HOOK_CLIENT_TIMEOUT_MS', '5000')
    expect(responseTimeoutFor(hookRequest('copilot_cli'))).toBe(5_000)

    vi.stubEnv('TOKEN_GOAT_COPILOT_HOOK_CLIENT_TIMEOUT_MS', '60000')
    expect(responseTimeoutFor(hookRequest('copilot_cli'))).toBe(45_000)
  })

  it('does not apply the Copilot-specific override to other harnesses', () => {
    vi.stubEnv('TOKEN_GOAT_COPILOT_HOOK_CLIENT_TIMEOUT_MS', '5000')
    expect(responseTimeoutFor(hookRequest('codex'))).toBe(120_000)
  })
})

describe('hook client settles a claimed attempt the server declines', () => {
  it('settles a busy claim on the next slot instead of hanging', async () => {
    const { settled, outcome, requests } = await claimedCall((socket) => {
      writeFrame(socket, { t: 'busy' })
      socket.end()
    })
    expect(settled).toBe(true)
    expect(outcome).toBeUndefined()
    expect(requests).toBe(1)
  }, 10_000)

  it('settles a stale claim as undefined so the caller runs the request itself', async () => {
    const { settled, outcome, requests } = await claimedCall((socket) => {
      writeFrame(socket, { t: 'stale' })
      socket.end()
    })
    expect(settled).toBe(true)
    expect(outcome).toBeUndefined()
    expect(requests).toBe(1)
  }, 10_000)

  it('keeps an answer lost after dispatch as lost, never retried on another slot', async () => {
    const { settled, outcome, requests } = await claimedCall((socket) => socket.destroy())
    expect(settled).toBe(true)
    expect(outcome).toBe('lost')
    expect(requests).toBe(1)
  }, 10_000)
})

describe('hook client does not hold a call on a silent slot once a sibling is absent', () => {
  it('settles undefined on the absent report, before the silent slot 0 handshake timer', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-hook-silent-absent-'))
    try {
      const { callServer, ipc, dataDir } = await isolatedClient(home)
      ipc.ensureServerKey(dataDir())
      const absentEndpoint = ipc.endpointFor(1)
      const events: string[] = []
      const absent = new Promise<void>((resolve) => {
        seam.onConnect = (socket, endpoint) => {
          if (endpoint !== absentEndpoint) return
          socket.once('error', () => {
            events.push('slot 1 absent')
            resolve()
          })
        }
      })
      const silent = await silentSlot(ipc.endpointFor(0))
      try {
        let outcome: unknown = 'pending'
        vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'] })
        void callServer(hookRequest('codex'), { autostart: false }).then((value) => {
          events.push('call settled')
          outcome = value
        })
        // The hedge is the next timer: it asks slot 1 beside the silent slot 0, whose handshake timer never fires here.
        vi.advanceTimersToNextTimer()
        await absent
        await loopTurn()
        expect(events).toEqual(['slot 1 absent', 'call settled'])
        expect(outcome).toBeUndefined()
      } finally {
        seam.onConnect = undefined
        await silent.close()
        vi.useRealTimers()
      }
    } finally {
      fs.rmSync(home, { recursive: true, force: true, maxRetries: 3 })
    }
  })

  it('still asks a live slot 1 while slot 0 stays silent', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-hook-silent-live-'))
    try {
      const { callServer, ipc, dataDir } = await isolatedClient(home)
      const key = ipc.ensureServerKey(dataDir())
      let requests = 0
      const silent = await silentSlot(ipc.endpointFor(0))
      const live = await serveSlot(ipc.endpointFor(1), key, (socket) => {
        requests += 1
        socket.destroy()
      })
      try {
        const outcome = await callServer(hookRequest('codex'), { autostart: false })
        expect(outcome).toBe('lost')
        expect(requests).toBe(1)
      } finally {
        await live.close()
        await silent.close()
      }
    } finally {
      fs.rmSync(home, { recursive: true, force: true, maxRetries: 3 })
    }
  }, 10_000)
})

// A slot that accepts the connection and never sends a challenge, so no attempt on it is ever claimed.
function silentSlot(endpoint: string): Promise<{ close: () => Promise<void> }> {
  const sockets = new Set<net.Socket>()
  const server = net.createServer((socket) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
    socket.on('error', () => undefined)
  })
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(endpoint, () => {
      resolve({
        close: () =>
          new Promise<void>((done) => {
            for (const socket of sockets) socket.destroy()
            server.close(() => done())
          }),
      })
    })
  })
}

// A fresh module graph per case: the client and the fake slot then share one data directory and pipe name.
async function isolatedClient(home: string) {
  vi.stubEnv('TOKEN_GOAT_HOME', home)
  // Pins the server on: an ambient TOKEN_GOAT_HOOK_SERVER=0 makes callServer return before any claim.
  vi.stubEnv('TOKEN_GOAT_HOOK_SERVER', '1')
  vi.resetModules()
  const [{ callServer }, ipc, { dataDir }] = await Promise.all([
    import('../src/hook_client.js'),
    import('../src/hook_ipc.js'),
    import('../src/constants.js'),
  ])
  return { callServer, ipc, dataDir }
}

// A slot that completes the handshake, then hands each request to `onRequest`.
function serveSlot(endpoint: string, key: Buffer, onRequest: (socket: net.Socket) => void): Promise<{ close: () => Promise<void> }> {
  const sockets = new Set<net.Socket>()
  const server = net.createServer((socket) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
    // Some cases hang up on purpose; the reset the client sees is part of the case, not a fake failure.
    socket.on('error', () => undefined)
    readFrames(
      socket,
      (msg) => {
        if (msg['t'] === 'hello') {
          const ns = nonce()
          writeFrame(socket, { t: 'challenge', v: PROTOCOL_VERSION, ns, mac: mac(key, 'S', String(msg['nc']), ns) })
          return
        }
        if (msg['t'] === 'req') onRequest(socket)
      },
      () => socket.destroy(),
    )
  })
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(endpoint, () => {
      resolve({
        close: () =>
          new Promise<void>((done) => {
            for (const socket of sockets) socket.destroy()
            server.close(() => done())
          }),
      })
    })
  })
}

// One loop turn: the client's failed connect to the next slot lands within two of these.
function loopTurn(): Promise<void> {
  return new Promise<void>((resolve) => setImmediate(resolve))
}

// One claimed attempt against a slot that answers with `answer`; reports settlement, outcome and requests.
async function claimedCall(answer: (socket: net.Socket) => void): Promise<{ settled: boolean; outcome: unknown; requests: number }> {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-hook-claim-'))
  try {
    const { callServer, ipc, dataDir } = await isolatedClient(home)
    const key = ipc.ensureServerKey(dataDir())
    let requests = 0
    let markClosed = (): void => undefined
    const closed = new Promise<void>((resolve) => {
      markClosed = (): void => resolve()
    })
    const slot = await serveSlot(ipc.endpointFor(0), key, (socket) => {
      requests += 1
      socket.once('close', () => markClosed())
      answer(socket)
    })
    try {
      let settled = false
      let outcome: unknown
      const call = callServer(hookRequest('codex'), { autostart: false })
      call.then(
        (value) => {
          settled = true
          outcome = value
        },
        (error: unknown) => {
          settled = true
          outcome = error
        },
      )
      // The client hangs up once it has the answer, so the slot's socket closing orders the read after it.
      await Promise.race([closed, call])
      await loopTurn()
      await loopTurn()
      return { settled, outcome, requests }
    } finally {
      await slot.close()
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 3 })
  }
}
