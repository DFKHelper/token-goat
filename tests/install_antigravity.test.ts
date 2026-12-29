/** The Antigravity CLI (agy) installer writes a plugin directory of its own, `~/.gemini/config/plugins/token-goat/`, and nothing else under `~/.gemini`: the global hooks.json there belongs to the user and to other tools. These tests pin the on-disk shape, that a user's own entries and manifest survive both install and uninstall, and that uninstall takes back exactly what install created. Provenance: the hooks.json shape (`{ "<hook name>": { "<Event>": [{ "matcher", "hooks": [{ "type": "command", "command", "timeout" }] }] } }`) and the plugin.json `name` marker are FORMAT-DERIVED from https://atamel.dev/posts/2026/07-16_where_agy_hooks/ and were confirmed as a CAPTURE against agy 1.2.11 on Windows (a probe plugin in a workspace `.agents/plugins/` directory whose hooks fired). The Windows command form `.\token-goat-hook.cmd <event>` is also a CAPTURE from that probe: a quoted absolute path in the command string failed under agy's `cmd /c`, a bare `shim.cmd` failed, and `.\shim.cmd` ran with the plugin directory as its working directory. The "user's own" hooks and manifest values below are HAND-DERIVED. */
import * as fs from 'node:fs'
import * as path from 'node:path'
import { spawnSync } from 'node:child_process'

import type * as NodeFs from 'node:fs'
import type * as NodeOs from 'node:os'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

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

// vi.mock is hoisted: homedir delegates to the real one by default and each test points it at a temp directory, so nothing here can touch a real ~/.gemini.
vi.mock('node:os', async (importOriginal) => {
  const original = await importOriginal<typeof NodeOs>()
  return {
    ...original,
    homedir: vi.fn((...args: Parameters<typeof original.homedir>) => original.homedir(...args)),
  }
})

import * as os from 'node:os'

import {
  AntigravitySettingsParseError,
  antigravityHookCommand,
  antigravityHooksPath,
  antigravityPluginDir,
  installAntigravity,
  isAntigravityInstalled,
  isAntigravityRewriteDue,
  uninstallAntigravity,
} from '../src/bridges/antigravity_install.js'
import { takeFailedRemovals } from '../src/util.js'
import { pinInstalledEntry } from './helpers/installed_entry.js'

type HooksFile = Record<string, Record<string, { matcher: string; hooks: { type: string; command: string; timeout: number }[] }[]>>

let TMP: string
let restoreEntry: () => void

function readHooks(): HooksFile {
  return JSON.parse(fs.readFileSync(antigravityHooksPath(), 'utf8')) as HooksFile
}

function manifestPath(): string {
  return path.join(antigravityPluginDir(), 'plugin.json')
}

function shimPath(): string {
  return path.join(antigravityPluginDir(), 'token-goat-hook.cmd')
}

// The batch shim is written only on Windows (antigravity_install.ts writes it under process.platform === 'win32'; elsewhere the hooks entry carries the absolute node and entry paths). Shim-presence assertions follow that, so each one holds on both platforms; the plugin-entry assertions run everywhere.
const SHIM_WRITTEN = process.platform === 'win32'

beforeEach(() => {
  TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-agy-install-'))
  ;(os.homedir as unknown as ReturnType<typeof vi.fn>).mockReturnValue(TMP)
  restoreEntry = pinInstalledEntry(TMP)
})

afterEach(() => {
  restoreEntry()
  fs.rmSync(TMP, { recursive: true, force: true })
})

describe('antigravityHookCommand', () => {
  it('on Windows, runs the shim by a dot-relative name, since agy mangles quotes in the command string and cmd will not find a bare name in the working directory', () => {
    expect(antigravityHookCommand('pre_tool_use', 'win32')).toBe('.\\token-goat-hook.cmd pre_tool_use')
  })

  it('elsewhere, runs node and the entry by absolute, quoted path and names the harness as a flag', () => {
    const command = antigravityHookCommand('post_tool_use', 'linux')
    expect(command).toContain(process.argv[1])
    expect(command).toContain(process.execPath)
    expect(command.endsWith('hook post_tool_use --harness antigravity')).toBe(true)
  })

  it('quotes both paths, so an install under a directory with a space still runs', () => {
    process.argv[1] = path.join(TMP, 'my tools', 'token-goat.mjs')
    expect(antigravityHookCommand('post_tool_use', 'linux')).toBe(`"${process.execPath}" "${process.argv[1]}" hook post_tool_use --harness antigravity`)
  })
})

describe('installAntigravity', () => {
  it('creates the plugin manifest and a hooks.json with token-goat wired to PreToolUse and PostToolUse only', () => {
    const result = installAntigravity()

    expect(result).toEqual({ pluginDir: path.join(TMP, '.gemini', 'config', 'plugins', 'token-goat'), alreadyInstalled: false })
    expect(JSON.parse(fs.readFileSync(manifestPath(), 'utf8'))).toEqual({ name: 'token-goat' })
    const hooks = readHooks()
    expect(Object.keys(hooks)).toEqual(['token-goat'])
    expect(Object.keys(hooks['token-goat'] ?? {})).toEqual(['PreToolUse', 'PostToolUse'])
    expect(hooks['token-goat']?.['PreToolUse']).toEqual([{ matcher: '*', hooks: [{ type: 'command', command: antigravityHookCommand('pre_tool_use'), timeout: 30 }] }])
    expect(hooks['token-goat']?.['PostToolUse']?.[0]?.hooks[0]?.command).toBe(antigravityHookCommand('post_tool_use'))
    // The global hooks file is the user's and is never created or edited.
    expect(fs.existsSync(path.join(TMP, '.gemini', 'config', 'hooks.json'))).toBe(false)
  })

  it.runIf(process.platform === 'win32')('writes a CRLF batch shim that carries the quoted absolute paths and doubles any % in them', () => {
    process.argv[1] = path.join(TMP, 'odd 100%dir', 'token-goat', 'dist', 'token-goat.mjs')

    installAntigravity()

    const shim = fs.readFileSync(shimPath(), 'utf8')
    // All-ASCII text gets the two lines the shim had before the code-page switch existed: no chcp process on the hot path.
    expect(shim).toBe(`@"${process.execPath.replace(/%/g, '%%')}" "${process.argv[1].replace(/%/g, '%%')}" hook %1 --harness antigravity\r\n@exit /b %ERRORLEVEL%\r\n`)
    expect(shim).toContain('100%%dir')
  })

  it.runIf(process.platform === 'win32')('refuses a dollar-sign path and writes no manifest or shim', () => {
    // HAND-DERIVED: batchFile still refuses $, so a $ path writes neither the manifest nor the shim.
    const savedEntry = process.argv[1]
    try {
      process.argv[1] = path.join(TMP, 'odd $dir', 'token-goat', 'dist', 'token-goat.mjs')
      expect(() => installAntigravity()).toThrow(/cannot be quoted safely for a hook command on win32/)
      expect(fs.existsSync(manifestPath())).toBe(false)
      expect(fs.existsSync(shimPath())).toBe(false)
    } finally {
      process.argv[1] = savedEntry
    }
  })

  it.runIf(process.platform !== 'win32')('writes no shim outside Windows, where sh -c takes the quoted command directly', () => {
    installAntigravity()
    expect(fs.existsSync(shimPath())).toBe(false)
  })

  it('reports an unchanged second install as already installed and rewrites nothing', () => {
    installAntigravity()
    const before = fs.statSync(antigravityHooksPath()).mtimeMs
    const hooksText = fs.readFileSync(antigravityHooksPath(), 'utf8')

    expect(installAntigravity().alreadyInstalled).toBe(true)
    expect(fs.readFileSync(antigravityHooksPath(), 'utf8')).toBe(hooksText)
    expect(fs.statSync(antigravityHooksPath()).mtimeMs).toBe(before)
  })

  it('replaces a stale token-goat entry from an older install and reports the change', () => {
    installAntigravity()
    const stale = readHooks()
    stale['token-goat'] = { PreToolUse: [{ matcher: '*', hooks: [{ type: 'command', command: 'old-token-goat hook pre_tool_use', timeout: 5 }] }] }
    fs.writeFileSync(antigravityHooksPath(), JSON.stringify(stale))

    expect(installAntigravity().alreadyInstalled).toBe(false)
    expect(readHooks()['token-goat']?.['PreToolUse']?.[0]?.hooks[0]?.command).toBe(antigravityHookCommand('pre_tool_use'))
    expect(Object.keys(readHooks()['token-goat'] ?? {})).toEqual(['PreToolUse', 'PostToolUse'])
  })

  it('keeps a user hook and a user manifest already in the directory', () => {
    fs.mkdirSync(antigravityPluginDir(), { recursive: true })
    const userManifest = { name: 'token-goat', description: 'my own notes' }
    fs.writeFileSync(manifestPath(), JSON.stringify(userManifest))
    const userHook = { Stop: [{ matcher: '*', hooks: [{ type: 'command', command: 'echo done', timeout: 5 }] }] }
    fs.writeFileSync(antigravityHooksPath(), JSON.stringify({ mine: userHook }))

    installAntigravity()

    expect(JSON.parse(fs.readFileSync(manifestPath(), 'utf8'))).toEqual(userManifest)
    expect(readHooks()['mine']).toEqual(userHook)
    expect(readHooks()['token-goat']).toBeDefined()
  })

  it.each([
    ['invalid JSON', '{ not json'],
    ['a top-level array', '[]'],
  ])('refuses a hooks.json holding %s and writes nothing at all', (_label, content) => {
    fs.mkdirSync(antigravityPluginDir(), { recursive: true })
    fs.writeFileSync(antigravityHooksPath(), content)

    expect(() => installAntigravity()).toThrow(AntigravitySettingsParseError)
    expect(fs.readFileSync(antigravityHooksPath(), 'utf8')).toBe(content)
    expect(fs.existsSync(manifestPath())).toBe(false)
    expect(fs.existsSync(shimPath())).toBe(false)
  })

  it('refuses a hooks.json it cannot read at all, such as a directory in its place, and writes nothing', () => {
    fs.mkdirSync(antigravityHooksPath(), { recursive: true })

    expect(() => installAntigravity()).toThrow(AntigravitySettingsParseError)
    expect(() => installAntigravity()).toThrow(/exists but cannot be read/)
    expect(fs.existsSync(manifestPath())).toBe(false)
  })

  it('refuses an unreadable plugin.json before writing the hooks file', () => {
    fs.mkdirSync(antigravityPluginDir(), { recursive: true })
    fs.writeFileSync(manifestPath(), '{ nope')

    expect(() => installAntigravity()).toThrow(/plugin manifest .* invalid JSON/)
    expect(fs.existsSync(antigravityHooksPath())).toBe(false)
  })
})

describe('uninstallAntigravity', () => {
  // A delete the OS refuses is named by removeFileInScope and recorded for uninstall's exit code; it must not throw out of the uninstall, which would skip every host after this one.
  it('reports a hooks.json it created that cannot be deleted, and returns instead of throwing', () => {
    installAntigravity()
    failUnlink.path = antigravityHooksPath()
    try {
      expect(() => uninstallAntigravity()).not.toThrow()
      expect(takeFailedRemovals()).toContain(antigravityHooksPath())
    } finally {
      failUnlink.path = ''
      takeFailedRemovals()
    }
  })

  // The hooks.json that could not be deleted still names the shim, so deleting the shim would make every agy hook call fail.
  it('keeps its shim while the hooks.json it could not delete still names it, and says so', () => {
    installAntigravity()
    failUnlink.path = antigravityHooksPath()
    const err = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
    try {
      uninstallAntigravity()
      expect(fs.existsSync(antigravityHooksPath())).toBe(true)
      expect(fs.existsSync(shimPath())).toBe(SHIM_WRITTEN)
      if (SHIM_WRITTEN) expect(err.mock.calls.map((c) => String(c[0])).join('')).toContain(`kept ${shimPath()}`)
    } finally {
      err.mockRestore()
      failUnlink.path = ''
      takeFailedRemovals()
    }
  })

  it('reports a plugin.json it created that cannot be deleted, and returns instead of throwing', () => {
    installAntigravity()
    failUnlink.path = manifestPath()
    try {
      expect(() => uninstallAntigravity()).not.toThrow()
      expect(takeFailedRemovals()).toContain(manifestPath())
    } finally {
      failUnlink.path = ''
      takeFailedRemovals()
    }
  })

  it('takes back everything a fresh install created, down to the ~/.gemini it had to make', () => {
    installAntigravity()

    expect(uninstallAntigravity()).toBe(true)
    expect(fs.existsSync(path.join(TMP, '.gemini'))).toBe(false)
  })

  it('leaves ~/.gemini/config and its other contents when they were there before install', () => {
    const configDir = path.join(TMP, '.gemini', 'config')
    fs.mkdirSync(configDir, { recursive: true })
    const globalHooks = path.join(configDir, 'hooks.json')
    fs.writeFileSync(globalHooks, '{"orca":{}}')

    installAntigravity()
    uninstallAntigravity()

    expect(fs.readFileSync(globalHooks, 'utf8')).toBe('{"orca":{}}')
    expect(fs.existsSync(path.join(configDir, 'plugins'))).toBe(false)
  })

  it("removes only token-goat's entry and keeps the user's hooks file, manifest and directory", () => {
    fs.mkdirSync(antigravityPluginDir(), { recursive: true })
    const userManifest = { name: 'token-goat' }
    fs.writeFileSync(manifestPath(), JSON.stringify(userManifest))
    fs.writeFileSync(antigravityHooksPath(), JSON.stringify({ mine: {} }))
    installAntigravity()

    expect(uninstallAntigravity()).toBe(true)

    expect(readHooks()).toEqual({ mine: {} })
    // Identical to what token-goat would write, but the user wrote it first, so it stays.
    expect(JSON.parse(fs.readFileSync(manifestPath(), 'utf8'))).toEqual(userManifest)
    expect(fs.existsSync(shimPath())).toBe(false)
  })

  it("keeps the user's manifest even when it reads exactly like token-goat's and the hooks file is gone", () => {
    fs.mkdirSync(antigravityPluginDir(), { recursive: true })
    fs.writeFileSync(manifestPath(), JSON.stringify({ name: 'token-goat' }))
    installAntigravity()

    expect(uninstallAntigravity()).toBe(true)

    expect(fs.existsSync(antigravityHooksPath())).toBe(false)
    expect(JSON.parse(fs.readFileSync(manifestPath(), 'utf8'))).toEqual({ name: 'token-goat' })
  })

  it('keeps a hooks.json that existed before install even once it is empty', () => {
    fs.mkdirSync(antigravityPluginDir(), { recursive: true })
    fs.writeFileSync(antigravityHooksPath(), '{}')
    installAntigravity()

    uninstallAntigravity()

    expect(readHooks()).toEqual({})
  })

  it('leaves a same-named shim that is not token-goat\'s', () => {
    fs.mkdirSync(antigravityPluginDir(), { recursive: true })
    fs.writeFileSync(shimPath(), '@echo mine\r\n')

    expect(uninstallAntigravity()).toBe(false)
    expect(fs.readFileSync(shimPath(), 'utf8')).toBe('@echo mine\r\n')
  })

  it('reports nothing removed when nothing is installed', () => {
    expect(uninstallAntigravity()).toBe(false)
  })

  it('refuses an unparseable hooks.json and leaves it as it was', () => {
    installAntigravity()
    fs.writeFileSync(antigravityHooksPath(), '{ broken')

    expect(() => uninstallAntigravity()).toThrow(/Uninstall left it and its backups untouched/)
    expect(fs.readFileSync(antigravityHooksPath(), 'utf8')).toBe('{ broken')
  })

  it('keeps a shim another host config still names, and still removes the plugin entry', () => {
    installAntigravity()
    const otherHostConfig = path.join(TMP, '.claude', 'settings.json')
    fs.mkdirSync(path.dirname(otherHostConfig), { recursive: true })
    const hookEntry = { type: 'command', command: `"${shimPath()}"` }
    const hostHooks = { hooks: { PreToolUse: [{ matcher: '', hooks: [hookEntry] }] } }
    fs.writeFileSync(otherHostConfig, JSON.stringify(hostHooks))

    expect(uninstallAntigravity()).toBe(true)
    expect(fs.existsSync(shimPath()), 'uninstall deleted a shim another host config still names').toBe(SHIM_WRITTEN)
    expect(fs.existsSync(antigravityHooksPath())).toBe(false)
  })

  it('removes the shim when no host config references it', () => {
    installAntigravity()
    expect(fs.existsSync(shimPath())).toBe(SHIM_WRITTEN)

    expect(uninstallAntigravity()).toBe(true)
    expect(fs.existsSync(shimPath()), 'uninstall kept an unreferenced shim').toBe(false)
  })

  it('a failed shim delete does not throw out of uninstall', () => {
    installAntigravity()
    failUnlink.path = shimPath()
    try {
      expect(() => uninstallAntigravity()).not.toThrow()
      expect(fs.existsSync(shimPath())).toBe(SHIM_WRITTEN)
    } finally {
      failUnlink.path = ''
    }
  })
})

describe('isAntigravityInstalled', () => {
  it('is false on a clean home and true after install', () => {
    expect(isAntigravityInstalled()).toBe(false)
    installAntigravity()
    expect(isAntigravityInstalled()).toBe(true)
  })

  it('stays true for a stale entry from an older token-goat, because uninstall would still remove it', () => {
    fs.mkdirSync(antigravityPluginDir(), { recursive: true })
    fs.writeFileSync(antigravityHooksPath(), JSON.stringify({ 'token-goat': { PreToolUse: [] } }))

    expect(isAntigravityInstalled()).toBe(true)
  })

  it('is false after uninstall, and false for a hooks file holding only other hooks', () => {
    installAntigravity()
    uninstallAntigravity()
    expect(isAntigravityInstalled()).toBe(false)

    fs.mkdirSync(antigravityPluginDir(), { recursive: true })
    fs.writeFileSync(antigravityHooksPath(), JSON.stringify({ mine: {} }))
    expect(isAntigravityInstalled()).toBe(false)
  })
})

describe.skipIf(process.platform === 'win32')('isAntigravityRewriteDue reads the quoted Node path a non-Windows hook command leads with', () => {
  const absent = path.join(os.tmpdir(), 'tg-no-such-node-dir', 'node')
  // The POSIX quoting the installer writes (backslash, dollar, backtick and quote escaped), whatever host runs the test.
  const posixQuoted = (value: string): string => `"${value.replace(/[\\$`"]/g, '\\$&')}"`

  // The pinned entry is a path under the scratch home that nothing creates, and the check also reads the bundle a command runs, so a command naming a bundle that is not on disk is due whatever its node path is.
  beforeEach(() => {
    fs.mkdirSync(path.dirname(process.argv[1] as string), { recursive: true })
    fs.writeFileSync(process.argv[1] as string, '')
  })

  /** Installs, then rewrites every wired command with `rewrite`, so the file keeps the shape the installer wrote. */
  function rewireCommands(rewrite: (command: string) => string): void {
    installAntigravity()
    const hooks = readHooks()
    for (const events of Object.values(hooks)) {
      for (const groups of Object.values(events)) {
        for (const group of groups) for (const hook of group.hooks) hook.command = rewrite(hook.command)
      }
    }
    fs.writeFileSync(antigravityHooksPath(), JSON.stringify(hooks))
  }

  it('is due when a leading node path is not on disk', () => {
    rewireCommands((command) => command.replace(/^"(?:[^"\\]|\\.)*"/, posixQuoted(absent)))
    expect(isAntigravityRewriteDue()).toBe(true)
  })

  it('is due when the bundle a command runs is not on disk', () => {
    rewireCommands((command) => command)
    fs.rmSync(process.argv[1] as string)
    expect(isAntigravityRewriteDue()).toBe(true)
  })

  it('is not due when the leading node path exists', () => {
    rewireCommands((command) => command.replace(/^"(?:[^"\\]|\\.)*"/, posixQuoted(process.execPath)))
    expect(isAntigravityRewriteDue()).toBe(false)
  })

  it('is not due for a command with no quoted node path', () => {
    rewireCommands(() => 'token-goat hook pre_tool_use')
    expect(isAntigravityRewriteDue()).toBe(false)
  })
})

describe('the Windows shim under a non-ASCII home folder', () => {
  it.skipIf(process.platform !== 'win32')('runs the shim from a plugin folder whose path holds non-ASCII letters', () => {
    const home = path.join(TMP, 'Zoë ünïcode home')
    ;(os.homedir as unknown as ReturnType<typeof vi.fn>).mockReturnValue(home)
    const restore = pinInstalledEntry(home)
    try {
      fs.mkdirSync(path.dirname(process.argv[1] ?? ''), { recursive: true })
      fs.writeFileSync(process.argv[1] ?? '', 'console.log("STUB-RAN", process.argv.slice(2).join(" "))\n')
      installAntigravity()
      const run = spawnSync('cmd.exe', ['/d', '/s', '/c', antigravityHookCommand('pre_tool_use', 'win32')], {
        cwd: antigravityPluginDir(),
        encoding: 'utf8',
        input: '{}',
        timeout: 20000,
      })
      expect(run.stderr).not.toContain('Cannot find module')
      expect(run.stdout).toContain('STUB-RAN hook pre_tool_use')
    } finally {
      restore()
    }
  })
})
