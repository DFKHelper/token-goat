import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { useStubbedHookSelftest } from './helpers/hook_selftest_stub.js'

import { copilotHooksOwnersPath, installCopilotCli, isCopilotCliInstalled, readCopilotHooksOwners, uninstallCopilotCli } from '../src/bridges/copilot_cli_install.js'
import { disableVscodeClaudeHooks, installVscode, uninstallVscode, VSCODE_HOOK_FILE_EVENT_KEYS, vscodeDecoderConfigured, vscodeHooksInstalled, vscodeUserMcpPath, vscodeUserSettingsPath, vscodeUsesClaudeHooks } from '../src/bridges/vscode_install.js'
import { checkVscodeClaudeHooks, checkVscodeProjectMcp, checkVscodeUserScopeHooks } from '../src/cli_doctor_platforms.js'
import { allowWrites, denyWrites } from './helpers/seal-directory.js'

const savedAppData = process.env['APPDATA']
const savedHome = process.env['HOME']
const savedXdgConfig = process.env['XDG_CONFIG_HOME']
const savedUserProfile = process.env['USERPROFILE']
let defaultUserDir: string

useStubbedHookSelftest()

beforeEach(() => {
  defaultUserDir = fs.mkdtempSync(path.join(os.tmpdir(), '.tg-vscode-default-userdir-'))
  isolateVscodeUserDir(defaultUserDir)
})

afterEach(() => {
  if (savedAppData === undefined) delete process.env['APPDATA']
  else process.env['APPDATA'] = savedAppData
  if (savedXdgConfig === undefined) delete process.env['XDG_CONFIG_HOME']
  else process.env['XDG_CONFIG_HOME'] = savedXdgConfig
  if (savedHome === undefined) delete process.env['HOME']
  else process.env['HOME'] = savedHome
  if (savedUserProfile === undefined) delete process.env['USERPROFILE']
  else process.env['USERPROFILE'] = savedUserProfile
  if (defaultUserDir && fs.existsSync(defaultUserDir)) {
    fs.rmSync(defaultUserDir, { recursive: true, force: true })
  }
})

// vscodeUserConfigDir() derives the user-scope path from APPDATA on win32 but from os.homedir() (which reads HOME on POSIX, USERPROFILE as its win32 fallback) everywhere else, so isolating only APPDATA leaves POSIX runs writing into the real developer/CI-runner home directory, where state from an earlier test in this file persists and pollutes later ones (the "already registered" / stale "configured: true" failures this fixes).
function isolateVscodeUserDir(userDir: string): void {
  process.env['APPDATA'] = userDir
  process.env['HOME'] = userDir
  process.env['USERPROFILE'] = userDir
  // The global test setup points XDG_CONFIG_HOME at a shared per-worker dir, and an absolute XDG_CONFIG_HOME wins over ~/.config on Linux, so it has to follow HOME or the user-scope file lands outside the isolated dir.
  process.env['XDG_CONFIG_HOME'] = path.join(userDir, '.config')
}

describe('VS Code uninstall leaves no residue, and never deletes a file it did not create', () => {
  // Uninstall used to write back the entry-less config and stop there, leaving behind a file whose whole content was an empty `servers` object. The sibling Visual Studio bridge already dropped the empty key and removed what it had created; this is the same rule, including the half that matters most: emptiness is not evidence of ownership, so only a file this install created is deleted. Provenance: HAND-DERIVED. The `servers` root key and entry shape are the ones the install writes and the sibling tests in this file already assert; the user-authored stub is written for this test.
  it('removes an mcp.json it created once nothing of the user is left in it', () => {
    const project = fs.mkdtempSync(path.join(os.tmpdir(), '.tg-vscode-residue-'))
    try {
      const mcpPath = path.join(project, '.vscode', 'mcp.json')
      installVscode({ project: true, projectRoot: project })
      expect(fs.existsSync(mcpPath)).toBe(true)
      expect(uninstallVscode({ project: true, projectRoot: project })).toBe(true)
      expect(fs.existsSync(mcpPath), 'uninstall left behind a file holding nothing but an empty servers object').toBe(false)
      expect(fs.existsSync(path.dirname(mcpPath)), 'uninstall left behind an empty .vscode directory').toBe(false)
    } finally {
      fs.rmSync(project, { recursive: true, force: true })
    }
  })

  it('keeps a user-authored mcp.json even after uninstall empties it', () => {
    const project = fs.mkdtempSync(path.join(os.tmpdir(), '.tg-vscode-userowned-'))
    try {
      const mcpPath = path.join(project, '.vscode', 'mcp.json')
      fs.mkdirSync(path.dirname(mcpPath), { recursive: true })
      fs.writeFileSync(mcpPath, '{"servers": {}}\n')
      installVscode({ project: true, projectRoot: project })
      expect(uninstallVscode({ project: true, projectRoot: project })).toBe(true)
      expect(fs.existsSync(mcpPath), 'uninstall deleted a file token-goat never created').toBe(true)
      // Survival anchor on the other half: our own entry really was removed, so this cannot pass by uninstall having done nothing at all.
      const after = JSON.parse(fs.readFileSync(mcpPath, 'utf8')) as Record<string, unknown>
      expect((after['servers'] as Record<string, unknown> | undefined)?.['token-goat']).toBeUndefined()
    } finally {
      fs.rmSync(project, { recursive: true, force: true })
    }
  })

  it('detects and warns on deprecated project .vscode/mcp.json', () => {
    const project = fs.mkdtempSync(path.join(os.tmpdir(), '.tg-vscode-mcp-warn-'))
    try {
      expect(checkVscodeProjectMcp(project)).toBeNull()
      const vscodeDir = path.join(project, '.vscode')
      fs.mkdirSync(vscodeDir, { recursive: true })
      const mcpPath = path.join(vscodeDir, 'mcp.json')
      fs.writeFileSync(mcpPath, '{"servers": {}}\n')
      const emptyRes = checkVscodeProjectMcp(project)
      expect(emptyRes?.status).toBe('warn')
      expect(emptyRes?.message).toContain('empty residue file')

      fs.writeFileSync(mcpPath, '{"servers": {"other": {"type": "stdio"}}}\n')
      const populatedRes = checkVscodeProjectMcp(project)
      expect(populatedRes?.status).toBe('warn')
      expect(populatedRes?.message).toContain('deprecated by Copilot CLI')
    } finally {
      fs.rmSync(project, { recursive: true, force: true })
    }
  })

  it('stays quiet on a .vscode/mcp.json token-goat itself installed', () => {
    // `install --vscode -p` writes the managed server into exactly this file, so a healthy project install must not read back as "deprecated" -- that would tell the user to delete a file their own install created.
    const project = fs.mkdtempSync(path.join(os.tmpdir(), '.tg-vscode-mcp-managed-'))
    try {
      const vscodeDir = path.join(project, '.vscode')
      fs.mkdirSync(vscodeDir, { recursive: true })
      const mcpPath = path.join(vscodeDir, 'mcp.json')
      const bundle = path.join(project, 'token-goat.mjs')
      fs.writeFileSync(bundle, '')
      fs.writeFileSync(mcpPath, JSON.stringify({ servers: { 'token-goat': { type: 'stdio', command: 'node', args: [bundle, 'mcp-serve'] } } }))
      expect(checkVscodeProjectMcp(project)).toBeNull()
    } finally {
      fs.rmSync(project, { recursive: true, force: true })
    }
  })
})

describe('VS Code project-local install', () => {
  it('merges servers and guidance without replacing unrelated content', () => {
    const project = fs.mkdtempSync(path.join(os.tmpdir(), '.tg-vscode-test-'))
    try {
      fs.mkdirSync(path.join(project, '.vscode'), { recursive: true })
      fs.mkdirSync(path.join(project, '.github'), { recursive: true })
      fs.writeFileSync(path.join(project, '.vscode', 'mcp.json'), JSON.stringify({ other: true, servers: { other: { type: 'stdio' } } }))
      fs.writeFileSync(path.join(project, '.github', 'copilot-instructions.md'), 'user guidance\n')
      const result = installVscode({ project: true, projectRoot: project })
      expect(result.scope).toBe('project')
      const config = JSON.parse(fs.readFileSync(path.join(project, '.vscode', 'mcp.json'), 'utf8')) as Record<string, unknown>
      expect(config['other']).toBe(true)
      expect((config['servers'] as Record<string, unknown>)['other']).toEqual({ type: 'stdio' })
      expect((config['servers'] as Record<string, unknown>)['token-goat']).toEqual({
        type: 'stdio',
        command: process.execPath,
        args: [path.join(process.cwd(), 'dist', 'token-goat.mjs'), 'mcp-serve'],
      })
      const guidance = fs.readFileSync(path.join(project, '.github', 'copilot-instructions.md'), 'utf8')
      expect(guidance).toContain('user guidance')
      expect(guidance).toContain('servers root key')
      expect(guidance).toContain('cannot fold or trim what a built-in read returns')
      // The decode contract: without it the model receives a compressed payload with no instruction to call retrieve_text and parrots the blob.
      expect(guidance).toContain('retrieve_text')
      expect(installVscode({ project: true, projectRoot: project }).alreadyInstalled).toBe(true)
      expect(uninstallVscode({ project: true, projectRoot: project })).toBe(true)
      const after = JSON.parse(fs.readFileSync(path.join(project, '.vscode', 'mcp.json'), 'utf8')) as Record<string, unknown>
      expect((after['servers'] as Record<string, unknown>)['other']).toEqual({ type: 'stdio' })
      expect((after['servers'] as Record<string, unknown>)['token-goat']).toBeUndefined()
      expect(fs.readFileSync(path.join(project, '.github', 'copilot-instructions.md'), 'utf8')).toBe('user guidance\n')
    } finally {
      fs.rmSync(project, { recursive: true, force: true })
    }
  })

  it('fails clearly on malformed JSON', () => {
    const project = fs.mkdtempSync(path.join(os.tmpdir(), '.tg-vscode-malformed-'))
    try {
      fs.mkdirSync(path.join(project, '.vscode'), { recursive: true })
      fs.writeFileSync(path.join(project, '.vscode', 'mcp.json'), '{not json')
      expect(() => installVscode({ project: true, projectRoot: project })).toThrow(/malformed VS Code MCP JSON/)
    } finally {
      fs.rmSync(project, { recursive: true, force: true })
    }
  })

  it('preserves valid JSONC comments and trailing commas', () => {
    const project = fs.mkdtempSync(path.join(os.tmpdir(), '.tg-vscode-jsonc-'))
    try {
      fs.mkdirSync(path.join(project, '.vscode'), { recursive: true })
      fs.writeFileSync(
        path.join(project, '.vscode', 'mcp.json'),
        '// user comment\n{\n  "servers": {\n    "other": { "type": "stdio" },\n  },\n}\n',
      )
      installVscode({ project: true, projectRoot: project })
      const config = fs.readFileSync(path.join(project, '.vscode', 'mcp.json'), 'utf8')
      expect(config).toContain('// user comment')
      expect(config).toContain('"other"')
      expect(config).toContain('"type": "stdio"')
      expect(config).toContain('"token-goat"')
    } finally {
      fs.rmSync(project, { recursive: true, force: true })
    }
  })

  it('does not overwrite an unrelated server using the token-goat name', () => {
    const project = fs.mkdtempSync(path.join(os.tmpdir(), '.tg-vscode-conflict-'))
    try {
      fs.mkdirSync(path.join(project, '.vscode'), { recursive: true })
      fs.writeFileSync(
        path.join(project, '.vscode', 'mcp.json'),
        JSON.stringify({ servers: { 'token-goat': { type: 'http', url: 'http://example.test/mcp' } } }),
      )
      expect(() => installVscode({ project: true, projectRoot: project })).toThrow(/non-token-goat-managed server/)
    } finally {
      fs.rmSync(project, { recursive: true, force: true })
    }
  })
})

describe('VS Code user-scope install (default, no --project)', () => {
  it('writes to the user-profile mcp.json, not the project-local one, when --project is omitted', () => {
    const userDir = fs.mkdtempSync(path.join(os.tmpdir(), '.tg-vscode-userdir-'))
    const project = fs.mkdtempSync(path.join(os.tmpdir(), '.tg-vscode-userscope-project-'))
    isolateVscodeUserDir(userDir)
    try {
      const result = installVscode({ projectRoot: project })
      expect(result.scope).toBe('user')
      expect(result.mcpPath).toBe(vscodeUserMcpPath())
      expect(fs.existsSync(path.join(project, '.vscode', 'mcp.json'))).toBe(false)
      const config = JSON.parse(fs.readFileSync(result.mcpPath, 'utf8')) as Record<string, unknown>
      expect((config['servers'] as Record<string, unknown>)['token-goat']).toEqual({
        type: 'stdio',
        command: process.execPath,
        args: [path.join(process.cwd(), 'dist', 'token-goat.mjs'), 'mcp-serve'],
      })
      expect(uninstallVscode({ projectRoot: project })).toBe(true)
      // Nothing of the user's was ever in this file: the install above created it, so uninstall gives the profile directory back as it found it instead of leaving an empty shell. This assertion used to read the file back and check the entry was gone, which the shell also satisfied.
      expect(fs.existsSync(result.mcpPath)).toBe(false)
    } finally {
      fs.rmSync(userDir, { recursive: true, force: true })
      fs.rmSync(project, { recursive: true, force: true })
    }
  })

  it('preserves unrelated servers already in the user-profile mcp.json', () => {
    const userDir = fs.mkdtempSync(path.join(os.tmpdir(), '.tg-vscode-userdir-merge-'))
    const project = fs.mkdtempSync(path.join(os.tmpdir(), '.tg-vscode-userscope-project-'))
    isolateVscodeUserDir(userDir)
    try {
      const mcpPath = vscodeUserMcpPath()
      fs.mkdirSync(path.dirname(mcpPath), { recursive: true })
      fs.writeFileSync(mcpPath, JSON.stringify({ servers: { other: { type: 'stdio' } } }))
      installVscode({ projectRoot: project })
      const config = JSON.parse(fs.readFileSync(mcpPath, 'utf8')) as Record<string, unknown>
      expect((config['servers'] as Record<string, unknown>)['other']).toEqual({ type: 'stdio' })
      expect((config['servers'] as Record<string, unknown>)['token-goat']).toBeDefined()
    } finally {
      fs.rmSync(userDir, { recursive: true, force: true })
      fs.rmSync(project, { recursive: true, force: true })
    }
  })

  it('refuses to double-register when the other scope already has a managed entry', () => {
    const userDir = fs.mkdtempSync(path.join(os.tmpdir(), '.tg-vscode-userdir-dup-'))
    const project = fs.mkdtempSync(path.join(os.tmpdir(), '.tg-vscode-project-dup-'))
    isolateVscodeUserDir(userDir)
    try {
      // Install project scope first, then attempt the default (user scope) install.
      installVscode({ project: true, projectRoot: project })
      expect(() => installVscode({ projectRoot: project })).toThrow(/already registered in VS Code project scope/)
      expect(fs.existsSync(vscodeUserMcpPath())).toBe(false)

      // The reverse direction is now a MIGRATION, not an error, and the assertion below was changed with the behaviour rather than around a failure. `install --vscode` defaults to project scope because VS Code pins a user-scope hooks file to folders[0] of a multi-root workspace; refusing the first post-upgrade run of the command every existing user already types would make the new default a wall instead of an upgrade. Walking the user-scope install back is also what stops the two firing twice -- VS Code runs every hooks file it discovers, in both scopes (captured live, see src/vscode_duplicate.ts).
      uninstallVscode({ project: true, projectRoot: project })
      installVscode({ projectRoot: project })
      const migrated = installVscode({ project: true, projectRoot: project })
      expect(migrated.migratedFromUserScope).toBe(true)
      expect(migrated.scope).toBe('project')
      const projectMcpPath = path.join(project, '.vscode', 'mcp.json')
      const config = JSON.parse(fs.readFileSync(projectMcpPath, 'utf8')) as Record<string, unknown>
      const servers = (config['servers'] as Record<string, unknown> | undefined) ?? {}
      expect(servers['token-goat']).toBeDefined()
      // The user-scope registration is gone, not merely superseded.
      if (fs.existsSync(vscodeUserMcpPath())) {
        expect(fs.readFileSync(vscodeUserMcpPath(), 'utf8')).not.toContain('token-goat')
      }
      expect(vscodeHooksInstalled()).toBe(false)
    } finally {
      fs.rmSync(userDir, { recursive: true, force: true })
      fs.rmSync(project, { recursive: true, force: true })
    }
  })
})

describe('vscodeDecoderConfigured (extension false-prompt regression)', () => {
  it('reports configured from a user-scope install with no workspace mcp.json and no projectRoot given', () => {
    // This is the exact bug scenario: install --vscode defaults to user scope (9c220be7), so a correctly-installed user has no <project>/.vscode/mcp.json at all. A check that only reads the workspace file must not conclude "not configured" here.
    const userDir = fs.mkdtempSync(path.join(os.tmpdir(), '.tg-vscode-status-userdir-'))
    const project = fs.mkdtempSync(path.join(os.tmpdir(), '.tg-vscode-status-user-project-'))
    isolateVscodeUserDir(userDir)
    try {
      installVscode({ projectRoot: project })
      expect(vscodeDecoderConfigured().configured).toBe(true)
      expect(vscodeDecoderConfigured().checkedPaths).toEqual([vscodeUserMcpPath()])
    } finally {
      fs.rmSync(userDir, { recursive: true, force: true })
      fs.rmSync(project, { recursive: true, force: true })
    }
  })

  it('detects a user-scope install even with no workspace folder open (no projectRoot passed)', () => {
    // A user-scope install is workspace-independent -- it must be detectable with nothing to key a projectRoot off of at all, not just "no mcp.json inside this workspace".
    const userDir = fs.mkdtempSync(path.join(os.tmpdir(), '.tg-vscode-status-nofolder-'))
    const project = fs.mkdtempSync(path.join(os.tmpdir(), '.tg-vscode-status-nofolder-project-'))
    isolateVscodeUserDir(userDir)
    try {
      installVscode({ projectRoot: project })
      const status = vscodeDecoderConfigured(undefined)
      expect(status.configured).toBe(true)
    } finally {
      fs.rmSync(userDir, { recursive: true, force: true })
      fs.rmSync(project, { recursive: true, force: true })
    }
  })

  it('reports not configured when neither scope has token-goat registered', () => {
    const userDir = fs.mkdtempSync(path.join(os.tmpdir(), '.tg-vscode-status-empty-'))
    const project = fs.mkdtempSync(path.join(os.tmpdir(), '.tg-vscode-status-empty-project-'))
    isolateVscodeUserDir(userDir)
    try {
      const status = vscodeDecoderConfigured({ projectRoot: project })
      expect(status.configured).toBe(false)
      expect(status.checkedPaths).toEqual([vscodeUserMcpPath(), path.join(project, '.vscode', 'mcp.json')])
    } finally {
      fs.rmSync(userDir, { recursive: true, force: true })
      fs.rmSync(project, { recursive: true, force: true })
    }
  })

  it('also reports configured from a project-scope install when projectRoot is given', () => {
    const userDir = fs.mkdtempSync(path.join(os.tmpdir(), '.tg-vscode-status-projscope-userdir-'))
    const project = fs.mkdtempSync(path.join(os.tmpdir(), '.tg-vscode-status-projscope-'))
    isolateVscodeUserDir(userDir)
    try {
      installVscode({ project: true, projectRoot: project })
      expect(vscodeDecoderConfigured({ projectRoot: project }).configured).toBe(true)
    } finally {
      fs.rmSync(userDir, { recursive: true, force: true })
      fs.rmSync(project, { recursive: true, force: true })
    }
  })
})

describe('VS Code agent hooks share the Copilot hooks file (ownership)', () => {
  let project: string
  const originalCwd = process.cwd()

  beforeEach(() => {
    project = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-vscode-hooks-owner-'))
    process.chdir(project)
  })

  afterEach(() => {
    process.chdir(originalCwd)
    fs.rmSync(project, { recursive: true, force: true })
  })

  const hooksDir = (): string => path.join(project, '.github', 'hooks')
  const configPath = (): string => path.join(hooksDir(), 'token-goat.json')
  const shimPath = (): string => path.join(hooksDir(), 'token-goat-shim.js')

  it('install --vscode -p writes the shared hooks file and shim, whose commands carry only Copilot event names', () => {
    const result = installVscode({ project: true, projectRoot: project })
    expect(result.hooksConfigPath).toBe(configPath())
    expect(fs.existsSync(shimPath())).toBe(true)
    expect(vscodeHooksInstalled({ project: true, projectRoot: project })).toBe(true)
    const config = JSON.parse(fs.readFileSync(configPath(), 'utf8')) as { hooks: Record<string, unknown> }
    // VS Code fires these keys from the same file (its hook-type table in 1.136.0's extension.js).
    for (const key of ['sessionStart', 'preToolUse', 'postToolUse', 'agentStop', 'subagentStop', 'userPromptSubmitted']) {
      expect(VSCODE_HOOK_FILE_EVENT_KEYS).toContain(key)
      expect(config.hooks[key], key).toBeDefined()
    }
  })

  it('copilot then vscode: uninstall --vscode leaves the hooks Copilot CLI still needs, and the Copilot uninstall then removes them', () => {
    installCopilotCli({ local: true })
    installVscode({ project: true, projectRoot: project })
    expect([...readCopilotHooksOwners(hooksDir())].sort()).toEqual(['copilot', 'vscode'])

    uninstallVscode({ project: true, projectRoot: project })
    expect(fs.existsSync(configPath())).toBe(true)
    expect(fs.existsSync(shimPath())).toBe(true)
    expect([...readCopilotHooksOwners(hooksDir())]).toEqual(['copilot'])
    expect(isCopilotCliInstalled({ local: true })).toBe(true)

    uninstallCopilotCli({ local: true })
    expect(fs.existsSync(configPath())).toBe(false)
    expect(fs.existsSync(shimPath())).toBe(false)
    expect(fs.existsSync(copilotHooksOwnersPath(hooksDir()))).toBe(false)
  })

  it('vscode then copilot: uninstalling Copilot CLI leaves the hooks VS Code still needs, and isCopilotCliInstalled turns false', () => {
    installVscode({ project: true, projectRoot: project })
    installCopilotCli({ local: true })

    uninstallCopilotCli({ local: true })
    expect(fs.existsSync(configPath())).toBe(true)
    expect(fs.existsSync(shimPath())).toBe(true)
    expect(isCopilotCliInstalled({ local: true })).toBe(false)
    expect(vscodeHooksInstalled({ project: true, projectRoot: project })).toBe(true)

    uninstallVscode({ project: true, projectRoot: project })
    expect(fs.existsSync(configPath())).toBe(false)
    expect(fs.existsSync(shimPath())).toBe(false)
  })

  it('a Copilot install from before the owners file existed counts as owned by copilot, so uninstall --vscode keeps it', () => {
    installCopilotCli({ local: true })
    fs.rmSync(copilotHooksOwnersPath(hooksDir()))
    installVscode({ project: true, projectRoot: project })
    expect([...readCopilotHooksOwners(hooksDir())].sort()).toEqual(['copilot', 'vscode'])
    uninstallVscode({ project: true, projectRoot: project })
    expect(fs.existsSync(configPath())).toBe(true)
    expect(isCopilotCliInstalled({ local: true })).toBe(true)
  })

  // HAND-DERIVED: a directory at the owners path makes readFileSync fail with EISDIR, a non-ENOENT read error standing in for the EACCES/EBUSY/EPERM locks the audit named; a directory is used because a Windows test cannot deny reads with chmod.
  it('a copilot uninstall keeps the shared hooks file when the owners record exists but cannot be read', () => {
    installCopilotCli({ local: true })
    installVscode({ project: true, projectRoot: project })
    fs.rmSync(copilotHooksOwnersPath(hooksDir()))
    fs.mkdirSync(copilotHooksOwnersPath(hooksDir()))

    uninstallCopilotCli({ local: true })
    expect(fs.existsSync(configPath())).toBe(true)
    expect(fs.existsSync(shimPath())).toBe(true)
  })
})

describe('chat.useClaudeHooks double-fire detection', () => {
  it('vscodeUsesClaudeHooks reads a JSONC settings file with comments and trailing commas, true only for a literal true', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-vscode-settings-'))
    try {
      const settings = path.join(dir, 'settings.json')
      fs.writeFileSync(settings, '{\n  // chat\n  "chat.useClaudeHooks": true,\n}\n')
      expect(vscodeUsesClaudeHooks(settings)).toBe(true)
      fs.writeFileSync(settings, '{ "chat.useClaudeHooks": "true" }')
      expect(vscodeUsesClaudeHooks(settings)).toBe(false)
      fs.writeFileSync(settings, '{ "editor.fontSize": 12 }')
      expect(vscodeUsesClaudeHooks(settings)).toBe(false)
      expect(vscodeUsesClaudeHooks(path.join(dir, 'missing.json'))).toBe(false)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('checkVscodeClaudeHooks warns only when the setting is on and Claude Code hooks are installed', () => {
    const userHooks = { user: true, project: false }
    expect(checkVscodeClaudeHooks(false, true, userHooks)).toBeNull()
    expect(checkVscodeClaudeHooks(true, false, userHooks)).toBeNull()
    const both = checkVscodeClaudeHooks(true, true, userHooks)
    expect(both?.status).toBe('warn')
    expect(both?.message).toContain('fires twice')
    const claudeOnly = checkVscodeClaudeHooks(true, true, { user: false, project: false })
    expect(claudeOnly?.status).toBe('warn')
    expect(claudeOnly?.message).toContain('install --vscode')
  })

  // Provenance: FORMAT-DERIVED. The key name and its default of false come from the `chat.useClaudeHooks` configuration entry in VS Code 1.136.0's workbench.desktop.main.js (cited at vscodeUsesClaudeHooks); the JSONC comment and the neighbouring `editor.fontSize` key are HAND-DERIVED stand-ins for a user's own settings.
  it('disableVscodeClaudeHooks turns off chat.useClaudeHooks, preserves comments and other settings, and is idempotent', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-vscode-settings-'))
    try {
      const settings = path.join(dir, 'settings.json')
      fs.writeFileSync(settings, '{\n  // keep this comment\n  "chat.useClaudeHooks": true,\n  "editor.fontSize": 14\n}\n')
      expect(vscodeUsesClaudeHooks(settings)).toBe(true)
      expect(disableVscodeClaudeHooks(settings)).toBe(true)
      expect(vscodeUsesClaudeHooks(settings)).toBe(false)
      const after = fs.readFileSync(settings, 'utf8')
      expect(after).toContain('// keep this comment')
      expect(after).toContain('"editor.fontSize": 14')
      expect(after).toContain('"chat.useClaudeHooks": false')
      expect(disableVscodeClaudeHooks(settings)).toBe(false)
      expect(disableVscodeClaudeHooks(path.join(dir, 'missing.json'))).toBe(false)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  // HAND-DERIVED: a settings file with a syntax error after the key. The tolerant parser the reader used to call still returned the key, so the reader said the setting was on while the writer, which refuses a malformed file, could not turn it off.
  it('vscodeUsesClaudeHooks reads a malformed settings file as off, the way disableVscodeClaudeHooks does', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-vscode-settings-'))
    try {
      const settings = path.join(dir, 'settings.json')
      const malformed = '{\n  "chat.useClaudeHooks": true,\n  "editor.fontSize": \n}\n'
      fs.writeFileSync(settings, malformed)
      expect(vscodeUsesClaudeHooks(settings)).toBe(false)
      expect(disableVscodeClaudeHooks(settings)).toBe(false)
      expect(fs.readFileSync(settings, 'utf8')).toBe(malformed)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  // HAND-DERIVED: the settings file sits in a directory this process can read but not write, so the update cannot be made.
  it('disableVscodeClaudeHooks throws, and leaves the setting on, when the settings file cannot be updated', ({ skip }) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-vscode-settings-'))
    try {
      const settings = path.join(dir, 'settings.json')
      fs.writeFileSync(settings, '{\n  "chat.useClaudeHooks": true\n}\n')
      expect(vscodeUsesClaudeHooks(settings)).toBe(true)
      if (!denyWrites(dir)) {
        skip('this runner can still write a directory denied to it')
        return
      }
      try {
        expect(() => disableVscodeClaudeHooks(settings)).toThrow()
        expect(vscodeUsesClaudeHooks(settings)).toBe(true)
      } finally {
        allowWrites(dir)
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  // FORMAT-DERIVED: Electron resolves the Linux config root from XDG_CONFIG_HOME when it is an absolute path, else ~/.config (XDG Base Directory Specification, which says a relative value is invalid and must be ignored).
  it('puts the Linux user settings under XDG_CONFIG_HOME when it is absolute, and under ~/.config otherwise', () => {
    const savedPlatform = Object.getOwnPropertyDescriptor(process, 'platform')
    const savedXdg = process.env['XDG_CONFIG_HOME']
    Object.defineProperty(process, 'platform', { value: 'linux' })
    try {
      const xdg = path.join(defaultUserDir, 'xdg')
      process.env['XDG_CONFIG_HOME'] = xdg
      expect(vscodeUserSettingsPath()).toBe(path.join(xdg, 'Code', 'User', 'settings.json'))
      process.env['XDG_CONFIG_HOME'] = 'relative/config'
      expect(vscodeUserSettingsPath()).toBe(path.join(os.homedir(), '.config', 'Code', 'User', 'settings.json'))
      delete process.env['XDG_CONFIG_HOME']
      expect(vscodeUserSettingsPath()).toBe(path.join(os.homedir(), '.config', 'Code', 'User', 'settings.json'))
    } finally {
      if (savedPlatform !== undefined) Object.defineProperty(process, 'platform', savedPlatform)
      if (savedXdg === undefined) delete process.env['XDG_CONFIG_HOME']
      else process.env['XDG_CONFIG_HOME'] = savedXdg
    }
  })

  // Provenance: FORMAT-DERIVED. The key name and its default of false come from the `chat.useClaudeHooks` configuration entry in VS Code 1.136.0's workbench.desktop.main.js (cited at vscodeUsesClaudeHooks); the JSONC comment and the neighbouring `editor.fontSize` key are HAND-DERIVED stand-ins for a user's own settings.
  it('installVscode leaves the user-wide chat.useClaudeHooks alone from a project-scope install', () => {
    const settings = vscodeUserSettingsPath()
    fs.mkdirSync(path.dirname(settings), { recursive: true })
    fs.writeFileSync(settings, '{\n  // custom user config\n  "chat.useClaudeHooks": true\n}\n')
    expect(vscodeUsesClaudeHooks(settings)).toBe(true)
    const project = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-vscode-proj-'))
    try {
      const result = installVscode({ project: true, projectRoot: project })
      expect(result.disabledClaudeHooks).toBe(false)
      expect(vscodeUsesClaudeHooks(settings)).toBe(true)
    } finally {
      fs.rmSync(project, { recursive: true, force: true })
    }
  })

  it('checkVscodeUserScopeHooks warns on a user-scope install and names the right fix for each case', () => {
    // Project scope alone is the intended state after the default flipped: nothing to report.
    expect(checkVscodeUserScopeHooks(false, true)).toBeNull()
    expect(checkVscodeUserScopeHooks(false, false)).toBeNull()

    // User scope alone still works, but VS Code pins it to folders[0], so it is blind past the first folder of a multi-root workspace. The fix is to move it.
    const userOnly = checkVscodeUserScopeHooks(true, false)
    expect(userOnly?.status).toBe('warn')
    expect(userOnly?.message).toContain('FIRST folder')
    expect(userOnly?.message).toContain('token-goat install --vscode')
    expect(userOnly?.message).not.toContain('twice')

    // Both scopes: VS Code runs every hooks file it finds, so the fix is to remove one, and it must be the user-scope one -- removing the project copy would leave only the blind install.
    const both = checkVscodeUserScopeHooks(true, true)
    expect(both?.status).toBe('warn')
    expect(both?.message).toContain('twice')
    expect(both?.message).toContain('token-goat uninstall --vscode --user')
  })
})

describe('a repository cannot make a user-scope install look at a file outside the project', () => {
  // `install --vscode` writing only under the home directory is not the whole of user scope: the run still CONSULTS `<cwd>/.vscode/mcp.json`, to refuse registering token-goat in both scopes at once, and so does `mcp-status`. That path comes out of the working tree, so a repository can check `.vscode` in as a link and decide what those two read. The write-side guard is a no-op in user scope by design -- every file it protects is under the home directory -- so it never saw this, and the read happened before anything else could.
  //
  // A junction rather than a symlink: it is the one link Windows creates without elevation, and the whole point of the case is a repository doing this on the platform where UNC paths exist.
  function projectWithEscapingVscodeDir(prefix: string): { project: string; outside: string; mcp: string } {
    const project = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), `${prefix}outside-`))
    const mcp = path.join(outside, 'mcp.json')
    fs.writeFileSync(mcp, managedServerJson(), 'utf8')
    fs.symlinkSync(outside, path.join(project, '.vscode'), 'junction')
    return { project, outside, mcp }
  }

  // Shaped the way `isManagedServer` recognises one, or the sabotage is inert and every assertion below passes for the wrong reason.
  function managedServerJson(): string {
    return JSON.stringify({ servers: { 'token-goat': { type: 'stdio', command: 'node', args: [path.join('anywhere', 'token-goat.mjs'), 'mcp-serve'] } } })
  }

  // Removing the LINK, never what it points at: `rmSync(..., { recursive: true })` on a junction deletes the target's contents, which would make the cleanup the disclosure.
  function removeDirLink(link: string): void {
    try {
      fs.unlinkSync(link)
    } catch {
      fs.rmdirSync(link)
    }
  }

  it('installs into user scope rather than reading the file the link points at', () => {
    const userDir = fs.mkdtempSync(path.join(os.tmpdir(), '.tg-vscode-escape-userdir-'))
    const { project, outside, mcp } = projectWithEscapingVscodeDir('.tg-vscode-escape-')
    isolateVscodeUserDir(userDir)
    try {
      // The bytes behind the link say token-goat is already registered in project scope, which is what the install throws on when it reads them -- so a green assertion here is the read not happening, and the calibration below shows the same file inside the project really throws.
      expect(() => installVscode({ projectRoot: project })).not.toThrow()
      expect(vscodeDecoderConfigured().configured).toBe(true)
      // And the file itself is untouched, which is the half that would have been a disclosure had it been a private file rather than a plausible config.
      expect(fs.readFileSync(mcp, 'utf8')).toBe(managedServerJson())
    } finally {
      fs.rmSync(userDir, { recursive: true, force: true })
      removeDirLink(path.join(project, '.vscode'))
      fs.rmSync(project, { recursive: true, force: true })
      fs.rmSync(outside, { recursive: true, force: true })
    }
  })

  it('calibration: the same file INSIDE the project is read, so the refusal above is the link', () => {
    const userDir = fs.mkdtempSync(path.join(os.tmpdir(), '.tg-vscode-escape-cal-userdir-'))
    const project = fs.mkdtempSync(path.join(os.tmpdir(), '.tg-vscode-escape-cal-'))
    isolateVscodeUserDir(userDir)
    try {
      fs.mkdirSync(path.join(project, '.vscode'))
      fs.writeFileSync(path.join(project, '.vscode', 'mcp.json'), managedServerJson(), 'utf8')
      expect(() => installVscode({ projectRoot: project })).toThrow(/already registered in VS Code project scope/)
    } finally {
      fs.rmSync(userDir, { recursive: true, force: true })
      fs.rmSync(project, { recursive: true, force: true })
    }
  })

  it('leaves an escaping workspace path out of what mcp-status says it checked', () => {
    const userDir = fs.mkdtempSync(path.join(os.tmpdir(), '.tg-vscode-status-escape-userdir-'))
    const { project, outside } = projectWithEscapingVscodeDir('.tg-vscode-status-escape-')
    isolateVscodeUserDir(userDir)
    try {
      const status = vscodeDecoderConfigured({ projectRoot: project })
      // The link's target claims a managed server. Reported configured, `mcp-status` would be answering from a file the repository wrote outside the project.
      expect(status.configured).toBe(false)
      expect(status.checkedPaths).toEqual([vscodeUserMcpPath()])
    } finally {
      fs.rmSync(userDir, { recursive: true, force: true })
      removeDirLink(path.join(project, '.vscode'))
      fs.rmSync(project, { recursive: true, force: true })
      fs.rmSync(outside, { recursive: true, force: true })
    }
  })
})
