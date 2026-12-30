/** Qwen Code (QwenLM/qwen-code, a Gemini CLI fork) hook integration. Unlike Gemini CLI's own custom event/matcher scheme (BeforeTool/AfterTool/ PreCompress, per-tool matcher groups -- see gemini_install.ts), Qwen Code's hooks wire format diverged from its Gemini CLI ancestor and now mirrors Claude Code's own natively: event names (PreToolUse/PostToolUse/PreCompact/ UserPromptSubmit/SubagentStop), the settings.json `hooks: { <Event>: [{ matcher, hooks: [{ type: 'command', command }] }] }` nesting, and snake_case stdin JSON fields -- confirmed against QwenLM/qwen-code's published docs (docs/users/features/hooks.md, docs/users/configuration/settings.md), not live-tested against a running Qwen Code install. Qwen Code's own tool-name taxonomy (`write_file`/`read_file`/`run_shell_command` runtime ids, with `WriteFile`/`ReadFile`-style display names accepted as matcher aliases) is only partially documented, so this integration deliberately uses an empty (catch-all) matcher per event -- exactly the same approach install.ts uses for Claude Code itself -- rather than risk an incomplete per-tool matcher list silently missing tool names Qwen Code has not documented. The generated hook command appends `--harness qwen` (see qwenHookCommand below): unlike pi.ts/copilot_cli.ts (full JS relay scripts that set process.env.TOKEN_GOAT_HARNESS_OVERRIDE directly), this bridge writes a bare command string into settings.json with no ambient env var to identify it, so detectHarness() (src/bridges/registry.ts) needs the override passed as a CLI flag on the `hook` subcommand instead. */

import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { anchoredMarkerPattern, finishHookUninstall } from '../install.js'
import { surroundedNativeHook } from '../plain_hook_command.js'
import { recordCreatedBy, removeCreatedTree } from './created_configs.js'
import { escapeRegExp, extractErrorMessage, quoteShellPath } from '../util.js'
import { stripOwnHooksFromMap, stripStaleGroupHooks } from '../util_config.js'
import { installEntryPath, POWERSHELL_EXIT_SUFFIX, powershellHookLine, quotePowershellPath } from '../process_util.js'
import { parseJsonOrJsonc } from '../jsonc_text.js'
import { writeSettingsKeepingComments } from './commented_settings.js'
import { userConfigText } from '../util_config.js'

import { groupHasTokenGoat } from './matcher_group.js'
import { echoedValue } from '../hint_suggestion_guard.js'

// Qwen Code -> token-goat internal HookEventName (src/types.ts's HOOK_EVENTS). Only these six have a token-goat handler (PostToolUseFailure reaches src/hooks_tool_failure.ts; the name is in https://github.com/QwenLM/qwen-code/blob/main/packages/harness/core/src/tools/hook-types.ts); every other real Qwen Code event (Notification, SessionEnd, StopFailure, SubagentStart, PermissionRequest, TodoCreated, TodoCompleted) is left unimplemented rather than guessed at, since token-goat's own docs source (QwenLM/qwen-code's hooks.md) was not live-tested against a running install to confirm each event's payload shape.
const QWEN_HOOK_EVENTS = ['PreToolUse', 'PostToolUse', 'PostToolUseFailure', 'PreCompact', 'UserPromptSubmit', 'SubagentStop', 'SessionStart'] as const
type QwenHookEvent = (typeof QWEN_HOOK_EVENTS)[number]

const QWEN_EVENT_ARG: Record<QwenHookEvent, string> = {
  PreToolUse: 'pre_tool_use',
  PostToolUse: 'post_tool_use',
  PostToolUseFailure: 'post_tool_use_failure',
  PreCompact: 'pre_compact',
  UserPromptSubmit: 'user_prompt_submit',
  SubagentStop: 'subagent_stop',
  SessionStart: 'session_start',
}

interface QwenHookEntry {
  type: string
  command: string
  [key: string]: unknown
}

interface QwenMatcherGroup {
  matcher?: string
  hooks?: QwenHookEntry[]
}

interface QwenSettings {
  hooks?: Record<string, QwenMatcherGroup[]>
  [key: string]: unknown
}

export class QwenSettingsParseError extends Error {}

/** `~/.qwen/settings.json`, or `settings.json` directly inside `$QWEN_HOME` when that is set and non-empty: Qwen Code resolves a relative value from the working directory and expands a leading `~` (https://github.com/QwenLM/qwen-code/blob/main/docs/users/configuration/settings.md). */
export function qwenSettingsPath(): string {
  const root = process.env['QWEN_HOME']
  if (root === undefined || root === '') return path.join(os.homedir(), '.qwen', 'settings.json')
  const expanded = root === '~' || root.startsWith('~/') || root.startsWith('~\\') ? path.join(os.homedir(), root.slice(1)) : root
  return path.join(path.resolve(expanded), 'settings.json')
}

function readQwenSettings(p: string, opts: { strict?: boolean; command?: 'install' | 'uninstall' } = {}): QwenSettings {
  const refuse = (problem: string, detail?: string): QwenSettingsParseError =>
    new QwenSettingsParseError(
      (opts.command === 'uninstall'
        ? `Qwen Code settings file ${echoedValue(p)} is unreadable: it ${problem}. Uninstall left it and its backups untouched; fix the file and run uninstall again.`
        : `Qwen Code settings file ${echoedValue(p)} ${problem}. Fix or back up the file before running install.`) + (detail === undefined ? '' : ` (${detail})`),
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
    return parsed as QwenSettings
  }
  if (opts.strict === true) throw refuse('does not contain a JSON object at the top level')
  return {}
}

const QWEN_LEGACY_COMMAND_MARKER = 'token-goat hook'
const QWEN_LEGACY_MARKER_PATTERN = anchoredMarkerPattern(QWEN_LEGACY_COMMAND_MARKER)
const QWEN_EVENTS_PATTERN = '(?:pre_tool_use|post_tool_use_failure|post_tool_use|pre_compact|user_prompt_submit|subagent_stop|session_start)'
const QWEN_COMMAND_PATTERN = new RegExp(`^"([^"]+)"\\s+"([^"]+)"\\s+hook\\s+${QWEN_EVENTS_PATTERN}(?:\\s+--harness\\s+qwen)?$`)
/** The Windows form {@link qwenHookCommand} writes, run with `shell: 'powershell'`: a PowerShell call plus the exit suffix. */
const QWEN_POWERSHELL_COMMAND_PATTERN = new RegExp(
  `^& '((?:[^']|'')+)' '((?:[^']|'')+)' hook\\s+${QWEN_EVENTS_PATTERN}(?:\\s+--harness\\s+qwen)?${escapeRegExp(POWERSHELL_EXIT_SUFFIX)}$`,
)
const QWEN_ENTRY_PATH_MARKER_PATTERN = anchoredMarkerPattern('token-goat')

/** The node binary and entry script a Qwen hook command runs, in either form, or undefined for the legacy bare command. */
function parseQwenCommand(command: string): { node: string; entry: string; powershell: boolean } | undefined {
  const ps = QWEN_POWERSHELL_COMMAND_PATTERN.exec(command)
  if (ps) return { node: ps[1]?.replace(/''/g, "'") ?? '', entry: ps[2]?.replace(/''/g, "'") ?? '', powershell: true }
  const quoted = QWEN_COMMAND_PATTERN.exec(command)
  return quoted ? { node: quoted[1] ?? '', entry: quoted[2] ?? '', powershell: false } : undefined
}

function isQwenTokenGoatCommand(command: string): boolean {
  if (typeof command !== 'string') return false
  const parsed = parseQwenCommand(command)
  if (parsed) return QWEN_ENTRY_PATH_MARKER_PATTERN.test(parsed.entry)
  return QWEN_LEGACY_MARKER_PATTERN.test(command)
}

/** True when `command` is one Qwen hook of token-goat's that an uninstall removes: one {@link isQwenTokenGoatCommand} accepts, or token-goat's entry path followed by `hook` and one of the events this bridge wires with text before or after it (a variable in front, an argument behind). Install keeps the strict check; a command that only prints or greps the path, or runs another tool, is not ours. */
export function isQwenHookToRemove(command: string): boolean {
  if (typeof command !== 'string') return false
  if (isQwenTokenGoatCommand(command)) return true
  const surrounded = surroundedNativeHook(command)
  return surrounded !== undefined && QWEN_ENTRY_PATH_MARKER_PATTERN.test(surrounded.entry) && Object.values(QWEN_EVENT_ARG).includes(surrounded.event)
}

/** A Qwen hook entry for `command`; on Windows it names PowerShell, because the host's default shell there is cmd.exe, which mangles the quoted paths. */
function qwenHookEntry(command: string): QwenHookEntry {
  return process.platform === 'win32' ? { type: 'command', command, shell: 'powershell' } : { type: 'command', command }
}

function isCurrentQwenTokenGoatCommand(command: string, desiredCommand: string): boolean {
  if (typeof command !== 'string') return false
  return command === desiredCommand
}

/** Bakes the absolute node/entry-script path, same robustness rationale as gemini_install.ts's geminiHookCommand: no assumption that `token-goat` resolves on Qwen Code's subprocess PATH. The trailing `--harness qwen` flag exists because detectHarness() (src/bridges/registry.ts) has no ambient env var that identifies a real Qwen Code subprocess -- unlike pi.ts and copilot_cli.ts, which are full JS relay scripts loaded in-process by their host tool and can set process.env.TOKEN_GOAT_HARNESS_OVERRIDE directly before invoking token-goat's hook logic, this bridge only writes a bare command string into Qwen Code's settings.json, so there is no JS relay in the middle to set an env var -- the override has to travel as a CLI flag instead. */
function qwenHookCommand(eventArg: string): string {
  const entryPath = installEntryPath()
  if (!entryPath) return `token-goat hook ${eventArg} --harness qwen`
  // Qwen Code starts a Windows hook through cmd.exe without verbatim arguments, which escapes the quotes; the PowerShell form has none.
  if (process.platform === 'win32') return powershellHookLine(`${quotePowershellPath(process.execPath)} ${quotePowershellPath(entryPath)} hook ${eventArg} --harness qwen`)
  return `${quoteShellPath(process.execPath)} ${quoteShellPath(entryPath)} hook ${eventArg} --harness qwen`
}

interface QwenInstallResult {
  readonly settingsPath: string
  /** True when every hook entry was already present (no write needed). */
  readonly alreadyInstalled: boolean
}

export function installQwen(): QwenInstallResult {
  const p = qwenSettingsPath()
  // strict: true -- a settings.json that exists but fails to parse must abort before any write, not silently proceed as if it were empty and get clobbered below.
  const settings = readQwenSettings(p, { strict: true })
  const hooks = settings.hooks ?? {}

  let changed = false
  for (const event of QWEN_HOOK_EVENTS) {
    const command = qwenHookCommand(QWEN_EVENT_ARG[event])
    // A hand-edited or foreign-tool-written settings.json can hold a scalar (e.g. a bare string) under a key this bridge's own hooks schema requires to be an array of matcher-group objects; passing a scalar through here would reach stripStaleGroupHooks below, which iterates it character by character and re-pushes each character back as if it were a group, silently corrupting the write, so treat any non-array shape as absent instead.
    const existingGroups = Array.isArray(hooks[event]) ? hooks[event] : []

    if (groupHasTokenGoat(existingGroups, '', (c) => isCurrentQwenTokenGoatCommand(c, command))) {
      hooks[event] = existingGroups
      continue
    }

    // A stale entry (legacy bare command, or a same-shape command whose baked entry path is otherwise not current) is not "already installed" -- strip it before writing the current command, so a re-install upgrades in place instead of leaving a dead duplicate.
    const groups: QwenMatcherGroup[] = stripStaleGroupHooks(existingGroups, isQwenTokenGoatCommand)
    groups.push({ matcher: '', hooks: [qwenHookEntry(command)] })
    hooks[event] = groups
    changed = true
  }

  if (!changed) {
    return { settingsPath: p, alreadyInstalled: true }
  }

  settings.hooks = hooks
  recordCreatedBy([p], () => writeSettingsKeepingComments(p, settings, { allowTrailingComma: false }))
  return { settingsPath: p, alreadyInstalled: false }
}

export function uninstallQwen(): boolean {
  const p = qwenSettingsPath()
  // Strict, as install reads it: a file that is there but cannot be read or parsed may still hold token-goat's hooks, so uninstall stops with it and its backups as they were.
  const settings = readQwenSettings(p, { strict: true, command: 'uninstall' })
  const chained: string[] = []
  const removed = settings.hooks !== undefined && stripOwnHooksFromMap(settings.hooks, isQwenHookToRemove, (command) => {
    if (!isQwenTokenGoatCommand(command)) chained.push(command)
  })
  const result = finishHookUninstall(p, settings, removed, (file, next) => writeSettingsKeepingComments(file, next, { allowTrailingComma: false }), chained)
  removeCreatedTree([p])
  return result
}

/** Is a wired token-goat Qwen hook one a rewrite would fix (legacy or missing bundle)? Read-only. */
export function isQwenRewriteDue(): boolean {
  const hooks = readQwenSettings(qwenSettingsPath()).hooks
  if (hooks === undefined) return false
  for (const event of QWEN_HOOK_EVENTS) {
    const groups = hooks[event]
    if (!Array.isArray(groups)) continue
    for (const group of groups) {
      for (const hook of group.hooks ?? []) {
        if (isQwenTokenGoatCommand(hook.command) && isStaleQwenCommand(hook.command)) return true
      }
    }
  }
  return false
}

/** True when `command` is the legacy bare form, a quoted form Windows no longer runs, or names a node binary or entry bundle that no longer exists. */
function isStaleQwenCommand(command: string): boolean {
  const parsed = parseQwenCommand(command)
  if (parsed === undefined) return true
  if (process.platform === 'win32' && !parsed.powershell) return true
  return !fs.existsSync(parsed.node) || !fs.existsSync(parsed.entry)
}

export function isQwenInstalled(): boolean {
  const settings = readQwenSettings(qwenSettingsPath())
  const hooks = settings.hooks
  if (hooks === undefined) return false
  for (const event of QWEN_HOOK_EVENTS) {
    const command = qwenHookCommand(QWEN_EVENT_ARG[event])
    if (!groupHasTokenGoat(hooks[event], '', (c) => isCurrentQwenTokenGoatCommand(c, command))) return false
  }
  return true
}
