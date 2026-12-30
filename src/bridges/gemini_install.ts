/** Gemini CLI install / uninstall writer. `token-goat install --gemini` writes hook entries into `~/.gemini/settings.json` in addition to the base Claude Code install (see README's "Gemini CLI users" section). This module only ever touches that one file -- the base Claude Code writer in `../install.ts` is unaffected and is always run separately by the caller, exactly like `../bridges/codex_install.ts`'s `installCodex` and `./pi_install.ts`'s `installPi`. Gemini CLI's own hook config (verified against https://geminicli.com/docs/hooks/reference/) uses the same `hooks: Record<Event, Array<{ matcher?, hooks: [...] }>>` shape Claude Code's own `settings.json` uses (see `HookMatcherGroup`/`HookCommandEntry` in `../install.ts`), just under different event keys and with tool-name matchers that are genuine regexes (Gemini docs: "matchers are Regular Expressions" for `BeforeTool`/`AfterTool`; the lifecycle event `PreCompress` takes no matcher and fires on every occurrence). No shim script is needed the way Codex's strict `additionalProperties: false` schemas require one: Gemini's hook command invokes `token-goat hook <event>` directly, without any response reshaping. This was re-verified directly against the raw `docs/hooks/reference.md` in google-gemini/gemini-cli on GitHub (2026-07-09, gemini CLI itself not installed on this machine): a `BeforeTool` deny accepts `{"decision":"deny"|"block","reason":"..."}` at the top level with no `hookSpecificOutput` wrapper -- exactly what `serializeOutput` (`../hook_registry.ts`) already emits for every deny on every harness, "block" being a documented alias for "deny". See `tests/relay.test.ts`'s "relay Gemini deny wire format" suite, which exercises this against a real production deny handler (hooks_mcp.ts's MCP-call dedup) through the real `relay()` path rather than assuming it. It is invoked via the absolute Node binary (`process.execPath`) and the running token-goat entry path (`process.argv[1]`), not a bare `token-goat` command -- {@link geminiHookCommand} -- for the same reason `hookCommandFor` in `./codex_install.ts` and `./copilot_cli_install.ts` do: a global npm install on Windows resolves `token-goat` to a `.cmd`/`.ps1` shim, which a `command`-type hook spawned without `shell: true` cannot exec, and Gemini's own hook runner is not documented to set that. `relay.ts`'s `harnessForNormalization()` routes the resulting `token-goat hook` subprocess to `normalizePayload(..., 'gemini')` whenever it inherits Gemini CLI's own environment (`GEMINI_API_KEY` / `GOOGLE_API_KEY`, via `detectHarness()`), which is what actually translates Gemini's snake_case tool names to token-goat's canonical ones at runtime -- this module only has to get the *installed command* right. Event -> internal-tool coverage is derived from {@link GEMINI_TOOL_NAME_MAP} (`../hooks_cli.ts`, exported so both the runtime payload normalizer and this installer share one source of truth) grouped by which internal tool actually has a registered `pre_tool_use`/`post_tool_use` handler -- queried live from {@link toolMatcherFor} (`../hook_registry.ts`) rather than a hand-maintained list. A hand-maintained list is exactly what went stale twice here already: Gemini's `glob` tool name mapped to `Glob`, which gained pre/post handlers in hooks_glob.ts on 2026-07-18, seven weeks after the original hardcoded set was written and silently missed the addition; a hardcoded set also once excluded `WebSearch` entirely, forcing google_web_search through the unrelated WebFetch handler as a workaround (see GEMINI_TOOL_NAME_MAP's `google_web_search` entry in `../hooks_cli.ts`) since that was the only web-ish name the old set allowed. Deriving from the live registry the same way `../install.ts` already narrows Claude Code's own matcher makes the next missed handler mechanically impossible instead of merely tested for -- see `registeredInternalTools` below. This depends on every hook handler module already being imported (side effect of `../relay.ts`) before this module's install/uninstall functions run; `cmdInstall` in `../cli_install.ts` is responsible for that, exactly as it is for `../install.ts`'s own narrowing. A corrupt-but-recoverable `settings.json` (exists but fails to parse) must never be silently clobbered -- {@link installGemini} throws {@link GeminiSettingsParseError} before any write in that case, mirroring the `SettingsParseError` / `CodexConfigParseError` strict-mode guards in `../install.ts` / `./codex_install.ts`. */

import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { GEMINI_TOOL_NAME_MAP } from '../hooks_cli.js'
import { toolMatcherFor } from '../hook_registry.js'
import { anchoredMarkerPattern, finishHookUninstall } from '../install.js'
import { surroundedNativeHook } from '../plain_hook_command.js'
import type { HookEventName } from '../types.js'
import { recordCreatedBy, removeCreatedTree } from './created_configs.js'
import { escapeRegExp, extractErrorMessage, quoteShellPath } from '../util.js'
import { stripOwnHooksFromMap, stripStaleGroupHooks } from '../util_config.js'
import { installEntryPath, POWERSHELL_EXIT_SUFFIX, powershellHookLine, quotePowershellPath } from '../process_util.js'
import { parseJsonOrJsonc } from '../jsonc_text.js'
import { writeSettingsKeepingComments } from './commented_settings.js'
import { userConfigText } from '../util_config.js'
import { groupHasTokenGoat } from './matcher_group.js'
import { echoedValue } from '../hint_suggestion_guard.js'

/** Marker substring identifying a legacy (pre exec-path-hardening) bare `token-goat hook <event>` command -- still recognized so an older install remains detectable/removable, but no longer written by {@link geminiHookCommand}. */
const GEMINI_LEGACY_COMMAND_MARKER = 'token-goat hook'

/** Gemini CLI's own hook event keys that token-goat wires (README "Gemini CLI users"). */
const GEMINI_HOOK_EVENTS = ['BeforeTool', 'AfterTool', 'PreCompress', 'SessionStart'] as const
type GeminiHookEvent = (typeof GEMINI_HOOK_EVENTS)[number]

/** Gemini event key -> the internal event arg passed to `token-goat hook`. */
const GEMINI_EVENT_ARG: Record<GeminiHookEvent, string> = {
  BeforeTool: 'pre_tool_use',
  AfterTool: 'post_tool_use',
  PreCompress: 'pre_compact',
  SessionStart: 'session_start',
}

/** Internal tool names (`Bash`, `Read`, ...) with at least one plain `toolName`-filtered handler registered for `eventName`, read live from {@link toolMatcherFor}'s anchored `^Name$` alternation rather than a hand-maintained list -- see this file's header docblock for the two prior staleness incidents (Glob, WebSearch) that motivated dropping the hand-maintained sets entirely, and a third (Write missing from pre_tool_use, Grep missing from post_tool_use) found the same way once this function replaced them: both sets' own comments claimed "Write/Edit have no pre-hook" and "Grep has no post-hook registered", which were true when written and false by the time hooks_write.ts and hooks_grep.ts's registerHook calls landed. `toolMatcherFor` also emits non-name fragments for pattern-based handlers (e.g. `^mcp__` for the MCP dedup/browser-image/screenshot handlers), which the `^[A-Za-z]+$`-anchored extraction below correctly excludes: Gemini's own tool-name map has no MCP-shaped entries to gate in the first place. */
function registeredInternalTools(eventName: HookEventName): ReadonlySet<string> {
  const matcher = toolMatcherFor(eventName)
  const names = new Set<string>()
  if (matcher === null) return names
  for (const part of matcher.split('|')) {
    const match = /^\^([A-Za-z]+)\$$/.exec(part)
    if (match?.[1] !== undefined) names.add(match[1])
  }
  return names
}

/** One `type: "command"` hook entry as Gemini's settings.json stores it. */
interface GeminiHookEntry {
  type: string
  command: string
  [key: string]: unknown
}

/** One matcher group under a Gemini hook event array. */
interface GeminiMatcherGroup {
  matcher?: string
  hooks?: GeminiHookEntry[]
}

/** The settings.json shape read/written; unknown top-level keys are preserved verbatim. */
interface GeminiSettings {
  hooks?: Record<string, GeminiMatcherGroup[]>
  [key: string]: unknown
}

/** Thrown by {@link installGemini}/{@link uninstallGemini} when `settings.json` exists but cannot be read, isn't parseable JSON, or isn't a JSON object at the top level. A caller about to write the file must let this propagate rather than silently proceeding as if the file were empty -- otherwise a single JSON typo in the user's settings gets clobbered on write, or its backups are deleted while it still holds token-goat's hooks. */
export class GeminiSettingsParseError extends Error {}

/** Absolute path to `~/.gemini/settings.json`, or `$GEMINI_CLI_HOME/.gemini/settings.json` when that variable is set and non-empty (Gemini CLI's documented root for its user-level config, https://github.com/google-gemini/gemini-cli/blob/main/docs/reference/configuration.md). */
export function geminiSettingsPath(): string {
  const root = process.env['GEMINI_CLI_HOME']
  return path.join(root !== undefined && root !== '' ? path.resolve(root) : os.homedir(), '.gemini', 'settings.json')
}

/** Parse `settings.json` at `p`. A missing file yields `{}` -- the legitimate "nothing installed yet" case. When `opts.strict` is true, a file that *exists* but cannot be read, fails to parse, or whose top level isn't a JSON object throws {@link GeminiSettingsParseError} instead of returning `{}`, so a caller about to overwrite or strip the file can tell "genuinely empty" apart from "corrupt, do not touch"; `opts.command` names the command the message tells the user to run again. Non-strict (read-only) callers keep the lenient `{}` fallback. */
function readGeminiSettings(p: string, opts: { strict?: boolean; command?: 'install' | 'uninstall' } = {}): GeminiSettings {
  const refuse = (problem: string, detail?: string): GeminiSettingsParseError =>
    new GeminiSettingsParseError(
      (opts.command === 'uninstall'
        ? `Gemini settings file ${echoedValue(p)} is unreadable: it ${problem}. Uninstall left it and its backups untouched; fix the file and run uninstall again.`
        : `Gemini settings file ${echoedValue(p)} ${problem}. Fix or back up the file before running install.`) + (detail === undefined ? '' : ` (${detail})`),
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
    parsed = parseJsonOrJsonc(raw, { allowTrailingComma: false })
  } catch (e) {
    if (opts.strict === true) throw refuse('exists but contains invalid JSON', extractErrorMessage(e))
    return {}
  }
  if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
    return parsed as GeminiSettings
  }
  if (opts.strict === true) throw refuse('does not contain a JSON object at the top level')
  return {}
}

/** True when `command` is the legacy bare `token-goat hook <event>` invocation. */
const GEMINI_LEGACY_MARKER_PATTERN = anchoredMarkerPattern(GEMINI_LEGACY_COMMAND_MARKER)

/** Shape of the current exec-path-hardened invocation {@link geminiHookCommand} writes: a quoted absolute Node binary, a quoted absolute token-goat entry path (captured), and a trailing `hook <event>` call for one of the events this bridge wires. Matching this shape alone is NOT sufficient to identify the command as token-goat's own -- see {@link GEMINI_ENTRY_PATH_MARKER_PATTERN}. */
const GEMINI_COMMAND_PATTERN = /^"([^"]+)"\s+"([^"]+)"\s+hook\s+(?:pre_tool_use|post_tool_use|pre_compact|session_start)(?:\s+--harness\s+gemini)?$/

/** The Windows form {@link geminiHookCommand} writes: a PowerShell call (`& '<node>' '<entry>' hook <event>`) plus the exit suffix, captured as node and entry. */
const GEMINI_POWERSHELL_COMMAND_PATTERN = new RegExp(
  `^& '((?:[^']|'')+)' '((?:[^']|'')+)' hook\\s+(?:pre_tool_use|post_tool_use|pre_compact|session_start)(?:\\s+--harness\\s+gemini)?${escapeRegExp(POWERSHELL_EXIT_SUFFIX)}$`,
)

/** The node binary and entry script a Gemini hook command runs, in either form, or undefined for the legacy bare command. */
function parseGeminiCommand(command: string): { node: string; entry: string; powershell: boolean } | undefined {
  const ps = GEMINI_POWERSHELL_COMMAND_PATTERN.exec(command)
  if (ps) return { node: ps[1]?.replace(/''/g, "'") ?? '', entry: ps[2]?.replace(/''/g, "'") ?? '', powershell: true }
  const quoted = GEMINI_COMMAND_PATTERN.exec(command)
  return quoted ? { node: quoted[1] ?? '', entry: quoted[2] ?? '', powershell: false } : undefined
}

/** Literal marker identifying token-goat's own entry path: this package's name (`package.json`'s `name`/`bin` key, e.g. `dist/token-goat.mjs`). Any install layout -- a local dev checkout, a global `npm install -g`, or an install as another project's dependency -- places the entry script under an npm `node_modules/token-goat/...` directory (or, in this repo's own checkout, a path that itself contains a `token-goat` segment), so requiring this substring in the captured entry-path segment (anchored the same way {@link GEMINI_LEGACY_MARKER_PATTERN} is, so it can't match as part of a longer unrelated word) distinguishes our own hook command from an unrelated tool's same-shape command -- e.g. `"C:/some/other/node.exe" "C:/some/other/tool.js" hook pre_tool_use` has the identical shape but no `token-goat` path segment and correctly does not match. */
const GEMINI_ENTRY_PATH_MARKER_PATTERN = anchoredMarkerPattern('token-goat')

/** True when `command` invokes token-goat's Gemini hook (current or legacy format) -- shape-matched AND, for the current format, checked for a token-goat-identifying entry-path segment, so a same-shape command from an unrelated tool can't false-positive. */
function isGeminiTokenGoatCommand(command: string): boolean {
  if (typeof command !== 'string') return false
  const parsed = parseGeminiCommand(command)
  if (parsed) return GEMINI_ENTRY_PATH_MARKER_PATTERN.test(parsed.entry)
  return GEMINI_LEGACY_MARKER_PATTERN.test(command)
}

/** True when `command` is one Gemini hook of token-goat's that an uninstall removes: one {@link isGeminiTokenGoatCommand} accepts, or token-goat's entry path followed by `hook` and one of the events this bridge wires with text before or after it (a variable in front, an argument behind). Install keeps the strict check; a command that only prints or greps the path, or runs another tool, is not ours. */
export function isGeminiHookToRemove(command: string): boolean {
  if (typeof command !== 'string') return false
  if (isGeminiTokenGoatCommand(command)) return true
  const surrounded = surroundedNativeHook(command)
  return surrounded !== undefined && GEMINI_ENTRY_PATH_MARKER_PATTERN.test(surrounded.entry) && Object.values(GEMINI_EVENT_ARG).includes(surrounded.event)
}

/** True when `command` is exactly `desiredCommand`, the *current* exec-path-hardened form {@link geminiHookCommand} produces for this event -- never the legacy bare `token-goat hook <event>` form, and never a same-shape command whose baked entry path is stale (an `npm install -g` reinstall, or switching between a local dev checkout and a global install, changes `process.argv[1]` -- a prior install's baked path still matches the generic {@link GEMINI_ENTRY_PATH_MARKER_PATTERN} marker, so only an exact string comparison against the freshly-computed command can tell current from stale). Distinguishing this from {@link isGeminiTokenGoatCommand} (which matches ANY token-goat entry, legacy or stale-path or current) lets {@link installGemini} tell "already upgraded and current" apart from "still on the old, `.cmd`-shim-unsafe command, or pointing at a path that no longer exists" so a re-install actually repairs a stale/legacy entry instead of treating it as sufficient to skip. */
function isCurrentGeminiTokenGoatCommand(command: string, desiredCommand: string): boolean {
  if (typeof command !== 'string') return false
  return command === desiredCommand
}

/** Build the shell command Gemini should run for one hook entry. Invoked via the absolute Node binary (`process.execPath`) and the running token-goat entry path (`process.argv[1]`), not a bare `token-goat` command -- see the module doc comment and `hookCommandFor` in `./codex_install.ts` / `./copilot_cli_install.ts` for the Windows global-install rationale. Falls back to the old PATH-based bare command when `process.argv[1]` is unavailable (should never happen under a real `node <script>` invocation). */
function geminiHookCommand(eventArg: string): string {
  const entryPath = installEntryPath()
  // The trailing flag names the host: detectHarness() knows Gemini only by an API key variable, which a user signed in with a Google account never sets.
  if (!entryPath) return `token-goat hook ${eventArg} --harness gemini`
  // Gemini CLI runs hook lines in PowerShell on Windows, where two adjacent quoted paths are a parse error.
  if (process.platform === 'win32') return powershellHookLine(`${quotePowershellPath(process.execPath)} ${quotePowershellPath(entryPath)} hook ${eventArg} --harness gemini`)
  return `${quoteShellPath(process.execPath)} ${quoteShellPath(entryPath)} hook ${eventArg} --harness gemini`
}

/** Group {@link GEMINI_TOOL_NAME_MAP}'s Gemini tool names by their mapped internal tool, preserving the map's own key order (so output is deterministic across runs). */
function geminiNamesByInternalTool(): Map<string, string[]> {
  const out = new Map<string, string[]>()
  for (const [geminiName, internalTool] of Object.entries(GEMINI_TOOL_NAME_MAP)) {
    const list = out.get(internalTool)
    if (list) {
      list.push(geminiName)
    } else {
      out.set(internalTool, [geminiName])
    }
  }
  return out
}

/** Desired matcher list for one Gemini hook event. `PreCompress` is a lifecycle event: a single no-matcher group (`undefined`) that fires on every occurrence, per Gemini's own docs. `BeforeTool`/`AfterTool` get one regex-alternation matcher per internal tool that actually has a registered handler for that (event, tool) pair (see {@link registeredInternalTools}), e.g. `^(read_file|read_many_files|list_directory)$` for Read. */
function desiredMatchersFor(event: GeminiHookEvent): Array<string | undefined> {
  if (event === 'PreCompress' || event === 'SessionStart') return [undefined]
  const toolSet = registeredInternalTools(GEMINI_EVENT_ARG[event] as HookEventName)
  const matchers: string[] = []
  for (const [internalTool, names] of geminiNamesByInternalTool()) {
    if (!toolSet.has(internalTool)) continue
    matchers.push(`^(${names.join('|')})$`)
  }
  return matchers
}

/** Outcome of an {@link installGemini} call. */
export interface GeminiInstallResult {
  readonly settingsPath: string
  /** True when every hook entry was already present (no write needed). */
  readonly alreadyInstalled: boolean
}

/** Install the Gemini CLI integration. Always additive: never touches Claude Code's `~/.claude/settings.json` (the caller is responsible for also running the base install). Idempotent -- a second call reports `alreadyInstalled: true` and does not duplicate any matcher group. */
export function installGemini(): GeminiInstallResult {
  const p = geminiSettingsPath()
  // strict: true -- a settings.json that exists but fails to parse must abort before any write (see GeminiSettingsParseError), not silently proceed as if it were empty and get clobbered below.
  const settings = readGeminiSettings(p, { strict: true })
  const hooks = settings.hooks ?? {}

  let changed = false
  for (const event of GEMINI_HOOK_EVENTS) {
    const command = geminiHookCommand(GEMINI_EVENT_ARG[event])
    // A hand-edited or foreign-tool-written settings.json can hold a scalar (e.g. a bare string) under a key this bridge's own hooks schema requires to be an array of matcher-group objects; spreading a scalar here would silently split a string into single-character garbage entries, so treat any non-array shape as absent rather than corrupting the write.
    const groups = Array.isArray(hooks[event]) ? [...hooks[event]] : []
    // Sweep stale entries under every matcher: a legacy entry under a retired matcher would stay wired.
    const swept = stripStaleGroupHooks(groups, (c) => isGeminiTokenGoatCommand(c) && !isCurrentGeminiTokenGoatCommand(c, command))
    if (JSON.stringify(swept) !== JSON.stringify(groups)) changed = true
    groups.length = 0
    groups.push(...swept)
    for (const matcher of desiredMatchersFor(event)) {
      if (groupHasTokenGoat(groups, matcher, (c) => isCurrentGeminiTokenGoatCommand(c, command))) continue

      const group: GeminiMatcherGroup =
        matcher === undefined ? { hooks: [{ type: 'command', command }] } : { matcher, hooks: [{ type: 'command', command }] }
      groups.push(group)
      changed = true
    }
    hooks[event] = groups
  }

  if (!changed) {
    return { settingsPath: p, alreadyInstalled: true }
  }

  settings.hooks = hooks
  recordCreatedBy([p], () => writeSettingsKeepingComments(p, settings, { allowTrailingComma: false }))
  return { settingsPath: p, alreadyInstalled: false }
}

/** Remove the Gemini CLI integration: strips only token-goat's own hook entries from `settings.json` (preserving any other keys/hooks/matchers). Returns true when at least one entry was present and removed; false when nothing was installed (no write occurs in that case). */
export function uninstallGemini(): boolean {
  const p = geminiSettingsPath()
  // Strict, as install reads it: a file that is there but cannot be read or parsed may still hold token-goat's hooks, so uninstall stops with it and its backups as they were.
  const settings = readGeminiSettings(p, { strict: true, command: 'uninstall' })
  const chained: string[] = []
  const removed = settings.hooks !== undefined && stripOwnHooksFromMap(settings.hooks, isGeminiHookToRemove, (command) => {
    if (!isGeminiTokenGoatCommand(command)) chained.push(command)
  })
  const result = finishHookUninstall(p, settings, removed, (file, next) => writeSettingsKeepingComments(file, next, { allowTrailingComma: false }), chained)
  removeCreatedTree([p])
  return result
}

/** Is a wired token-goat Gemini hook one a rewrite would fix (legacy, missing bundle, or a matcher group a later release wires and this file lacks)? Read-only; a file with no token-goat hook is never due. */
export function isGeminiRewriteDue(): boolean {
  const hooks = readGeminiSettings(geminiSettingsPath()).hooks
  if (hooks === undefined) return false
  let wired = false
  for (const event of GEMINI_HOOK_EVENTS) {
    const groups = hooks[event]
    if (!Array.isArray(groups)) continue
    for (const group of groups) {
      for (const hook of group.hooks ?? []) {
        if (!isGeminiTokenGoatCommand(hook.command)) continue
        wired = true
        if (isStaleGeminiCommand(hook.command)) return true
      }
    }
  }
  // The command is left out of this comparison on purpose: a run from another checkout would otherwise call a healthy install stale, and the guard refuses the rewrite.
  return wired && !GEMINI_HOOK_EVENTS.every((event) => desiredMatchersFor(event).every((matcher) => groupHasTokenGoat(hooks[event], matcher, isGeminiTokenGoatCommand)))
}

/** True when `command` is the legacy bare form, a quoted form Windows no longer runs, or names a node binary or entry bundle that no longer exists. */
function isStaleGeminiCommand(command: string): boolean {
  const parsed = parseGeminiCommand(command)
  if (parsed === undefined) return true
  if (process.platform === 'win32' && !parsed.powershell) return true
  return !fs.existsSync(parsed.node) || !fs.existsSync(parsed.entry)
}

/** Is the Gemini CLI integration currently present? True only when every (event, matcher) pair {@link desiredMatchersFor} expects carries a token-goat hook entry. A partial install (e.g. one matcher group deleted by hand) reads as not installed, so {@link installGemini} will top up what's missing. */
export function isGeminiInstalled(): boolean {
  const settings = readGeminiSettings(geminiSettingsPath())
  const hooks = settings.hooks
  if (hooks === undefined) return false
  for (const event of GEMINI_HOOK_EVENTS) {
    const command = geminiHookCommand(GEMINI_EVENT_ARG[event])
    for (const matcher of desiredMatchersFor(event)) {
      if (!groupHasTokenGoat(hooks[event], matcher, (c) => isCurrentGeminiTokenGoatCommand(c, command))) return false
    }
  }
  return true
}
