/** The opencode and openclaw relay block spawns process.execPath with the baked entry. In an opencode build that path is opencode itself, a compiled program that cannot run the entry, so the block skips that start unless the base name is Node or Bun. Provenance: HAND-DERIVED, the base names are chosen here; the host fact (opencode is a compiled Bun program whose execPath is itself) is from the task brief, not a capture. */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

import { afterEach, describe, expect, it } from 'vitest'

import { BRIDGE_RELAY_JS, bridgeRelayJs } from '../../src/bridges/relay_block.js'

const SPAWN_SLOT = '__tgExecSkipSpawn'
const slot = globalThis as Record<string, unknown>
const realExecPath = process.execPath
const tempDirs: string[] = []

afterEach(() => {
  Object.defineProperty(process, 'execPath', { value: realExecPath, configurable: true, writable: true })
  delete slot[SPAWN_SLOT]
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

type Call = { command: string; shell: unknown }

/** Loads the relay block as a module with a recording spawnSync that always fails, so every route is tried. */
async function runRelay(source: string, execPath: string): Promise<Call[]> {
  const dir = mkdtempSync(join(tmpdir(), 'tg-relay-exec-skip-'))
  tempDirs.push(dir)
  const entry = join(dir, 'entry.cjs')
  writeFileSync(entry, '', 'utf8')
  writeFileSync(join(dir, 'token-goat-entry.json'), JSON.stringify({ entryPath: entry }), 'utf8')
  const calls: Call[] = []
  slot[SPAWN_SLOT] = (command: string, args: unknown, options?: Record<string, unknown>) => {
    const opts = (Array.isArray(args) ? options : (args as Record<string, unknown>)) ?? {}
    calls.push({ command, shell: opts['shell'] })
    return { status: 1, stdout: '' }
  }
  const header = `import fs from "node:fs"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
const spawnSync = (...a) => globalThis.${SPAWN_SLOT}(...a)
`
  const file = join(dir, 'relay_block.mjs')
  writeFileSync(file, `${header}${source}\nexport { callHook }\n`, 'utf8')
  const mod = (await import(pathToFileURL(file).href)) as { callHook: (e: string, p: unknown) => Promise<unknown> }
  Object.defineProperty(process, 'execPath', { value: execPath, configurable: true, writable: true })
  await mod.callHook('pre_tool_use', { session_id: 's' })
  return calls
}

const SOURCES = [
  { name: 'opencode relay', source: bridgeRelayJs('opencode') },
  { name: 'openclaw relay', source: BRIDGE_RELAY_JS },
]

describe.each(SOURCES)('$name: the entry start needs a Node or Bun execPath', ({ source }) => {
  it.each([
    '/opt/opencode/opencode',
    'C:/Program Files/opencode/opencode.exe',
    '/usr/local/bin/nodejs-wrapper',
    '/tmp/node-compat/opencode',
    '/usr/bin/bunx',
    '',
  ])('%s goes straight to the PATH route', async (execPath) => {
    const calls = await runRelay(source, execPath)
    expect(calls.map((c) => c.command), 'only the PATH spawn').toEqual(['token-goat hook pre_tool_use'])
    expect(calls[0]?.shell, 'the PATH spawn uses a shell').toBe(true)
  })

  it.each([
    '/usr/bin/node',
    '/usr/local/bin/bun',
    'C:/Program Files/nodejs/node.exe',
    'C:/Users/u/.bun/bin/BUN.EXE',
    'D:/tools/Node.exe',
  ])('%s keeps the entry start first', async (execPath) => {
    const calls = await runRelay(source, execPath)
    expect(calls.map((c) => c.command), 'entry start then PATH spawn').toEqual([execPath, 'token-goat hook pre_tool_use'])
  })
})
