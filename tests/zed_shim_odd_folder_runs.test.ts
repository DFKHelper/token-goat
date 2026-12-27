import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { spawnSync } from 'node:child_process'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type * as McpServersJson from '../src/bridges/mcp_servers_json.js'
import { installZed, zedShimPath } from '../src/bridges/zed_install.js'

const state = vi.hoisted(() => ({ cli: '' }))

vi.mock('../src/bridges/mcp_servers_json.js', async (importOriginal) => {
  const actual = await importOriginal<typeof McpServersJson>()
  return { ...actual, bundledCliPath: () => state.cli }
})

const ENV_KEYS = ['HOME', 'USERPROFILE', 'APPDATA', 'XDG_CONFIG_HOME', 'TGSHIMVAR'] as const
const saved: Record<string, string | undefined> = {}
let base: string

// HAND-DERIVED: on Windows a `%NAME%` pair in a batch file expands even inside quotes; under sh, `$NAME` and a backtick pair expand inside double quotes. The variable is set so an expansion changes the path the shim runs.
const ODD_FOLDER = process.platform === 'win32' ? 'tg-shim-%TGSHIMVAR%-x' : 'tg-shim-$TGSHIMVAR-`echo gone`-x'

beforeEach(() => {
  base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-zed-shim-')))
  for (const key of ENV_KEYS) saved[key] = process.env[key]
  process.env['HOME'] = base
  process.env['USERPROFILE'] = base
  process.env['APPDATA'] = base
  process.env['XDG_CONFIG_HOME'] = base
  process.env['TGSHIMVAR'] = 'boom'
  const dir = path.join(base, ODD_FOLDER)
  fs.mkdirSync(dir)
  state.cli = path.join(dir, 'stub.js')
  fs.writeFileSync(state.cli, "process.stdout.write('STUB-RAN ' + process.argv.slice(2).join(' '))\n")
})

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (saved[key] === undefined) delete process.env[key]
    else process.env[key] = saved[key]
  }
  fs.rmSync(base, { recursive: true, force: true })
})

describe('Zed shim in a folder whose name holds shell syntax', () => {
  it('runs the bundle in that folder', () => {
    installZed()
    const shim = zedShimPath()
    const run = process.platform === 'win32' ? spawnSync('cmd.exe', ['/d', '/c', shim], { encoding: 'utf8', timeout: 60_000 }) : spawnSync('/bin/sh', [shim], { encoding: 'utf8', timeout: 60_000 })
    expect(run.stdout).toBe('STUB-RAN mcp-serve')
  })
})
