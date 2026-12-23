import * as fs from 'node:fs'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'

import type * as NodeOs from 'node:os'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import ts from 'typescript'

// vi.mock is hoisted: points `~` at a temp dir so no test touches the real home, ~/.codex, ~/.grok or ~/.kimi.
vi.mock('node:os', async (importOriginal) => {
  const original = await importOriginal<typeof NodeOs>()
  return {
    ...original,
    homedir: vi.fn((...args: Parameters<typeof original.homedir>) => original.homedir(...args)),
  }
})

import * as os from 'node:os'

import { installCodex, codexHookScriptPath, uninstallCodex } from '../src/bridges/codex_install.js'
import { installGrok, grokHookScriptPath, uninstallGrok } from '../src/bridges/grok_install.js'
import { installKimi, kimiHookScriptPath, uninstallKimi } from '../src/bridges/kimi_install.js'
import { copilotCliScriptPath, installCopilotCli, uninstallCopilotCli } from '../src/bridges/copilot_cli_install.js'
import { recordHookConfig } from '../src/bridges/created_configs.js'
import { claudeHookScriptPath, installHooks, uninstallHooks } from '../src/install.js'
import { HOOK_SHIM_POINTER_FILE, hookPointerPath } from '../src/hook_pointer.js'
import { setHookSelftestRunnerForTesting } from '../src/hook_selftest.js'
import { clearModuleCaches } from '../src/reset.js'

// PROVENANCE: FORMAT-DERIVED: the built bundle is the entry an install run from `token-goat install` names (process.argv[1]); globalSetup builds it.
const BUNDLE = fileURLToPath(new URL('../dist/token-goat.mjs', import.meta.url))
const SRC_DIR = fileURLToPath(new URL('../src', import.meta.url))

let TMP = ''
let origCwd = ''
let origCodexHome: string | undefined
let argv1Before = ''
let nativeHooksBefore: string | undefined

beforeEach(() => {
  TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-first-install-pointer-'))
  const homedirMock = os.homedir as unknown as ReturnType<typeof vi.fn>
  homedirMock.mockReturnValue(path.join(TMP, 'home'))
  origCodexHome = process.env['CODEX_HOME']
  delete process.env['CODEX_HOME']
  origCwd = process.cwd()
  fs.mkdirSync(path.join(TMP, 'project'), { recursive: true })
  process.chdir(path.join(TMP, 'project'))
  argv1Before = process.argv[1] ?? ''
  nativeHooksBefore = process.env['TOKEN_GOAT_NATIVE_HOOKS']
  process.argv[1] = BUNDLE
  // isolate-home sets TOKEN_GOAT_NATIVE_HOOKS=0, which writes no pointer at all; these rows need the native client on.
  process.env['TOKEN_GOAT_NATIVE_HOOKS'] = '1'
  // The data dir is shared across the run: a pointer left by an earlier row would make this row's install look like a second one.
  fs.rmSync(hookPointerPath(), { force: true })
  clearModuleCaches()
  setHookSelftestRunnerForTesting(() => ({ status: 0, stdout: '{}', stderr: '' }))
})

afterEach(() => {
  setHookSelftestRunnerForTesting(undefined)
  process.argv[1] = argv1Before
  if (nativeHooksBefore === undefined) delete process.env['TOKEN_GOAT_NATIVE_HOOKS']
  else process.env['TOKEN_GOAT_NATIVE_HOOKS'] = nativeHooksBefore
  process.chdir(origCwd)
  if (origCodexHome === undefined) delete process.env['CODEX_HOME']
  else process.env['CODEX_HOME'] = origCodexHome
  fs.rmSync(TMP, { recursive: true, force: true })
})

/** The pointer copy a shim finds beside itself. */
function copyBeside(shim: string): string {
  return path.join(path.dirname(shim), HOOK_SHIM_POINTER_FILE)
}

/** The pointer text without its `writtenAt` stamp, which every install rewrites. */
function pointerWithoutStamp(file: string): unknown {
  const { writtenAt: _writtenAt, ...rest } = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>
  return rest
}

/** Each row: a host, its first install, and the shim that install writes. The claude checkout is a dev entry, so it installs with `dev`. */
const HOSTS: Array<{ host: string; install: () => unknown; uninstall: () => boolean; shim: () => string }> = [
  { host: 'codex', install: () => installCodex(), uninstall: () => uninstallCodex(), shim: () => codexHookScriptPath() },
  { host: 'grok', install: () => installGrok(), uninstall: () => uninstallGrok(), shim: () => grokHookScriptPath() },
  { host: 'kimi', install: () => installKimi(), uninstall: () => uninstallKimi(), shim: () => kimiHookScriptPath() },
  {
    host: 'claudecode',
    install: () => installHooks('user', { dev: true }),
    uninstall: () => uninstallHooks('user'),
    shim: () => claudeHookScriptPath(),
  },
  { host: 'copilot_cli', install: () => installCopilotCli(), uninstall: () => uninstallCopilotCli(), shim: () => copilotCliScriptPath() },
]

/** The `registerHookShim` calls under src/: the harness each names as a string literal, and the file:line of any call whose first argument is not one. */
function registeredShimHarnesses(): { names: string[]; unnamed: string[] } {
  const names: string[] = []
  const unnamed: string[] = []
  for (const rel of fs.readdirSync(SRC_DIR, { recursive: true, encoding: 'utf8' }).filter((f) => f.endsWith('.ts'))) {
    const file = path.join(SRC_DIR, rel)
    const sf = ts.createSourceFile(file, fs.readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true)
    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'registerHookShim') {
        const [first] = node.arguments
        if (first !== undefined && (ts.isStringLiteral(first) || ts.isNoSubstitutionTemplateLiteral(first))) names.push(first.text)
        else unnamed.push(`${rel.split(path.sep).join('/')}:${sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1}`)
      }
      ts.forEachChild(node, visit)
    }
    visit(sf)
  }
  return { names, unnamed }
}

describe('a first install leaves the pointer copy beside the host shim', () => {
  for (const { host, install, shim } of HOSTS) {
    it(`${host}: a first install into an empty home writes the copy beside the shim and it names the bundle`, () => {
      install()
      const copy = copyBeside(shim())
      expect(fs.existsSync(copy)).toBe(true)
      expect(JSON.parse(fs.readFileSync(copy, 'utf8')).entry).toBe(path.resolve(BUNDLE))
    })

    it(`${host}: a second install leaves the pointer copy byte-identical`, () => {
      install()
      const first = pointerWithoutStamp(copyBeside(shim()))
      install()
      expect(pointerWithoutStamp(copyBeside(shim()))).toEqual(first)
    })

    it(`${host}: a rolled-back install leaves no pointer that names the removed shim`, () => {
      setHookSelftestRunnerForTesting(() => ({ status: 3, stdout: '', stderr: 'boom' }))
      expect(() => install()).toThrow()
      // Every shim the home pointer names must still exist: a rollback that removed a shim leaves no pointer naming it.
      const home = hookPointerPath()
      const named = fs.existsSync(home)
        ? Object.values((JSON.parse(fs.readFileSync(home, 'utf8')) as { shims?: Record<string, string> }).shims ?? {})
        : []
      for (const file of named) expect(fs.existsSync(file)).toBe(true)
      expect(fs.existsSync(copyBeside(shim()))).toBe(false)
    })
  }
})

describe('an uninstall takes the pointer copy away with the shim it sits beside', () => {
  for (const { host, install, uninstall, shim } of HOSTS) {
    it(`${host}: uninstall removes the shim and the copy beside it`, () => {
      install()
      expect(fs.existsSync(copyBeside(shim()))).toBe(true)
      expect(uninstall()).toBe(true)
      expect(fs.existsSync(shim())).toBe(false)
      expect(fs.existsSync(copyBeside(shim()))).toBe(false)
    })

    it(`${host}: a stray copy with no shim is removed, and the uninstall still reports nothing removed`, () => {
      fs.mkdirSync(path.dirname(shim()), { recursive: true })
      fs.writeFileSync(copyBeside(shim()), '{}\n')
      expect(uninstall()).toBe(false)
      expect(fs.existsSync(copyBeside(shim()))).toBe(false)
    })
  }
})

describe('a project-scope install the scope guard refuses writes no pointer', () => {
  it('claudecode: a .claude folder linked outside the project refuses the install and leaves no copy beside the shim', () => {
    const outside = path.join(TMP, 'outside')
    fs.mkdirSync(outside, { recursive: true })
    fs.symlinkSync(outside, path.join(TMP, 'project', '.claude'), 'junction')
    expect(() => installHooks('project', { dev: true })).toThrow()
    expect(fs.existsSync(copyBeside(claudeHookScriptPath()))).toBe(false)
  })
})

describe('the Copilot pointer copy follows the shim it sits beside', () => {
  it('copilot_cli: a second config that still names the shim keeps the shim and the copy beside it', () => {
    installCopilotCli()
    const shim = copilotCliScriptPath()
    const other = path.join(TMP, 'other', 'settings.json')
    fs.mkdirSync(path.dirname(other), { recursive: true })
    // Forward slashes: the reference scan matches the path as it is spelled in the file.
    fs.writeFileSync(other, JSON.stringify({ hooks: { sessionStart: [{ type: 'command', bash: `node ${shim.split(path.sep).join('/')}` }] } }))
    recordHookConfig(other)
    expect(fs.existsSync(copyBeside(shim)), 'premise: the install wrote the copy beside the shim').toBe(true)
    uninstallCopilotCli()
    expect(fs.existsSync(shim), 'premise: the other config keeps the shim').toBe(true)
    expect(fs.existsSync(copyBeside(shim)), 'the copy went while the shim it sits beside is still on disk').toBe(true)
  })
})

describe('every harness that registers a shim is covered by the uninstall rows', () => {
  it('the registerHookShim calls under src/ name exactly the hosts in HOSTS', () => {
    const { names, unnamed } = registeredShimHarnesses()
    expect(unnamed, 'a registerHookShim call whose first argument is not a string literal').toEqual([])
    expect([...new Set(names)].sort()).toEqual(HOSTS.map((h) => h.host).sort())
  })
})
