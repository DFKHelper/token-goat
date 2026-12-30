/** Kimi Code CLI (MoonshotAI/kimi-code) install / uninstall writer. `token-goat install --kimi` patches Kimi Code in addition to the base Claude Code install, exactly like `--codex`. This module only ever touches paths under Kimi's own data root, which is `$KIMI_CODE_HOME` when set and `~/.kimi-code` otherwise (`docs/en/configuration/data-locations.md`: "The default data root is `~/.kimi-code/`" and "If you need to move the data directory elsewhere ... set `KIMI_CODE_HOME`"). Four artifacts are installed: - `<root>/hooks/token-goat-shim.cjs` -- {@link KIMI_HOOK_SCRIPT} written to disk. `<root>/hooks/` is Kimi's own documented location for hook scripts (`docs/en/customization/hooks.md` wires its worked example as `node ~/.kimi-code/hooks/block-dangerous-bash.mjs`). The shim is invoked with the absolute Node binary and a baked token-goat entry path rather than a bare `node`/`token-goat` on PATH, same rationale as the Codex and Copilot CLI bridges. Rewritten unconditionally on every install so an upgraded token-goat's shim logic always reaches disk. - `<root>/config.toml` -- `[[hooks]]` entries, one per wired event. That is Kimi's real hook config shape: an array of tables whose schema accepts exactly `event`, `matcher`, `command`, and `timeout` and rejects anything else (`HookDefSchema` is `.strict()` in `packages/agent-core-v2/src/agent/externalHooks/configSection.ts`), which is why nothing else is written into those tables. `matcher` is omitted so each hook matches every target -- Kimi documents an omitted matcher as "matches all", and token-goat's own handlers already filter by tool name. Parsed and serialized with `smol-toml`, the same library `config.ts` uses for token-goat's own config, so no TOML is hand-rolled. Every other key in the file is preserved verbatim, and a timestamped `.bak` is written before any in-place edit. - `<root>/AGENTS.md` -- the shared routing-guidance block between `<!-- token-goat-kimi-begin -->` / `<!-- token-goat-kimi-end -->` markers. Kimi reads global instructions from `$KIMI_CODE_HOME/AGENTS.md` (`docs/en/customization/agents.md`: "Global Kimi-specific instructions can live at `$KIMI_CODE_HOME/AGENTS.md`"). Content outside the markers is always preserved. - `<root>/skills/token-goat/SKILL.md` -- the same gate body as Claude Code's skill, under frontmatter Kimi actually parses. Kimi loads user skills from `$KIMI_CODE_HOME/skills/` (`docs/en/customization/skills.md`), and a directory-form `SKILL.md` **must** declare both `name` and `description` or parsing fails -- so those two fields are written and nothing else. A corrupt-but-recoverable `config.toml` (exists but fails to parse) is never silently clobbered: {@link installKimi} throws {@link KimiConfigParseError} before any write, mirroring `codex_install.ts`'s strict-mode guard. */

import { registerHookShim, removeHookShimPointer } from '../hook_pointer.js'
import * as fs from 'node:fs'
import * as path from 'node:path'

import { parse, stringify } from 'smol-toml'

import {
  recordCreatedBy,
  removeCreatedBackups,
  removeCreatedBackupsKeepingComments,
  removeCreatedTree,
  reportRemovalFailure,
  undoCreatedOnFailure,
} from './created_configs.js'
import { kimiHome, kimiConfigPath, removeHookTargetFile } from '../purge.js'
import { atomicWriteText, ensureDirSync, extractErrorMessage, hookCommandFor } from '../util.js'
import { stripDelimitedBlock, upsertDelimitedBlock, writeConfigText, writeIfDifferent } from '../util_config.js'
import { backupFile } from '../backup_files.js'
import { readUserConfigFile, userConfigText } from '../util_config.js'
import { anchoredMarkerPattern, keepChainedHookBackup } from '../install.js'
import { isPlainTokenGoatHook } from '../plain_hook_command.js'
import { guardVersionOf } from '../hook_guard.js'
import { verifiedInstall } from '../hook_selftest.js'
import { nativeHookBinary, nativeHookCommandLine, HookCommandRewriteError, hookCommandRewrittenSpan, refreshHookPointer, splitHookCommand, type WiredHookEntry } from '../native_hook.js'
import { KIMI_HOOK_SCRIPT } from './kimi.js'
import { LEGACY_SHIM_FILE, SHIM_FILE, legacyShimForwarder } from './shim_common.js'
import { buildGuidanceBlock, buildGuidanceBody, skillDescriptionLine } from './guidance_block.js'
import { installEntryPath } from '../process_util.js'
import { loadConfig } from '../config.js'
import { echoedValue } from '../hint_suggestion_guard.js'
import { firstLineDisplaySafe } from '../paths.js'
import { commandForEntry } from '../entry_command.js'

/** Kimi Code event names token-goat wires, mapped to the internal event arg. Every name here is a member of `HOOK_EVENT_TYPES` in `packages/agent-core-v2/src/agent/externalHooks/types.ts`. `PostToolUseFailure` ("Triggered after a tool fails or is blocked", https://github.com/MoonshotAI/kimi-code/blob/main/docs/en/customization/hooks.md) reaches `src/hooks_tool_failure.ts`. The remaining real Kimi events (`Notification`, `Stop`, `StopFailure`, `Interrupt`, `PermissionRequest`, `PermissionResult`, `UserPromptQueued`, `TurnStarted`, `TaskStarted`, `SubagentStart`, `SessionEnd`, `SessionHeartbeat`, `PostCompact`) are left unwired: none of them has a token-goat server-side handler to dispatch to, so wiring them would spawn a process per event to do nothing. */
const KIMI_EVENT_ARG: Readonly<Record<string, string>> = {
  PreToolUse: 'pre_tool_use',
  PostToolUse: 'post_tool_use',
  PostToolUseFailure: 'post_tool_use_failure',
  PreCompact: 'pre_compact',
  UserPromptSubmit: 'user_prompt_submit',
  SubagentStop: 'subagent_stop',
  SessionStart: 'session_start',
}

/** Wired Kimi event names, in the order they are written to `config.toml`. */
export const KIMI_HOOK_EVENTS: readonly string[] = Object.keys(KIMI_EVENT_ARG)

/** One `[[hooks]]` entry as Kimi's `config.toml` stores it. Only the four fields `HookDefSchema` accepts appear here; the schema is `.strict()`, so an extra key makes the whole config file fail to load. */
interface KimiHookEntry {
  event: string
  matcher?: string
  command: string
  timeout?: number
}

/** The `config.toml` shape read/written; unknown top-level keys are preserved verbatim. */
interface KimiConfig {
  hooks?: KimiHookEntry[]
  [key: string]: unknown
}

/** Thrown by {@link installKimi}/{@link uninstallKimi} when `config.toml` exists but cannot be read or isn't parseable as TOML. */
export class KimiConfigParseError extends Error {}

export { kimiHome, kimiConfigPath } from '../purge.js'

/** Absolute path to Kimi's global `AGENTS.md`. */
export function kimiAgentsPath(): string {
  return path.join(kimiHome(), 'AGENTS.md')
}

/** Absolute path the Kimi hook shim script is installed to. */
export function kimiHookScriptPath(): string {
  return path.join(kimiHome(), 'hooks', SHIM_FILE)
}
registerHookShim('kimi', kimiHookScriptPath)

/** The shim's pre-`.cjs` path, now a forwarder to it (see {@link LEGACY_SHIM_FILE}). */
function kimiLegacyHookScriptPath(): string {
  return path.join(kimiHome(), 'hooks', LEGACY_SHIM_FILE)
}

/** Absolute path to the token-goat skill directory Kimi loads. */
export function kimiSkillDir(): string {
  return path.join(kimiHome(), 'skills', 'token-goat')
}

/** Absolute path to `<root>/skills/token-goat/SKILL.md`. */
export function kimiSkillPath(): string {
  return path.join(kimiSkillDir(), 'SKILL.md')
}

/** Parse `config.toml` at `p`. A missing file yields `{}`; when `opts.strict` is true, one that is there but cannot be read or does not parse throws {@link KimiConfigParseError}, worded for `opts.command`, instead. */
function readKimiConfig(p: string, opts: { strict?: boolean; command?: 'install' | 'uninstall' } = {}): KimiConfig {
  const refuse = (problem: string, detail?: string): KimiConfigParseError =>
    new KimiConfigParseError(
      (opts.command === 'uninstall'
        ? `Kimi Code config file ${echoedValue(p)} is unreadable: it ${problem}. Uninstall left it untouched, along with the hook shim it may still name, the AGENTS.md block, the skill and the file's backups; fix the file and run uninstall again.`
        : `Kimi Code config file ${echoedValue(p)} ${problem}. Fix or back up the file before running install.`) + (detail === undefined ? '' : ` (${detail})`),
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
  const raw = userConfigText(bytes)
  if (raw === undefined) {
    if (opts.strict === true) throw refuse('exists but is not readable as text')
    return {}
  }
  try {
    return parse(raw) as KimiConfig
  } catch (e) {
    if (opts.strict === true) throw refuse('exists but contains invalid TOML', firstLineDisplaySafe(extractErrorMessage(e)))
    return {}
  }
}

/** Marker substring identifying a token-goat-authored Kimi hook command. */
const KIMI_COMMAND_MARKER = 'token-goat'
const KIMI_MARKER_PATTERN = anchoredMarkerPattern(KIMI_COMMAND_MARKER)

/** True when `command` is a token-goat-authored Kimi hook invocation, anchored so an unrelated command that merely contains the word cannot false-positive. */
function isKimiTokenGoatCommand(command: unknown): boolean {
  return typeof command === 'string' && KIMI_MARKER_PATTERN.test(command)
}

export const KIMI_GUIDANCE_BEGIN = '<!-- token-goat-kimi-begin -->'
export const KIMI_GUIDANCE_END = '<!-- token-goat-kimi-end -->'
const AGENTS_BEGIN = KIMI_GUIDANCE_BEGIN
const AGENTS_END = KIMI_GUIDANCE_END

/** Routing-guidance block, adapted for Kimi Code's own tool names (see `docs/en/reference/tools.md` in MoonshotAI/kimi-code). */
function buildKimiAgentsBlock(): string {
  return buildGuidanceBlock({
    beginMarker: AGENTS_BEGIN,
    endMarker: AGENTS_END,
    fallbackToolClause:
      "Kimi Code's native `Read`, `Grep`, `Glob`, and `ReadMediaFile` tools (shell commands like `cat`/`type` run inside `Bash`)",
    gdrive: loadConfig().gdrive.enabled,
  })
}

function writeKimiAgentsBlock(p: string): boolean {
  return upsertDelimitedBlock(p, AGENTS_BEGIN, AGENTS_END, buildKimiAgentsBlock())
}

function stripKimiAgentsBlock(p: string): boolean {
  return stripDelimitedBlock(p, AGENTS_BEGIN, AGENTS_END)
}

/** The SKILL.md Kimi loads. Only `name` and `description` are declared: those two are required for a directory-form skill, and every other frontmatter field Kimi documents (`type`, `whenToUse`, `disableModelInvocation`, `arguments`) would change invocation semantics token-goat does not want. Notably there is no `allowed-tools` key in Kimi's schema, so none is written. */
function kimiSkillContent(): string {
  const gdrive = loadConfig().gdrive.enabled
  const frontmatter = [
    '---',
    'name: token-goat',
    skillDescriptionLine(gdrive),
    '---',
  ].join('\n')
  const body = buildGuidanceBody("Kimi Code's own Read, Grep, and Glob preference rules", { gdrive })
  return `${frontmatter}\n\n${body}\n`
}

/** Write (or refresh) the skill, returning false when it was already up to date. `writeIfDifferent` already does the read-compare-mkdir-atomic-write dance, including creating the parent directory, so there is nothing skill-specific left to hand-roll here. */
function writeKimiSkill(): boolean {
  return writeIfDifferent(kimiSkillPath(), kimiSkillContent(), true)
}

/** Outcome of an {@link installKimi} call. */
export interface KimiInstallResult {
  readonly configPath: string
  readonly agentsPath: string
  readonly hookScriptPath: string
  readonly skillPath: string
  /** True when every artifact was already present and up to date (no write needed). */
  readonly alreadyInstalled: boolean
}

/** Every file the Kimi integration writes; the directories above them are what the created-configs ledger tracks too. */
function kimiArtifactPaths(): string[] {
  return [kimiConfigPath(), kimiAgentsPath(), kimiSkillPath(), kimiHookScriptPath(), kimiLegacyHookScriptPath()]
}

/** Install the Kimi Code CLI integration. */
export function installKimi(): KimiInstallResult {
  const paths = kimiArtifactPaths()
  const result = recordCreatedBy(paths, () =>
    undoCreatedOnFailure(paths, () => verifiedInstall([kimiConfigPath()], installKimiFiles)))
  // Refresh once the shim is kept: a copy reaches only existing shims, and a rolled-back shim is never named.
  refreshHookPointer(installEntryPath())
  return result
}

function kimiRewriteRefusal(span: string, command: string): HookCommandRewriteError {
  return new HookCommandRewriteError(
    `Kimi Code runs hook commands through cmd.exe, which replaces ${span} with the value of the environment ` +
      `variable of that name whenever one is set, before it reads any quotes, so the hook command token-goat ` +
      `would write (${command}) would not run token-goat. Nothing was written. Move the path that contains ` +
      `${echoedValue(span)} (the Kimi Code home, token-goat's install directory, or Node's) to one without a ` +
      `%...% pair, then run \`${commandForEntry('token-goat install --kimi')}\` again.`,
  )
}

const KIMI_HOOKS_BEGIN = '# token-goat-kimi-hooks-begin'
/** Begin marker for a block whose line break above it was added by token-goat (the user's last line had none), so removal takes that break back out too. */
const KIMI_HOOKS_BEGIN_NO_EOL = '# token-goat-kimi-hooks-begin (added line break above)'
const KIMI_HOOKS_END = '# token-goat-kimi-hooks-end'

/** Canonical text of a config, so two configs compare by content, not by layout. */
function canonicalKimiToml(value: unknown): string {
  return stringify(value as Record<string, unknown>)
}

/** The managed `[[hooks]]` block as text, in the file's own line endings. */
function kimiHooksBlockText(beginMarker: string, desired: KimiHookEntry[], eol: string): string {
  const body = stringify({ hooks: desired } as Record<string, unknown>).trimEnd().split('\n')
  return [beginMarker, ...body, KIMI_HOOKS_END, ''].join(eol)
}

/** `text` with token-goat's managed hooks block taken out, or undefined when there is no complete block. Lines are compared without their trailing carriage return, so a CRLF file matches too. */
function removeKimiHooksBlock(text: string): string | undefined {
  const lines = text.split('\n')
  const begin = lines.findIndex((l) => l.trimEnd() === KIMI_HOOKS_BEGIN || l.trimEnd() === KIMI_HOOKS_BEGIN_NO_EOL)
  if (begin < 0) return undefined
  const end = lines.findIndex((l, i) => i > begin && l.trimEnd() === KIMI_HOOKS_END)
  if (end < 0) return undefined
  const before = lines.slice(0, begin)
  const after = lines.slice(end + 1)
  if (lines[begin]?.trimEnd() === KIMI_HOOKS_BEGIN_NO_EOL && after.join('\n') === '') {
    // The break added above the block was the file's eol; on CRLF its '\r' stays on the line above, so take it back.
    const tail = before.pop()
    if (tail === undefined) return ''
    return [...before, lines[begin]?.endsWith('\r') ? tail.replace(/\r$/, '') : tail].join('\n')
  }
  return [...before, ...after].join('\n')
}

/** The user's text with the managed hooks block appended, or undefined when that text does not parse to exactly `target`. The user's bytes, comments and layout stay as written; the caller re-serializes the whole file on undefined. */
function appendKimiHooksBlock(original: string, target: KimiConfig, desired: KimiHookEntry[]): string | undefined {
  const eol = original.includes('\r\n') ? '\r\n' : '\n'
  const base = removeKimiHooksBlock(original) ?? original
  const candidate =
    base.length === 0 || base.endsWith('\n')
      ? base + kimiHooksBlockText(KIMI_HOOKS_BEGIN, desired, eol)
      : base + eol + kimiHooksBlockText(KIMI_HOOKS_BEGIN_NO_EOL, desired, eol)
  try {
    return canonicalKimiToml(parse(candidate)) === canonicalKimiToml(target) ? candidate : undefined
  } catch {
    return undefined
  }
}

/** The user's text with the managed hooks block taken out, or undefined when the result does not parse to exactly `target`; the caller re-serializes the whole file on undefined. */
function restoreKimiUserText(original: string, target: KimiConfig): string | undefined {
  const restored = removeKimiHooksBlock(original)
  if (restored === undefined) return undefined
  try {
    return canonicalKimiToml(parse(restored)) === canonicalKimiToml(target) ? restored : undefined
  } catch {
    return undefined
  }
}

function installKimiFiles(): KimiInstallResult {
  const configPath = kimiConfigPath()
  const agentsPath = kimiAgentsPath()
  const scriptPath = kimiHookScriptPath()
  let desired: KimiHookEntry[]
  try {
    desired = KIMI_HOOK_EVENTS.map((event) => ({
      event,
      command: kimiHookCommandFor(scriptPath, KIMI_EVENT_ARG[event] ?? ''),
    }))
  } catch (err) {
    // The guarded cmd form cannot be built around a %NAME% pair; name the path to move, as the Node form does.
    const refused = err instanceof HookCommandRewriteError ? err.command : undefined
    const refusedSpan = refused === undefined ? undefined : hookCommandRewrittenSpan(refused, 'cmd')
    if (refused === undefined || refusedSpan === undefined) throw err
    throw kimiRewriteRefusal(refusedSpan, refused)
  }
  // Refused before anything is written: a hook whose paths cmd.exe rewrites would run some other path on every call.
  for (const { command } of process.platform === 'win32' ? desired : []) {
    const span = hookCommandRewrittenSpan(command, 'cmd')
    if (span !== undefined) {
      throw kimiRewriteRefusal(span, command)
    }
  }

  ensureDirSync(path.dirname(scriptPath))
  atomicWriteText(scriptPath, KIMI_HOOK_SCRIPT)
  atomicWriteText(kimiLegacyHookScriptPath(), legacyShimForwarder(''))

  // strict: true -- a config.toml that exists but fails to parse must abort before any write, not silently proceed as if it were empty and get clobbered below.
  const config = readKimiConfig(configPath, { strict: true })
  const existing = Array.isArray(config.hooks) ? config.hooks : []

  // Everything token-goat did not write is preserved as-is; our own entries are rebuilt from scratch so a re-install upgrades a stale baked path in place instead of leaving a dead duplicate next to the current one.
  const foreign = existing.filter((h) => !isKimiTokenGoatCommand(h?.command))
  const ours = existing.filter((h) => isKimiTokenGoatCommand(h?.command))
  const hooksChanged = JSON.stringify(ours) !== JSON.stringify(desired)

  const agentsChanged = writeKimiAgentsBlock(agentsPath)
  const skillChanged = writeKimiSkill()

  if (hooksChanged) {
    config.hooks = [...foreign, ...desired]
    ensureDirSync(path.dirname(configPath))
    backupFile(configPath)
    const original = readUserConfigFile(configPath)
    writeConfigText(configPath, appendKimiHooksBlock(original, config, desired) ?? stringify(config as Record<string, unknown>))
  }

  return {
    configPath,
    agentsPath,
    hookScriptPath: scriptPath,
    skillPath: kimiSkillPath(),
    alreadyInstalled: !hooksChanged && !agentsChanged && !skillChanged,
  }
}

/** Remove the Kimi Code integration: strips only token-goat's own `[[hooks]]` entries, the delimited AGENTS.md block, the skill directory, and the shim script. Returns true when anything was actually removed. */
export function uninstallKimi(): boolean {
  const configPath = kimiConfigPath()
  // Strict, as install reads it: a file that is there but cannot be read or parsed may still wire hooks that run the shim, so uninstall stops here with the file, the shim, the AGENTS.md block, the skill and the file's backups as they were.
  const config = readKimiConfig(configPath, { strict: true, command: 'uninstall' })
  let removed = false
  // Set when the rewrite fell back to re-serializing the file, which drops its comments: the backup then holds the only copy of them, so it stays.
  let keepConfigBackups = false

  if (Array.isArray(config.hooks)) {
    const chained: string[] = []
    const kept = config.hooks.filter((h) => {
      if (!isKimiTokenGoatCommand(h?.command)) return true
      // A command that is not exactly a form token-goat writes holds text a user added: it goes, but its backup stays.
      if (!isPlainTokenGoatHook(h.command as string)) chained.push(h.command as string)
      return false
    })
    if (kept.length !== config.hooks.length) {
      if (kept.length === 0) {
        delete config.hooks
      } else {
        config.hooks = kept
      }
      const original = readUserConfigFile(configPath)
      const restored = restoreKimiUserText(original, config)
      keepConfigBackups = restored === undefined
      backupFile(configPath)
      writeConfigText(configPath, restored ?? stringify(config as Record<string, unknown>))
      removed = true
      // Named before the backups are judged below; with no backup to name, the comment rule decides as before.
      if (chained.length > 0 && keepChainedHookBackup(configPath, chained)) keepConfigBackups = true
    }
  }

  if (stripKimiAgentsBlock(kimiAgentsPath())) removed = true

  try {
    if (fs.existsSync(kimiSkillDir())) {
      // The directory removal below takes the skill file's own timestamped backups with it; this only drops the now-dangling ledger entries for them, mirroring the config cleanup below.
      removeCreatedBackups(kimiSkillPath())
      fs.rmSync(kimiSkillDir(), { recursive: true, force: true })
      removed = true
    }
  } catch (err) {
    // A locked skill directory must not fail the whole uninstall: the failure is reported and the rest runs.
    reportRemovalFailure(kimiSkillDir(), err)
  }

  for (const p of [kimiHookScriptPath(), kimiLegacyHookScriptPath()]) {
    try {
      if (removeHookTargetFile(p)) removed = true
    } catch (err) {
      reportRemovalFailure(p, err)
    }
  }
  removeHookShimPointer([kimiHookScriptPath(), kimiLegacyHookScriptPath()])

  // The timestamped backups of this config are token-goat's own litter, so they leave with it, unless the oldest holds a comment the file lacks, whichever run lost it.
  removeCreatedBackupsKeepingComments(configPath, ['#'], keepConfigBackups)
  removeCreatedTree(kimiArtifactPaths())

  return removed
}

/** Kimi runs hooks by create_subprocess_shell (kimi-cli hooks/runner.py @9ab1286): cmd.exe on Windows. */
export function kimiHookCommandFor(scriptPath: string, eventArg: string, opts: { sync?: boolean } = {}): string {
  const bin = nativeHookBinary(installEntryPath(), opts)
  const native = nativeHookCommandLine(
    process.platform === 'win32' ? 'cmd' : 'sh',
    bin,
    'kimi',
    scriptPath,
    eventArg,
  )
  return native ?? hookCommandFor(scriptPath, eventArg)
}

/** The command registered for `event`, or undefined when none can be built (a path cmd.exe would rewrite). */
function kimiExpectedCommand(scriptPath: string, event: (typeof KIMI_HOOK_EVENTS)[number]): string | undefined {
  try {
    return kimiHookCommandFor(scriptPath, KIMI_EVENT_ARG[event] ?? '', { sync: false })
  } catch (err) {
    if (err instanceof HookCommandRewriteError) return undefined
    throw err
  }
}

/** Every token-goat hook entry in Kimi's config.toml, split the way the shell Kimi runs it in would (cmd.exe on Windows, sh elsewhere), and whether it is a command this build writes. Empty when nothing is wired or the file does not parse. */
export function wiredKimiHookWords(): WiredHookEntry[] {
  const hooks = readKimiConfig(kimiConfigPath()).hooks
  if (!Array.isArray(hooks)) return []
  const scriptPath = kimiHookScriptPath()
  const expected = new Set(KIMI_HOOK_EVENTS.map((e) => kimiExpectedCommand(scriptPath, e)))
  return hooks
    .filter((h) => isKimiTokenGoatCommand(h?.command))
    .map((h) => ({
      words: splitHookCommand(h.command, process.platform === 'win32' ? 'cmd' : 'sh'),
      current: expected.has(h.command),
      guarded: guardVersionOf(h.command) !== undefined,
    }))
}

/** Is the Kimi Code integration currently present and up to date? */
export function isKimiInstalled(): boolean {
  const config = readKimiConfig(kimiConfigPath())
  if (!Array.isArray(config.hooks)) return false
  const scriptPath = kimiHookScriptPath()
  for (const event of KIMI_HOOK_EVENTS) {
    const expected = kimiExpectedCommand(scriptPath, event)
    if (!config.hooks.some((h) => h?.event === event && h?.command === expected)) return false
  }
  return true
}
