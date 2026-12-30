/** Tells a hook command token-goat wrote, now or in an older release, from one a user chained onto it. */
import * as fs from 'node:fs'
import * as path from 'node:path'

import { GUARD_VERSION, HookCommandRewriteError, buildGuardedCommand, guardVersionOf, parseGuardedCommand } from './hook_guard.js'
import { parseNativeInvocation } from './native_hook.js'
import { createdBackupsFor } from './bridges/created_configs.js'
import { displaySafeText } from './paths.js'
import { POWERSHELL_EXIT_SUFFIX, unwrapDirectHookGate } from './process_util.js'
import { backupFile } from './backup_files.js'

// Read from the writers, never from the matcher that finds our entries: `hookCommandFor` and `hookExecPartsFor` in util.ts (node, shim, event, entry), `nativeHookCommandLine` in native_hook.ts (the guarded forms), and the older releases' pre-shim `token-goat hook <event>`, `tokenwise hook <event>`, `pythonw -m token_goat.cli hook <event>` and `tg-hook` / `token-goat-hook` wrapper forms (git log -S 'token_goat.cli', commit 5d80d4a6a wired the shim).
const NODE_WORD = /^node(?:\.exe)?$/i
const SHIM_WORD = /^token-goat-shim\.c?js$/
const EVENT_WORD = /^[A-Za-z_]+$/
const ABSOLUTE_PATH = /^(?:[A-Za-z]:[\\/]|\\\\|\/)/
const CLI_WORD = /^(?:token-goat|tokenwise|token-goat-hook|tg-hook)(?:\.(?:cmd|exe|bat|sh|ps1))?$/i
const PYTHON_WORD = /^pythonw?(?:\d+(?:\.\d+)?)?(?:\.exe)?$/i
const PYTHON_MODULE = /^(?:token_goat|tokenwise)\.cli$/
const ARGV_MARKER_WORD = /^tg-guard-v\d+$/
const FLAG_WORD = /^--[a-z][a-z-]*$/
// Characters that start a second command, a redirect or an expansion when they are not quoted.
const SHELL_SYNTAX = /[;|&<>`$(){}\r\n]/
// An older guard (below the current version) ends the way every guard has: its safe answer, then `exit 0`; the cmd form wraps that in one PowerShell call.
const OLD_SH_GUARD = /^:\s+tg-guard-v\d+\s*;[\s\S]*;\s*exit 0$/
const OLD_PS_GUARD = /^'tg-guard-v\d+'\s*\|\s*Out-Null\s*;[\s\S]*;\s*exit 0$/
const OLD_CMD_GUARD = /^powershell -NoProfile -NonInteractive -Command "[^"]*"(?: & if errorlevel 9009 .*)?$/

function baseName(word: string): string {
  return path.posix.basename(word.replace(/\\/g, '/'))
}

/** The words of `command` as a shell reads them, or undefined as soon as it holds anything past plain words: an unquoted separator, redirect, expansion or comment, a backtick or `$` inside quotes, a line break or an unclosed quote. Not a shell parser: whatever it cannot read is unsure, which the caller treats as not ours alone. */
function plainShellWords(command: string): string[] | undefined {
  const words: string[] = []
  let current: string | undefined
  let quote: string | undefined
  for (const ch of command) {
    if (quote !== undefined) {
      if (ch === quote) quote = undefined
      else if (ch === '`' || ch === '\r' || ch === '\n' || (quote === '"' && ch === '$')) return undefined
      else current += ch
    } else if (ch === '"' || ch === "'") {
      quote = ch
      current = current ?? ''
    } else if (ch === ' ' || ch === '\t') {
      if (current !== undefined) words.push(current)
      current = undefined
    } else if (SHELL_SYNTAX.test(ch) || (ch === '#' && current === undefined)) {
      return undefined
    } else {
      current = (current ?? '') + ch
    }
  }
  if (quote !== undefined) return undefined
  if (current !== undefined) words.push(current)
  return words
}

/** Node, the shim, the event and at most one absolute entry path: the argv `hookCommandFor` and `hookExecPartsFor` write. */
function isShimWords(words: readonly string[]): boolean {
  const [node, shim, event, entry] = words
  if (words.length < 3 || words.length > 4) return false
  if (!NODE_WORD.test(baseName(node!)) || !SHIM_WORD.test(baseName(shim!)) || !EVENT_WORD.test(event!)) return false
  return entry === undefined || ABSOLUTE_PATH.test(entry)
}

/** The command words of the releases before the shim: `token-goat hook <event>`, the Python module form and the wrapper executables. */
function isOlderReleaseWords(words: readonly string[]): boolean {
  const [first, ...rest] = words
  if (first === undefined) return false
  if (PYTHON_WORD.test(baseName(first))) {
    return rest.length >= 3 && rest.length <= 4 && rest[0] === '-m' && PYTHON_MODULE.test(rest[1]!) && rest[2] === 'hook' && (rest[3] === undefined || EVENT_WORD.test(rest[3]))
  }
  if (!CLI_WORD.test(baseName(first))) return false
  const tail = rest[0] === 'hook' ? rest.slice(1) : rest
  return tail.length <= 1 && tail.every((w) => EVENT_WORD.test(w))
}

function isPlainWords(words: readonly string[]): boolean {
  const native = parseNativeInvocation(words)
  if (native !== undefined) {
    const flags = words.slice(1, words.indexOf('--'))
    return flags.every((w, i) => FLAG_WORD.test(w) || FLAG_WORD.test(flags[i - 1] ?? '')) && isShimWords(native.wrapped)
  }
  return isShimWords(words) || isOlderReleaseWords(words)
}

/** True when `command` (with `args` for the exec form) is exactly a form token-goat writes or an older release wrote: nothing before, after or between its words. A form this cannot read, a guard of a newer version and a guard that is not byte-for-byte what `buildGuardedCommand` makes of its own parts all answer false, so a caller that deletes something only for a plain command keeps it for them. */
export function isPlainTokenGoatHook(command: string, args?: readonly string[]): boolean {
  if (args !== undefined && args.length > 0) return isPlainWords([command, ...args])
  const text = command.trim()
  const guarded = parseGuardedCommand(text)
  if (guarded?.kind === 'v1') {
    try {
      const rebuilt = buildGuardedCommand({ shell: guarded.shell, native: guarded.native, safe: guarded.safe, marker: guarded.marker })
      return rebuilt === text && isPlainWords(guarded.native)
    } catch (err) {
      if (err instanceof HookCommandRewriteError) return false
      throw err
    }
  }
  if (guarded !== undefined) {
    const version = guardVersionOf(text)
    const older = guarded.kind === 'newer' && version !== undefined && version < GUARD_VERSION
    return older && (OLD_SH_GUARD.test(text) || OLD_PS_GUARD.test(text) || (OLD_CMD_GUARD.test(text) && /tg-guard-v\d/.test(text)))
  }
  // The PowerShell line is the call operator, the call and one fixed exit suffix; the suffix carries the `;` and dollar sign the word reader refuses.
  const call = text.startsWith('& ') && text.endsWith(POWERSHELL_EXIT_SUFFIX) ? text.slice(2, text.length - POWERSHELL_EXIT_SUFFIX.length) : text
  const words = plainShellWords(call)
  if (words === undefined) return false
  if (words.length > 0 && ARGV_MARKER_WORD.test(words[words.length - 1]!)) words.pop()
  return isPlainWords(words)
}

/** The entry script and event of a command that runs Node on an absolute entry path followed by `hook <event>`, with `NAME=value` words in front and any words after the event, or undefined for anything else. The caller still checks the entry is token-goat's and the event one it wires, so a command that only prints or greps the path, or runs another tool, never reads as this shape. */
export function surroundedNativeHook(command: string): { entry: string; event: string } | undefined {
  const text = command.trim()
  const call = text.startsWith('& ') && text.endsWith(POWERSHELL_EXIT_SUFFIX) ? text.slice(2, text.length - POWERSHELL_EXIT_SUFFIX.length) : text
  const words = plainShellWords(call)
  if (words === undefined) return undefined
  while (words.length > 0 && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[0]!)) words.shift()
  const [node, entry, verb, event] = words
  if (node === undefined || entry === undefined || event === undefined) return undefined
  if (!NODE_WORD.test(baseName(node)) || !ABSOLUTE_PATH.test(entry) || verb !== 'hook' || !EVENT_WORD.test(event)) return undefined
  return { entry, event }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function stringList(value: unknown): string[] | undefined {
  return Array.isArray(value) && value.every((item) => typeof item === 'string') ? (value as string[]) : undefined
}

/** The text a Copilot hook entry runs that is not a form token-goat writes, or undefined when the entry is one of ours. */
function copilotEntryAdded(entry: unknown): string | undefined {
  if (!isRecord(entry)) return JSON.stringify(entry) ?? 'null'
  if (typeof entry['exec'] === 'string') {
    const args = stringList(entry['args']) ?? []
    const gate = unwrapDirectHookGate(entry['exec'], args)
    const plain = gate === undefined ? isPlainTokenGoatHook(entry['exec'], args) : isPlainTokenGoatHook(gate.program, gate.argv)
    return plain ? undefined : [entry['exec'], ...args].join(' ')
  }
  const commands = ['command', 'bash', 'powershell'].map((key) => entry[key]).filter((value) => value !== undefined)
  if (commands.length === 0) return JSON.stringify(entry)
  for (const command of commands) {
    if (typeof command !== 'string' || !isPlainTokenGoatHook(command)) return String(command)
  }
  return undefined
}

/** The commands in a token-goat hooks file (`host` names the layout) that token-goat does not write and no older release wrote: what a user added. Parsed entries are compared, never text, so a reformatted file is unchanged. A file that cannot be read as that layout returns its own text, since nothing can be judged. */
export function addedHookCommands(text: string, host: 'copilot' | 'grok'): string[] {
  let data: unknown
  try {
    data = JSON.parse(text)
  } catch {
    return [text.trim().slice(0, 200)]
  }
  if (!isRecord(data) || (data['hooks'] !== undefined && !isRecord(data['hooks']))) return [text.trim().slice(0, 200)]
  const added: string[] = []
  for (const entries of Object.values((data['hooks'] ?? {}) as Record<string, unknown>)) {
    if (!Array.isArray(entries)) {
      added.push(JSON.stringify(entries) ?? 'null')
      continue
    }
    for (const entry of entries) {
      if (host === 'copilot') {
        const found = copilotEntryAdded(entry)
        if (found !== undefined) added.push(found)
        continue
      }
      const hooks = isRecord(entry) ? entry['hooks'] : undefined
      if (!Array.isArray(hooks)) {
        added.push(JSON.stringify(entry) ?? 'null')
        continue
      }
      for (const hook of hooks) {
        const command = isRecord(hook) ? hook['command'] : undefined
        if (typeof command !== 'string' || !isPlainTokenGoatHook(command)) added.push(typeof command === 'string' ? command : (JSON.stringify(hook) ?? 'null'))
      }
    }
  }
  return added
}

/** The backups of `configPath` that exist, oldest first, by their real paths. */
function existingBackups(configPath: string): string[] {
  return createdBackupsFor(configPath)
    .map((b) => path.join(path.dirname(configPath), path.basename(b)))
    .filter((b) => fs.existsSync(b))
}

/** The first added command as one display-safe line, cut at 120 characters. */
function shownHook(added: readonly string[]): string {
  const first = added[0] ?? ''
  return displaySafeText(first.length > 120 ? `${first.slice(0, 120)}...` : first)
}

/** The one line printed when a copy of `configPath` as it was is kept because it held `added`; `rewritten` says the file itself stays, rewritten for the hosts still using it, instead of being removed. */
export function keptHooksCopyNotice(configPath: string, copy: string, added: readonly string[], rewritten: boolean): string {
  const what = rewritten ? 'rewrote' : 'removed'
  return `token-goat: ${what} ${displaySafeText(configPath)}, which held a hook token-goat does not write (${shownHook(added)}); a copy of it as it was is kept at ${displaySafeText(copy)}\n`
}

/** The one line printed when `configPath` held `added` and no copy of it could be made: it names no copy and says every earlier backup stays. */
export function unkeptHooksCopyNotice(configPath: string, added: readonly string[], rewritten: boolean): string {
  const what = rewritten ? 'rewrote' : 'removed'
  return `token-goat: ${what} ${displaySafeText(configPath)}, which held a hook token-goat does not write (${shownHook(added)}), and could not keep a copy of it; no earlier backup was removed\n`
}

/** What a caller is about to do to a token-goat hooks file: `keepBackups` is a migration that must leave every recovery copy, `rewritten` means the file stays rewritten instead of being deleted. */
export interface HooksCopyOptions { readonly keepBackups?: boolean; readonly rewritten?: boolean }

/** `none`: the file held nothing token-goat does not write. `kept`: a copy of it was made. `failed`: it held such a hook and no copy could be made, so the caller leaves every backup alone. */
export type HooksCopyOutcome = 'none' | 'kept' | 'failed'

/** The added hook commands a backup holds, or undefined when it cannot be read, so it is never judged. */
function addedInBackup(backup: string, host: 'copilot' | 'grok'): string[] | undefined {
  try {
    return addedHookCommands(fs.readFileSync(backup, 'utf8'), host)
  } catch {
    return undefined
  }
}

/** Removes each backup of `older` (oldest first) whose added hooks the copies kept so far already hold; one that holds a hook none of them holds, or that cannot be read, stays, and its hooks count as held from then on. */
function dropCoveredBackups(older: readonly string[], held: Set<string>, host: 'copilot' | 'grok'): void {
  for (const b of [...older].reverse()) {
    const found = addedInBackup(b, host)
    if (found === undefined) continue
    if (found.every((command) => held.has(command))) fs.rmSync(b, { force: true })
    else for (const command of found) held.add(command)
  }
}

/** Call before deleting or rewriting a token-goat hooks file. When it holds a hook token-goat does not write, makes a copy of it as it is, drops the earlier backups whose added hooks that copy holds once it exists (not at all for a migration), keeps each one holding another added hook, prints the one line naming the copy and returns `kept`; the caller then leaves the backups alone. An untouched file returns `none` and prints nothing. A copy that could not be made returns `failed`, removes no backup and prints a line that names no copy. */
export function keepEditedHooksCopy(configPath: string, host: 'copilot' | 'grok', options: HooksCopyOptions = {}): HooksCopyOutcome {
  let text: string
  try {
    text = fs.readFileSync(configPath, 'utf8')
  } catch {
    return 'none'
  }
  const added = addedHookCommands(text, host)
  if (added.length === 0) return 'none'
  const older = existingBackups(configPath)
  let copy: string | undefined
  try {
    backupFile(configPath)
    copy = existingBackups(configPath).filter((b) => !older.includes(b)).pop()
  } catch {
    copy = undefined
  }
  if (copy === undefined) {
    process.stderr.write(unkeptHooksCopyNotice(configPath, added, options.rewritten === true))
    return 'failed'
  }
  if (options.keepBackups !== true) dropCoveredBackups(older, new Set(added), host)
  process.stderr.write(keptHooksCopyNotice(configPath, copy, added, options.rewritten === true))
  return 'kept'
}

/** For the last owner's uninstall, which sees a file an earlier owner's rewrite made plain: when an earlier backup holds a hook token-goat does not write, keeps the newest such one and each older one holding another added hook, drops the other backups and returns true. */
export function keepEarlierEditedCopy(configPath: string, host: 'copilot' | 'grok'): boolean {
  const backups = existingBackups(configPath)
  let kept: string | undefined
  let added: string[] = []
  for (const b of backups) {
    const found = addedInBackup(b, host)
    if (found !== undefined && found.length > 0) {
      kept = b
      added = found
    }
  }
  if (kept === undefined) return false
  dropCoveredBackups(backups.filter((b) => b !== kept), new Set(added), host)
  process.stderr.write(keptHooksCopyNotice(configPath, kept, added, false))
  return true
}
