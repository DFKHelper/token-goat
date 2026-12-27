import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import type * as NodeFs from 'node:fs'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { installZed, isZedInstalled, uninstallZed, zedSettingsPath, zedShimPath } from '../src/bridges/zed_install.js'
import { checkZed } from '../src/cli_doctor_platforms.js'
import { bundledCliPath } from '../src/bridges/mcp_servers_json.js'
import { takeFailedRemovals } from '../src/util.js'

const failUnlink = vi.hoisted(() => ({ path: '' }))

// Fails only the unlink of the one path a row names; other cleanup unlinks are untouched.
vi.mock('node:fs', async (importOriginal) => {
  const real = await importOriginal<typeof NodeFs>()
  const unlinkSync = ((...args: Parameters<typeof real.unlinkSync>) => {
    if (failUnlink.path !== '' && args[0] === failUnlink.path) {
      throw Object.assign(new Error('injected unlink failure'), { code: 'EPERM' })
    }
    return real.unlinkSync(...args)
  }) as typeof real.unlinkSync
  return { ...real, unlinkSync }
})

const savedAppData = process.env['APPDATA']
const savedXdgConfig = process.env['XDG_CONFIG_HOME']
const savedHome = process.env['HOME']
const savedUserProfile = process.env['USERPROFILE']
let userDir: string

// zedConfigDir() reads APPDATA directly on win32 and XDG_CONFIG_HOME/os.homedir() (HOME, with USERPROFILE as the win32 fallback) everywhere else, so every one of these needs isolating -- same reasoning tests/install_vscode.test.ts documents for vscodeUserConfigDir().
function isolateZedConfigDir(dir: string): void {
  process.env['APPDATA'] = dir
  process.env['XDG_CONFIG_HOME'] = dir
  process.env['HOME'] = dir
  process.env['USERPROFILE'] = dir
}

beforeEach(() => {
  userDir = fs.mkdtempSync(path.join(os.tmpdir(), '.tg-zed-userdir-'))
  isolateZedConfigDir(userDir)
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
  if (userDir && fs.existsSync(userDir)) fs.rmSync(userDir, { recursive: true, force: true })
})

describe('Zed install writes a context_servers entry and a shim script', () => {
  it('creates settings.json with only command, args and timeout on the token-goat entry', () => {
    const result = installZed()
    expect(result.alreadyInstalled).toBe(false)
    expect(fs.existsSync(result.settingsPath)).toBe(true)
    expect(fs.existsSync(result.shimPath)).toBe(true)

    const parsed = JSON.parse(fs.readFileSync(result.settingsPath, 'utf8')) as Record<string, unknown>
    const servers = parsed['context_servers'] as Record<string, unknown>
    const entry = servers['token-goat'] as Record<string, unknown>
    // Provenance: HAND-DERIVED from this file's own header docblock, which cites the live process-tree trace (Zed.exe -> pwsh.exe -> cmd.exe -> node.exe mcp-serve); `args` joined command and timeout so a shim path with a space is quoted (tests/install_zed_args.test.ts).
    expect(Object.keys(entry).sort()).toEqual(['args', 'command', 'timeout'])
    expect(entry['command']).toBe(result.shimPath)
    expect(typeof entry['timeout']).toBe('number')
  })

  it('the shim script invokes the current Node binary and the bundled CLI with mcp-serve', () => {
    const result = installZed()
    const script = fs.readFileSync(result.shimPath, 'utf8')
    expect(script).toContain(process.execPath)
    expect(script).toContain('mcp-serve')
  })

  it('is idempotent: a second install reports alreadyInstalled and does not duplicate the entry', () => {
    installZed()
    const second = installZed()
    expect(second.alreadyInstalled).toBe(true)
    const parsed = JSON.parse(fs.readFileSync(second.settingsPath, 'utf8')) as Record<string, unknown>
    const servers = parsed['context_servers'] as Record<string, unknown>
    expect(Object.keys(servers)).toEqual(['token-goat'])
  })

  it('isZedInstalled reflects install/uninstall state', () => {
    expect(isZedInstalled()).toBe(false)
    installZed()
    expect(isZedInstalled()).toBe(true)
    uninstallZed()
    expect(isZedInstalled()).toBe(false)
  })
})

describe('Zed install merges surgically into an existing settings.json', () => {
  it('preserves a user comment, unrelated keys, and another context server entry', () => {
    const settingsPath = zedSettingsPath()
    fs.mkdirSync(path.dirname(settingsPath), { recursive: true })
    // Provenance: CAPTURE -- this is the exact byte shape dogfooded live against a real Zed settings.json during this feature's manual verification pass (comment + theme + a second context_servers entry alongside token-goat's).
    const before = ['{', '  // user\'s own theme choice', '  "theme": "One Dark",', '  "context_servers": {', '    "some-other-server": {', '      "command": "/usr/local/bin/other-mcp",', '      "timeout": 5000', '    }', '  }', '}', ''].join('\n')
    fs.writeFileSync(settingsPath, before)

    installZed()

    const after = fs.readFileSync(settingsPath, 'utf8')
    expect(after).toContain("user's own theme choice")
    expect(after).toContain('"theme": "One Dark"')
    expect(after).toContain('/usr/local/bin/other-mcp')
    const parsed = JSON.parse(after.replace(/\/\/.*$/gm, '')) as Record<string, unknown>
    const servers = parsed['context_servers'] as Record<string, unknown>
    expect(Object.keys(servers).sort()).toEqual(['some-other-server', 'token-goat'])
  })

  it('uninstall removes only the token-goat entry, leaving the user file and its other server intact', () => {
    const settingsPath = zedSettingsPath()
    fs.mkdirSync(path.dirname(settingsPath), { recursive: true })
    const before = JSON.stringify({ theme: 'One Dark', context_servers: { 'some-other-server': { command: '/usr/local/bin/other-mcp', timeout: 5000 } } }, null, 2) + '\n'
    fs.writeFileSync(settingsPath, before)

    installZed()
    expect(uninstallZed()).toBe(true)

    expect(fs.existsSync(settingsPath), 'uninstall deleted a file token-goat never created').toBe(true)
    const after = JSON.parse(fs.readFileSync(settingsPath, 'utf8')) as Record<string, unknown>
    expect(after['theme']).toBe('One Dark')
    const servers = after['context_servers'] as Record<string, unknown>
    expect(Object.keys(servers)).toEqual(['some-other-server'])
  })
})

describe('Zed shim under a non-ASCII node folder', () => {
  // FORMAT-DERIVED: a Windows node install under a home folder such as Zoë; the path is set on process.execPath, not read from a real install.
  it.runIf(process.platform === 'win32')('switches the console to UTF-8 around the node path and restores the page', () => {
    const realExecPath = process.execPath
    process.execPath = 'C:\\Users\\Zoë\\node\\node.exe'
    try {
      installZed()
      const shim = fs.readFileSync(zedShimPath(), 'utf8')
      expect(shim).toBe('@echo off\r\n@for /f "tokens=2 delims=:." %%c in (\'chcp\') do @set /a "TG_CP=%%c"\r\n@chcp 65001 >nul\r\n' +
        '"C:\\Users\\Zoë\\node\\node.exe" "' + bundledCliPath() + '" mcp-serve\r\n' +
        '@set "TG_RC=%ERRORLEVEL%"\r\n@chcp %TG_CP% >nul\r\n@exit /b %TG_RC%\r\n')
    } finally {
      process.execPath = realExecPath
    }
  })

  it.runIf(process.platform === 'win32')('keeps an ASCII node folder to the two lines it had before', () => {
    installZed()
    const shim = fs.readFileSync(zedShimPath(), 'utf8')
    expect(shim).toBe(`@echo off\r\n"${process.execPath}" "${bundledCliPath()}" mcp-serve\r\n`)
  })
})

describe('Zed uninstall leaves no residue when token-goat created the file', () => {
  it('deletes settings.json and the shim once nothing of the user is left', () => {
    installZed()
    const settingsPath = zedSettingsPath()
    const shimPath = zedShimPath()
    expect(uninstallZed()).toBe(true)
    expect(fs.existsSync(settingsPath), 'uninstall left behind a file holding nothing but an empty context_servers object').toBe(false)
    expect(fs.existsSync(shimPath)).toBe(false)
  })

  it('uninstall on a clean system does nothing and returns false', () => {
    expect(uninstallZed()).toBe(false)
  })

  // The settings file is removed through removeFileInScope, so a refused delete is named and recorded for uninstall's exit code instead of passing as a clean removal.
  it('reports a settings.json it created that cannot be deleted, rather than removing it silently', () => {
    const { settingsPath } = installZed()
    failUnlink.path = settingsPath
    try {
      expect(() => uninstallZed()).not.toThrow()
      expect(fs.existsSync(settingsPath)).toBe(true)
      expect(takeFailedRemovals()).toContain(settingsPath)
    } finally {
      failUnlink.path = ''
      takeFailedRemovals()
    }
  })
})

describe('Zed uninstall keeps a shim another host still names', () => {
  // Another host's settings.json names the shim; deleting it would break that host's hooks.
  it('keeps the shim while another host config references it, and still removes the Zed entry', () => {
    installZed()
    const shimPath = zedShimPath()
    const otherHostConfig = path.join(userDir, '.claude', 'settings.json')
    fs.mkdirSync(path.dirname(otherHostConfig), { recursive: true })
    const hookEntry = { type: 'command', command: `"${shimPath}"` }
    const hostHooks = { hooks: { PreToolUse: [{ matcher: '', hooks: [hookEntry] }] } }
    fs.writeFileSync(otherHostConfig, JSON.stringify(hostHooks))
    expect(uninstallZed()).toBe(true)
    expect(fs.existsSync(shimPath), 'uninstall deleted a shim another host config still names').toBe(true)
    expect(fs.existsSync(zedSettingsPath())).toBe(false)
  })

  it('removes the shim when no host config references it', () => {
    installZed()
    const shimPath = zedShimPath()
    expect(uninstallZed()).toBe(true)
    expect(fs.existsSync(shimPath), 'uninstall kept an unreferenced shim').toBe(false)
  })

  it('a failed shim delete does not throw out of uninstall', () => {
    installZed()
    const shimPath = zedShimPath()
    failUnlink.path = shimPath
    try {
      expect(() => uninstallZed()).not.toThrow()
      expect(fs.existsSync(shimPath)).toBe(true)
    } finally {
      failUnlink.path = ''
    }
  })
})

describe('checkZed doctor report', () => {
  it('reports null when nothing is installed', () => {
    expect(checkZed(zedSettingsPath())).toBeNull()
  })

  it('reports ok when the entry and shim both exist and resolve', () => {
    installZed()
    const result = checkZed(zedSettingsPath())
    expect(result?.status).toBe('ok')
    expect(result?.message).toContain(zedSettingsPath())
  })

  it('reports warn when the shim script has been deleted out from under the entry', () => {
    installZed()
    fs.rmSync(zedShimPath(), { force: true })
    const result = checkZed(zedSettingsPath())
    expect(result?.status).toBe('warn')
    expect(result?.message).toContain(zedShimPath())
  })

  it('reports warn when the shim references a node/bundle path that no longer exists', () => {
    installZed()
    fs.writeFileSync(zedShimPath(), '@echo off\r\n"C:\\definitely\\does\\not\\exist\\node.exe" "C:\\also\\missing\\token-goat.mjs" mcp-serve\r\n')
    const result = checkZed(zedSettingsPath())
    expect(result?.status).toBe('warn')
    expect(result?.message).toContain('does')
  })

  it('reads paths only from the line that starts the program, not from other quoted text', () => {
    // HAND-DERIVED: a shim whose program path exists but which also quotes text that is no path (a comment, an echo).
    installZed()
    const lines = fs.readFileSync(zedShimPath(), 'utf8').split(/\r?\n/)
    const at = lines.findIndex((l) => /^\s*(?:exec\s+)?"/.test(l))
    const quoted = '# started by "not a path at all"'
    lines.splice(at, 0, process.platform === 'win32' ? `rem ${quoted}` : quoted)
    fs.writeFileSync(zedShimPath(), lines.join('\n'))
    expect(checkZed(zedSettingsPath())?.status).toBe('ok')
  })
})

describe('Zed install refuses to clobber a foreign token-goat entry', () => {
  it('throws and leaves the file byte-for-byte unchanged', () => {
    const settingsPath = zedSettingsPath()
    fs.mkdirSync(path.dirname(settingsPath), { recursive: true })
    const before = JSON.stringify({ context_servers: { 'token-goat': { command: '/not/ours', timeout: 1 } } }, null, 2) + '\n'
    fs.writeFileSync(settingsPath, before)

    expect(() => installZed()).toThrow(/already has a "token-goat" context server entry/)
    expect(fs.readFileSync(settingsPath, 'utf8')).toBe(before)
  })

  it('throws before writing on a malformed settings.json', () => {
    const settingsPath = zedSettingsPath()
    fs.mkdirSync(path.dirname(settingsPath), { recursive: true })
    fs.writeFileSync(settingsPath, '{ not valid json')
    expect(() => installZed()).toThrow()
    expect(fs.readFileSync(settingsPath, 'utf8')).toBe('{ not valid json')
  })

  it('leaves no shim behind when the install is rejected for a malformed settings.json', () => {
    // CAPTURE: `install --zed` against '{ "theme": "One", oops }' exited 1 with "malformed Zed MCP JSON" and left token-goat-mcp.cmd in the Zed directory (r15 lifecycle run).
    const settingsPath = zedSettingsPath()
    fs.mkdirSync(path.dirname(settingsPath), { recursive: true })
    fs.writeFileSync(settingsPath, '{ "theme": "One", oops }')
    expect(() => installZed()).toThrow(/malformed/i)
    expect(fs.existsSync(zedShimPath())).toBe(false)
  })

  it('leaves no shim behind when the install is rejected for a foreign token-goat entry', () => {
    // HAND-DERIVED: the foreign-entry guard throws on the same path as the byte-for-byte test above, so the directory must hold only the user's settings.json.
    const settingsPath = zedSettingsPath()
    fs.mkdirSync(path.dirname(settingsPath), { recursive: true })
    fs.writeFileSync(settingsPath, JSON.stringify({ context_servers: { 'token-goat': { command: '/not/ours', timeout: 1 } } }))
    expect(() => installZed()).toThrow(/already has a "token-goat" context server entry/)
    expect(fs.readdirSync(path.dirname(settingsPath))).toEqual([path.basename(settingsPath)])
  })
})

describe('Zed uninstall with a settings.json that no longer parses', () => {
  it('still removes the shim it owns, and still reports the parse failure', () => {
    // CAPTURE: `uninstall --zed` against a malformed settings.json threw before reaching the shim removal, so token-goat-mcp.cmd stayed on disk (r15 lifecycle run).
    const result = installZed()
    fs.writeFileSync(result.settingsPath, '{ "theme": "One", oops }')
    expect(() => uninstallZed()).toThrow(/malformed/i)
    expect(fs.existsSync(result.shimPath)).toBe(false)
    expect(fs.readFileSync(result.settingsPath, 'utf8')).toBe('{ "theme": "One", oops }')
  })
})
