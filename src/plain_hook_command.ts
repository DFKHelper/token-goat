/** Tells a hook command token-goat wrote, now or in an older release, from one a user chained onto it. */
import * as fs from 'node:fs'
import * as path from 'node:path'

import { GUARD_VERSION, HookCommandRewriteError, buildGuardedCommand, guardVersionOf, parseGuardedCommand } from './hook_guard.js'
import { parseNativeInvocation } from './native_hook.js'
import { createdBackupsFor, removeCreatedBackups } from './bridges/created_configs.js'
import { displaySafeText } from './paths.js'
import { POWERSHELL_EXIT_SUFFIX, unwrapDirectHookGate } from './process_util.js'
import { backupFile } from './util.js'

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

/** The one line printed when `configPath` is deleted but a copy of it as it was is kept because it held `added`. */
export function keptHooksCopyNotice(configPath: string, added: readonly string[]): string {
  const ledgered = createdBackupsFor(configPath).filter((b) => fs.existsSync(b)).pop()
  const copy = ledgered === undefined ? configPath : path.join(path.dirname(configPath), path.basename(ledgered))
  const first = added[0] ?? ''
  const shown = displaySafeText(first.length > 120 ? `${first.slice(0, 120)}...` : first)
  return `token-goat: removed ${displaySafeText(configPath)}, which held a hook token-goat does not write (${shown}); a copy of it as it was is kept at ${displaySafeText(copy)}\n`
}

/** Call before deleting a token-goat hooks file. When it holds a hook token-goat does not write, replaces its earlier backups with one copy of it as it is, prints the one line naming that copy and returns true; the caller then leaves the backups alone. An untouched file returns false and prints nothing. */
export function keepEditedHooksCopy(configPath: string, host: 'copilot' | 'grok'): boolean {
  let text: string
  try {
    text = fs.readFileSync(configPath, 'utf8')
  } catch {
    return false
  }
  const added = addedHookCommands(text, host)
  if (added.length === 0) return false
  removeCreatedBackups(configPath)
  backupFile(configPath)
  process.stderr.write(keptHooksCopyNotice(configPath, added))
  return true
}
