// Re-running an editor's MCP setup must keep what the user added to the `token-goat` server entry (a variable under `env`, a flag of their own), and a second run on unchanged bytes must not make a backup.
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { cursorManagedServer, cursorMcpPath, installCursor } from '../src/bridges/cursor_install.js'
import { installJetbrains, jetbrainsProjectMcpPath } from '../src/bridges/jetbrains_install.js'
import { bundledCliPath, managedServer } from '../src/bridges/mcp_servers_json.js'
import { installVisualStudio, visualStudioProjectMcpPath } from '../src/bridges/visualstudio_install.js'
import { installVscode, vscodeProjectMcpPath } from '../src/bridges/vscode_install.js'
import { installZed, zedManagedServer, zedSettingsPath } from '../src/bridges/zed_install.js'

const ENV_KEYS = ['HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'XDG_DATA_HOME', 'XDG_CONFIG_HOME'] as const

let base: string
let work: string
const saved: Record<string, string | undefined> = {}

beforeEach(() => {
  base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-editor-keys-')))
  work = path.join(base, 'work')
  fs.mkdirSync(work, { recursive: true })
  const home = path.join(base, 'home')
  fs.mkdirSync(home, { recursive: true })
  for (const key of ENV_KEYS) saved[key] = process.env[key]
  process.env['HOME'] = home
  process.env['USERPROFILE'] = home
  process.env['APPDATA'] = path.join(home, 'AppData', 'Roaming')
  process.env['LOCALAPPDATA'] = path.join(home, 'AppData', 'Local')
  process.env['XDG_DATA_HOME'] = path.join(base, 'share')
  process.env['XDG_CONFIG_HOME'] = path.join(home, '.config')
})

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (saved[key] === undefined) delete process.env[key]
    else process.env[key] = saved[key]
  }
  fs.rmSync(base, { recursive: true, force: true })
})

// HAND-DERIVED: a variable and a flag a user adds by hand next to the keys token-goat writes.
const USER_ENV = { MY_PROXY: 'http://proxy.example:8080' }
const USER_KEYS = { disabled: false, note: 'mine' }

interface Row {
  readonly name: string
  readonly file: () => string
  readonly rootKey: string
  /** A token-goat-written entry that is out of date, so the install has to rewrite it. */
  readonly stale: () => Record<string, unknown>
  readonly install: () => void
  /** What token-goat writes under `env`, when it writes one. */
  readonly ownEnv?: Record<string, string>
}

const ROWS: readonly Row[] = [
  {
    name: 'Cursor',
    file: () => cursorMcpPath({ project: true, projectRoot: work }),
    rootKey: 'mcpServers',
    stale: () => ({ ...cursorManagedServer(), command: path.join(base, 'old-node') }),
    install: () => void installCursor({ project: true, projectRoot: work }),
  },
  {
    name: 'VS Code',
    file: () => vscodeProjectMcpPath(work),
    rootKey: 'servers',
    stale: () => ({ ...managedServer(), command: path.join(base, 'old-node') }),
    install: () => void installVscode({ project: true, projectRoot: work }),
  },
  {
    name: 'Visual Studio',
    file: () => visualStudioProjectMcpPath(work),
    rootKey: 'servers',
    stale: () => ({ ...managedServer(), command: path.join(base, 'old-node') }),
    install: () => void installVisualStudio({ project: true, projectRoot: work }),
  },
  {
    name: 'JetBrains',
    file: () => jetbrainsProjectMcpPath(work),
    rootKey: 'mcpServers',
    stale: () => ({ command: path.join(base, 'old-node'), args: [bundledCliPath(), 'mcp-serve'], env: { TOKEN_GOAT_HARNESS_OVERRIDE: 'jetbrains' } }),
    install: () => void installJetbrains({ project: true, projectRoot: work }),
    ownEnv: { TOKEN_GOAT_HARNESS_OVERRIDE: 'jetbrains' },
  },
  {
    name: 'Zed',
    file: () => zedSettingsPath(),
    rootKey: 'context_servers',
    stale: () => ({ ...zedManagedServer(), timeout: 5 }),
    install: () => void installZed(),
  },
]

function backupsOf(file: string): string[] {
  return fs.readdirSync(path.dirname(file)).filter((n) => n.startsWith(`${path.basename(file)}.bak.`))
}

describe('editor MCP entries keep what the user added', () => {
  for (const row of ROWS) {
    it(`${row.name}: a rewrite keeps the user's env variable and own keys`, () => {
      const file = row.file()
      fs.mkdirSync(path.dirname(file), { recursive: true })
      const entry = { ...row.stale(), ...USER_KEYS, env: { ...USER_ENV, ...row.ownEnv } }
      fs.writeFileSync(file, `${JSON.stringify({ [row.rootKey]: { 'token-goat': entry } }, null, 2)}\n`)

      row.install()

      const after = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, Record<string, Record<string, unknown>>>
      const written = after[row.rootKey]?.['token-goat']
      expect(written).toMatchObject(USER_KEYS)
      expect(written?.['env']).toMatchObject({ ...USER_ENV, ...row.ownEnv })
      // The stale part was refreshed, so the install did rewrite the entry.
      expect(written).not.toEqual(entry)
    })
  }

  it('JetBrains: a second run on unchanged files makes no further backup', () => {
    const file = jetbrainsProjectMcpPath(work)
    const instructions = path.join(work, '.idea', 'copilot-instructions.md')
    installJetbrains({ project: true, projectRoot: work })
    fs.writeFileSync(instructions, `${fs.readFileSync(instructions, 'utf8')}\nmy own line\n`)
    installJetbrains({ project: true, projectRoot: work })
    const mcpBefore = backupsOf(file).length
    const instrBefore = backupsOf(instructions).length
    for (let i = 0; i < 7; i++) installJetbrains({ project: true, projectRoot: work })
    expect(backupsOf(file).length).toBe(mcpBefore)
    expect(backupsOf(instructions).length).toBe(instrBefore)
  })
})
