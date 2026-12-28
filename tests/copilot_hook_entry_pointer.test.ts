import * as fs from 'node:fs'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'

import type * as NodeOs from 'node:os'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// vi.mock is hoisted: points `~` at a temp dir so no test touches the real ~/.copilot.
vi.mock('node:os', async (importOriginal) => {
  const original = await importOriginal<typeof NodeOs>()
  return {
    ...original,
    homedir: vi.fn((...args: Parameters<typeof original.homedir>) => original.homedir(...args)),
  }
})

import * as os from 'node:os'

import { copilotCliScriptPath, copilotCliUserHooksDir, installCopilotCli, installCopilotHooksFile, releaseCopilotHooksFile, uninstallCopilotCli } from '../src/bridges/copilot_cli_install.js'
import { withInstallScope } from '../src/bridges/project_scope_guard.js'
import { hookPointerPath, removeLegacyShimPointer, writeHookPointer } from '../src/hook_pointer.js'
import { setHookSelftestRunnerForTesting } from '../src/hook_selftest.js'
import { runNodeAsync } from './helpers/copilot_shim_run.js'

const BUNDLE = fileURLToPath(new URL('../dist/token-goat.mjs', import.meta.url))
// The shim's own pointer copy (HOOK_SHIM_POINTER_FILE in src/hook_pointer.ts): not loaded as config.
const SHIM_POINTER_NAME = 'hook-entry.pointer'
// The name token-goat 2.9.36 and earlier wrote into the Copilot hooks folder.
const LEGACY_NAME = 'hook-entry.json'
// FORMAT-DERIVED: the keys writeHookPointer (src/hook_pointer.ts) serialized at 2.9.36, which Copilot rejected.
const STALE_POINTER = { schema: 1, version: '2.9.36', bundleDir: '/old/bundle', entry: '/old/bundle/token-goat.mjs', node: null, shim: null, shims: {}, nativeBin: '/old/bundle/tg-hook', writtenAt: '2026-11-01T00:00:00.000Z' }
// HAND-DERIVED: a version-1 hook config with no pointer keys, not written by token-goat.
const FOREIGN_HOOK_FILE = { version: 1, hooks: {} }
// HAND-DERIVED: text under the legacy name that is not JSON at all.
const NOT_JSON = 'not a hook config\n'

let TMP: string
let origCwd: string
let origCopilotHome: string | undefined

beforeEach(() => {
  TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-copilot-pointer-'))
  const homedirMock = os.homedir as unknown as ReturnType<typeof vi.fn>
  homedirMock.mockReturnValue(path.join(TMP, 'home'))
  origCopilotHome = process.env['COPILOT_HOME']
  delete process.env['COPILOT_HOME']
  origCwd = process.cwd()
  fs.mkdirSync(path.join(TMP, 'project'), { recursive: true })
  process.chdir(path.join(TMP, 'project'))
  setHookSelftestRunnerForTesting(() => ({ status: 0, stdout: '{}', stderr: '' }))
})

afterEach(() => {
  setHookSelftestRunnerForTesting(undefined)
  process.chdir(origCwd)
  if (origCopilotHome === undefined) delete process.env['COPILOT_HOME']
  else process.env['COPILOT_HOME'] = origCopilotHome
  fs.rmSync(TMP, { recursive: true, force: true })
})

/** Writes the pointer for the built bundle the way the native sync does after an install. */
function writePointer(entry: string): boolean {
  const bin = path.join(TMP, 'bin', 'tg-hook')
  fs.mkdirSync(path.dirname(bin), { recursive: true })
  fs.writeFileSync(bin, '')
  return writeHookPointer(entry, bin, path.join(TMP, 'data'))
}

/** Env without PATH: the shim's fallback would run a bare token-goat, so only the pointer can reach the bundle. */
function pointerOnlyEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (key.toUpperCase() !== 'PATH') env[key] = value
  }
  env['PATH'] = path.join(TMP, 'no-bin')
  return env
}

/** Every *.json in the Copilot hooks folder but token-goat.json: Copilot CLI reads each as hook config. */
function jsonFilesOtherThanConfig(): string[] {
  return fs.readdirSync(copilotCliUserHooksDir()).filter((name) => name.endsWith('.json') && name !== 'token-goat.json')
}

describe('Copilot CLI hooks folder holds no hook config but token-goat.json', () => {
  it('after an install and a pointer write, no other *.json sits in the folder', () => {
    installCopilotCli()
    expect(writePointer(BUNDLE)).toBe(true)
    expect(jsonFilesOtherThanConfig()).toEqual([])
  })

  it('a rolled-back install leaves no home pointer that names the removed shim', () => {
    // HAND-DERIVED: the self-test refuses the commands, so verifiedInstall rolls the shim back.
    const argv1 = process.argv[1]
    const nativeHooks = process.env['TOKEN_GOAT_NATIVE_HOOKS']
    const pointer = hookPointerPath()
    fs.rmSync(pointer, { force: true })
    process.argv[1] = BUNDLE
    process.env['TOKEN_GOAT_NATIVE_HOOKS'] = '1'
    setHookSelftestRunnerForTesting(() => ({ status: 3, stdout: '', stderr: 'boom' }))
    try {
      expect(() => installCopilotCli()).toThrow()
    } finally {
      process.argv[1] = argv1
      if (nativeHooks === undefined) delete process.env['TOKEN_GOAT_NATIVE_HOOKS']
      else process.env['TOKEN_GOAT_NATIVE_HOOKS'] = nativeHooks
    }
    // The pointer written before the shim existed names no shim; a refresh after the shim names it, and rollback removes it.
    const text = fs.existsSync(pointer) ? fs.readFileSync(pointer, 'utf8') : ''
    expect(text).not.toContain(path.basename(copilotCliScriptPath()))
  })

  // FORMAT-DERIVED: a fresh install runs with the bundle as its entry (process.argv[1]), the way `token-goat install --copilot` does.
  it('a fresh install with no earlier pointer leaves a pointer copy in the hooks folder that names the bundle', () => {
    // isolate-home sets TOKEN_GOAT_NATIVE_HOOKS=0, which writes no pointer at all; this run needs the native client on.
    const argv1 = process.argv[1]
    const nativeHooks = process.env['TOKEN_GOAT_NATIVE_HOOKS']
    process.argv[1] = BUNDLE
    process.env['TOKEN_GOAT_NATIVE_HOOKS'] = '1'
    try {
      installCopilotCli()
    } finally {
      process.argv[1] = argv1
      if (nativeHooks === undefined) delete process.env['TOKEN_GOAT_NATIVE_HOOKS']
      else process.env['TOKEN_GOAT_NATIVE_HOOKS'] = nativeHooks
    }
    const copy = path.join(copilotCliUserHooksDir(), SHIM_POINTER_NAME)
    expect(fs.existsSync(copy)).toBe(true)
    expect(JSON.parse(fs.readFileSync(copy, 'utf8')).entry).toBe(path.resolve(BUNDLE))
  })

  it('reinstall removes a stale pointer-shaped hook-entry.json', () => {
    installCopilotCli()
    const file = path.join(copilotCliUserHooksDir(), LEGACY_NAME)
    fs.writeFileSync(file, JSON.stringify(STALE_POINTER))
    installCopilotCli()
    expect(fs.existsSync(file)).toBe(false)
  })

  it('reinstall keeps a hook-entry.json of another shape', () => {
    installCopilotCli()
    const file = path.join(copilotCliUserHooksDir(), LEGACY_NAME)
    fs.writeFileSync(file, JSON.stringify(FOREIGN_HOOK_FILE))
    installCopilotCli()
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual(FOREIGN_HOOK_FILE)
  })

  it('reinstall keeps a hook-entry.json that is not JSON', () => {
    installCopilotCli()
    const file = path.join(copilotCliUserHooksDir(), LEGACY_NAME)
    fs.writeFileSync(file, NOT_JSON)
    installCopilotCli()
    expect(fs.readFileSync(file, 'utf8')).toBe(NOT_JSON)
  })

  it('the Copilot shim reads its pointer copy and runs the entry that pointer names', async () => {
    installCopilotCli()
    const hit = path.join(TMP, 'entry-ran')
    const entry = path.join(TMP, 'fake-bundle', 'token-goat.mjs')
    fs.mkdirSync(path.dirname(entry), { recursive: true })
    fs.writeFileSync(entry, `import * as fs from 'node:fs'\nfs.writeFileSync(${JSON.stringify(hit)}, 'x')\nprocess.stdout.write('{}')\n`)
    expect(writePointer(entry)).toBe(true)
    expect(fs.existsSync(path.join(copilotCliUserHooksDir(), SHIM_POINTER_NAME))).toBe(true)
    const res = await runNodeAsync({ args: [copilotCliScriptPath(), 'preToolUse'], cwd: TMP, stdin: JSON.stringify({ sessionId: 's-copilot-pointer', cwd: TMP, toolName: 'view', toolArgs: { path: '/f.txt' } }) })
    expect(res.status, res.stderr).toBe(0)
    expect(res.stderr).toBe('')
    expect(fs.existsSync(hit), `the pointer's entry never ran; stdout ${res.stdout}`).toBe(true)
    expect(() => JSON.parse(res.stdout.trim())).not.toThrow()
  })

  it('the Copilot shim runs the built bundle through its pointer copy', async () => {
    installCopilotCli()
    expect(writePointer(BUNDLE)).toBe(true)
    // No baked entry argument and no PATH: the pointer must be the route, not the shim's PATH fallback.
    const cwd = path.join(TMP, 'project')
    const file = path.join(cwd, 'large.bin')
    fs.writeFileSync(file, 'x'.repeat(60 * 1024))
    const past = new Date(Date.now() - 60 * 60 * 1000)
    fs.utimesSync(file, past, past)
    const stdin = JSON.stringify({ sessionId: 's-copilot-pointer-bundle', cwd, toolName: 'view', toolArgs: { path: file } })
    // protect_recent_reads (default 4) exempts a one-file session's re-read; pin it to 0 for the deny.
    const env = { ...pointerOnlyEnv(), TOKEN_GOAT_PROTECT_RECENT_READS: '0' }
    const first = await runNodeAsync({ args: [copilotCliScriptPath(), 'preToolUse'], cwd, stdin, env })
    expect(first.status, first.stderr).toBe(0)
    // A refusal rests on a read the host confirmed with its post event. FORMAT-DERIVED: Copilot CLI's post event carries toolResult {resultType, textResultForLlm}, as src/bridges/copilot_cli.ts reads it; a post with no text delivered nothing, so it books nothing (35406e593).
    const postStdin = JSON.stringify({ sessionId: 's-copilot-pointer-bundle', cwd, toolName: 'view', toolArgs: { path: file }, toolResult: { resultType: 'success', textResultForLlm: fs.readFileSync(file, 'utf8') } })
    const delivered = await runNodeAsync({ args: [copilotCliScriptPath(), 'postToolUse'], cwd, stdin: postStdin, env })
    expect(delivered.status, delivered.stderr).toBe(0)
    // The first read is recorded; the second answer is the bundle's deny, never fail-open's {}.
    const res = await runNodeAsync({ args: [copilotCliScriptPath(), 'preToolUse'], cwd, stdin, env })
    expect(res.status, res.stderr).toBe(0)
    expect(res.stderr).toBe('')
    const answer = JSON.parse(res.stdout.trim()) as { permissionDecision?: string; permissionDecisionReason?: string }
    expect(answer.permissionDecision, `second read answered: ${res.stdout}`).toBe('deny')
    expect(answer.permissionDecisionReason ?? '', `second read answered: ${res.stdout}`).toContain('was already served in this session')
  })

  it('removeLegacyShimPointer keeps the data-dir pointer when the dir is that dir by another name', () => {
    const home = path.join(TMP, 'data')
    fs.mkdirSync(home, { recursive: true })
    const link = path.join(TMP, 'hooks-link')
    fs.symlinkSync(home, link, 'junction')
    const spellings = [home + path.sep, link]
    if (process.platform === 'win32') spellings.push(home.toUpperCase())
    for (const dir of spellings) {
      fs.writeFileSync(path.join(home, LEGACY_NAME), JSON.stringify(STALE_POINTER))
      const removed = removeLegacyShimPointer(dir, home)
      expect(fs.existsSync(path.join(home, LEGACY_NAME)), dir).toBe(true)
      expect(removed, dir).toBe(false)
    }
  })

  it('removeLegacyShimPointer removes a pointer-shaped hook-entry.json outside the data dir', () => {
    const home = path.join(TMP, 'data')
    fs.mkdirSync(home, { recursive: true })
    const dir = path.join(TMP, 'elsewhere')
    fs.mkdirSync(dir, { recursive: true })
    const file = path.join(dir, LEGACY_NAME)
    fs.writeFileSync(file, JSON.stringify(STALE_POINTER))
    expect(removeLegacyShimPointer(dir, home)).toBe(true)
    expect(fs.existsSync(file)).toBe(false)
  })

  it('removeLegacyShimPointer keeps a foreign hook-entry.json outside the data dir', () => {
    const home = path.join(TMP, 'data')
    fs.mkdirSync(home, { recursive: true })
    const dir = path.join(TMP, 'elsewhere')
    fs.mkdirSync(dir, { recursive: true })
    const file = path.join(dir, LEGACY_NAME)
    fs.writeFileSync(file, JSON.stringify(FOREIGN_HOOK_FILE))
    expect(removeLegacyShimPointer(dir, home)).toBe(false)
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual(FOREIGN_HOOK_FILE)
  })

  it('removeLegacyShimPointer keeps a pointer outside a declared project scope', () => {
    const home = path.join(TMP, 'data')
    fs.mkdirSync(home, { recursive: true })
    const dir = path.join(TMP, 'elsewhere')
    fs.mkdirSync(dir, { recursive: true })
    const file = path.join(dir, LEGACY_NAME)
    fs.writeFileSync(file, JSON.stringify(STALE_POINTER))
    const removed = withInstallScope(path.join(TMP, 'project'), () => removeLegacyShimPointer(dir, home))
    expect(removed).toBe(false)
    expect(fs.existsSync(file)).toBe(true)
  })

  it('releasing one owner while another remains removes a stale pointer and keeps a foreign file', () => {
    const pointerDir = copilotCliUserHooksDir()
    installCopilotHooksFile(pointerDir, 'copilot')
    installCopilotHooksFile(pointerDir, 'vscode')
    fs.writeFileSync(path.join(pointerDir, LEGACY_NAME), JSON.stringify(STALE_POINTER))
    const foreignDir = path.join(TMP, 'other-hooks')
    installCopilotHooksFile(foreignDir, 'copilot')
    installCopilotHooksFile(foreignDir, 'vscode')
    fs.writeFileSync(path.join(foreignDir, LEGACY_NAME), JSON.stringify(FOREIGN_HOOK_FILE))
    releaseCopilotHooksFile(pointerDir, 'copilot')
    releaseCopilotHooksFile(foreignDir, 'copilot')
    expect(fs.existsSync(path.join(pointerDir, LEGACY_NAME))).toBe(false)
    expect(JSON.parse(fs.readFileSync(path.join(foreignDir, LEGACY_NAME), 'utf8'))).toEqual(FOREIGN_HOOK_FILE)
  })

  it('uninstall removes the pointer copy and a stale pointer-shaped hook-entry.json', () => {
    installCopilotCli()
    expect(writePointer(BUNDLE)).toBe(true)
    const dir = copilotCliUserHooksDir()
    fs.writeFileSync(path.join(dir, LEGACY_NAME), JSON.stringify(STALE_POINTER))
    uninstallCopilotCli()
    expect(fs.existsSync(path.join(dir, SHIM_POINTER_NAME))).toBe(false)
    expect(fs.existsSync(path.join(dir, LEGACY_NAME))).toBe(false)
  })
})
