/** OpenClaw install / uninstall writer. `token-goat install --openclaw` drops the bridge plugin file (`./openclaw.js`'s {@link OPENCLAW_PLUGIN_SCRIPT}) and registers it in `~/.openclaw/openclaw.json`, in addition to the base Claude Code install (see README's "openclaw users" section). This module only ever touches those two paths -- the base Claude Code writer in `../install.ts` is unaffected and is always run separately by the caller, exactly like every other bridge installer in this directory. Unlike opencode/pi (auto-discovered by directory convention, nothing to register) and unlike Gemini/Codex (a single settings file, no separate plugin file to drop), OpenClaw needs both halves: a dropped `.ts` file *and* a config entry pointing at it. Per a live fetch of docs.openclaw.ai/gateway/configuration-reference (this session), the current schema is two-part: - `plugins.load.paths`: an array of standalone plugin file paths OpenClaw auto-loads (confirmed a single `.ts` file works here with no `package.json`/manifest required). - `plugins.entries.<id>`: `{enabled, config, env, hooks}` -- no `path` field; the plugin's own `definePluginEntry({id: "token-goat", ...})` declaration is what `<id>` joins against. A corrupt-but-recoverable `openclaw.json` (exists but fails to parse) must never be silently clobbered -- {@link installOpenclaw} throws {@link OpenclawConfigParseError} before any write in that case, mirroring `GeminiSettingsParseError` in `./gemini_install.ts` / `SettingsParseError` in `../install.ts`. */

import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { recordCreatedBy, removeCreatedBackups, removeCreatedTree } from './created_configs.js'
import { installEntryPath } from '../process_util.js'
import { atomicWriteText, ensureDirSync, extractErrorMessage, foldPath, isSingleFilePluginStale } from '../util.js'
import { looksLikeUnquotedKeyJson5, parseJsonOrJsonc } from '../jsonc_text.js'
import { writeSettingsKeepingComments } from './commented_settings.js'
import { userConfigText } from '../util_config.js'
import { OPENCLAW_PLUGIN_SCRIPT } from './openclaw.js'
import { echoedValue } from '../hint_suggestion_guard.js'

interface OpenclawPluginEntry {
  enabled?: boolean
  config?: unknown
  env?: unknown
  hooks?: unknown
}

interface OpenclawPlugins {
  enabled?: unknown
  allow?: unknown
  deny?: unknown
  load?: { paths?: string[] }
  entries?: Record<string, OpenclawPluginEntry>
}

interface OpenclawSettings {
  plugins?: OpenclawPlugins
  [key: string]: unknown
}

/** Thrown by {@link installOpenclaw}/{@link uninstallOpenclaw} when `openclaw.json` exists but cannot be read, isn't parseable JSON, isn't a JSON object at the top level, or holds a `plugins.load.paths` that isn't an array. */
export class OpenclawConfigParseError extends Error {
  /** True when the text only fails because it is JSON5 with unquoted keys, which no parser here reads: install then leaves the file alone and prints what to add. */
  unquotedKeys = false
}

const OPENCLAW_PLUGIN_ID = 'token-goat'

/** An OpenClaw path variable's value when set and non-empty, with a leading `~` expanded as OpenClaw does (https://docs.openclaw.ai/help/environment). */
function openclawEnvPath(name: string): string | undefined {
  const value = process.env[name]
  if (value === undefined || value === '') return undefined
  return path.resolve(value === '~' || value.startsWith('~/') || value.startsWith('~\\') ? path.join(os.homedir(), value.slice(1)) : value)
}

/** `$OPENCLAW_STATE_DIR` when set, else `~/.openclaw`. */
function openclawHomeDir(): string {
  return openclawEnvPath('OPENCLAW_STATE_DIR') ?? path.join(os.homedir(), '.openclaw')
}

/** `$OPENCLAW_CONFIG_PATH` when set, else `openclaw.json` in the state folder. */
export function openclawConfigPath(): string {
  return openclawEnvPath('OPENCLAW_CONFIG_PATH') ?? path.join(openclawHomeDir(), 'openclaw.json')
}

export function openclawPluginPath(): string {
  return path.join(openclawHomeDir(), 'plugins', 'token-goat.ts')
}

/** Sidecar JSON file, written next to the plugin, carrying the absolute path to the token-goat CLI entry that was running at install time (`process.argv[1]`). The plugin has no per-invocation command line to bake this into the way Codex/Copilot's generated hook commands do (OpenClaw loads it once as a module), so `callHook`'s `resolveEntryPath()` reads this file at runtime instead, to invoke that entry directly via `process.execPath` rather than depending on PATH resolution for a bare `token-goat` lookup (mirrors `piEntrySidecarPath` in `./pi_install.js`). */
export function openclawEntrySidecarPath(): string {
  return path.join(path.dirname(openclawPluginPath()), 'token-goat-entry.json')
}

/** Parse `openclaw.json` at `p`. A missing file yields `{}`; when `opts.strict` is true, one that is there but cannot be read, does not parse, or does not have the shape every caller below assumes throws {@link OpenclawConfigParseError}, worded for `opts.command`, instead. */
function readOpenclawConfig(p: string, opts: { strict?: boolean; command?: 'install' | 'uninstall' } = {}): OpenclawSettings {
  const refuse = (problem: string, detail?: string): OpenclawConfigParseError =>
    new OpenclawConfigParseError(
      (opts.command === 'uninstall'
        ? `OpenClaw config file ${echoedValue(p)} is unreadable: it ${problem}. Uninstall left it untouched, along with the plugin it may still load, the plugin's entry sidecar and the file's backups; fix the file and run uninstall again.`
        : `OpenClaw config file ${echoedValue(p)} ${problem}. Fix or back up the file before running install.`) + (detail === undefined ? '' : ` (${detail})`),
    )
  let bytes: Buffer
  try {
    bytes = fs.readFileSync(p)
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code
    // Only an absent file is the "nothing installed yet" case; see install.ts's readSettings.
    if (opts.strict === true && code !== 'ENOENT' && code !== 'ENOTDIR') throw refuse('exists but cannot be read', code ?? extractErrorMessage(e))
    return {}
  }
  // Decoded with the user's own encoding (UTF-8 or Windows-1252), so a legacy byte is not turned into U+FFFD.
  const raw = userConfigText(bytes)
  if (raw === undefined) {
    if (opts.strict === true) throw refuse('exists but is not readable as text')
    return {}
  }
  let parsed: unknown
  try {
    parsed = parseJsonOrJsonc(raw)
  } catch (e) {
    if (opts.strict === true) {
      const failure = refuse('exists but contains invalid JSON', extractErrorMessage(e))
      failure.unquotedKeys = looksLikeUnquotedKeyJson5(raw)
      throw failure
    }
    return {}
  }
  if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
    const settings = parsed as OpenclawSettings
    // A hand-edited config can hold e.g. `"paths": "some/path"` (a bare string) instead of the documented array -- every call site below assumes `plugins.load.paths` is an array (spreads or filters/.some's over it), so a mismatched shape must be caught here rather than silently corrupting a write (string spread splits into characters) or crashing a read (.some/.filter isn't a function on a string/number/object).
    const paths = settings.plugins?.load?.paths
    if (paths !== undefined && !Array.isArray(paths)) {
      if (opts.strict === true) throw refuse("has a 'plugins.load.paths' field that isn't a JSON array")
      delete settings.plugins?.load?.paths
    }
    return settings
  }
  if (opts.strict === true) throw refuse('does not contain a JSON object at the top level')
  return {}
}


export interface OpenclawInstallResult {
  readonly configPath: string
  readonly pluginPath: string
  /** True when both the plugin file and the config entry were already present (no write needed). */
  readonly alreadyInstalled: boolean
  /** What the user must still do by hand, one sentence each: a config key that keeps the plugin off, or the lines to add to a file install could not edit. Empty when the plugin will run. */
  readonly notices: readonly string[]
}

/** Why the user's own config keeps the plugin off; install never edits these keys. */
function blockingNotices(plugins: OpenclawPlugins): string[] {
  const notices: string[] = []
  if (plugins.enabled === false) notices.push('plugins.enabled is false in the OpenClaw config, so OpenClaw loads no plugin: set plugins.enabled to true for token-goat to run.')
  if (Array.isArray(plugins.allow) && !plugins.allow.includes(OPENCLAW_PLUGIN_ID)) notices.push(`plugins.allow in the OpenClaw config does not list ${JSON.stringify(OPENCLAW_PLUGIN_ID)}, so OpenClaw skips the plugin: add ${JSON.stringify(OPENCLAW_PLUGIN_ID)} to plugins.allow.`)
  if (Array.isArray(plugins.deny) && plugins.deny.includes(OPENCLAW_PLUGIN_ID)) notices.push(`plugins.deny in the OpenClaw config lists ${JSON.stringify(OPENCLAW_PLUGIN_ID)}, so OpenClaw skips the plugin: remove ${JSON.stringify(OPENCLAW_PLUGIN_ID)} from plugins.deny.`)
  return notices
}

/** Every file the OpenClaw integration writes; the directories above them are what the created-configs ledger tracks too. */
function openclawArtifactPaths(): string[] {
  return [openclawConfigPath(), openclawPluginPath(), openclawEntrySidecarPath()]
}

export function installOpenclaw(): OpenclawInstallResult {
  return recordCreatedBy(openclawArtifactPaths(), installOpenclawFiles)
}

function installOpenclawFiles(): OpenclawInstallResult {
  const configPath = openclawConfigPath()
  const pluginPath = openclawPluginPath()

  let existingPlugin: string | undefined
  try {
    existingPlugin = fs.readFileSync(pluginPath, 'utf8')
  } catch {
    existingPlugin = undefined
  }
  const pluginChanged = existingPlugin !== OPENCLAW_PLUGIN_SCRIPT

  // strict: true -- a config file that exists but fails to parse must abort before any write, not silently proceed as if it were empty and get clobbered below. Must run before the sidecar write below: writing the sidecar unconditionally, then aborting on a corrupt config, would leave a stray token-goat-entry.json behind despite the install as a whole having failed and the plugin config never having been touched.
  let settings: OpenclawSettings
  let json5Config = false
  try {
    settings = readOpenclawConfig(configPath, { strict: true })
  } catch (e) {
    if (!(e instanceof OpenclawConfigParseError) || !e.unquotedKeys) throw e
    // Unquoted keys: the plugin and sidecar still go in, the config is not touched.
    settings = {}
    json5Config = true
  }

  // process.argv[1] is the absolute path to whichever token-goat entry point launched this install run. Written unconditionally on every successful run past the strict parse above (even when the plugin itself is already up to date) so re-running install after moving/upgrading the token-goat install refreshes a stale sidecar too.
  const entryPath = installEntryPath()
  if (entryPath) {
    ensureDirSync(path.dirname(pluginPath))
    atomicWriteText(openclawEntrySidecarPath(), JSON.stringify({ entryPath }))
  }

  const plugins: OpenclawPlugins = settings.plugins ?? {}
  const loadPaths = [...(plugins.load?.paths ?? [])]
  const entries = { ...(plugins.entries ?? {}) }

  let configChanged = false
  if (json5Config) {
    // Nothing below may edit the file.
  } else if (!loadPaths.some((p) => foldPath(p) === foldPath(pluginPath))) {
    loadPaths.push(pluginPath)
    configChanged = true
  }
  if (!json5Config && entries[OPENCLAW_PLUGIN_ID] === undefined) {
    entries[OPENCLAW_PLUGIN_ID] = { enabled: true }
    configChanged = true
  }
  const notices = json5Config ? [json5Notice(configPath, pluginPath)] : blockingNotices(plugins)

  if (!pluginChanged && !configChanged) {
    return { configPath, pluginPath, alreadyInstalled: !json5Config, notices }
  }

  if (pluginChanged) {
    ensureDirSync(path.dirname(pluginPath))
    atomicWriteText(pluginPath, OPENCLAW_PLUGIN_SCRIPT)
  }

  if (configChanged) {
    settings.plugins = { ...plugins, load: { ...plugins.load, paths: loadPaths }, entries }
    writeSettingsKeepingComments(configPath, settings)
  }

  return { configPath, pluginPath, alreadyInstalled: false, notices }
}

/** What to tell the user when the config holds JSON5 unquoted keys, which cannot be edited without losing text. */
function json5Notice(configPath: string, pluginPath: string): string {
  return (
    `The OpenClaw config ${echoedValue(configPath)} uses unquoted keys, which token-goat cannot edit without losing text, so it was left unchanged. ` +
    `Add ${JSON.stringify(pluginPath)} to plugins.load.paths and add ${JSON.stringify(OPENCLAW_PLUGIN_ID)}: { enabled: true } to plugins.entries by hand; ` +
    `if plugins.allow, plugins.deny or plugins.enabled are set, they must also let ${JSON.stringify(OPENCLAW_PLUGIN_ID)} run.`
  )
}

export function uninstallOpenclaw(): boolean {
  const configPath = openclawConfigPath()
  const pluginPath = openclawPluginPath()
  // Strict, as install reads it, and before the plugin and its sidecar go: a file that is there but cannot be read or parsed may still load the plugin, and one whose `plugins.load.paths` is not an array would lose that field to the rewrite below, so uninstall stops here with the file, the plugin, the sidecar and the file's backups as they were.
  const settings = readOpenclawConfig(configPath, { strict: true, command: 'uninstall' })

  let removed = false

  const plugins = settings.plugins
  if (plugins !== undefined) {
    const loadPaths = plugins.load?.paths
    const entries = plugins.entries

    let configChanged = false

    if (loadPaths !== undefined && loadPaths.some((p) => foldPath(p) === foldPath(pluginPath))) {
      const kept = loadPaths.filter((p) => foldPath(p) !== foldPath(pluginPath))
      if (kept.length > 0) {
        plugins.load = { ...plugins.load, paths: kept }
      } else if (plugins.load !== undefined) {
        delete plugins.load.paths
        if (Object.keys(plugins.load).length === 0) delete plugins.load
      }
      configChanged = true
      removed = true
    }

    if (entries !== undefined && entries[OPENCLAW_PLUGIN_ID] !== undefined) {
      delete entries[OPENCLAW_PLUGIN_ID]
      if (Object.keys(entries).length === 0) delete plugins.entries
      configChanged = true
      removed = true
    }

    if (configChanged) {
      if (Object.keys(plugins).length === 0) {
        delete settings.plugins
      } else {
        settings.plugins = plugins
      }
      writeSettingsKeepingComments(configPath, settings)
    }
  }

  // Last, so a failed config write leaves the plugin the config still names in place.
  try {
    fs.unlinkSync(pluginPath)
    removed = true
  } catch (err) {
    // ENOENT is already gone; any other failure (EACCES) leaves the plugin in place, so it is raised, not hidden.
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
  }

  try {
    fs.unlinkSync(openclawEntrySidecarPath())
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
  }

  // The timestamped backups of this config are token-goat's own litter, so they leave with it.
  removeCreatedBackups(configPath)
  removeCreatedTree(openclawArtifactPaths())

  return removed
}

export function isOpenclawInstalled(): boolean {
  if (!fs.existsSync(openclawPluginPath())) return false
  const settings = readOpenclawConfig(openclawConfigPath())
  const plugins = settings.plugins
  if (plugins === undefined) return false
  const targetFolded = foldPath(openclawPluginPath())
  const hasPath = (plugins.load?.paths ?? []).some((p) => foldPath(p) === targetFolded)
  const hasEntry = plugins.entries?.[OPENCLAW_PLUGIN_ID] !== undefined
  return hasPath && hasEntry
}

/** Is an installed openclaw plugin out of date (unwired, or file or sidecar stale)? Read-only. */
export function isOpenclawRewriteDue(): boolean {
  if (!fs.existsSync(openclawPluginPath())) return false
  return !isOpenclawInstalled() || isSingleFilePluginStale(openclawPluginPath(), openclawEntrySidecarPath(), OPENCLAW_PLUGIN_SCRIPT)
}
