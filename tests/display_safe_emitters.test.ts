import * as fs from 'node:fs'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'

import type * as NodeOs from 'node:os'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// vi.mock is hoisted: points `~` at a temp dir so no test touches the real ~/.claude.
vi.mock('node:os', async (importOriginal) => {
  const original = await importOriginal<typeof NodeOs>()
  return { ...original, homedir: vi.fn((...args: Parameters<typeof original.homedir>) => original.homedir(...args)) }
})

import * as os from 'node:os'

import { assertHookEntryAllowed } from '../src/install_entry.js'
import { installHooks } from '../src/install.js'
import { setHookSelftestRunnerForTesting } from '../src/hook_selftest.js'
import { formatInstallIndexResult } from '../src/install_index.js'
import { createLazyModuleLoader } from '../src/lazy_module.js'
import { lockfileDiffSummary } from '../src/lockfiles.js'
import { diffImages, sliceImage } from '../src/image_slice.js'
import { McpServer } from '../src/mcp_jsonrpc.js'
import type { JsonRpcMessage, McpTransport } from '../src/mcp_jsonrpc.js'
import { clearModuleCaches } from '../src/reset.js'

// PROVENANCE: HAND-DERIVED: a name carrying an ESC (0x1b) or DEL (0x7f) byte is attacker-chosen text; displaySafeText in src/paths.ts escapes both to \xNN, so no raw control byte may reach a line the model reads.
const ESC = String.fromCharCode(27)
const DEL = String.fromCharCode(127)
// PROVENANCE: FORMAT-DERIVED: the built bundle is the entry an install names (process.argv[1]); globalSetup builds it.
const BUNDLE = fileURLToPath(new URL('../dist/token-goat.mjs', import.meta.url))

// eslint-disable-next-line no-control-regex
const RAW_CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f]/

let TMP = ''
let origCwd = ''
let argv1Before = ''

beforeEach(() => {
  TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-display-safe-'))
  origCwd = process.cwd()
  argv1Before = process.argv[1] ?? ''
  clearModuleCaches()
})

afterEach(() => {
  setHookSelftestRunnerForTesting(undefined)
  vi.restoreAllMocks()
  process.argv[1] = argv1Before
  process.chdir(origCwd)
  fs.rmSync(TMP, { recursive: true, force: true })
})

describe('installHooks lines name the settings path display-safe', () => {
  function useHome(settings: unknown): string {
    const home = path.join(TMP, `home${DEL}`)
    ;(os.homedir as unknown as ReturnType<typeof vi.fn>).mockReturnValue(home)
    const file = path.join(home, '.claude', 'settings.json')
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, JSON.stringify(settings))
    process.argv[1] = BUNDLE
    return file
  }

  it('escapes the path in the refusal after repeated concurrent saves', () => {
    const file = useHome({ theme: 'dark' })
    setHookSelftestRunnerForTesting(() => {
      const doc = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>
      doc[`saved${String(Math.random())}`] = true
      fs.writeFileSync(file, JSON.stringify(doc))
      return { status: 0, stdout: '{}', stderr: '' }
    })
    let message = ''
    try {
      installHooks('user', { dev: true })
    } catch (e) {
      message = e instanceof Error ? e.message : String(e)
    }
    expect(message).toContain('saved by another program')
    expect(message).not.toMatch(RAW_CONTROL)
    expect(message).toContain('\\x7f')
  })

  it('escapes the path in the note about a hooks value that is not a list', () => {
    useHome({ hooks: { PreToolUse: 'not a list' } })
    setHookSelftestRunnerForTesting(() => ({ status: 0, stdout: '{}', stderr: '' }))
    const written: string[] = []
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array) => {
      written.push(String(chunk))
      return true
    })
    installHooks('user', { dev: true })
    const note = written.find((l) => l.includes('not a list of hook groups'))
    expect(note).toBeDefined()
    expect(note).not.toMatch(RAW_CONTROL)
    expect(note).toContain('\\x7f')
  })
})

describe('assertHookEntryAllowed', () => {
  it('escapes a control byte in the entry path it refuses', () => {
    const pkg = path.join(TMP, `pkg${DEL}`)
    fs.mkdirSync(path.join(pkg, '.git'), { recursive: true })
    fs.mkdirSync(path.join(pkg, 'dist'), { recursive: true })
    fs.writeFileSync(path.join(pkg, 'package.json'), '{}')
    const entry = path.join(pkg, 'dist', 'token-goat.mjs')
    fs.writeFileSync(entry, '')
    let message = ''
    try {
      assertHookEntryAllowed(entry, { dev: false, globalEntry: () => null })
    } catch (e) {
      message = e instanceof Error ? e.message : String(e)
    }
    expect(message).toContain('refusing to register')
    expect(message).not.toMatch(RAW_CONTROL)
  })
})

describe('formatInstallIndexResult', () => {
  it('escapes the root and the error text', () => {
    const lines = [
      formatInstallIndexResult({ status: 'queued', root: `/p${ESC}x`, files: 2 }),
      formatInstallIndexResult({ status: 'failed', error: `boom${ESC}[2J` }),
      formatInstallIndexResult({ status: 'skipped', reason: 'not-git', root: `/p${ESC}y` }),
    ]
    for (const line of lines) {
      expect(line).not.toBeNull()
      expect(line).not.toMatch(RAW_CONTROL)
      expect(line).toContain('\\x1b')
    }
  })
})

describe('createLazyModuleLoader', () => {
  it('escapes a control byte in the load failure it prints', async () => {
    const written: string[] = []
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array) => {
      written.push(String(chunk))
      return true
    })
    const load = createLazyModuleLoader(() => Promise.reject(new Error(`cannot find ${ESC}[31mmodule`)), 'sharp')
    expect(await load()).toBeNull()
    const text = written.join('')
    expect(text).toContain('sharp')
    expect(text.replace(/\n$/, '')).not.toMatch(RAW_CONTROL)
    expect(text).toContain('\\x1b')
  })
})

describe('lockfileDiffSummary', () => {
  it('escapes a control byte in a package name and a version', () => {
    // PROVENANCE: FORMAT-DERIVED: hunk shape follows _PACKAGE_RE in src/lockfiles.ts (a node_modules key line, then -/+ version lines).
    const hunk = [
      '@@ -1,4 +1,4 @@',
      ` "node_modules/evil${ESC}pkg": {`,
      '-      "version": "1.0.0",',
      `+      "version": "2.0.0${ESC}",`,
    ].join('\n') + '\n'
    const out = lockfileDiffSummary('b/package-lock.json', ['diff --git a/package-lock.json b/package-lock.json\n', hunk])
    expect(out).not.toBeNull()
    const text = out!.lines.join('\n')
    expect(text).toContain('evil')
    expect(text.replace(/\n/g, ' ')).not.toMatch(RAW_CONTROL)
  })
})

describe('image_slice errors', () => {
  it('escape the path in sliceImage and diffImages refusals', async () => {
    const odd = path.join(TMP, `a${DEL}b.txt`)
    fs.writeFileSync(odd, 'x')
    const other = path.join(TMP, `c${DEL}d.txt`)
    fs.writeFileSync(other, 'x')
    for (const run of [() => sliceImage(odd), () => diffImages(odd, other)]) {
      let message = ''
      try {
        await run()
      } catch (e) {
        message = e instanceof Error ? e.message : String(e)
      }
      expect(message).toContain('Not an image file')
      expect(message).not.toMatch(RAW_CONTROL)
    }
  })
})

describe('McpServer', () => {
  class Wire implements McpTransport {
    sent: JsonRpcMessage[] = []
    onmessage?: ((message: JsonRpcMessage) => void) | undefined
    start(): Promise<void> {
      return Promise.resolve()
    }
    send(message: JsonRpcMessage): Promise<void> {
      this.sent.push(message)
      return Promise.resolve()
    }
    close(): Promise<void> {
      return Promise.resolve()
    }
  }

  async function call(server: McpServer, wire: Wire, name: string): Promise<string> {
    await server.connect(wire)
    wire.onmessage?.({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: {} } } as JsonRpcMessage)
    await vi.waitFor(() => expect(wire.sent.length).toBeGreaterThan(0))
    return JSON.stringify(wire.sent[0])
  }

  it('escapes an unknown tool name in the not-found result', async () => {
    const server = new McpServer({ name: 't', version: '0' })
    const wire = new Wire()
    const out = await call(server, wire, `evil${ESC}tool`)
    expect(out).toContain('not found')
    expect(out).not.toContain('\\u001b')
    expect(out).toContain('\\\\x1b')
  })

  it('escapes the failure text a tool throws', async () => {
    const server = new McpServer({ name: 't', version: '0' })
    server.registerTool('boom', { description: 'd' }, () => {
      throw new Error(`broke ${ESC}[2Jhere`)
    })
    const wire = new Wire()
    const out = await call(server, wire, 'boom')
    expect(out).toContain('broke')
    expect(out).not.toContain('\\u001b')
    expect(out).toContain('\\\\x1b')
  })
})
