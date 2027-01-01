// Provenance: HAND-DERIVED: installs through each real bridge into a scratch project, edits the entry the way a user would (an added argument, a dropped type), then runs the real cmdUninstall and reads the file back.
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { installCursor } from '../src/bridges/cursor_install.js'
import { installJetbrains } from '../src/bridges/jetbrains_install.js'
import { installVisualStudio } from '../src/bridges/visualstudio_install.js'
import { installVscode } from '../src/bridges/vscode_install.js'
import { cmdUninstall } from '../src/cli_install.js'
import { _resetDataDirCacheForTesting, dataDir } from '../src/constants.js'
import { pinInstalledEntry } from './helpers/installed_entry.js'
import { useStubbedHookSelftest } from './helpers/hook_selftest_stub.js'

useStubbedHookSelftest()

const ENV_KEYS = ['USERPROFILE', 'HOME', 'APPDATA', 'LOCALAPPDATA', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'TOKEN_GOAT_HOME', 'CLAUDE_CONFIG_DIR', 'COPILOT_HOME']

interface Host {
  name: string
  flag: 'vscode' | 'visualstudio' | 'jetbrains' | 'cursor'
  label: string
  rootKey: 'servers' | 'mcpServers'
  install: (project: string) => string
  /** Edits that leave the entry unrecognised, by name. */
  edits: Record<string, (entry: Record<string, unknown>) => void>
}

const HOSTS: Host[] = [
  {
    name: 'VS Code',
    flag: 'vscode',
    label: 'VS Code MCP integration',
    rootKey: 'servers',
    install: (project) => installVscode({ project: true, projectRoot: project }).mcpPath,
    edits: {
      'an added argument': (e) => void (e['args'] as unknown[]).push('--verbose'),
      'no type': (e) => void delete e['type'],
    },
  },
  {
    name: 'Visual Studio',
    flag: 'visualstudio',
    label: 'Visual Studio MCP integration',
    rootKey: 'servers',
    install: (project) => installVisualStudio({ project: true, projectRoot: project }).mcpPath,
    edits: {
      'an added argument': (e) => void (e['args'] as unknown[]).push('--verbose'),
      'no type': (e) => void delete e['type'],
    },
  },
  {
    name: 'JetBrains',
    flag: 'jetbrains',
    label: 'JetBrains MCP integration',
    rootKey: 'mcpServers',
    install: (project) => installJetbrains({ project: true, projectRoot: project }).mcpPath,
    edits: { 'an added argument': (e) => void (e['args'] as unknown[]).push('--verbose') },
  },
  {
    name: 'Cursor',
    flag: 'cursor',
    label: 'Cursor MCP integration',
    rootKey: 'mcpServers',
    install: (project) => installCursor({ project: true, projectRoot: project }).mcpPath,
    edits: { 'an added argument': (e) => void (e['args'] as unknown[]).push('--verbose') },
  },
]

describe('uninstall of an MCP entry the user edited', () => {
  let scratch: string
  let project: string
  let savedCwd: string
  let savedEnv: Record<string, string | undefined>
  let restoreEntry: () => void
  let savedExitCode: typeof process.exitCode
  let output: string

  beforeEach(() => {
    scratch = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-unin-edited-mcp-')))
    const home = path.join(scratch, 'home')
    project = path.join(scratch, 'proj')
    fs.mkdirSync(home)
    fs.mkdirSync(project)
    savedCwd = process.cwd()
    process.chdir(project)
    savedEnv = Object.fromEntries(ENV_KEYS.map((name) => [name, process.env[name]]))
    for (const variable of ENV_KEYS) process.env[variable] = home
    process.env['TOKEN_GOAT_HOME'] = path.join(scratch, 'tghome')
    process.env['CLAUDE_CONFIG_DIR'] = path.join(scratch, 'claude')
    delete process.env['COPILOT_HOME']
    _resetDataDirCacheForTesting()
    fs.mkdirSync(dataDir(), { recursive: true })
    fs.writeFileSync(path.join(dataDir(), 'install-id'), 'scratch-install-id\n')
    restoreEntry = pinInstalledEntry(home)
    savedExitCode = process.exitCode
    output = ''
    const capture = (chunk: string | Uint8Array): boolean => {
      output += String(chunk)
      return true
    }
    vi.spyOn(process.stderr, 'write').mockImplementation(capture)
    vi.spyOn(process.stdout, 'write').mockImplementation(capture)
  })

  afterEach(() => {
    vi.restoreAllMocks()
    restoreEntry()
    process.chdir(savedCwd)
    for (const name of ENV_KEYS) {
      const value = savedEnv[name]
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
    _resetDataDirCacheForTesting()
    process.exitCode = savedExitCode
    fs.rmSync(scratch, { recursive: true, force: true })
  })

  function edit(file: string, rootKey: string, change: (entry: Record<string, unknown>) => void): void {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, Record<string, Record<string, unknown>>>
    change(parsed[rootKey]!['token-goat']!)
    fs.writeFileSync(file, `${JSON.stringify(parsed, null, 2)}\n`)
  }

  for (const host of HOSTS) {
    describe(host.name, () => {
      it('removes an entry it wrote, with the text it always had and no note about an edit', async () => {
        const file = host.install(project)
        await cmdUninstall({ project: true, [host.flag]: true })
        expect(output).toContain(`Removed token-goat ${host.label}.`)
        expect(output).not.toContain('was edited')
        expect(fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '').not.toContain('mcp-serve')
      })

      for (const [editName, change] of Object.entries(host.edits)) {
        it(`leaves an entry with ${editName} byte for byte and names the file once`, async () => {
          const file = host.install(project)
          edit(file, host.rootKey, change)
          const before = fs.readFileSync(file)
          await cmdUninstall({ project: true, [host.flag]: true })
          expect(fs.readFileSync(file).equals(before)).toBe(true)
          const lines = output.split('\n').filter((line) => line.includes('was edited'))
          expect(lines).toHaveLength(1)
          expect(lines[0]).toContain(file)
          expect(lines[0]).toContain('left')
          expect(lines[0]).toContain('by hand')
          expect(output.includes(`Removed the rest of the token-goat ${host.label}, but not its edited MCP entry.`)).toBe(host.flag !== 'cursor')
          expect(output).not.toContain(`Removed token-goat ${host.label}`)
          expect(output).not.toContain(`No token-goat ${host.label} to remove`)
        })
      }
    })
  }
})
