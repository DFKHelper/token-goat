/** A Node without the built-in SQLite module gets one line and exit 1 from a command, and the host's safe answer and exit 0 from every hook route. Provenance: CAPTURE of the built bundle run with `--no-experimental-sqlite`, which makes `require('node:sqlite')` fail with ERR_UNKNOWN_BUILTIN_MODULE the way a Node older than the one in package.json engines does (Node CLI docs, "--no-experimental-sqlite" of v22.5 to v26); the shims' events and argv follow tests/bridges/shims.test.ts. */
import { spawnSync, type SpawnSyncReturns } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { CLAUDECODE_HOOK_SCRIPT } from '../src/bridges/claudecode.js'
import { CODEX_HOOK_SCRIPT } from '../src/bridges/codex.js'
import { COPILOT_CLI_HOOK_SCRIPT } from '../src/bridges/copilot_cli.js'
import { BUNDLE, tgIsolatedEnv } from './helpers/bundle.js'
import { removeTree } from './helpers/remove_tree.js'

const NO_SQLITE = '--no-experimental-sqlite'
const REQUIRED = (JSON.parse(fs.readFileSync(path.join(path.dirname(BUNDLE), '..', 'package.json'), 'utf8')) as { engines: { node: string } }).engines.node

let base: string
let env: NodeJS.ProcessEnv

beforeAll(() => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-nosqlite-'))
  fs.mkdirSync(path.join(base, 'project'), { recursive: true })
  env = tgIsolatedEnv(base, { TOKEN_GOAT_HOME: path.join(base, 'tg-home'), TOKEN_GOAT_EMBEDDINGS_ENABLED: '0', APPDATA: base })
})
afterAll(() => {
  removeTree(base)
})

function bundle(args: string[], input = ''): SpawnSyncReturns<string> {
  return spawnSync(process.execPath, [NO_SQLITE, BUNDLE, ...args], { cwd: path.join(base, 'project'), env, input, encoding: 'utf8', timeout: 60000 })
}

function shim(script: string, event: string): SpawnSyncReturns<string> {
  const file = path.join(base, `shim-${event}.cjs`)
  fs.writeFileSync(file, script, 'utf8')
  return spawnSync(process.execPath, [file, event, BUNDLE], {
    cwd: path.join(base, 'project'),
    env: { ...env, NODE_OPTIONS: [process.env['NODE_OPTIONS'], NO_SQLITE].filter((v) => v !== undefined && v !== '').join(' ') },
    input: '{}',
    encoding: 'utf8',
    timeout: 60000,
  })
}

describe('a Node without node:sqlite', () => {
  it('a command prints one line naming the running and the required version and exits 1', () => {
    const res = bundle(['stats'])
    expect(res.status).toBe(1)
    const lines = res.stderr.split(/\r?\n/).filter((l) => l.trim() !== '')
    expect(lines).toHaveLength(1)
    expect(lines[0]).toContain(process.version)
    expect(lines[0]).toContain(REQUIRED)
    expect(res.stderr).not.toMatch(/\n\s+at /)
    expect(res.stderr).not.toContain('ERR_UNKNOWN_BUILTIN_MODULE')
  })

  it('the one-shot hook entry answers {} and exits 0', () => {
    const res = bundle(['hook', 'pre_tool_use'], '{}')
    expect(res.status).toBe(0)
    expect(res.stdout.trim()).toBe('{}')
  })

  it('the hook server exits with one line and no stack when it cannot start', () => {
    const res = bundle(['hook-server', 'run', '--slot', '0'])
    expect(res.status).not.toBeNull()
    expect(res.stderr).not.toMatch(/\n\s+at /)
    expect(res.stderr).toContain(REQUIRED)
  })

  it.each([
    ['Claude Code', CLAUDECODE_HOOK_SCRIPT],
    ['Codex', CODEX_HOOK_SCRIPT],
    ['Copilot CLI', COPILOT_CLI_HOOK_SCRIPT],
  ])('the %s hook shim answers {} and exits 0', (_host, script) => {
    const res = shim(script, 'pre_tool_use')
    expect(res.status).toBe(0)
    expect(res.stdout.trim()).toBe('{}')
  })
})
