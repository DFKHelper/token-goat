/** The opencode plugin sends the folder a shell call runs in: the call's own workdir when it names an absolute one, else the project directory. Fixture provenance: FORMAT-DERIVED from opencode's bash tool, whose parameters hold a `workdir` that the command runs in (opencode tool/bash.ts); the temp directories are synthetic. */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

import { transformSync } from 'esbuild'
import { afterEach, describe, expect, it } from 'vitest'

import { OPENCODE_PLUGIN_SCRIPT } from '../../src/bridges/opencode.js'
import { expandShortPath } from '../../src/paths.js'

type Handler = (input: unknown, output: unknown) => Promise<void>
type Plugin = (ctx: { directory: string }) => Promise<Record<string, Handler>>

const SPAWN_SLOT = '__tgOpencodeSpawnWorkdir'
const slot = globalThis as Record<string, unknown>
const tempDirs: string[] = []
afterEach(() => {
  delete slot[SPAWN_SLOT]
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

/** Loads the plugin, records every payload the baked entry is handed, and returns the plugin with its project directory. */
async function loadPlugin(sent: Record<string, unknown>[]): Promise<{ plugin: Plugin; dir: string }> {
  const dir = expandShortPath(mkdtempSync(join(tmpdir(), 'tg-opencode-workdir-')).replace(/\\/g, '/'))
  tempDirs.push(dir)
  const entry = join(dir, 'entry.cjs')
  writeFileSync(entry, '', 'utf8')
  writeFileSync(join(dir, 'token-goat-entry.json'), JSON.stringify({ entryPath: entry }), 'utf8')
  slot[SPAWN_SLOT] = (command: string, _args: unknown, options?: { input?: unknown }) => {
    if (command !== process.execPath) return { status: 1, stdout: '' }
    if (typeof options?.input === 'string') sent.push(JSON.parse(options.input) as Record<string, unknown>)
    return { status: 0, stdout: '' }
  }
  const { code } = transformSync(OPENCODE_PLUGIN_SCRIPT, { loader: 'js', format: 'esm' })
  const importLine = /import \{ spawnSync \} from "node:child_process";?/
  const patched = code.replace(importLine, `const spawnSync = (...a) => globalThis.${SPAWN_SLOT}(...a);`)
  expect(patched, 'the spawnSync import was replaced').not.toBe(code)
  const file = join(dir, 'plugin.mjs')
  writeFileSync(file, patched, 'utf8')
  const mod = (await import(pathToFileURL(file).href)) as { TokenGoatPlugin: Plugin }
  return { plugin: mod.TokenGoatPlugin, dir }
}

async function cwdSentFor(tool: string, args: Record<string, unknown>, phase: 'tool.execute.before' | 'tool.execute.after'): Promise<{ cwd: unknown; dir: string }> {
  const sent: Record<string, unknown>[] = []
  const { plugin, dir } = await loadPlugin(sent)
  const hooks = await plugin({ directory: dir })
  if (phase === 'tool.execute.before') await hooks[phase]!({ tool, sessionID: 's' }, { args })
  else await hooks[phase]!({ tool, sessionID: 's', args }, { output: 'out', metadata: { exit: 0 } })
  const payload = sent.find((p) => p['tool_name'] === 'Bash' || p['tool_name'] === 'Read')
  expect(payload, 'the hook was called').toBeDefined()
  return { cwd: payload?.['cwd'], dir }
}

describe('the opencode plugin sends the folder a shell call runs in', () => {
  const workdir = process.platform === 'win32' ? 'C:/proj/sub' : '/proj/sub'

  it.each(['tool.execute.before', 'tool.execute.after'] as const)('%s names the call workdir', async (phase) => {
    const { cwd } = await cwdSentFor('bash', { command: 'cat x.ts', workdir }, phase)
    expect(cwd).toBe(workdir)
  })

  it('names the project directory when the call has no workdir', async () => {
    const { cwd, dir } = await cwdSentFor('bash', { command: 'cat x.ts' }, 'tool.execute.before')
    expect(cwd).toBe(dir)
  })

  it('names the project directory when the workdir is empty or relative', async () => {
    for (const bad of ['', 'sub', 7]) {
      const { cwd, dir } = await cwdSentFor('bash', { command: 'cat x.ts', workdir: bad }, 'tool.execute.before')
      expect(cwd, JSON.stringify(bad)).toBe(dir)
    }
  })

  it('a read keeps the project directory even when its args carry a workdir', async () => {
    const { cwd, dir } = await cwdSentFor('read', { filePath: join(tmpdir(), 'a.txt'), workdir }, 'tool.execute.before')
    expect(cwd).toBe(dir)
  })
})
