/** Zed context-server installer. Zed's first-party agent (Zed AI) has no hooks API at all -- confirmed against zed-industries/zed#52688, which is still open and unresolved. `context_servers` (MCP) is the *only* integration surface Zed offers, so "Zed support" here means registering token-goat as an MCP context server in Zed's own `settings.json`, not installing hooks the way `../install.ts` and every other bridge in this directory do. There is deliberately no `zed` `HarnessName` (`./types.ts`) and no `BRIDGE_CAPABILITY_MATRIX` row (`../bridges_status.ts`): both track hook-event parity, and Zed implements zero hook events, the same reasoning `tests/guards/windsurf_never_writes_cascade_hooks.test.ts` documents for Windsurf -- unlike Windsurf, though, Zed does get a real install writer here, because `context_servers` is a genuine, working integration surface, just not a hooks one. `context_servers` entries are NOT the `servers`/`type`/`command`/`args` shape `./mcp_servers_json.ts` already writes for VS Code and Visual Studio. Live process-tree tracing against installed Zed 1.19.2 on Windows (`Get-CimInstance Win32_Process`, since Zed is a native GPUI app no browser-automation tool can drive) showed Zed shell-executing the configured `command` value through PowerShell then cmd.exe -- `Zed.exe -> pwsh.exe -C <command> -> cmd.exe /c "<command>"` -- rather than an argv[0] `CreateProcess` call, and a real connection producing *zero* log output on success (only a broken command logs: `ERROR [project::context_server_store] ... context server failed to start: Context server request timeout`, reproduced twice with different server names as this file's positive control). A working `.cmd` shim wrapping `node.exe <dist/token-goat.mjs> mcp-serve` and set as a bare `command` string was confirmed live: the traced process tree showed a genuinely connected, long-running `node.exe ... mcp-serve` descendant of the real `Zed.exe`, surviving well past both the reliable 10-second failure-timeout control and the configured 30-second timeout with no error logged. Given that, this bridge first relied on two keys per the task's own constraint -- `command` (the shim's absolute path) and `timeout` -- and wrote no `args`; it now also writes a one-word `args` (ignored by the shim), because Zed quotes the command only when `args` is non-empty and an unquoted shim path with a space ran as its first word. The shim is a generated file living inside Zed's own config directory (mirrors `./grok_install.ts`'s `~/.grok/hooks/token-goat-shim.cjs`), because embedding a full quoted command line as a single shell-executed string is fragile once a path contains spaces -- a wrapper script sidesteps that the same way it does for every other host in this codebase that shells out a `command`-type field. Zed's settings.json path: `%APPDATA%\Zed\settings.json` on Windows, confirmed live (a loud-channel invalid-JSON probe against that exact path, with a silent calibration control at `%LOCALAPPDATA%\Zed\settings.json` proving the probe method itself is not silently vacuous). The macOS/Linux path (`~/.config/zed/settings.json`, honoring `$XDG_CONFIG_HOME`) is FORMAT-DERIVED from Zed's own published docs (https://zed.dev/docs/configuring-zed -- "the configuration file ... is located at `~/.config/zed/settings.json`", Windows separately documented as `%APPDATA%\Zed\settings.json`), not dogfooded: only Windows Zed was installed and testable here. */
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { removeHookTargetFile } from '../purge.js'
import { hasCreatedConfig, recordCreatedBy, removeCreatedBackups, removeCreatedTree, takeCreatedConfig } from './created_configs.js'
import { bundledCliPath, dropEmptyServers, hasManagedServer, managedServerEntry, noteRootKeyCreation, readServersJson, serversOf, setManagedServer, setTokenGoatServer } from './mcp_servers_json.js'
import { atomicWriteBytes, removeFileInScope } from '../util.js'
import { writeConfigText, writeIfDifferent } from '../util_config.js'
import { backupFile } from '../backup_files.js'
import { echoedValue } from '../hint_suggestion_guard.js'
import { batchShimBody, installNodePath, quoteShellPath } from '../process_util.js'

const CONTEXT_SERVERS_KEY = 'context_servers'
const TOKEN_GOAT_ENTRY_KEY = 'token-goat'

/** Zed reads a context server's `timeout` in seconds (capped at 600), so 30 is the 30-second wait for the `initialize` handshake that 30000 was meant to be. */
const ZED_TIMEOUT_SECONDS = 30

/** The value earlier releases wrote by mistake, in milliseconds; an entry of ours that still holds it is refreshed. */
const ZED_PREVIOUS_TIMEOUT = 30_000

/** Zed's own config directory, mirroring how `./vscode_install.ts` resolves VS Code's: `%APPDATA%\Zed` on Windows (confirmed live), `~/.config/zed` elsewhere (FORMAT-DERIVED from https://zed.dev/docs/configuring-zed, honoring `$XDG_CONFIG_HOME` when set on Linux and FreeBSD only: macOS reads just `~/.config/zed`). Reads `process.env['APPDATA']`/`process.env['XDG_CONFIG_HOME']` directly (not hardcoded) so tests and dogfooding can isolate it the same way every other bridge here isolates `HOME`/`APPDATA`/`LOCALAPPDATA`. */
function zedConfigDir(): string {
  if (process.platform === 'win32') {
    const appData = process.env['APPDATA']
    const base = appData !== undefined && appData.trim() !== '' ? appData : path.join(os.homedir(), 'AppData', 'Roaming')
    return path.join(base, 'Zed')
  }
  // macOS reads only ~/.config/zed; Zed's XDG lookup applies on Linux and FreeBSD.
  const xdgConfig = process.platform === 'linux' || process.platform === 'freebsd' ? process.env['XDG_CONFIG_HOME'] : undefined
  const base = xdgConfig !== undefined && xdgConfig.trim() !== '' ? xdgConfig : path.join(os.homedir(), '.config')
  return path.join(base, 'zed')
}

/** Absolute path to Zed's `settings.json`. */
export function zedSettingsPath(): string {
  return path.join(zedConfigDir(), 'settings.json')
}

/** Absolute path to the generated shim script Zed's `context_servers.token-goat.command` points at: `.cmd` on Windows (dogfooded), `.sh` elsewhere. */
export function zedShimPath(): string {
  return path.join(zedConfigDir(), process.platform === 'win32' ? 'token-goat-mcp.cmd' : 'token-goat-mcp.sh')
}

/** Builds the shim script content for the current platform, invoking the same absolute Node binary + bundle path `managedServer()` (`./mcp_servers_json.ts`) uses for VS Code/Visual Studio, since Zed's `command` field is a single shell-executed string rather than a `command`+`args` pair. */
function buildShimScript(): string {
  const nodePath = installNodePath()
  const cliPath = bundledCliPath()
  if (process.platform === 'win32') {
    // `%` doubled because cmd expands a `%name%` pair inside a batch file even between quotes.
    const quote = (value: string): string => quoteShellPath(value, 'batchFile').replace(/%/g, '%%')
    return `@echo off\r\n${batchShimBody(`${quote(nodePath)} ${quote(cliPath)} mcp-serve`, 'none')}`
  }
  return `#!/bin/sh\nexec ${quoteShellPath(nodePath)} ${quoteShellPath(cliPath)} mcp-serve\n`
}

/** The one word the shim's own command line ends in. Zed builds a server's command line with its command quoted only when `args` is non-empty, so a shim path holding a space (a Windows profile folder such as "John Smith") ran as its first word without it. The shim takes no arguments, so this one is ignored. */
const ZED_SHIM_ARGS = ['mcp-serve']

/** The `context_servers.token-goat` entry token-goat writes: `command`, a non-empty `args` and `timeout`. */
export function zedManagedServer(): { command: string; args: string[]; timeout: number } {
  return { command: zedShimPath(), args: [...ZED_SHIM_ARGS], timeout: ZED_TIMEOUT_SECONDS }
}

/** True for an entry older versions wrote: `command` (our shim) and the old millisecond `timeout`, with no `args` or with exactly our own `args`. Any other key or value is the user's own and is never rewritten. */
function isLegacyZedServer(value: unknown): boolean {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const entry = value as Record<string, unknown>
  if (entry['command'] !== zedShimPath() || entry['timeout'] !== ZED_PREVIOUS_TIMEOUT) return false
  const keys = Object.keys(entry).sort()
  if (keys.length === 2) return keys[0] === 'command' && keys[1] === 'timeout'
  const args = entry['args']
  return keys.length === 3 && keys[0] === 'args' && Array.isArray(args) && args.length === ZED_SHIM_ARGS.length && args.every((a, i) => a === ZED_SHIM_ARGS[i])
}

/** True for an entry whose `command` is our shim, whatever its other keys: uninstall deletes that shim, so an entry that would start it is taken out with it. */
function runsZedShim(value: unknown): boolean {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  return (value as Record<string, unknown>)['command'] === zedShimPath()
}

/** True for an entry token-goat wrote: `command` pointing at our own generated shim path, `timeout` a number. */
export function isZedManagedServer(value: unknown): boolean {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const entry = value as Record<string, unknown>
  return entry['command'] === zedShimPath() && typeof entry['timeout'] === 'number'
}

/** Outcome of an {@link installZed} call. */
export interface ZedInstallResult {
  readonly settingsPath: string
  readonly shimPath: string
  /** True when the shim and the settings.json entry were both already up to date (no write needed). */
  readonly alreadyInstalled: boolean
}

/** Install the Zed MCP context-server integration: writes the generated shim script and merges `context_servers.token-goat` into `settings.json`, preserving every other key, comment, and formatting choice already there (via `setTokenGoatServer`'s JSONC-preserving edit). Idempotent: a second call reports `alreadyInstalled: true` and does not duplicate the entry. Throws before any write if `settings.json` exists but fails to parse, or if it already holds a `context_servers.token-goat` entry this bridge did not write (mirrors `installGemini`'s `GeminiSettingsParseError` guard and `installVscode`'s cross-entry-ownership check) -- a real user file that may already have content is never silently clobbered. */
export function installZed(): ZedInstallResult {
  return recordCreatedBy([zedSettingsPath(), zedShimPath()], installZedFiles)
}

function installZedFiles(): ZedInstallResult {
  const settingsPath = zedSettingsPath()
  const shimPath = zedShimPath()

  const config = readServersJson(settingsPath, 'Zed')
  const current = serversOf(config, settingsPath, 'Zed', CONTEXT_SERVERS_KEY)[TOKEN_GOAT_ENTRY_KEY]
  if (current !== undefined && !isZedManagedServer(current)) {
    throw new Error(`Zed settings.json already has a ${echoedValue(TOKEN_GOAT_ENTRY_KEY)} context server entry token-goat did not write, at ${settingsPath}; remove it manually first`)
  }

  // The shim is written only once settings.json has parsed and passed the ownership check above, so a rejected install leaves no file behind.
  const priorShim = snapshotShim(shimPath)
  const shimChanged = writeIfDifferent(shimPath, buildShimScript())
  if (process.platform !== 'win32') fs.chmodSync(shimPath, 0o755)

  const desired = zedManagedServer()
  const alreadyInstalled = current !== undefined && !shimChanged && !isLegacyZedServer(current)
  if (!alreadyInstalled) {
    try {
      const nextText = setManagedServer(config.text, desired, CONTEXT_SERVERS_KEY)
      backupFile(settingsPath)
      writeConfigText(settingsPath, nextText)
    } catch (err) {
      // settings.json is what points Zed at the shim, so a failed write (the file read-only, or held open by Zed) puts the shim back the way it was rather than leave a script nothing launches.
      try {
        restoreShim(shimPath, priorShim, shimChanged)
      } catch {
        // The settings.json failure is the one the user has to act on, so a rollback that also fails does not replace it.
      }
      throw err
    }
    noteRootKeyCreation(settingsPath, config, CONTEXT_SERVERS_KEY)
  }

  return { settingsPath, shimPath, alreadyInstalled }
}

interface ShimSnapshot {
  readonly existed: boolean
  readonly bytes: Buffer | undefined
  readonly mode: number | undefined
}

// Only ENOENT means there was no shim: a file that exists but cannot be read (EACCES) is still the user's, so the rollback must never delete it. Bytes, not text, so a hand-edited shim comes back exactly.
function snapshotShim(shimPath: string): ShimSnapshot {
  let mode: number | undefined
  try {
    mode = fs.statSync(shimPath).mode & 0o777
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { existed: false, bytes: undefined, mode: undefined }
  }
  let bytes: Buffer | undefined
  try {
    bytes = fs.readFileSync(shimPath)
  } catch {
    bytes = undefined
  }
  return { existed: true, bytes, mode }
}

// The install chmods the shim to 0755 even when its content was already current, so the mode goes back whether or not the bytes changed.
function restoreShim(shimPath: string, prior: ShimSnapshot, shimChanged: boolean): void {
  if (!prior.existed) {
    removeHookTargetFile(shimPath, { skipConfigs: [zedSettingsPath()] })
    return
  }
  if (shimChanged && prior.bytes !== undefined) atomicWriteBytes(shimPath, prior.bytes)
  if (prior.mode !== undefined && process.platform !== 'win32') fs.chmodSync(shimPath, prior.mode)
}

/** Remove the Zed MCP context-server integration: drops `context_servers.token-goat` (and the now-empty `context_servers` object, if it was the last entry) from `settings.json`, deletes `settings.json` itself only if token-goat created it AND it now holds nothing else, and deletes the generated shim script. Returns true when at least one of the entry or the shim was present and removed; false when nothing was installed (no writes occur in that case). */
export function uninstallZed(): boolean {
  const settingsPath = zedSettingsPath()
  const shimPath = zedShimPath()

  let entryRemoved = false
  let shimRemoved: boolean
  try {
    if (fs.existsSync(settingsPath)) {
      const config = readServersJson(settingsPath, 'Zed')
      if (runsZedShim(serversOf(config, settingsPath, 'Zed', CONTEXT_SERVERS_KEY)[TOKEN_GOAT_ENTRY_KEY])) {
        const next = dropEmptyServers(setTokenGoatServer(config.text, undefined, CONTEXT_SERVERS_KEY), settingsPath, CONTEXT_SERVERS_KEY)
        if (/^\s*\{\s*\}\s*$/.test(next) && hasCreatedConfig(settingsPath)) {
          // A refused delete is named and recorded by removeFileInScope; the created record stays until the file is gone, so a retry still deletes it.
          removeFileInScope(settingsPath)
          if (!fs.existsSync(settingsPath)) takeCreatedConfig(settingsPath)
        } else {
          backupFile(settingsPath)
          writeConfigText(settingsPath, next)
        }
        // The timestamped backups this bridge made for settingsPath are token-goat's own litter, so a full uninstall takes them with it.
        removeCreatedBackups(settingsPath)
        entryRemoved = true
      }
    }
  } finally {
    // The shim is token-goat's own file, so a settings.json that will not parse (the error still propagates) must not strand it.
    shimRemoved = removeHookTargetFile(shimPath, { skipConfigs: [settingsPath] })
    removeCreatedTree([settingsPath, shimPath])
  }

  return entryRemoved || shimRemoved
}

/** Whether Zed's `settings.json` currently holds a token-goat-managed `context_servers` entry. */
export function isZedInstalled(): boolean {
  return hasManagedServer(zedSettingsPath(), 'Zed', CONTEXT_SERVERS_KEY, isZedManagedServer)
}

/** Reads back the token-goat `context_servers` entry from `settingsPath` through `./mcp_servers_json.ts`'s `managedServerEntry`, for `../cli_doctor_platforms.ts`'s staleness check. Returns `null` when the file is missing, unreadable, or holds no token-goat-managed entry. */
export function zedManagedEntry(settingsPath: string): { command: string } | null {
  const entry = managedServerEntry(settingsPath, 'Zed', CONTEXT_SERVERS_KEY, isZedManagedServer)
  return entry === null ? null : { command: entry['command'] as string }
}
