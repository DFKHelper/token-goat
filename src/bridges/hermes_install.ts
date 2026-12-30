/** Hermes Agent install and uninstall writer: shell hooks and the token-goat plugin under Hermes's home. */
import * as fs from 'node:fs'
import * as path from 'node:path'
import { isDeepStrictEqual } from 'node:util'

import { YAML11_SCHEMA, dump as dumpYaml, load as loadYaml } from 'js-yaml'

import { type HookShell, HookCommandRewriteError, hookCommandRewrittenSpan, type WiredHookEntry, refreshHookPointer, splitHookCommand } from '../native_hook.js'
import { registerHookShim, removeHookShimPointer } from '../hook_pointer.js'
import { displaySafeText, firstLineDisplaySafe } from '../paths.js'
import { installEntryPath, UnquotablePathError } from '../process_util.js'
import { userConfigText, writeConfigText } from '../util_config.js'
import { hermesConfigPath, hermesHomeDir } from '../purge.js'
// The Hermes home and config paths live in purge.ts beside the other hosts' config paths; re-exported for existing callers.
export { hermesConfigPath, hermesHomeDir }
import {
  atomicWriteBytes,
  ensureDirSync,
  extractErrorMessage,
  removeFileInScope,
} from '../util.js'
import { writeIfDifferent } from '../util_config.js'
import { backupFile } from '../backup_files.js'
import {
  createdBackupsFor,
  hasCreatedConfig,
  recordCreatedBy,
  removeCreatedBackups,
  removeCreatedTree,
  takeCreatedConfig,
  undoCreatedOnFailure,
} from './created_configs.js'
import { HERMES_HOOK_SCRIPT, hermesHookCommandFor } from './hermes.js'
import { placeHermesEntries, removeHermesEntries } from './hermes_config_edit.js'
import { HERMES_EVENT_TO_TG } from './hermes_hooks.js'
import { hermesPluginSource, HERMES_PLUGIN_YAML, pluginTextWithoutPins } from './hermes_plugin.js'
import { SHIM_FILE } from './shim_common.js'

/** Name the plugin is installed under, the `plugins.enabled` entry, and its directory under `<home>/plugins/`. */
const PLUGIN_NAME = 'token-goat'
/** Seconds per hook entry: the timeout the herm3 probe ran its hooks with (probe_report.md, final config). */
const HOOK_TIMEOUT_SECONDS = 20

type YamlMap = Record<string, unknown>
type HookTable = Record<string, { command: string; timeout: number }[]>

interface HermesPaths {
  configPath: string
  shimPath: string
  pluginDir: string
  pluginYamlPath: string
  pluginInitPath: string
}

/** Outcome of an {@link installHermes} call. */
export interface HermesInstallResult {
  configPath: string
  shimPath: string
  pluginDir: string
  alreadyInstalled: boolean
}

/** Thrown when config.yaml exists but cannot be read as a YAML mapping; nothing is written. */
export class HermesConfigParseError extends Error {
  constructor(configPath: string, reason: string) {
    super(`Hermes config ${configPath} cannot be read as YAML mapping (${reason}); nothing was written.`)
    this.name = 'HermesConfigParseError'
  }
}

/** Thrown before any write when a config.yaml rewrite would lose something; `snippet` is what to paste. */
export class HermesConfigRefusedError extends Error {
  readonly snippet: string
  constructor(configPath: string, snippet: string, action: 'merge' | 'remove', reason: string) {
    const instruction =
      action === 'merge'
        ? 'Merge these hook entries and the plugin name into it by hand:'
        : 'Remove these token-goat hook entries and the plugin name from it by hand:'
    super(`Hermes config ${configPath} ${reason}; nothing was written. ` + `${instruction}\n${snippet}`)
    this.name = 'HermesConfigRefusedError'
    this.snippet = snippet
  }
}

/** Absolute path the Hermes hook shim script is installed to. */
export function hermesHookScriptPath(): string {
  return hermesPaths().shimPath
}
registerHookShim('hermes', hermesHookScriptPath)

function hermesPaths(): HermesPaths {
  const home = hermesHomeDir()
  const pluginDir = path.join(home, 'plugins', PLUGIN_NAME)
  return {
    configPath: hermesConfigPath(),
    shimPath: path.join(home, 'hooks', SHIM_FILE),
    pluginDir,
    pluginYamlPath: path.join(pluginDir, 'plugin.yaml'),
    pluginInitPath: path.join(pluginDir, '__init__.py'),
  }
}

/** A YAML mapping as an object, or undefined for any other value. */
function asMap(value: unknown): YamlMap | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as YamlMap) : undefined
}

/** True when a hook command is the one install wrote for this shim: the shim path appears in it whole. */
function isOurCommand(command: unknown, shimPath: string): boolean {
  if (typeof command !== 'string') return false
  return command.split(shimPath).slice(1).some((after) => after === '' || /^[\s'"]/.test(after))
}

/** What a refused rewrite tells the user to do with `entries`: merge them in, or remove them. */
type Refusal = { action: 'merge' | 'remove'; entries: YamlMap }

/** The token-goat hook entries and plugin name in config: the rows an uninstall removes, shown in a refusal snippet. */
function tokenGoatEntries(configPath: string, config: YamlMap, shimPath: string): YamlMap {
  const hooks: YamlMap = {}
  for (const [event, list] of Object.entries(mapAt(config, 'hooks', configPath))) {
    const ours = Array.isArray(list) ? list.filter((h) => isOurCommand(asMap(h)?.['command'], shimPath)) : []
    if (ours.length > 0) hooks[event] = ours
  }
  const listed: unknown = asMap(config['plugins'])?.['enabled']
  const entries: YamlMap = {}
  if (Array.isArray(listed) && listed.includes(PLUGIN_NAME)) entries['plugins'] = { enabled: [PLUGIN_NAME] }
  if (Object.keys(hooks).length > 0) entries['hooks'] = hooks
  return entries
}

/** A top-level mapping key: absent or null reads as empty; any other non-mapping is refused, never overwritten. */
function mapAt(config: YamlMap, key: string, configPath: string): YamlMap {
  const value = config[key]
  if (value === undefined || value === null) return {}
  const map = asMap(value)
  if (map === undefined) throw new HermesConfigParseError(configPath, `${key} is not a mapping`)
  return map
}

/** The config.yaml text: the one read of the file, shared by parsing, the comment and date check, and uninstall's byte comparison. */
function readConfigText(configPath: string): string {
  if (!fs.statSync(configPath).isFile()) throw new HermesConfigParseError(configPath, 'not a regular file')
  // Decoded with the user's own encoding (UTF-8 or Windows-1252), so a legacy byte is not turned into U+FFFD.
  const text = userConfigText(fs.readFileSync(configPath))
  if (text === undefined) throw new HermesConfigParseError(configPath, 'not readable as text')
  return text
}

/** True when every line is blank or a comment: js-yaml refuses such a text as empty input, and Hermes reads it as no settings. */
function holdsNoYaml(text: string): boolean {
  return text.split(/\r?\n/).every((line) => /^\s*(#|$)/.test(line))
}

/** Parse config.yaml. A missing, blank or comment-only file is an empty mapping; one that does not parse is an error. */
function readConfig(configPath: string): YamlMap {
  if (!fs.existsSync(configPath)) return {}
  let parsed: unknown
  try {
    const text = readConfigText(configPath)
    if (holdsNoYaml(text)) return {}
    parsed = loadYaml(text)
  } catch (err) {
    throw new HermesConfigParseError(configPath, firstLineDisplaySafe(extractErrorMessage(err)))
  }
  if (parsed === undefined || parsed === null) return {}
  const map = asMap(parsed)
  if (map === undefined) throw new HermesConfigParseError(configPath, 'top level is not a mapping')
  return map
}

/** Every token-goat entry removed, then `desired` hook entries and the plugin name added when given. */
function rebuildConfig(configPath: string, config: YamlMap, shimPath: string, desired?: HookTable): YamlMap {
  const hooks: YamlMap = {}
  for (const [event, list] of Object.entries(mapAt(config, 'hooks', configPath))) {
    const rest: unknown = Array.isArray(list) ? list.filter((h) => !isOurCommand(asMap(h)?.['command'], shimPath)) : list
    if (!Array.isArray(rest) || rest.length > 0) hooks[event] = rest
  }
  for (const [event, entries] of Object.entries(desired ?? {})) {
    const current = hooks[event] ?? []
    if (!Array.isArray(current)) throw new HermesConfigParseError(configPath, `hooks.${event} is not a list`)
    hooks[event] = [...current, ...entries]
  }
  const plugins = { ...mapAt(config, 'plugins', configPath) }
  const current = plugins['enabled']
  if (current !== undefined && current !== null && !Array.isArray(current)) {
    throw new HermesConfigParseError(configPath, 'plugins.enabled is not a list')
  }
  const listed: unknown[] = Array.isArray(current) ? current : []
  const enabled = desired
    ? listed.includes(PLUGIN_NAME)
      ? listed
      : [...listed, PLUGIN_NAME]
    : listed.filter((name) => name !== PLUGIN_NAME)
  if (enabled.length > 0) plugins['enabled'] = enabled
  else delete plugins['enabled']
  const out: YamlMap = { ...config }
  if (Object.keys(hooks).length > 0) out['hooks'] = hooks
  else delete out['hooks']
  if (Object.keys(plugins).length > 0) out['plugins'] = plugins
  else delete out['plugins']
  return out
}

/** Hook entries for each Hermes event, each command built by hermesHookCommandFor for its token-goat event. */
function desiredHooks(shimPath: string, opts: { sync?: boolean } = {}): HookTable {
  const table: HookTable = {}
  for (const [hermesEvent, tgEvent] of HERMES_EVENT_TO_TG) {
    const command = hermesHookCommandFor(shimPath, tgEvent, opts)
    // Windows runs the hook through cmd.exe, which rewrites a %NAME% pair before it reads quotes.
    const span = process.platform === 'win32' ? hookCommandRewrittenSpan(command, 'cmd') : undefined
    if (span !== undefined) {
      throw new HookCommandRewriteError(
        `Hermes runs hook commands through cmd.exe, which rewrites ${span} before it reads quotes. ` +
          'Move the path that holds it to one without a %...% pair, then run install again. Nothing was written.',
      )
    }
    table[hermesEvent] = [{ command, timeout: HOOK_TIMEOUT_SECONDS }]
  }
  return table
}

/** Throws what install throws for a hook command Hermes cannot carry, with no write (no native copy synced). */
export function assertHermesHookCommandsCarryable(): void {
  desiredHooks(hermesPaths().shimPath, { sync: false })
}

/** Any comment in the text: a `#` outside a quoted scalar, at line start or after whitespace. */
function hasComment(text: string): boolean {
  return text.split(/\r?\n/).some(lineHasComment)
}

// limit: a block scalar's ' #' refuses; revisit-when: a comment-keeping YAML parser is a dependency.
function lineHasComment(line: string): boolean {
  let quote = ''
  let flow = 0
  for (let i = 0; i < line.length; i += 1) {
    const ch = line.charAt(i)
    if (quote === '"') {
      if (ch === '\\') i += 1
      else if (ch === '"') quote = ''
    } else if (quote === "'") {
      if (ch !== "'") continue
      if (line.charAt(i + 1) === "'") i += 1
      else quote = ''
    } else if (ch === '#' && (i === 0 || /\s/.test(line.charAt(i - 1)))) {
      return true
    } else if ((ch === '[' || ch === '{') && /(^|[:[{,]|^\s*-|\s-)\s*$/.test(line.slice(0, i))) {
      flow += 1
    } else if ((ch === ']' || ch === '}') && flow > 0) {
      flow -= 1
    } else if ((ch === '"' || ch === "'") && quoteOpens(line.slice(0, i), flow > 0)) {
      quote = ch
    }
  }
  return false
}

/** A quote opens a scalar at the start of a value (a line start, after a key colon or a sequence dash), and after `,`, `[` or `{` only inside an open flow collection. */
function quoteOpens(prefix: string, inFlow: boolean): boolean {
  if (/(^|:\s|^\s*-\s|\s-\s)\s*$/.test(prefix)) return true
  return inFlow && /[[{,]\s*$/.test(prefix)
}

/** True when `text` holds an integer past 2^53, which js-yaml reads as a rounded number: a dump rewrite would write the rounded digits, so such a file takes the line edit, which keeps every line the user wrote. */
function holdsUnsafeInteger(text: string): boolean {
  if (holdsNoYaml(text)) return false
  try {
    const seen = new Set<object>()
    const walk = (value: unknown): boolean => {
      if (typeof value === 'number') return Number.isInteger(value) && !Number.isSafeInteger(value)
      if (typeof value !== 'object' || value === null || seen.has(value)) return false
      seen.add(value)
      return Object.values(value).some(walk)
    }
    return walk(loadYaml(text))
  } catch {
    return false
  }
}

/** Why a line edit could not be made: a comment or a too-large integer is what kept the rewrite from being safe. */
function lineEditRefusal(original: string): string {
  return hasComment(original) ? 'has comments a rewrite would drop' : 'has an integer too large for a number, which a rewrite would round'
}

/** True when a parse and dump of `text` gives Hermes other values: Python's YAML 1.1 reads a plain date, yes, no, on or 1:30 as typed, and the dump writes each as a quoted string. A text YAML 1.1 cannot parse here, such as one with a date as a key, counts as re-typed. */
function rewriteRetypes(text: string): boolean {
  if (holdsNoYaml(text)) return false
  try {
    const dumped = dumpYaml(loadYaml(text), { lineWidth: -1 })
    return !isDeepStrictEqual(loadYaml(text, { schema: YAML11_SCHEMA }), loadYaml(dumped, { schema: YAML11_SCHEMA }))
  } catch {
    return true
  }
}

/** Refuse before a rewrite that would drop a comment, change a value, or change a value's type. */
function assertRewriteKeepsComments(configPath: string, next: YamlMap, refusal: Refusal): void {
  const dumped = dumpYaml(next, { lineWidth: -1 })
  const reparsed = asMap(loadYaml(dumped))
  const valuesKept = reparsed !== undefined && JSON.stringify(reparsed) === JSON.stringify(next)
  const original = fs.existsSync(configPath) ? readConfigText(configPath) : ''
  let reason: string | undefined
  if (hasComment(original)) reason = 'has comments a rewrite would drop'
  else if (!valuesKept) reason = 'has values a rewrite would change'
  else if (rewriteRetypes(original)) reason = 'has an unquoted value, such as a date, yes or no, that a rewrite would re-type'
  if (reason === undefined) return
  const snippet = dumpYaml(refusal.entries, { lineWidth: -1 })
  throw new HermesConfigRefusedError(configPath, snippet, refusal.action, reason)
}

/** The config without token-goat's rows, and those rows: what an install strips before it places `desired`. */
function installBase(configPath: string, config: YamlMap, shimPath: string): { stripped: YamlMap; ours: YamlMap } {
  return {
    stripped: rebuildConfig(configPath, config, shimPath),
    ours: tokenGoatEntries(configPath, config, shimPath),
  }
}

/** The config text install writes for `next`. A file with comments takes a line edit that keeps every line; any other takes the dump rewrite, checked for dropped values. */
function installConfigText(configPath: string, next: YamlMap, desired: HookTable, base: { stripped: YamlMap; ours: YamlMap }): string {
  const original = fs.existsSync(configPath) ? readConfigText(configPath) : ''
  if (hasComment(original) || holdsUnsafeInteger(original)) {
    // Earlier token-goat entries come out first, so a changed entry is replaced, not duplicated. A plugin name already listed stays where the user has it, so only the hook rows come out.
    const cleared = Object.keys(base.ours).length > 0
      ? removeHermesEntries(original, 'plugins' in base.ours ? { ...base.stripped, plugins: next['plugins'] } : base.stripped, asMap(base.ours['hooks']) ?? {}, undefined)
      : original
    const placed = cleared === undefined ? undefined : placeHermesEntries(cleared, next, desired, PLUGIN_NAME)
    if (placed !== undefined) return placed
    throw new HermesConfigRefusedError(
      configPath,
      dumpYaml({ plugins: { enabled: [PLUGIN_NAME] }, hooks: desired }, { lineWidth: -1 }),
      'merge',
      lineEditRefusal(original),
    )
  }
  assertRewriteKeepsComments(configPath, next, { action: 'merge', entries: { plugins: { enabled: [PLUGIN_NAME] }, hooks: desired } })
  return dumpYaml(next, { lineWidth: -1 })
}

/** The config text uninstall writes for `stripped`: a comment-bearing file loses only token-goat's lines, any other takes the dump rewrite checked for dropped values. */
function uninstallConfigText(configPath: string, stripped: YamlMap, ours: YamlMap): string {
  const original = readConfigText(configPath)
  if (hasComment(original) || holdsUnsafeInteger(original)) {
    const removed = removeHermesEntries(original, stripped, asMap(ours['hooks']) ?? {}, 'plugins' in ours ? PLUGIN_NAME : undefined)
    if (removed !== undefined) return removed
    throw new HermesConfigRefusedError(configPath, dumpYaml(ours, { lineWidth: -1 }), 'remove', lineEditRefusal(original))
  }
  assertRewriteKeepsComments(configPath, stripped, { action: 'remove', entries: ours })
  return dumpYaml(stripped, { lineWidth: -1 })
}

function installHermesFiles(paths: HermesPaths): HermesInstallResult {
  const desired = desiredHooks(paths.shimPath)
  const config = readConfig(paths.configPath)
  const next = rebuildConfig(paths.configPath, config, paths.shimPath, desired)
  const configChanged = JSON.stringify(next) !== JSON.stringify(config)
  const base = installBase(paths.configPath, config, paths.shimPath)
  const configText = configChanged ? installConfigText(paths.configPath, next, desired, base) : ''

  const filesChanged = writeHermesFiles(paths)
  if (configChanged) {
    ensureDirSync(path.dirname(paths.configPath))
    backupFile(paths.configPath)
    writeConfigText(paths.configPath, configText)
  }
  return {
    configPath: paths.configPath,
    shimPath: paths.shimPath,
    pluginDir: paths.pluginDir,
    alreadyInstalled: !configChanged && !filesChanged,
  }
}

/** Writes the shim, the plugin manifest and the plugin's `__init__.py`; true when any of them changed. */
function writeHermesFiles(paths: HermesPaths): boolean {
  // writeIfDifferent creates each file's directory before it writes, so no ensureDirSync is needed here.
  const shimChanged = writeIfDifferent(paths.shimPath, HERMES_HOOK_SCRIPT, true)
  const yamlChanged = writeIfDifferent(paths.pluginYamlPath, HERMES_PLUGIN_YAML, true)
  // Pin the plugin to the Node binary and token-goat entry running this install, as the hook command pins its entry.
  const initChanged = writeIfDifferent(paths.pluginInitPath, pinnedPluginSource(), true)
  return shimChanged || yamlChanged || initChanged
}

/** Rewrites the shim and plugin files, not config.yaml: a repair cannot re-add an entry the user removed. */
export function refreshHermesFiles(): boolean {
  const changed = writeHermesFiles(hermesPaths())
  // The shim is written by now, so the copy beside it is named as a shim the pointer can resolve through.
  refreshHookPointer(installEntryPath())
  return changed
}

/** Install the Hermes integration: the shim, the plugin files, and token-goat's entries in config.yaml. */
export function installHermes(): HermesInstallResult {
  const paths = hermesPaths()
  const targets = [paths.configPath, paths.shimPath, paths.pluginYamlPath, paths.pluginInitPath]
  const result = recordCreatedBy(targets, () => undoCreatedOnFailure(targets, () => installHermesFiles(paths)))
  // Refresh once the shim is kept: a copy reaches only existing shims, and a rolled-back shim is never named.
  refreshHookPointer(installEntryPath())
  return result
}

/** Delete a file the install created, whatever it holds now, and forget it; true when removed. */
function removeCreatedFile(file: string): boolean {
  if (!hasCreatedConfig(file)) return false
  const removed = fs.existsSync(file) && removeFileInScope(file)
  // The created record stays while the file is there, so a retry after a refused delete still removes it.
  if (!fs.existsSync(file)) takeCreatedConfig(file)
  return removed
}

/** The config text install wrote over the pre-install backup, or undefined when desiredHooks refuses the shim path. */
function installedConfigText(paths: HermesPaths, backup: string): string | undefined {
  try {
    const desired = desiredHooks(paths.shimPath, { sync: false })
    const config = readConfig(backup)
    // A backup that already holds token-goat rows is no pre-install copy: restoring it would bring them back while the shim they call is deleted.
    if (Object.keys(tokenGoatEntries(backup, config, paths.shimPath)).length > 0) return undefined
    return installConfigText(backup, rebuildConfig(backup, config, paths.shimPath, desired), desired, installBase(backup, config, paths.shimPath))
  } catch {
    return undefined
  }
}

// Python's bytecode name for a module: <module>.cpython-<version>[.opt-<level>].pyc
const PYTHON_BYTECODE = /^[\w-]+\.cpython-\d+(\.opt-\d+)?\.pyc$/

/** Remove only Python's bytecode from __pycache__, so a user file there stays; true when one went. */
function removePluginCache(pluginDir: string): boolean {
  const cache = path.join(pluginDir, '__pycache__')
  if (!fs.existsSync(cache)) return false
  let removed = false
  for (const name of fs.readdirSync(cache)) {
    if (PYTHON_BYTECODE.test(name) && removeFileInScope(path.join(cache, name))) removed = true
  }
  if (fs.readdirSync(cache).length === 0) fs.rmdirSync(cache)
  return removed
}

/** Leave every backup of an unrestored config in place and name them on stderr, so the user can put the original back by hand. */
function keepConfigBackups(configPath: string): void {
  const kept = createdBackupsFor(configPath).filter((b) => fs.existsSync(b))
  if (kept.length === 0) return
  process.stderr.write(`Hermes config ${displaySafeText(configPath)} was not restored to its pre-install bytes; uninstall kept its backups: ${kept.map(displaySafeText).join(', ')}\n`)
}

/** Remove the Hermes integration. config.yaml returns to its pre-install bytes only when it still holds exactly what install wrote; otherwise only token-goat's entries are stripped, so keys the user added after install stay. */
export function uninstallHermes(): boolean {
  const paths = hermesPaths()
  const backup = hasCreatedConfig(paths.configPath)
    ? undefined
    : createdBackupsFor(paths.configPath).find((b) => fs.existsSync(b))
  const current = fs.existsSync(paths.configPath) ? readConfigText(paths.configPath) : undefined
  let configChanged = false
  let configRestored = false
  // Only a backup without token-goat rows is restored (installedConfigText gives none for one that holds them).
  if (backup !== undefined && current !== undefined && current === installedConfigText(paths, backup)) {
    const restored = fs.readFileSync(backup)
    configChanged = !restored.equals(Buffer.from(current, 'utf8'))
    atomicWriteBytes(paths.configPath, restored, { flush: true })
    configRestored = true
  } else if (fs.existsSync(paths.configPath)) {
    const config = readConfig(paths.configPath)
    const ours = tokenGoatEntries(paths.configPath, config, paths.shimPath)
    // Only a config holding a token-goat row is rewritten, so one without keeps its bytes.
    if (Object.keys(ours).length > 0) {
      const stripped = rebuildConfig(paths.configPath, config, paths.shimPath)
      const text = uninstallConfigText(paths.configPath, stripped, ours)
      backupFile(paths.configPath)
      writeConfigText(paths.configPath, text)
      configChanged = true
    }
  }
  const shimRemoved = removeCreatedFile(paths.shimPath)
  removeHookShimPointer([paths.shimPath])
  const yamlRemoved = removeCreatedFile(paths.pluginYamlPath)
  const initRemoved = removeCreatedFile(paths.pluginInitPath)
  // A config that was not restored keeps its backups: the first one holds the user's pre-install bytes, the only copy once the config is stripped.
  if (backup !== undefined && !configRestored) keepConfigBackups(paths.configPath)
  else removeCreatedBackups(paths.configPath)
  const cacheRemoved = removePluginCache(paths.pluginDir)
  // Backups of the shim and plugin files held only token-goat's own older copies; they go before the folders they sit in.
  for (const file of [paths.shimPath, paths.pluginYamlPath, paths.pluginInitPath]) removeCreatedBackups(file)
  removeCreatedTree([paths.configPath, paths.pluginDir, path.dirname(paths.shimPath)])
  return configChanged || shimRemoved || yamlRemoved || initRemoved || cacheRemoved
}

/** The plugin's `__init__.py` as this process writes it: pinned to the Node binary and token-goat entry running it. */
function pinnedPluginSource(): string {
  return hermesPluginSource({ node: process.execPath, entry: installEntryPath() ?? '' })
}

// limit: 1 MiB per own file read whole; revisit-when: a shipped Hermes shim or plugin file passes 1 MiB.
const OWN_FILE_MAX_BYTES = 1024 * 1024

/** The UTF-8 text of `file`, or undefined when it cannot be read or is over the size cap: the one reader the presence checks share. */
function readOwnText(file: string): string | undefined {
  try {
    if (fs.statSync(file).size > OWN_FILE_MAX_BYTES) return undefined
    return fs.readFileSync(file, 'utf-8')
  } catch {
    return undefined
  }
}

/** Whether `file` holds exactly `text`. The size check runs first so a file of another size is never read whole. */
function fileHolds(file: string, text: string): boolean {
  try {
    if (fs.statSync(file).size !== Buffer.byteLength(text)) return false
    return readOwnText(file) === text
  } catch {
    return false
  }
}

/** Whether `__init__.py` holds `text` apart from its pins, so another node or entry still reads as current. */
function pluginHolds(file: string, text: string): boolean {
  const current = readOwnText(file)
  return current !== undefined && pluginTextWithoutPins(current) === pluginTextWithoutPins(text)
}

/** What `doctor` and the leftover check read: the shim, the token-goat hook commands config.yaml wires, and the plugin's files and enabled entry. `filesCurrent` is true only when the shim and plugin files hold this build's text, the plugin's pin lines aside. Read only. */
export interface HermesStatus {
  shimPath: string
  shimPresent: boolean
  hookCommands: string[]
  pluginDir: string
  pluginPresent: boolean
  pluginEnabled: boolean
  filesCurrent: boolean
  configPath: string
}

/** Read the Hermes integration's current state; a config.yaml that exists but does not parse throws {@link HermesConfigParseError}. */
export function hermesStatus(): HermesStatus {
  const paths = hermesPaths()
  const config = readConfig(paths.configPath)
  const hooks = asMap(config['hooks']) ?? {}
  const hookCommands: string[] = []
  for (const list of Object.values(hooks)) {
    if (!Array.isArray(list)) continue
    for (const entry of list) {
      const command: unknown = asMap(entry)?.['command']
      if (typeof command === 'string' && isOurCommand(command, paths.shimPath)) hookCommands.push(command)
    }
  }
  const plugins = asMap(config['plugins']) ?? {}
  const enabled: unknown = plugins['enabled']
  return {
    shimPath: paths.shimPath,
    shimPresent: fs.existsSync(paths.shimPath),
    hookCommands,
    pluginDir: paths.pluginDir,
    pluginPresent: fs.existsSync(paths.pluginYamlPath) && fs.existsSync(paths.pluginInitPath),
    pluginEnabled: Array.isArray(enabled) && enabled.includes(PLUGIN_NAME),
    filesCurrent: fileHolds(paths.shimPath, HERMES_HOOK_SCRIPT)
      && fileHolds(paths.pluginYamlPath, HERMES_PLUGIN_YAML)
      && pluginHolds(paths.pluginInitPath, pinnedPluginSource()),
    configPath: paths.configPath,
  }
}

/** Is any token-goat hook, the shim or the plugin still on disk? An unparseable config.yaml counts as installed, so uninstall names it instead of hiding it. */
export function isHermesInstalled(): boolean {
  try {
    const status = hermesStatus()
    return status.hookCommands.length > 0 || status.shimPresent || status.pluginPresent
  } catch (err) {
    if (err instanceof HermesConfigParseError) return true
    throw err
  }
}

/** The token-goat hook entries config.yaml wires, in the shape the doctor's native-wiring check reads. An unparseable config.yaml has none to read; doctor reports that file separately. */
export function wiredHermesHookWords(): { entries: WiredHookEntry[]; refusal?: string } {
  let commands: string[]
  try {
    commands = hermesStatus().hookCommands
  } catch (err) {
    if (err instanceof HermesConfigParseError) return { entries: [] }
    throw err
  }
  // No wired entry means no Hermes row: returning here keeps doctor's output for a machine without Hermes unchanged.
  if (commands.length === 0) return { entries: [] }
  const shimPath = hermesPaths().shimPath
  const shell: HookShell = process.platform === 'win32' ? 'cmd' : 'sh'
  let expected: Set<string>
  try {
    expected = new Set([...HERMES_EVENT_TO_TG.values()].map((tgEvent) => hermesHookCommandFor(shimPath, tgEvent, { sync: false })))
  } catch (err) {
    // A home path the command cannot hold leaves nothing to compare; doctor reports it instead of throwing.
    if (err instanceof HookCommandRewriteError || err instanceof UnquotablePathError) {
      return { entries: [], refusal: err.message }
    }
    throw err
  }
  return { entries: commands.map((command) => ({ words: splitHookCommand(command, shell), current: expected.has(command) })) }
}
