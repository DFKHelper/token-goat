/** Codex CLI install / uninstall writer. `token-goat install --codex` patches Codex CLI in addition to the base Claude Code install (see README's "Codex CLI users" section: "The `--codex` flag patches both Claude Code and Codex CLI in one pass"). This module only ever touches paths under `~/.codex/` -- the base Claude Code writer in `../install.ts` is unaffected and is always run separately by the caller. Three artifacts are installed: - `~/.codex/hooks/token-goat-shim.cjs` -- {@link CODEX_HOOK_SCRIPT} written to disk. Codex's `command` hook field invokes it via `hookCommandFor` below as `"<process.execPath>" "<this path>" <event> "<token-goat entry path>"` -- the absolute Node binary and a baked token-goat entry path, not a bare `node`/`token-goat` depending on PATH resolution (github/copilot-cli#4001 class of failure, fixed here the same way as the Copilot CLI bridge). The shim itself forwards stdin to that baked entry (`token-goat hook <event>`, falling back to a PATH-based lookup when the entry arg is absent) and massages the JSON response to satisfy Codex's strict (`additionalProperties: false`) output schemas. Rewritten unconditionally on every install so an upgraded token-goat version's shim logic always reaches disk, even when the config.toml hooks block itself needed no changes. - `~/.codex/config.toml` -- a `[[hooks.<Event>]]` / `[[hooks.<Event>.hooks]]` array-of-tables block (Codex's real hook config shape; verified against OpenAI's Codex hooks documentation) wiring `PreToolUse`/`PostToolUse` for the three Codex-specific matchers the README documents: `view_image|Bash|exec|shell|bash`, `apply_patch`, `web_search` -- plus five matcher-less global events, `PreCompact`/`UserPromptSubmit`/`Stop`/`SubagentStop`/`SessionStart`, matching what Claude Code and Grok already wire (see {@link CODEX_GLOBAL_HOOK_EVENTS}'s docstring). Parsed/serialized with `smol-toml`, the same library `config.ts` already uses for token-goat's own config file, so no TOML is hand-rolled. Any other keys/tables in the file are preserved verbatim (mirrors `install.ts`'s treatment of unrelated `settings.json` keys). A timestamped `.bak` is written before any in-place edit. - `~/.codex/AGENTS.md` -- a delimited `<!-- token-goat-codex-begin -->` / `<!-- token-goat-codex-end -->` block with the same routing guidance as Claude Code's `CLAUDE.md` block, adapted for Codex's own tool names (`shell`, `apply_patch`, `view_image`, `web_search` -- see `CODEX_TOOL_NAME_MAP` in `../hooks_cli.ts`). Content outside the markers is always preserved. A corrupt-but-recoverable `config.toml` (exists but fails to parse) must never be silently clobbered -- {@link installCodex} throws {@link CodexConfigParseError} before any write in that case, mirroring the `SettingsParseError` strict-mode guard in `../install.ts`. */

import { registerHookShim, removeHookShimPointer } from '../hook_pointer.js'
import * as crypto from 'node:crypto'
import * as fs from 'node:fs'
import * as path from 'node:path'

import { parse, stringify } from 'smol-toml'

import {
  recordCreatedBy, removeCreatedBackupsKeepingComments, removeCreatedTree, undoCreatedOnFailure,
} from './created_configs.js'
import { codexHomeDir, codexConfigPath, codexTrustConfigPath, codexUnresolvedHomeDir, removeHookTargetFile } from '../purge.js'
import { atomicWriteText, ensureDirSync, extractErrorMessage, hookCommandFor, hookPowershellCommand } from '../util.js'
import { stripDelimitedBlock, stripOwnHooksFromMap, stripStaleGroupHooks, upsertDelimitedBlock, writeConfigText } from '../util_config.js'
import { backupFile } from '../backup_files.js'
import { readUserConfigFile, userConfigText } from '../util_config.js'
import { installEntryPath, powershellHookLine } from '../process_util.js'
import { anchoredMarkerPattern, keepChainedHookBackup } from '../install.js'
import { isPlainTokenGoatHook } from '../plain_hook_command.js'
import { guardVersionOf } from '../hook_guard.js'
import { verifiedInstall } from '../hook_selftest.js'
import { nativeHookBinary, nativeHookCommandLine, refreshHookPointer, splitHookCommand, type WiredHookEntry } from '../native_hook.js'
import { CODEX_HOOK_SCRIPT } from './codex.js'
import { LEGACY_SHIM_FILE, SHIM_FILE, legacyShimForwarder } from './shim_common.js'
import { buildGuidanceBlock } from './guidance_block.js'
import { loadConfig } from '../config.js'
import { groupHasTokenGoat, findTokenGoatEntryPosition, findAnyTokenGoatEntryPosition } from './matcher_group.js'
import { echoedValue } from '../hint_suggestion_guard.js'
import { firstLineDisplaySafe } from '../paths.js'

/** Marker substring identifying a token-goat-authored Codex hook command. */
const CODEX_COMMAND_MARKER = 'token-goat-shim'

/** The Codex-specific tool-name matchers token-goat wires (README "What gets installed?" -> "With `--codex`"). Codex's matcher string is matched against its own native tool names, not token-goat's internal ones, so this alternation covers image reads and shell execution together (mirroring Claude Code's combined Read/Grep/Bash pre-read handling); `apply_patch` covers file edits and `web_search` covers Codex's web-fetch equivalent. Codex's matcher is tested against the tool name it puts on the hook wire, and 0.155.0 does not use one vocabulary for that. CAPTURE, 2026-09-22, read out of the hook payload itself rather than off the rollout: a shell command arrives as `tool_name: "Bash"` -- Codex normalizes its own `exec` tool into Claude Code's PascalCase naming before matching -- while the patch tool arrives under its native `apply_patch`. So `Bash` is what covers shell execution here, and the rollout's `custom_tool_call` name (`exec`) is the internal spelling, which never reaches the matcher. Reaching that took a calibrated test rather than a guess. With `view_image|exec|shell|bash` installed, a real run's isolated ledger held `hook:pre_compact|8` and `hook:user_prompt_submit|1` and no `hook:pre_tool_use` or `hook:post_tool_use` row at all -- every tool-scoped hook silently dead, which also stranded the pre-compact manifest, since it queues on PreCompact and drains on the next PostToolUse (eight queued across that run, none delivered). A null that shape has two causes: a matcher that does not match, or a `[hooks.state]` trusted_hash Codex rejects. Substituting `.*` with a recomputed hash made both rows appear immediately, which separates them: the hash was always right and the matcher was always wrong. The broken names were not wrong by accident, and one of them was a regression. An older version wired `view_image|Bash`, which matched; it was changed to `view_image|shell|bash` on the strength of this file's own `buildAgentsBlock` text naming "Codex's native `shell`, `apply_patch`, and `view_image` tools" -- a fixture read off the producer sitting beside it rather than off a run, so it agreed with the mistake by construction and every test kept passing. Lowercase `bash`, `shell` and `exec` are kept as alternatives because an older Codex or a fork may still send them and an unmatched alternative costs nothing. `view_image` and `web_search` carry no capture: neither was invoked in the runs above, so they stay unverified rather than confirmed. */
const CODEX_MATCHERS = ['view_image|Bash|exec|shell|bash', 'apply_patch', 'web_search', 'spawn_agent|collaborationspawn_agent|multi_agent_v1wait_agent|collaborationwait_agent'] as const

/** Event keys wired for each matcher: pre- and post- tool-call interception. */
const CODEX_HOOK_EVENTS = ['PreToolUse', 'PostToolUse'] as const
type CodexHookEvent = (typeof CODEX_HOOK_EVENTS)[number]

/** Codex event key -> the internal event arg passed to the shim / `token-goat hook`. */
const CODEX_EVENT_ARG: Record<CodexHookEvent, string> = {
  PreToolUse: 'pre_tool_use',
  PostToolUse: 'post_tool_use',
}

/** PreCompact, UserPromptSubmit, Stop, SubagentStop, SessionStart: developers.openai.com/codex/hooks (checked 2026-12-30; SessionStart output schema: codex-rs/hooks/schema/generated/session-start.command.output.schema.json on main) */
const CODEX_GLOBAL_HOOK_EVENTS = ['PreCompact', 'UserPromptSubmit', 'Stop', 'SubagentStop', 'SessionStart'] as const
type CodexGlobalHookEvent = (typeof CODEX_GLOBAL_HOOK_EVENTS)[number]

/** Codex global event key -> the internal event arg passed to the shim / `token-goat hook`. */
const CODEX_GLOBAL_EVENT_ARG: Record<CodexGlobalHookEvent, string> = {
  PreCompact: 'pre_compact',
  UserPromptSubmit: 'user_prompt_submit',
  Stop: 'stop',
  SubagentStop: 'subagent_stop',
  SessionStart: 'session_start',
}

/** One `type = "command"` hook entry as Codex's config.toml stores it. */
interface CodexHookEntry {
  type: string
  command: string
  [key: string]: unknown
}

/** One `[[hooks.<Event>]]` matcher group. */
interface CodexMatcherGroup {
  matcher?: string
  hooks?: CodexHookEntry[]
}

/** The config.toml shape read/written; unknown top-level keys are preserved verbatim. */
interface CodexConfig {
  hooks?: Record<string, CodexMatcherGroup[] | undefined> & { state?: Record<string, { trusted_hash?: string }> }
  [key: string]: unknown
}

/** Thrown by {@link installCodex}/{@link uninstallCodex} when `config.toml` exists but cannot be read or isn't parseable TOML. A caller about to write the file must let this propagate rather than silently proceeding as if the file were empty -- otherwise a single TOML typo in the user's config gets clobbered on write, or the hook shim and the file's backups are deleted while it still names them. */
export class CodexConfigParseError extends Error {}

export { codexHomeDir, codexConfigPath } from '../purge.js'

/** Absolute path to `AGENTS.md` in the Codex home. */
export function codexAgentsPath(): string {
  return path.join(codexHomeDir(), 'AGENTS.md')
}

/** The `AGENTS.override.md` path when that file holds text, else null: Codex reads a non-blank one in place of `AGENTS.md`, so guidance written there goes unread. An unreadable file counts as none. */
function nonBlankAgentsOverride(): string | null {
  const overridePath = path.join(codexHomeDir(), 'AGENTS.override.md')
  try {
    return readUserConfigFile(overridePath).trim() === '' ? null : overridePath
  } catch {
    return null
  }
}

/** Absolute path the Codex hook shim script is installed to. */
export function codexHookScriptPath(): string {
  return path.join(codexHomeDir(), 'hooks', SHIM_FILE)
}
registerHookShim('codex', codexHookScriptPath)

/** The shim's pre-`.cjs` path, now a forwarder to it (see {@link LEGACY_SHIM_FILE}). */
function codexLegacyHookScriptPath(): string {
  return path.join(codexHomeDir(), 'hooks', LEGACY_SHIM_FILE)
}

/** Parse `config.toml` at `p`. A missing file yields `{}` -- the legitimate "nothing installed yet" case. When `opts.strict` is true, a file that *exists* but cannot be read or fails to parse throws {@link CodexConfigParseError} instead of returning `{}`, so a caller about to overwrite or strip the file can tell "genuinely empty" apart from "corrupt, do not touch"; `opts.command` names the command the message tells the user to run again. Non-strict (read-only) callers keep the lenient `{}` fallback. */
function readCodexConfig(p: string, opts: { strict?: boolean; command?: 'install' | 'uninstall' } = {}): CodexConfig {
  const refuse = (problem: string, detail?: string): CodexConfigParseError =>
    new CodexConfigParseError(
      (opts.command === 'uninstall'
        ? `Codex config file ${echoedValue(p)} is unreadable: it ${problem}. Uninstall left it untouched, along with the hook shim it may still name, the AGENTS.md block and the file's backups; fix the file and run uninstall again.`
        : `Codex config file ${echoedValue(p)} ${problem}. Fix or back up the file before running install.`) + (detail === undefined ? '' : ` (${detail})`),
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
  // Decoded in the file's own encoding, so a Windows-1252 config is read as its real characters.
  const raw = userConfigText(bytes)
  if (raw === undefined) {
    if (opts.strict === true) throw refuse('exists but is not text in UTF-8 or Windows-1252')
    return {}
  }
  try {
    const parsed = parse(raw)
    return parsed as CodexConfig
  } catch (e) {
    if (opts.strict === true) throw refuse('exists but contains invalid TOML', firstLineDisplaySafe(extractErrorMessage(e)))
    return {}
  }
}

/** True when `command` is a token-goat-authored Codex hook invocation. */
const CODEX_MARKER_PATTERN = anchoredMarkerPattern(CODEX_COMMAND_MARKER)

/** True when `command` invokes token-goat's Codex shim -- anchored so a marker embedded as a substring inside an unrelated command (e.g. a longer path) can't false-positive. */
function isCodexTokenGoatCommand(command: string): boolean {
  return typeof command === 'string' && CODEX_MARKER_PATTERN.test(command)
}

/** True when `groups` (a matcher-less/global event's `[[hooks.<Event>]]` array) already has an entry matching `predicate`, regardless of `matcher` value. Mirrors {@link groupHasTokenGoat} but without the exact-matcher requirement, since {@link CODEX_GLOBAL_HOOK_EVENTS} entries are written with no `matcher` field at all. */
function anyGroupHasTokenGoat(
  groups: CodexMatcherGroup[] | undefined,
  predicate: (command: string) => boolean = isCodexTokenGoatCommand,
): boolean {
  return findAnyTokenGoatEntryPosition(groups, predicate) !== undefined
}

// hookCommandFor is shared with copilot_cli_install.ts -- see util.ts.

/** Build the hook command for Codex. On Windows, Codex CLI executes hook commands via PowerShell (`powershell.exe -Command ...`). In PowerShell, adjacent quoted string literals without a call operator fail with a ParserError ("Unexpected token '...' in expression or statement"). On Windows the command is therefore powershellHookLine over hookPowershellCommand: the call operator, single-quoted paths (a double-quoted one let PowerShell expand a `$` in the path), and the exit suffix that keeps the hook's exit code; the same line `copilot_cli_install.ts` writes for Copilot CLI's `powershell` field and `grok_install.ts` for Grok. On Unix (Linux/macOS), Codex executes hooks via POSIX `sh`, where `&` would be an invalid background operator, so the bare quoted command is preserved. */
export function codexHookCommandFor(scriptPath: string, eventArg: string, opts: { sync?: boolean } = {}): string {
  // The native client in front, when this install wires it: quoted for PowerShell on Windows (single quotes, so a `$` in a path stays literal) and for the POSIX shell Codex runs hooks with elsewhere. `sync: false` (the installed check) never refreshes the Windows copy.
  const bin = nativeHookBinary(installEntryPath(), opts)
  const native = nativeHookCommandLine(
    process.platform === 'win32' ? 'powershell' : 'sh',
    bin,
    'codex',
    scriptPath,
    eventArg,
  )
  if (native !== undefined) return native
  return process.platform === 'win32' ? powershellHookLine(hookPowershellCommand(scriptPath, eventArg)) : hookCommandFor(scriptPath, eventArg)
}

/** Compute the canonical `trusted_hash` string that Codex CLI uses in `[hooks.state]` to track whether a hook definition is trusted. Codex canonicalizes the hook into: { event_name: <snake_case_event>, hooks: [{ async: false, command: <command>, timeout: 600, type: "command" }], matcher?: <matcher> } and hashes the compact JSON representation with SHA-256 (`sha256:<hex>`). */
export function computeCodexHookHash(
  eventArg: string,
  command: string,
  matcher?: string,
): string {
  const norm: Record<string, unknown> = {
    event_name: eventArg,
    hooks: [
      {
        async: false,
        command,
        timeout: 600,
        type: 'command',
      },
    ],
  }
  if (matcher !== undefined) {
    norm['matcher'] = matcher
  }
  const serialized = JSON.stringify(norm)
  const hash = crypto.createHash('sha256').update(serialized).digest('hex')
  return `sha256:${hash}`
}

/** Delimiters of the block {@link installCodex} appends to config.toml, so uninstall can take away exactly that text and leave every byte the user wrote, comments included. The second begin line records that the file had no final newline, so the removal knows how many separator newlines it added. */
const MANAGED_BEGIN = '# >>> token-goat codex hooks (managed block; token-goat uninstall removes it) >>>'
const MANAGED_BEGIN_NO_EOL = '# >>> token-goat codex hooks (managed block; token-goat uninstall removes it; file had no final newline) >>>'
const MANAGED_END = '# <<< token-goat codex hooks <<<'

/** The offset of the first line in `text` between `from` and `to` that opens a table (`[a]` or `[[a]]`) whose name is not `hooks` or under it, or undefined when every table there is token-goat's. */
function firstForeignTableOffset(text: string, from: number, to: number): number | undefined {
  const header = /^[ \t]*\[\[?([^\]\r\n]*)\]\]?/gm
  header.lastIndex = from
  for (let m = header.exec(text); m !== null && m.index < to; m = header.exec(text)) {
    if (m.index < from) continue
    if (!/^hooks(?:\s*\.|$)/.test(m[1]!.trim())) return m.index
  }
  return undefined
}

/** `text` without the managed block and the separator newlines install put before it, or undefined when it holds no well-formed block. */
function removeManagedBlock(text: string): string | undefined {
  for (const begin of [MANAGED_BEGIN_NO_EOL, MANAGED_BEGIN]) {
    const start = text.indexOf(begin)
    if (start < 0 || (start > 0 && text[start - 1] !== '\n')) continue
    const endMark = text.indexOf(MANAGED_END, start)
    if (endMark < 0) return undefined
    const nl = text.indexOf('\n', endMark)
    const end = nl < 0 ? text.length : nl + 1
    let cut = start
    for (let n = start === 0 ? 0 : begin === MANAGED_BEGIN_NO_EOL ? 2 : 1; n > 0; n--) {
      if (text[cut - 1] !== '\n') return undefined
      cut -= text[cut - 2] === '\r' ? 2 : 1
    }
    // Codex writes its own tables (`[projects."..."]`) before our end marker, so the cut stops at the first table that is not under `hooks`, and what follows it up to the marker stays.
    const foreign = firstForeignTableOffset(text, start, endMark)
    if (foreign !== undefined) return text.slice(0, cut) + text.slice(foreign, endMark) + text.slice(end)
    return text.slice(0, cut) + text.slice(end)
  }
  return undefined
}

/** A comparable form of a parsed TOML value: object keys sorted, so two documents that differ only in key order compare equal. */
function canonicalToml(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonicalToml).join(',')}]`
  if (v instanceof Date) return `d${v.toISOString()}`
  if (typeof v === 'bigint') return `n${v}`
  if (typeof v === 'object' && v !== null) {
    return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonicalToml((v as Record<string, unknown>)[k])}`).join(',')}}`
  }
  return JSON.stringify(v) ?? 'undefined'
}

/** The text of `target` built by appending a managed block to the user's own text, or undefined when that cannot be done safely. The user's bytes, comments and layout, stay as they were; the result is returned only when it parses to exactly `target`, so a layout the append cannot express (a static `hooks = [...]` array, a stale token-goat entry outside the block, an edited state entry) falls back to re-serializing the whole file. */
function appendManagedBlock(original: string, target: CodexConfig): string | undefined {
  const base = removeManagedBlock(original) ?? original
  try {
    const baseHooks = (parse(base) as CodexConfig).hooks ?? {}
    const targetHooks = target.hooks ?? {}
    const added: Record<string, unknown> = {}
    for (const [event, groups] of Object.entries(targetHooks)) {
      if (event === 'state' || !Array.isArray(groups)) continue
      const have = Array.isArray(baseHooks[event]) ? baseHooks[event].length : 0
      if (groups.length > have) added[event] = groups.slice(have)
    }
    const baseState = (baseHooks['state'] ?? {}) as Record<string, unknown>
    const addedState = Object.fromEntries(Object.entries(targetHooks['state'] ?? {}).filter(([k]) => !(k in baseState)))
    if (Object.keys(addedState).length > 0) added['state'] = addedState
    let candidate = base
    if (Object.keys(added).length > 0) {
      const noEol = base.length > 0 && !base.endsWith('\n')
      const lead = base.length === 0 ? '' : noEol ? '\n\n' : '\n'
      candidate = `${base}${lead}${noEol ? MANAGED_BEGIN_NO_EOL : MANAGED_BEGIN}\n${stringify({ hooks: added }).trimEnd()}\n${MANAGED_END}\n`
    }
    return canonicalToml(parse(candidate)) === canonicalToml(target) ? candidate : undefined
  } catch {
    return undefined
  }
}

/** The text of `target` built by taking the managed block out of the user's own text and renaming the state tables `rekey` moves, or undefined when that does not parse to exactly `target` (no block to take out, a state table written inline). */
function removeManagedBlockText(original: string, target: CodexConfig, rekey: ReadonlyMap<string, string>): string | undefined {
  const without = removeManagedBlock(original)
  if (without === undefined) return undefined
  const renamed = without.replace(/^([ \t]*)\[hooks\.state\.("(?:[^"\\\n]|\\.)*"|'[^'\n]*')\]([ \t]*(?:#[^\r\n]*)?)(\r?)$/gm, (whole, indent: string, quoted: string, tail: string, cr: string) => {
    let key: string
    try {
      key = quoted.startsWith('"') ? (JSON.parse(quoted) as string) : quoted.slice(1, -1)
    } catch {
      return whole
    }
    const next = rekey.get(key)
    return next === undefined ? whole : `${indent}[hooks.state.${JSON.stringify(next)}]${tail}${cr}`
  })
  try {
    return canonicalToml(parse(renamed)) === canonicalToml(target) ? renamed : undefined
  } catch {
    return undefined
  }
}

/** The event label Codex puts in a hook's state key and hash: the snake_case spelling install writes for the events it wires, derived the same way for any other event. */
function codexEventLabel(event: string): string {
  const known = (CODEX_EVENT_ARG as Record<string, string>)[event] ?? (CODEX_GLOBAL_EVENT_ARG as Record<string, string>)[event]
  return known ?? event.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase()
}

/** What stripping token-goat's hooks does to `[hooks.state]`: the keys and hashes that were token-goat's own, and the new key of every user hook whose position the strip moves. Codex keys a hook's trust by position, `<config path>:<event label>:<group index>:<handler index>` (codex-rs/hooks/src/lib.rs `hook_key`; the position keying is discussed in https://github.com/openai/codex/issues/49399), so a user group sitting after a removed group of ours changes index and loses its trust unless its entry is renamed. Mirrors {@link stripOwnHooksFromMap}: a group stays when it has a hook left or began with none. */
function planStateCleanup(configPath: string, hooks: Record<string, unknown>): { ownKeys: Set<string>; ownHashes: Set<string>; rekey: Map<string, string> } {
  const ownKeys = new Set<string>()
  const ownHashes = new Set<string>()
  const rekey = new Map<string, string>()
  for (const [event, groups] of Object.entries(hooks)) {
    if (event === 'state' || !Array.isArray(groups)) continue
    const label = codexEventLabel(event)
    const keyOf = (g: number, h: number): string => `${configPath}:${label}:${g}:${h}`
    let newGroup = 0
    groups.forEach((group: CodexMatcherGroup | null, gi: number) => {
      const list = Array.isArray(group?.hooks) ? group.hooks : []
      const matcher = typeof group?.matcher === 'string' ? group.matcher : undefined
      const mine = list.map((h) => isCodexTokenGoatCommand(h?.command))
      list.forEach((h, hi) => {
        if (!mine[hi]) return
        ownKeys.add(keyOf(gi, hi))
        ownHashes.add(computeCodexHookHash(label, h.command, matcher))
        ownHashes.add(computeCodexHookHash(label, h.command))
      })
      const kept = mine.filter((m) => !m).length
      if (kept === 0 && list.length > 0) return
      let newHook = 0
      list.forEach((_h, hi) => {
        if (mine[hi]) return
        if (newGroup !== gi || newHook !== hi) rekey.set(keyOf(gi, hi), keyOf(newGroup, newHook))
        newHook++
      })
      newGroup++
    })
  }
  return { ownKeys, ownHashes, rekey }
}

/** Outcome of an {@link installCodex} call. */
export interface CodexInstallResult {
  readonly configPath: string
  readonly agentsPath: string
  readonly hookScriptPath: string
  /** The non-blank `AGENTS.override.md` in the Codex home, which Codex reads in place of `AGENTS.md`; null when there is none. Never edited. */
  readonly agentsOverridePath: string | null
  /** True when every artifact was already present and up to date (no write needed). */
  readonly alreadyInstalled: boolean
}

/** Install the Codex CLI integration. Always additive: never touches Claude Code's `~/.claude/settings.json` (the caller is responsible for also running the base install per README's "patches both Claude Code and Codex CLI in one pass"). Idempotent -- a second call reports `alreadyInstalled: true` and does not duplicate any hook entry or AGENTS.md block. */
export function installCodex(): CodexInstallResult {
  const paths = codexArtifactPaths()
  // The probe runs the commands at the shim's final path, so a failed one puts the earlier shim bytes back.
  const result = recordCreatedBy(paths, () =>
    undoCreatedOnFailure(paths, () => verifiedInstall([codexConfigPath()], installCodexFiles)))
  // Refresh once the shim is kept: a copy reaches only existing shims, and a rolled-back shim is never named.
  refreshHookPointer(installEntryPath())
  return result
}

/** Every file the Codex integration writes; the directories above them are what the created-configs ledger tracks too. */
function codexArtifactPaths(): string[] {
  return [codexConfigPath(), codexAgentsPath(), codexHookScriptPath(), codexLegacyHookScriptPath()]
}

/** The event keys whose trust entries are keyed by position, with the arg each one's key uses. */
const CODEX_TRUST_EVENTS: ReadonlyArray<readonly [string, string]> = [
  ...CODEX_HOOK_EVENTS.map((event) => [event, CODEX_EVENT_ARG[event]] as const),
  ...CODEX_GLOBAL_HOOK_EVENTS.map((event) => [event, CODEX_GLOBAL_EVENT_ARG[event]] as const),
]

/** Each user (non-token-goat) hook's trust key, keyed by the hook object so it can be found again after the install rewrites the groups around it. */
function userHookTrustKeys(configPath: string, hooks: NonNullable<CodexConfig['hooks']>): Map<object, string> {
  const keys = new Map<object, string>()
  for (const [event, eventArg] of CODEX_TRUST_EVENTS) {
    const groups = hooks[event] as CodexMatcherGroup[] | undefined
    if (!Array.isArray(groups)) continue
    groups.forEach((group, gi) => {
      ;(group?.hooks ?? []).forEach((hook, hi) => {
        if (hook && typeof hook === 'object' && !isCodexTokenGoatCommand(hook.command)) keys.set(hook, `${configPath}:${eventArg}:${gi}:${hi}`)
      })
    })
  }
  return keys
}

/** The trust-key moves for user hooks whose group index changed: a stale token-goat group ahead of them is stripped, so Codex (which keys trust by position) would otherwise find their trust one slot too high. */
function userTrustKeyMoves(configPath: string, hooks: NonNullable<CodexConfig['hooks']>, before: Map<object, string>): Map<string, string> {
  const moves = new Map<string, string>()
  for (const [event, eventArg] of CODEX_TRUST_EVENTS) {
    const groups = hooks[event] as CodexMatcherGroup[] | undefined
    if (!Array.isArray(groups)) continue
    groups.forEach((group, gi) => {
      ;(group?.hooks ?? []).forEach((hook, hi) => {
        const oldKey = hook && typeof hook === 'object' ? before.get(hook) : undefined
        const newKey = `${configPath}:${eventArg}:${gi}:${hi}`
        if (oldKey !== undefined && oldKey !== newKey) moves.set(oldKey, newKey)
      })
    })
  }
  return moves
}

/** Move each trust entry in `moves` to its new key; every old key is removed before any new key is written, so a chain of moves never overwrites an entry it still needs. Returns true when any entry moved. */
function moveTrustKeys(state: Record<string, { trusted_hash?: string }>, moves: Map<string, string>): boolean {
  const moved: Array<[string, { trusted_hash?: string }]> = []
  for (const [oldKey, newKey] of moves) {
    if (!(oldKey in state)) continue
    moved.push([newKey, state[oldKey]!])
    delete state[oldKey]
  }
  for (const [newKey, entry] of moved) state[newKey] = entry
  return moved.length > 0
}

function installCodexFiles(): CodexInstallResult {
  const configPath = codexConfigPath()
  const trustPath = codexTrustConfigPath()
  const agentsPath = codexAgentsPath()
  const scriptPath = codexHookScriptPath()

  // Built before the shim is written, so an unquotable hook path refuses with nothing written.
  for (const event of CODEX_HOOK_EVENTS) codexHookCommandFor(scriptPath, CODEX_EVENT_ARG[event])
  for (const event of CODEX_GLOBAL_HOOK_EVENTS) codexHookCommandFor(scriptPath, CODEX_GLOBAL_EVENT_ARG[event])

  // The shim is a generated, never-user-edited file: keep it in sync with the running token-goat version on every install call, independent of whether the config.toml hooks block itself needs any change.
  ensureDirSync(path.dirname(scriptPath))
  atomicWriteText(scriptPath, CODEX_HOOK_SCRIPT)
  atomicWriteText(codexLegacyHookScriptPath(), legacyShimForwarder('{}'))

  // strict: true -- a config.toml that exists but fails to parse must abort before any write (see CodexConfigParseError), not silently proceed as if it were empty and get clobbered below.
  const config = readCodexConfig(configPath, { strict: true })
  const hooks: NonNullable<CodexConfig['hooks']> = config.hooks ?? {}
  // Taken before the groups are rewritten below: a strip moves a user group to a lower index, and Codex keys its trust by that index.
  const userHookKeysBefore = userHookTrustKeys(trustPath, hooks)
  // An older install keyed its trust under the unresolved CODEX_HOME, where Codex never looks; the entries it wrote for token-goat's own hooks leave, the user's own stay.
  const unresolvedHome = codexUnresolvedHomeDir()
  const unresolvedPlan = unresolvedHome === null ? null : planStateCleanup(path.join(unresolvedHome, 'config.toml'), structuredClone(hooks) as Record<string, unknown>)

  let hooksChanged = false
  // State keys carrying a group's own real array position (see the write loop near the end of this function) go stale the moment that position changes; the migration cleanup below records the exact key of every token-goat entry it strips so the stale-key purge further down can drop it instead of leaving orphaned trust hashes behind.
  const staleStateKeysToRemove: string[] = []
  for (const event of CODEX_HOOK_EVENTS) {
    const eventArg = CODEX_EVENT_ARG[event]
    const expectedCommand = codexHookCommandFor(scriptPath, eventArg)
    // A hand-edited or foreign-tool-written config.toml can hold a scalar (e.g. a bare string) under a key that Codex CLI's own hooks schema requires to be an array of matcher-group tables; spreading a scalar here would silently split a string into single-character garbage entries, so treat any non-array shape as absent rather than corrupting the write.
    const groups = Array.isArray(hooks[event]) ? [...hooks[event]] : []
    // Migrate a group left behind by a previous token-goat version whose matcher string has since changed (e.g. CODEX_MATCHERS[0] widening from "view_image|Bash" to "view_image|shell|bash" to "view_image|Bash|exec|shell|bash"): stripStaleGroupHooks below only ever compares against the *current* matcher being installed, so a group under an old, no-longer-current matcher would otherwise survive untouched forever and permanently desync every later group's array position from what isCodexInstalled expects. A state key records the position the *existing* config wrote it under, so it has to be built from the group's original index; `idx` alone is the live-array index, which every splice below shifts down, which would record a key one slot short and leave the real orphan behind while transiently deleting a live entry's key.
    let removedGroups = 0
    for (let idx = 0; idx < groups.length; idx++) {
      const g = groups[idx]!
      if (g.matcher === undefined || (CODEX_MATCHERS as readonly string[]).includes(g.matcher)) continue
      const hookList = g.hooks ?? []
      const keptHooks = hookList.filter((h) => !isCodexTokenGoatCommand(h.command))
      if (keptHooks.length === hookList.length) continue
      const originalIdx = idx + removedGroups
      hookList.forEach((h, hi) => {
        if (isCodexTokenGoatCommand(h.command)) staleStateKeysToRemove.push(`${trustPath}:${eventArg}:${originalIdx}:${hi}`)
      })
      hooksChanged = true
      if (keptHooks.length > 0) {
        groups[idx] = { ...g, hooks: keptHooks }
      } else {
        groups.splice(idx, 1)
        idx--
        removedGroups++
      }
    }
    for (const matcher of CODEX_MATCHERS) {
      if (groupHasTokenGoat(groups, matcher, (c) => c === expectedCommand)) continue

      // A marker-matched entry whose baked command text is no longer current (stale execPath/entry path from a deleted dev checkout or a node version switch) is not "already installed" -- strip it before writing the current command, so a re-install upgrades in place instead of leaving a dead, unreachable entry next to nothing.
      const nextGroups = stripStaleGroupHooks(groups, isCodexTokenGoatCommand, { matcher })
      groups.length = 0
      groups.push(...nextGroups)

      groups.push({ matcher, hooks: [{ type: 'command', command: expectedCommand }] })
      hooksChanged = true
    }
    hooks[event] = groups
  }

  for (const event of CODEX_GLOBAL_HOOK_EVENTS) {
    const eventArg = CODEX_GLOBAL_EVENT_ARG[event]
    const expectedCommand = codexHookCommandFor(scriptPath, eventArg)
    // Same non-array-scalar guard as the matcher-scoped loop above: a foreign or hand-edited config.toml can hold a bare scalar under this key.
    const groups = Array.isArray(hooks[event]) ? [...hooks[event]] : []

    if (anyGroupHasTokenGoat(groups, (c) => c === expectedCommand)) {
      hooks[event] = groups
      continue
    }

    // Same stale-entry handling as the matcher loop above: strip any outdated token-goat entry before writing the current command.
    const nextGroups = stripStaleGroupHooks(groups, isCodexTokenGoatCommand)
    nextGroups.push({ hooks: [{ type: 'command', command: expectedCommand }] })
    hooks[event] = nextGroups
    hooksChanged = true
  }

  const agentsChanged = writeAgentsBlock(agentsPath)

  // Ensure [hooks.state] in config.toml carries the valid trusted_hash for each installed token-goat hook so Codex CLI never prompts or silently skips the hooks as untrusted.
  const hooksState = (hooks['state'] as Record<string, { trusted_hash?: string }> | undefined) ?? {}
  // Drop the trust hashes of exactly the entries the migration cleanup above stripped, so a stale group's old array position never leaves an orphaned key behind for a later, unrelated group to collide with.
  for (const key of staleStateKeysToRemove) {
    if (key in hooksState) {
      delete hooksState[key]
      hooksChanged = true
    }
  }
  if (unresolvedPlan !== null && unresolvedHome !== null) {
    const unresolvedPrefix = `${path.join(unresolvedHome, 'config.toml')}:`
    for (const [key, entry] of Object.entries(hooksState)) {
      if (!key.startsWith(unresolvedPrefix)) continue
      if (unresolvedPlan.ownKeys.has(key) || (typeof entry?.trusted_hash === 'string' && unresolvedPlan.ownHashes.has(entry.trusted_hash))) {
        delete hooksState[key]
        hooksChanged = true
      }
    }
  }
  // After the purge above: a moved user entry can land on a stale key's slot, and the purge must not delete it.
  if (moveTrustKeys(hooksState, userTrustKeyMoves(trustPath, hooks, userHookKeysBefore))) hooksChanged = true
  for (const event of CODEX_HOOK_EVENTS) {
    const eventArg = CODEX_EVENT_ARG[event]
    const groups = (hooks[event] as CodexMatcherGroup[] | undefined) ?? []
    for (let groupIndex = 0; groupIndex < groups.length; groupIndex++) {
      const g = groups[groupIndex]
      if (g && g.matcher && CODEX_MATCHERS.includes(g.matcher as (typeof CODEX_MATCHERS)[number])) {
        const hookList = g.hooks ?? []
        for (let hookIndex = 0; hookIndex < hookList.length; hookIndex++) {
          const h = hookList[hookIndex]
          if (h && isCodexTokenGoatCommand(h.command)) {
            const stateKey = `${trustPath}:${eventArg}:${groupIndex}:${hookIndex}`
            const hash = computeCodexHookHash(eventArg, h.command, g.matcher)
            if (hooksState[stateKey]?.trusted_hash !== hash) {
              hooksState[stateKey] = { ...hooksState[stateKey], trusted_hash: hash }
              hooksChanged = true
            }
          }
        }
      }
    }
  }

  for (const event of CODEX_GLOBAL_HOOK_EVENTS) {
    const eventArg = CODEX_GLOBAL_EVENT_ARG[event]
    const groups = (hooks[event] as CodexMatcherGroup[] | undefined) ?? []
    for (let groupIndex = 0; groupIndex < groups.length; groupIndex++) {
      const g = groups[groupIndex]
      if (!g) continue
      const hookList = g.hooks ?? []
      for (let hookIndex = 0; hookIndex < hookList.length; hookIndex++) {
        const h = hookList[hookIndex]
        if (h && isCodexTokenGoatCommand(h.command)) {
          const stateKey = `${trustPath}:${eventArg}:${groupIndex}:${hookIndex}`
          const hash = computeCodexHookHash(eventArg, h.command)
          if (hooksState[stateKey]?.trusted_hash !== hash) {
            hooksState[stateKey] = { ...hooksState[stateKey], trusted_hash: hash }
            hooksChanged = true
          }
        }
      }
    }
  }

  if (Object.keys(hooksState).length > 0) {
    hooks['state'] = hooksState
  }

  if (hooksChanged) {
    config.hooks = hooks
    ensureDirSync(path.dirname(configPath))
    backupFile(configPath)
    // Append a delimited block to the user's own text rather than re-serializing the file, which would drop every comment in it; the whole-file rewrite is the fallback for a layout the append cannot express.
    const before = readUserConfigFile(configPath)
    writeConfigText(configPath, appendManagedBlock(before, config) ?? stringify(config as Record<string, unknown>))
  }

  return {
    configPath,
    agentsPath,
    hookScriptPath: scriptPath,
    agentsOverridePath: nonBlankAgentsOverride(),
    alreadyInstalled: !hooksChanged && !agentsChanged,
  }
}

/** Remove the Codex CLI integration: strips only token-goat's own hook entries from `config.toml` (preserving any other hooks/keys), strips the delimited block from `AGENTS.md` (preserving any other content), and removes the hook shim script. Returns true when at least one of the three was present and removed; false when nothing was installed (no writes occur in that case). */
export function uninstallCodex(): boolean {
  const configPath = codexConfigPath()
  const agentsPath = codexAgentsPath()
  const scriptPath = codexHookScriptPath()

  let removedAny = false

  // Strict, as install reads it: a file that is there but cannot be read or parsed may still wire hooks that run the shim, so uninstall stops here with the file, the shim, the AGENTS.md block and the file's backups as they were, rather than read it as holding no hooks and delete what those hooks run.
  const config = readCodexConfig(configPath, { strict: true, command: 'uninstall' })
  const hooks = config.hooks
  // Set when the config is rewritten from the parsed data, which loses comments: the pre-install backup is then the only copy of them and must stay.
  let keepBackups = false
  // Set when the notice for a chained hook command already named the backups that stay.
  let chainedKept = false
  if (hooks !== undefined) {
    // Planned from the config as read, before the strip moves any group.
    const plan = planStateCleanup(codexTrustConfigPath(), structuredClone(hooks) as Record<string, unknown>)
    const chained: string[] = []
    const hooksRemoved = stripOwnHooksFromMap(hooks, isCodexTokenGoatCommand, (command, args) => {
      if (!isPlainTokenGoatHook(command, args)) chained.push(command)
    })
    // Only token-goat's own trust entries go: the ones keyed to a group just stripped, or whose hash is of a token-goat command. A user's own entries stay, renamed where the strip moved their group.
    const hooksState = hooks['state'] as Record<string, unknown> | undefined
    let stateChanged = false
    if (hooksState && typeof hooksState === 'object') {
      const kept: Array<[string, unknown]> = []
      const moved: Array<[string, unknown]> = []
      for (const [key, value] of Object.entries(hooksState)) {
        const hash = (value as { trusted_hash?: unknown } | null)?.trusted_hash
        if (plan.ownKeys.has(key) || (typeof hash === 'string' && plan.ownHashes.has(hash))) {
          stateChanged = true
          continue
        }
        const next = plan.rekey.get(key)
        if (next === undefined) kept.push([key, value])
        else {
          moved.push([next, value])
          stateChanged = true
        }
      }
      for (const k of Object.keys(hooksState)) delete hooksState[k]
      for (const [k, v] of [...kept, ...moved]) hooksState[k] = v
      if (Object.keys(hooksState).length === 0) {
        delete hooks['state']
      }
    }
    if (hooksRemoved || stateChanged) {
      if (Object.keys(hooks).length === 0) {
        delete config.hooks
      } else {
        config.hooks = hooks
      }
      backupFile(configPath)
      const before = readUserConfigFile(configPath)
      const text = removeManagedBlockText(before, config, plan.rekey)
      if (text === undefined) {
        // A file that stringify(parse()) reproduces exactly has no comments or layout to lose.
        try {
          keepBackups = stringify(parse(before) as Record<string, unknown>) !== before
        } catch {
          keepBackups = true
        }
      }
      writeConfigText(configPath, text ?? stringify(config as Record<string, unknown>))
      // A command a user chained onto our entry is gone from the file: the backup that holds it stays and is named.
      if (chained.length > 0 && keepChainedHookBackup(configPath, chained)) chainedKept = true
      removedAny = true
    }
  }

  if (stripAgentsBlock(agentsPath)) {
    removedAny = true
  }

  for (const p of [scriptPath, codexLegacyHookScriptPath()]) {
    if (removeHookTargetFile(p)) removedAny = true
  }
  removeHookShimPointer([scriptPath, codexLegacyHookScriptPath()])

  // The timestamped backups of this config are token-goat's own litter, so they leave with it, unless the oldest holds a comment the file lacks, whichever run lost it.
  if (!chainedKept) removeCreatedBackupsKeepingComments(configPath, ['#'], keepBackups)
  removeCreatedTree(codexArtifactPaths())

  return removedAny
}

/** Every token-goat hook entry in Codex's config.toml, split the way the shell Codex runs it in would (PowerShell on Windows, sh elsewhere), and whether it is a command this build writes. Empty when nothing is wired or the file does not parse. */
export function wiredCodexHookWords(): WiredHookEntry[] {
  const hooks = readCodexConfig(codexConfigPath()).hooks ?? {}
  const scriptPath = codexHookScriptPath()
  const expected = new Set([...Object.values(CODEX_EVENT_ARG), ...Object.values(CODEX_GLOBAL_EVENT_ARG)].map((arg) => codexHookCommandFor(scriptPath, arg, { sync: false })))
  const hooksState = (hooks['state'] as Record<string, { trusted_hash?: string }> | undefined) ?? {}
  const configPath = codexTrustConfigPath()
  const out: WiredHookEntry[] = []
  for (const [event, groups] of Object.entries(hooks)) {
    if (event === 'state' || !Array.isArray(groups)) continue
    const eventArg = (CODEX_EVENT_ARG as Record<string, string>)[event] ?? (CODEX_GLOBAL_EVENT_ARG as Record<string, string>)[event]
    const isGlobal = (CODEX_GLOBAL_EVENT_ARG as Record<string, string>)[event] !== undefined
    for (let groupIndex = 0; groupIndex < groups.length; groupIndex++) {
      const g = groups[groupIndex]
      const hookList = Array.isArray(g?.hooks) ? g.hooks : []
      for (let hookIndex = 0; hookIndex < hookList.length; hookIndex++) {
        const h = hookList[hookIndex]
        if (h !== undefined && isCodexTokenGoatCommand(h.command)) {
          const command: string = h.command
          const matcher: unknown = g?.matcher
          // Only a position install trusts by hash is judged: an event or matcher this build never writes is left unjudged.
          const judged = eventArg !== undefined && (isGlobal || (typeof matcher === 'string' && (CODEX_MATCHERS as readonly string[]).includes(matcher)))
          const trusted = judged ? hooksState[`${configPath}:${eventArg}:${groupIndex}:${hookIndex}`]?.trusted_hash === computeCodexHookHash(eventArg, command, isGlobal ? undefined : (matcher as string)) : undefined
          out.push({
            words: splitHookCommand(command, process.platform === 'win32' ? 'powershell' : 'sh'),
            current: expected.has(command),
            guarded: guardVersionOf(command) !== undefined,
            ...(trusted === undefined ? {} : { trusted }),
          })
        }
      }
    }
  }
  return out
}

/** Is the Codex CLI integration currently present? True only when every (event, matcher) pair carries a token-goat hook entry, the shim script exists on disk, the AGENTS.md delimited block is present, and every hook entry has its trusted_hash recorded under [hooks.state]. A partial install (e.g. config.toml wired but the shim script deleted by hand, or an untrusted/stale hash in hooks.state) reads as not installed, so {@link installCodex} will top up what's missing. */
export function isCodexInstalled(): boolean {
  const configPath = codexConfigPath()
  const trustPath = codexTrustConfigPath()
  const config = readCodexConfig(configPath)
  const hooks = config.hooks
  if (hooks === undefined) return false
  const scriptPath = codexHookScriptPath()
  const hooksState = (hooks['state'] as Record<string, { trusted_hash?: string }> | undefined) ?? {}

  for (const event of CODEX_HOOK_EVENTS) {
    const eventArg = CODEX_EVENT_ARG[event]
    const expectedCommand = codexHookCommandFor(scriptPath, eventArg, { sync: false })
    const groups = (hooks[event] as CodexMatcherGroup[] | undefined) ?? []
    for (const matcher of CODEX_MATCHERS) {
      // Locate the entry's real position rather than assuming it sits at CODEX_MATCHERS's own index: a foreign or previous-version group ahead of ours in the array shifts every position, and a state key built from the wrong index never matches what installCodex actually wrote.
      const position = findTokenGoatEntryPosition(groups, matcher, (c) => c === expectedCommand)
      if (position === undefined) return false
      const stateKey = `${trustPath}:${eventArg}:${position.groupIndex}:${position.hookIndex}`
      const expectedHash = computeCodexHookHash(eventArg, expectedCommand, matcher)
      if (hooksState[stateKey]?.trusted_hash !== expectedHash) return false
    }
  }
  for (const event of CODEX_GLOBAL_HOOK_EVENTS) {
    const eventArg = CODEX_GLOBAL_EVENT_ARG[event]
    const expectedCommand = codexHookCommandFor(scriptPath, eventArg, { sync: false })
    const groups = (hooks[event] as CodexMatcherGroup[] | undefined) ?? []
    // Same real-position lookup as above, but matcher-blind: a global (matcher-less) event can have a foreign group ahead of ours, so the hardcoded ":0:0" state key was wrong under the same conditions, and both write sides (anyGroupHasTokenGoat and the [hooks.state] loop below it) scan every group regardless of `matcher`, so demanding a matcher-less group here would report not-installed forever for an entry install itself writes and trusts.
    const position = findAnyTokenGoatEntryPosition(groups, (c) => c === expectedCommand)
    if (position === undefined) return false
    const stateKey = `${trustPath}:${eventArg}:${position.groupIndex}:${position.hookIndex}`
    const expectedHash = computeCodexHookHash(eventArg, expectedCommand)
    if (hooksState[stateKey]?.trusted_hash !== expectedHash) return false
  }
  if (!fs.existsSync(scriptPath)) return false

  let agents: string
  try {
    agents = fs.readFileSync(codexAgentsPath(), 'utf8')
  } catch {
    return false
  }
  return agents.includes(AGENTS_BEGIN) && agents.includes(AGENTS_END)
}

// --- AGENTS.md delimited-block writer ---

const AGENTS_BEGIN = '<!-- token-goat-codex-begin -->'
const AGENTS_END = '<!-- token-goat-codex-end -->'

/** Routing-guidance block, adapted for Codex's own tool names (see `CODEX_TOOL_NAME_MAP` in `../hooks_cli.ts`). */
function buildAgentsBlock(): string {
  return buildGuidanceBlock({
    beginMarker: AGENTS_BEGIN,
    endMarker: AGENTS_END,
    fallbackToolClause:
      "Codex's native `exec`, `apply_patch`, and `view_image` tools (shell commands like `cat`/`type` run inside `exec`)",
    gdrive: loadConfig().gdrive.enabled,
  })
}

/** Write the delimited block into `p`, preserving everything outside the markers. Returns false (no write) when the file already contains this exact block -- the idempotent re-install case. */
function writeAgentsBlock(p: string): boolean {
  return upsertDelimitedBlock(p, AGENTS_BEGIN, AGENTS_END, buildAgentsBlock())
}

/** Strip the delimited block from `p`, preserving everything outside the markers. */
function stripAgentsBlock(p: string): boolean {
  return stripDelimitedBlock(p, AGENTS_BEGIN, AGENTS_END)
}
