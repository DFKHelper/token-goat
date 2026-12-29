/** Tells a hook command token-goat wrote, now or in an older release, from one a user chained onto it. */
import * as path from 'node:path'

import { GUARD_VERSION, HookCommandRewriteError, buildGuardedCommand, guardVersionOf, parseGuardedCommand } from './hook_guard.js'
import { parseNativeInvocation } from './native_hook.js'
import { POWERSHELL_EXIT_SUFFIX } from './process_util.js'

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
