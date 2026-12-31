/** Command line extractors, classification, and surgical hint builders for bash hook handlers. */
import { AsyncLocalStorage } from 'node:async_hooks'
import { statSync, openSync, readSync, closeSync } from 'node:fs'
import * as path from 'node:path'

import { isUnderSystemTemp } from './project.js'
import { commandPathIsTouchable } from './vscode_path_gate.js'
import { hostPathOfIndexKey, resolveIndexPath, normalizePath, TOOL_RESULTS_ID_CHARS } from './paths.js'
import type { HookEvent } from './hook_registry.js'
import { hasBareBackgroundOrNewline, hasUnquotedOperator, isRedirectAmpersand } from './tool_filters/index.js'
import { dropFileLineRangesIfChanged, getFileLineRanges } from './session.js'
import { escapeRegExp, pushAll, safeSlice } from './util.js'
import { FALSY_ENV_VALUES } from './env.js'
import { loadConfig } from './config.js'
import { shortFingerprint } from './fingerprint.js'
import { leadWithCommand, docSectionHint, grepLinesHint, configGetCommand, quotedArg, quotedArgs, xmlQueryHint } from './hint_suggestion_guard.js'
import type { HintTarget } from './hint_target.js'
import { NARROWING_FLAG, STDERR_ONLY_TAIL } from './served_extent.js'

// Defined beside preToolPathDeclined, the rule it applies, so hint_target.ts can gate a path without pulling this module into the core bundle.
export { commandPathIsTouchable }

// bash_extractors.ts has no index/DB access (adding one pulled index_reader.js's chunk into the eagerly-loaded core bundle, tripping the ceiling tests/guards/core_bundle_stays_split.test.ts enforces), so every ladder below takes a `target` its hook-side caller resolved through hint_target.ts's hintTarget, which knows the index and can read the file; the type import is erased at build time.
function outlineCommand(shown: string): string {
  return 'token-goat outline ' + quotedArg(shown)
}

// JSON and YAML get their own pair rather than the flat-key reader: the query command walks the parsed document and takes `['a.b']` for a key holding a dot, which config-get cannot spell, and the outline lists every top-level key with its type and size, narrowed by `--filter` when a registry holds hundreds. With no key in hand the outline leads, because it runs verbatim where the query needs a key the agent may not know yet.
function structuredDataHint(hintPath: string, target: string | null, reason = ''): string | null {
  const ext = /\.(json|ya?ml)$/i.exec(hintPath)?.[1]
  if (ext === undefined) return null
  const fmt = ext.toLowerCase() === 'json' ? 'json' : 'yaml'
  const outline = 'token-goat ' + fmt + '-outline ' + quotedArg(hintPath)
  // The key takes the path's quote mark (quotedArgs): a double-quoted key beside a single-quoted path would leave the relay's stripUnsafeSuggestions a `"` to read as a suggestion, and it refuses the `$` inside the path. A key the shell would expand or unquote inside double quotes gets the generic form instead.
  const query = (path: string): string => 'token-goat ' + fmt + '-query ' + quotedArgs(hintPath, path).join(' ')
  if (target === null || /["'`$\\]/.test(target)) {
    return leadWithCommand(outline, 'to list the top-level keys with their type and size (`--filter TEXT` narrows a large one), then `' + query('KEY') + '` to read one value (`"[\'a.b\']"` for a key holding a dot)', reason)
  }
  const path = /^[\w-]+$/.test(target) ? target : "['" + target + "']"
  return leadWithCommand(query(path), 'to read that value, or `' + outline + '` for every top-level key with its type and size', reason)
}

/** The SQL branch every whole-file read shares: `read` returns one CREATE TABLE / CREATE TYPE block by the name the SQL adapter indexes it under. It used to print `section "file::table_name"`, which cannot run at all -- `section` finds markdown/TOML/INI headers and exits 1 with "has no headings" on a .sql file (measured 2026-09-24 against the built binary). */
export function sqlTableHint(hintPath: string, target: HintTarget, reason = ''): string {
  return leadWithCommand('token-goat read ' + quotedArg(hintPath + '::' + target.name), 'to pull one CREATE TABLE / CREATE TYPE block', reason)
}

/** Shared non-SQL surgical-read hint ladder for whole-file dump commands (`cat`, a PowerShell `Get-Content` wrapper, `wsl cat`) -- each caller handles its own SQL branch and passes its lead-in as `reason`, which follows the command. */
// Every caller passes a hintPath already through displaySafePath, because the path here comes out of the shell command's own arguments and so is whatever a repository named its files, while the hint is delivered on the context channel, which unlike the deny channel neither fences its payload nor escapes the markers token-goat speaks in. Sanitizing at the fifteen assignment sites rather than at the thirty interpolations below is what keeps that invariant checkable, and it is the identity function on every path that does not contain a marker or a control character, so the index lookups keyed on the same value are unaffected for any real file.
export function surgicalHintFor(hintPath: string, isEnv: boolean, isConfig: boolean, isDoc: boolean, isXml: boolean, target: HintTarget, reason = ''): string {
  // The whole-file branches are a hard deny, so the command they print is the agent's only next move, and the placeholders they used to print do not run: verified against the built binary on 2026-09-21, `token-goat section "CHANGELOG.md::SectionHeading"` exits 1 with "Section 'SectionHeading' not found" and `token-goat config-get "package.json" KEY_NAME` exits 1 with "Key 'KEY_NAME' not found". `target.name` is a name that file really holds whenever `target.real`, so the command runs verbatim; otherwise it is hint_target.ts's placeholder.
  //
  // A config file's name goes where its format takes it: a JSON/YAML key to the query command, a TOML/INI table to `section` (measured, `config-get "cfg.toml" tool` exits 1 on a table while `section "cfg.toml::tool"` returns it), a .properties key to config-get. A JSON property is never put in a `section` slot: `token-goat section "package.json::name"` exits 1.
  const outline = outlineCommand(hintPath)
  if (isXml) return xmlQueryHint(hintPath, reason)
  if (isEnv) return leadWithCommand(configGetCommand(hintPath, target.name), 'to read a specific variable', reason)
  // .properties has no outline extractor (measured 2026-10-03: `outline app.properties` exits 1), so it gets config-get for a key it holds and a grep otherwise.
  if (isConfig && /\.properties$/i.test(hintPath)) {
    return target.real
      ? leadWithCommand(configGetCommand(hintPath, target.name), 'to read a specific value', reason)
      : grepLinesHint('<key>', hintPath, reason)
  }
  if (isConfig) {
    const structured = structuredDataHint(hintPath, target.real ? target.name : null, reason)
    if (structured !== null) return structured
    return target.slice === 'key'
      ? leadWithCommand(configGetCommand(hintPath, target.name), 'to read a specific value, or `' + outline + '` for every key with line ranges', reason)
      : leadWithCommand('token-goat section ' + quotedArg(hintPath + '::' + target.name), 'to read one table, or `' + outline + '` for every key with line ranges', reason)
  }
  if (isDoc) return docSectionHint(hintPath, target.name, reason)
  // A source file with no nameable symbol leads with outline, which always runs, rather than a `read "file::SymbolName"` that never does.
  return target.real
    ? leadWithCommand('token-goat read ' + quotedArg(hintPath + '::' + target.name), 'to read one function or class, or `' + outline + '` for all of them', reason)
    : leadWithCommand(outline, 'to list every function and class with its line range', reason)
}

/** Shared hint ladder for `tail`/`head`/`Get-Content -Tail`/`Select-Object -First`-style partial-file-read commands, which (unlike the whole-file-dump commands {@link surgicalHintFor} covers) can also point at `token-goat skeleton` for the non-doc, non-config case since the caller already knows the file structure is what's wanted. */
export function surgicalHintForConfigDoc(filePath: string, isConfig: boolean, isDoc: boolean, isSql: boolean, isXml: boolean, target: HintTarget, reason = ''): string {
  if (isXml || isConfig || isDoc) return surgicalHintFor(filePath, false, isConfig, isDoc, isXml, target, reason)
  if (isSql) return sqlTableHint(filePath, target, reason)
  return leadWithCommand(outlineCommand(filePath), 'or `token-goat skeleton ' + quotedArg(filePath) + '` to see the file structure', reason)
}


/** Split a compound command into the individual simple commands the shell would run, on `|`, `||`, `&&`, `;` and newline. Quote-aware on purpose: a plain `cmd.split(/\|/)` would tear `sed -i 's/a|b/c/' f` apart at the alternation inside the script and lose the file argument entirely -- a silent miss in exactly the case this detection exists for. */
export function splitShellSegments(cmd: string, shell: 'posix' | 'powershell' = 'posix'): string[] {
  const segments: string[] = []
  let cur = ''
  let quote: string | null = null
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i]!
    if (quote !== null) {
      // In a POSIX double quote a backslash escapes the next character, so `\"` does not close it; PowerShell reads a backslash there as a plain character, so a quoted folder ending in one still closes.
      if (quote === '"' && ch === '\\' && shell === 'posix' && i + 1 < cmd.length) {
        cur += ch + cmd[i + 1]!
        i++
        continue
      }
      cur += ch
      if (ch === quote) quote = null
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      cur += ch
      continue
    }
    // Only a POSIX shell reads a backslash as an escape; PowerShell takes it as a path separator, so `C:\x\;cmd` splits there.
    if (ch === '\\' && shell === 'posix' && i + 1 < cmd.length) {
      cur += ch + cmd[i + 1]!
      i++
      continue
    }
    // A redirection's `&` belongs to the token it sits in, not between two commands: splitting `rg -n pat src >&2 | tail -20` here left a bare `2` standing where a command should be.
    if (ch === '&' && isRedirectAmpersand(cmd, i)) {
      cur += ch
      continue
    }
    if (ch === '|' || ch === ';' || ch === '\n' || ch === '&') {
      segments.push(cur)
      cur = ''
      // Consume the second character of a doubled operator (`||`, `&&`) so it does not open an empty segment.
      if ((ch === '|' || ch === '&') && cmd[i + 1] === ch) i++
      continue
    }
    cur += ch
  }
  segments.push(cur)
  return segments.map((s) => s.trim()).filter((s) => s.length > 0)
}

/** Words that change the shell itself; a wrapper's child shell takes such a change down with it. */
const SHELL_STATE_WORDS = new Set([
  'cd', 'pushd', 'popd', 'export', 'source', '.', 'set', 'unset', 'alias', 'unalias', 'shopt', 'readonly',
  'declare', 'typeset', 'eval', 'umask', 'ulimit', 'trap',
  'set-location', 'sl', 'push-location', 'pop-location',
])
/** Keywords that only introduce a simple command, so the command behind one is judged on its own. */
const SHELL_LEAD_KEYWORDS = new Set(['do', 'then', 'else', 'elif', 'if', 'while', 'until', 'time'])

/** Whether a line changes the shell's directory, exports, variables or options, which die with a wrapper's child shell. */
export function hasShellStateStatement(cmd: string): boolean {
  return splitShellSegments(cmd).some((segment) => {
    // A subshell `( ... )` keeps its leading paren as a word, so nothing it changes is flagged: nothing leaks from it.
    const body = segment.replace(/^[{!\s]+/, '')
    if (/^\$[\w:]+\s*=/.test(body)) return true
    const words = shellWordValues(body)
    while (words.length > 0 && SHELL_LEAD_KEYWORDS.has(words[0]!)) words.shift()
    return commandChangesShell(words)
  })
}

const DIRECTORY_CHANGE_WORDS = new Set(['cd', 'pushd', 'popd', 'set-location', 'sl', 'push-location', 'pop-location'])

/** Whether any top-level segment of a line changes the shell's folder (`cd`, `pushd`, `popd` and the PowerShell spellings), which dies with a wrapper's child shell. A subshell keeps its leading paren as a word, so a change made inside one is not flagged. */
export function hasDirectoryChange(cmd: string): boolean {
  return splitShellSegments(cmd).some((segment) => {
    const words = shellWordValues(segment.replace(/^[{!\s]+/, ''))
    while (words.length > 0 && SHELL_LEAD_KEYWORDS.has(words[0]!)) words.shift()
    while (words.length > 0 && /^[A-Za-z_]\w*=/.test(words[0]!)) words.shift()
    return words.length > 0 && DIRECTORY_CHANGE_WORDS.has(words[0]!.toLowerCase())
  })
}

/** Whether a command, given its words, changes the shell itself. */
function commandChangesShell(words: string[]): boolean {
  // Assignment words prefix the command word: `FOO=1 cd x` changes the folder, `FOO=1` alone a variable.
  const assignments = words.length
  while (words.length > 0 && /^[A-Za-z_]\w*=/.test(words[0]!)) words.shift()
  if (words.length === 0) return assignments > 0
  const head = words[0]!.toLowerCase()
  // `exec>file` with no space is one word: the redirection still rebinds the shell's own descriptor.
  if (/^exec\d*[<>&]/.test(head)) return true
  // `exec` changes the shell via a redirect only (`exec {fd}>f`); `exec npm test` replaces the child.
  if (head === 'exec') return words.length > 1 && /^(?:\d+|\{[A-Za-z_]\w*\})?[<>&]/.test(words[1]!)
  // `command` and `builtin` run their operand in this shell, so they count only when the operand does.
  if (head === 'command' || head === 'builtin') {
    const operand = words.slice(1)
    // `command -v` and `command -V` only report what a name is.
    if (head === 'command' && (operand[0] === '-v' || operand[0] === '-V')) return false
    while (operand.length > 0 && operand[0]!.startsWith('-')) operand.shift()
    return commandChangesShell(operand)
  }
  return SHELL_STATE_WORDS.has(head)
}

/** One simple command's words as the shell reads them: quotes and backslashes drop out, so `"cd"` and `\cd` read as `cd`. */
function shellWordValues(body: string): string[] {
  const words: string[] = []
  let cur = ''
  let inWord = false
  let quote: string | null = null
  for (let i = 0; i < body.length; i++) {
    const ch = body[i]!
    if (quote === "'") {
      if (ch === "'") quote = null
      else cur += ch
      continue
    }
    if (quote === '"') {
      if (ch === '"') quote = null
      else if (ch === '\\' && i + 1 < body.length && /["\\$`]/.test(body[i + 1]!)) cur += body[++i]!
      else cur += ch
      continue
    }
    if (/\s/.test(ch)) {
      if (inWord) words.push(cur)
      cur = ''
      inWord = false
      continue
    }
    inWord = true
    if (ch === "'" || ch === '"') quote = ch
    else if (ch === '\\' && i + 1 < body.length) cur += body[++i]!
    else cur += ch
  }
  if (inWord) words.push(cur)
  return words
}

const callFolder = new AsyncLocalStorage<{ dir: string | null }>()

/** Runs one hook call with room to record the folder the command ran in, which isTempPath resolves a relative path against; outside such a call it keeps judging a relative path by the process folder. */
export function withCallFolder<T>(call: () => T): T {
  return callFolder.run({ dir: null }, call)
}

/** Records the folder the command ran in (the event's working folder joined with a leading `cd`) for the call in progress; a call outside withCallFolder records nothing. */
export function setCallFolder(dir: string | null): void {
  const slot = callFolder.getStore()
  if (slot !== undefined) slot.dir = dir
}

/** True when the path is a temp file (not indexed by token-goat). The literal patterns cover shapes `os.tmpdir()` does not report: the unix `/tmp`, macOS `/var/folders`, and the Git-Bash/MSYS `/c/Users/...` spelling of a Windows path, none of which a plain prefix test against `os.tmpdir()` would catch. `isUnderSystemTemp` then covers the actual system temp directory, whatever it happens to be on this machine -- which the pattern list alone does not: it assumes the per-user `AppData\Local\Temp` shape, so on a machine (or a service account) whose temp is `C:\WINDOWS\TEMP`, every temp-path gate here silently stopped firing. Reusing the canonical helper rather than adding another pattern keeps the two definitions of "temp" from drifting apart again. */
export function isTempPath(written: string): boolean {
  const dir = callFolder.getStore()?.dir
  const asRan = dir === null || dir === undefined || written === '' || written.startsWith('~') || path.isAbsolute(written)
  const fp = asRan ? written : path.resolve(dir, written)
  const norm = fp.replace(/\\/g, '/')
  return (
    /^\/tmp\//i.test(norm) ||
    /\/var\/folders\//i.test(norm) ||
    // Anchored to a local drive root on purpose. Unanchored, this clause said yes to `//host/share/AppData/Local/Temp/x.md`, and the caller's answer to yes is to stat the path -- which on Windows opens an SMB session to whatever host a command named. A temp directory is somewhere on a local volume; nothing that starts with two separators is one.
    /^[a-z]:\/(?:[^/]+\/)*AppData\/Local\/Temp\//i.test(norm) ||
    (norm.startsWith('/c/Users/') && norm.includes('/AppData/Local/Temp/')) ||
    isUnderSystemTemp(fp)
  )
}

/** True for ephemeral orchestration state files (improve-skill state, etc.) that are not source files. */
export function isOrchestratorStateFile(filePath: string): boolean {
  const basename = (filePath.includes('/') ? filePath.split('/').at(-1) : filePath.split('\\').at(-1)) ?? filePath
  return /^\.improve-state-/.test(basename)
}

/** Extract the source file path from `cat <path>.<ext>`, or null if not that pattern. */
export function extractCatSourceFile(cmd: string): string | null {
  const m = /^cat\s+(\S+\.(?:java|py|ts|tsx|js|jsx|go|rb|rs|cpp|cc|cxx|c|h|hpp|kt|swift|cs|php|scala|clj|css|scss|sass|less))\s*$/.exec(cmd)
  return m?.[1] ?? null
}

/** Extracts the file path from a simple `cat [flags] <path>` command (quoted or unquoted), returning it and whether it is a doc, env, config, or sql file. Returns null for multi-file cat, piped cat, etc. */
// Classify a single candidate `cat`/`bat`/`type`/`Get-Content` path: returns the per-path flags used by the deny/hint logic, or null if the path is a temp scratch file or lacks a known source/doc/config extension. Shared by the single-path extractCatFile and the multi-path extractCatFilesMulti so both apply identical rules.
/** Classify a file path's extension into the doc/env/config/sql flags shared by every cat-family extractor below. Returns null when the path has neither a known source/doc/config extension nor an `.env`-shaped basename (the "not a file we care about" case). Does NOT apply temp-path filtering -- callers differ on that (some exclude temp paths outright, `extractPowerShellWrappedGetContent` instead size-gates them), so that check stays with each caller. */
export function classifyFileExtensions(filePath: string): { isDoc: boolean; isEnv: boolean; isConfig: boolean; isSql: boolean; isXml: boolean } | null {
  const basename = (filePath.includes('/') ? filePath.split('/').at(-1) : filePath.split('\\').at(-1)) ?? filePath
  const isEnvFile = /^\.env(\.\w+)?$/i.test(basename)
  const hasKnownExt = /\.(?:java|py|ts|tsx|js|jsx|go|rb|rs|cpp|cc|cxx|c|h|hpp|kt|swift|cs|php|scala|clj|css|scss|sass|less|md|mdx|rst|txt|json|yaml|yml|toml|xml|dtsx|ampkg|xaml|conf|cfg|ini|properties|sql|ps1|psm1|env)$/i.test(filePath)
  if (!hasKnownExt && !isEnvFile) return null
  const isSql = /\.sql$/i.test(filePath)
  const isDoc = /\.(?:md|mdx|rst|txt)$/i.test(filePath)
  const isEnv = isEnvFile || /\.env$/i.test(filePath)
  const isConfig = /\.(?:json|yaml|yml|toml|conf|cfg|ini|properties)$/i.test(filePath)
  const isXml = /\.(?:xml|dtsx|ampkg|xaml)$/i.test(filePath)
  return { isDoc, isEnv, isConfig, isSql, isXml }
}

/** Shared isDoc/isConfig/isSql/isXml classification for the tail/head/Get-Content/node-read extractors, mirroring classifyFileExtensions's flags so all of them can point a .sql or XML read at the appropriate hint. */
export function classifyDocConfig(filePath: string): { isDoc: boolean; isConfig: boolean; isSql: boolean; isXml: boolean } {
  const isDoc = /\.(?:md|mdx|rst|txt)$/i.test(filePath)
  const isConfig = /\.(?:json|yaml|yml|toml|conf|cfg|ini|properties)$/i.test(filePath)
  const isSql = /\.sql$/i.test(filePath)
  const isXml = /\.(?:xml|dtsx|ampkg|xaml)$/i.test(filePath)
  return { isDoc, isConfig, isSql, isXml }
}

export function classifyCatPath(
  filePath: string,
  cmd0: string,
): { filePath: string; isDoc: boolean; isEnv: boolean; isConfig: boolean; isSql: boolean; isXml: boolean; cmd0: string } | null {
  if (isTempPath(filePath)) return null
  const flags = classifyFileExtensions(filePath)
  if (flags === null) return null
  return { filePath, ...flags, cmd0 }
}

// `type` and `gc` read a file only in PowerShell and cmd: in a posix shell `type` is a builtin that names a command and `gc` is some other program, so both extractors below skip them there; a call without a shell keeps the wider list.
export function extractCatFile(cmd: string, shell?: string): { filePath: string; isDoc: boolean; isEnv: boolean; isConfig: boolean; isSql: boolean; isXml: boolean; cmd0: string; advisoryOnly: boolean } | null {
  // A bounded read belongs to the head and tail handlers. Its parameter starts a token, so a name such as `precision-first-low-promotion/SKILL.md` is not one.
  if (/(?:^|\s)-(?:TotalCount|Head|First|Tail)\b/i.test(cmd)) return null
  // Loop-46 census (8,179 real cat-headed commands): 144 qualifying reads spelled the identical read with a trailing `2>&1` or `2>/dev/null` and got no hint at all, so the suffix is accepted like extractSedRange already does. The `2>/dev/null` spelling signals an existence-tolerant read (dominated by memory-recall probes of files that may not exist), so it is admitted advisory-only: denying it would push the agent at a possibly missing file.
  const m = /^(cat|bat|type|Get-Content|gc)(?:\s+(?:-[a-zA-Z]+|--[a-zA-Z-]+))*\s+(?:"([^"]+)"|'([^']+)'|(\S+))/i.exec(cmd)
  if (!m || (shell === 'posix' && /^(?:type|gc)$/i.test(m[1]!))) return null
  let suffix = cmd.slice(m[0].length).trimEnd()
  const redirect = /\s+2>(&1|\/dev\/null)$/.exec(suffix)
  const advisoryOnly = redirect?.[1] === '/dev/null'
  if (redirect) suffix = suffix.slice(0, redirect.index).trimEnd()
  suffix = suffix.trim()
  if (suffix !== '' && !/^-[a-zA-Z]/.test(suffix)) return null
  if (/[\r\n|<>;&]/.test(suffix)) return null
  const cmd0 = m[1]!
  const filePath = m[2] ?? m[3] ?? m[4]
  if (filePath === undefined) return null
  const r = classifyCatPath(filePath, cmd0)
  if (r === null) return null
  return { ...r, advisoryOnly }
}

// Multi-file variant: `cat a.ts b.ts` (2+ path args) slips past the single-path extractCatFile (its `$` anchor rejects a trailing second path), so a multi-file cat used to bypass the deny entirely. Tokenizes every path argument and returns the qualifying ones so the same per-path deny/hint fires. Returns null unless the command is a bare cat/bat/type/Get-Content with 2+ arguments and at least one qualifying path.
export function extractCatFilesMulti(
  cmd: string,
  shell?: string,
): Array<{ filePath: string; isDoc: boolean; isEnv: boolean; isConfig: boolean; isSql: boolean; isXml: boolean; cmd0: string }> | null {
  // Only a bare `cat a b c`: bail on any pipe/redirect/chain/substitution so a piped single read (`cat -n f | jq`, `cat f | grep`) still passes through untouched, the same way the `$`-anchored single-path extractCatFile never matched those.
  if (/[|<>;&`]/.test(cmd) || cmd.includes('$(')) return null
  const m = /^(cat|bat|type|Get-Content|gc)\s+(.+)$/i.exec(cmd.trimEnd())
  if (!m || (shell === 'posix' && /^(?:type|gc)$/i.test(m[1]!))) return null
  const cmd0 = m[1]!
  const tokens = m[2]!.match(/"[^"]+"|'[^']+'|\S+/g) ?? []
  const paths = tokens.filter((t) => !/^-/.test(t)).map((t) => t.replace(/^["']|["']$/g, ''))
  if (paths.length < 2) return null
  const out = paths.map((p) => classifyCatPath(p, cmd0)).filter((r): r is NonNullable<typeof r> => r !== null)
  // Require 2+ qualifying source paths: a single path with flag VALUES (e.g. `Get-Content -Tail 50 src/auth.ts`, where `50` is the -Tail argument) is a flagged single-file read that the tail/head/single-cat handlers own -- firing here would preempt them with a hard deny.
  return out.length >= 2 ? out : null
}

export const POWERSHELL_WRAP_RE = /^(?:powershell|pwsh)(?:\.exe)?(?:\s+-[a-zA-Z]+(?:\s+\S+)?)*\s+(?:-Command|-c|-EncodedCommand)\s+(?:"([^"]*)"|'([^']*)')\s*$/i
export const PS_GETCONTENT_INNER_RE = /^(?:Get-Content|gc|cat|type)(?:\s+(?:-[a-zA-Z]+|--[a-zA-Z-]+))*\s+(?:"([^"]+)"|'([^']+)'|(\S+))(?:[ \t]+-[a-zA-Z][^\s]*(?:[ \t]+\S+)*)?[ \t]*$/i
export const PS_FILE_METHOD_RE = /\[(?:System\.)?IO\.File\]::(?:ReadAllText|ReadAllLines|ReadAllBytes|ReadLines|OpenText)\(\s*['"]([^'"]+)['"]/i

/** True when the command writes back the same path it read, making it an in-place edit rather than a read into context. Denying an in-place edit only forces the same script into a file, which then runs unchecked, so the extractors treat this shape as none of their business. The guard is keyed on the WRITE and takes the read's path as an argument, because keying it on the read is what broke twice: it lived inside {@link extractNodeFileRead}'s `readFileSync` branch alone, so `node -e "const p=require('./package.json'); ...writeFileSync('./package.json', ...)"` -- the ordinary version-bump one-liner -- was denied while the byte-identical edit spelled `readFileSync` was allowed, and the denial told the caller that `fs.readFileSync()` bypasses read hooks for a command that never calls it. {@link extractPowerShellFileMethodRead} had no such guard at all, so `[IO.File]::WriteAllText('a.ts', [IO.File]::ReadAllText('a.ts')...)` was denied outright with `token-goat outline` suggested as the substitute, which cannot perform an edit. `methods` is the writing API of the runtime in question, since the two share no spelling: Node writes with `writeFileSync`/`appendFileSync`, .NET with the `WriteAll*`/`AppendAll*` family. */
function writesBackSamePath(cmd: string, filePath: string, methods: string): boolean {
  return new RegExp(`(?:${methods})\\(\\s*['"]${escapeRegExp(filePath)}['"]`, 'i').test(cmd)
}

const NODE_WRITE_METHODS = 'writeFileSync|appendFileSync'
const PS_WRITE_METHODS = 'WriteAllText|WriteAllLines|WriteAllBytes|AppendAllText|AppendAllLines'

const PS_WRITE_CMDLET_RE = /(?:^|[\s|;&(])(?:Set-Content|Add-Content|Out-File|Tee-Object|sc|ac|tee)(?=\s)/gi
const PS_WRITE_PATH_FLAGS = new Set(['-path', '-literalpath', '-filepath'])
// Parameters of the write cmdlets that take a value which is not the target, so the value is not read as a positional path.
const PS_WRITE_VALUE_FLAGS = new Set(['-value', '-encoding', '-width', '-stream', '-inputobject', '-variable', '-delimiter'])
const PS_REDIRECT_RE = />>?[ \t]*(?:"([^"]*)"|'([^']*)'|([^\s|;&"']+))/g

function samePsPath(token: string, filePath: string): boolean {
  const norm = (p: string): string => p.replace(/^["']|["']$/g, '').replace(/\\/g, '/').replace(/^\.\//, '')
  return norm(token) === norm(filePath)
}

/** True when a PowerShell write cmdlet (Set-Content, Add-Content, Out-File, Tee-Object, or a `>`/`>>` redirect) targets `filePath`, named positionally or by -Path, -LiteralPath or -FilePath. A variable as the target (`Set-Content $p`) is not the same path: its value is unknown here. */
function psCmdletWritesPath(cmd: string, filePath: string): boolean {
  for (const m of cmd.matchAll(PS_WRITE_CMDLET_RE)) {
    const rest = cmd.slice((m.index ?? 0) + m[0].length)
    const stage = /^[^|;&]*/.exec(rest)?.[0] ?? ''
    const tokens = stage.match(/"[^"]*"|'[^']*'|\S+/g) ?? []
    let named: string | undefined
    let positional: string | undefined
    for (let i = 0; i < tokens.length; i++) {
      const t = tokens[i] ?? ''
      if (t.startsWith('-')) {
        const flag = t.toLowerCase()
        if (PS_WRITE_PATH_FLAGS.has(flag)) named = tokens[++i]
        else if (PS_WRITE_VALUE_FLAGS.has(flag)) i++
      } else if (positional === undefined) {
        positional = t
      }
    }
    const target = named ?? positional
    if (target !== undefined && samePsPath(target, filePath)) return true
  }
  for (const m of cmd.matchAll(PS_REDIRECT_RE)) {
    if (samePsPath(m[1] ?? m[2] ?? m[3] ?? '', filePath)) return true
  }
  return false
}

/** The PowerShell form of {@link writesBackSamePath}: the .NET write methods plus the write cmdlets and redirects. */
function psWritesBackSamePath(cmd: string, filePath: string): boolean {
  return writesBackSamePath(cmd, filePath, PS_WRITE_METHODS) || psCmdletWritesPath(cmd, filePath)
}
// A temp-path read only floods context when the file is large; a small scratch read stays silent.
export const PS_TEMP_READ_FLOOD_BYTES = 16 * 1024

export function isLargeFileOnDisk(filePath: string, floor: number): boolean {
  try {
    return statSync(filePath).size >= floor
  } catch {
    return false
  }
}

/** Extracts the read path from a `powershell -Command "Get-Content '<path>' -Raw"` (or pwsh/cat/type) wrapper, which otherwise bypasses every Get-Content/cat extractor because the command token is `powershell`. Tolerates a trailing `-Raw`/`-Encoding` that bare extractCatFile rejects. Temp paths are size-gated: a small scratch read stays silent, a large one still earns a recall hint. */
export function extractPowerShellWrappedGetContent(cmd: string, event?: HookEvent): { filePath: string; isDoc: boolean; isEnv: boolean; isConfig: boolean; isSql: boolean; isXml: boolean } | null {
  const w = POWERSHELL_WRAP_RE.exec(cmd)
  if (!w) return null
  const inner = (w[1] ?? w[2] ?? '').trim()
  if (!inner) return null
  if (/(?:^|\s)-(?:TotalCount|Head|First|Tail)\b/i.test(inner)) return null
  const m = PS_GETCONTENT_INNER_RE.exec(inner)
  if (!m) return null
  const filePath = m[1] ?? m[2] ?? m[3]
  if (filePath === undefined) return null
  const flags = classifyFileExtensions(filePath)
  if (flags === null) return null
  // Temp reads are normally scratch and skipped, but a large one still floods context; gate on size rather than excluding unconditionally.
  if (isTempPath(filePath)) {
    if (!commandPathIsTouchable(filePath, event)) return null
    if (!isLargeFileOnDisk(filePath, PS_TEMP_READ_FLOOD_BYTES)) return null
  }
  return { filePath, ...flags }
}

/** True when an operator in `operators` stands outside every quote, so more than the read follows (`| head`, `> out`, `; next`); a trailing `2>&1` is not one, and text inside the quotes is the program, not a tail. */
function hasUnquotedTail(text: string, shell: 'posix' | 'powershell', operators: string): boolean {
  const s = text.replace(/\s2>&1(?=\s|$)/g, ' ')
  let quote: string | null = null
  for (let i = 0; i < s.length; i++) {
    const ch = s[i] as string
    if (quote !== null) {
      if (ch === '\\' && quote === '"' && shell === 'posix') i++
      else if (ch === '`' && quote === '"' && shell === 'powershell') i++
      else if (ch === quote) quote = null
      continue
    }
    if ((ch === '\\' && shell === 'posix') || (ch === '`' && shell === 'powershell')) i++
    else if (ch === '"' || ch === "'") quote = ch
    else if (operators.includes(ch)) return true
  }
  return false
}

const TAIL_OPERATORS = '|;&<>\n'

/** Extracts file path from PowerShell .NET static file read calls: `[System.IO.File]::ReadAllText(...)`, `[IO.File]::ReadAllLines(...)`, `[IO.File]::ReadAllBytes(...)`, `[IO.File]::ReadLines(...)`, etc. */
export function extractPowerShellFileMethodRead(cmd: string, event?: HookEvent): { filePath: string; isDoc: boolean; isEnv: boolean; isConfig: boolean; isSql: boolean; isXml: boolean } | null {
  let inner = cmd.trim()
  const w = POWERSHELL_WRAP_RE.exec(inner)
  if (w) {
    inner = (w[1] ?? w[2] ?? '').trim()
  }
  const m = PS_FILE_METHOD_RE.exec(inner)
  if (!m?.[1]) return null
  // Inside the wrapper's quotes a `;` still leaves the file printed whole; a pipe or redirect narrows or hides it. Outside them any operator does.
  if (hasUnquotedTail(inner, 'powershell', w ? '|<>' : TAIL_OPERATORS)) return null
  const filePath = m[1]
  if (isOrchestratorStateFile(filePath)) return null
  if (psWritesBackSamePath(inner, filePath)) return null
  if (isTempPath(filePath)) {
    if (!commandPathIsTouchable(filePath, event)) return null
    if (!isLargeFileOnDisk(filePath, PS_TEMP_READ_FLOOD_BYTES)) return null
  }
  const flags = classifyFileExtensions(filePath)
  if (flags === null) {
    const { isDoc, isConfig, isSql, isXml } = classifyDocConfig(filePath)
    return { filePath, isDoc, isEnv: false, isConfig, isSql, isXml }
  }
  return { filePath, isDoc: flags.isDoc, isEnv: flags.isEnv, isConfig: flags.isConfig, isSql: flags.isSql, isXml: flags.isXml }
}

/** Whether an `rg`/`grep` command carries the line-number flag: `-n` alone or bundled (`-rn`, `-nH`, `-wn`), or `--line-number`. Anchored to a whole flag token the way the recursive-flag check in extractRgSymbolSearch is, so the `-n` inside a name (`state-n.ts`) is not taken for it (BE-22). */
function hasLineNumberFlag(cmd: string): boolean {
  return /(?:^|\s)-[a-mo-zA-Z]*n[a-zA-Z]*(?=\s|$)/.test(cmd) || /(?:^|\s)--line-number(?=\s|$)/.test(cmd)
}

/** Returns identifier info when command is `rg`/`grep` with `-n` flag targeting a pure identifier (or `|`-joined identifiers) against exactly one source file. Used to suggest `token-goat symbol` as a cheaper alternative to scanning the file. */
export function extractRgSymbolSearch(cmd: string): { filePath: string; identifier: string } | null {
  if (!/^(?:rg|grep)\s+/.test(cmd)) return null
  if (!hasLineNumberFlag(cmd)) return null

  // Extract the quoted or unquoted pattern (first string-like argument)
  const patternMatch = /["']([^"']+)["']/.exec(cmd)
  const pattern = patternMatch?.[1]
  if (!pattern) return null

  // Validate: pure identifier or |-joined identifiers only — no regex metacharacters
  if (!/^[A-Za-z_][A-Za-z0-9_]*(\|[A-Za-z_][A-Za-z0-9_]*)*$/.test(pattern)) return null

  // Must target exactly one file with a known source extension (not a directory). The file may be followed by whitespace (then more flags), a pipe, or end-of-string.
  const fileMatch = /(?:^|\s)(?:"([^"]+\.(?:ts|tsx|js|jsx|py|go|rs|java|rb|php|swift|kt|cpp|cc|cxx|c|h))"|'([^']+\.(?:ts|tsx|js|jsx|py|go|rs|java|rb|php|swift|kt|cpp|cc|cxx|c|h))'|([^\s"'|<>]+\.(?:ts|tsx|js|jsx|py|go|rs|java|rb|php|swift|kt|cpp|cc|cxx|c|h)))(?:\s|$|\|)/i.exec(cmd)
  if (!fileMatch) return null

  const filePath = fileMatch[1] ?? fileMatch[2] ?? fileMatch[3]
  if (!filePath) return null
  if (isTempPath(filePath)) return null

  // Exclude recursive flags — those search directories, not a single file. The flag's leading `-` must be a real token boundary (preceded by whitespace/start-of-string, followed by whitespace/end-of-string): without that anchor, `-[a-zA-Z]*r[a-zA-Z]*\b` also matched deep inside any unrelated long flag that merely contains the letter 'r' anywhere after its OWN second dash (`--color=never`, `--sort=path`, ...), since the regex engine could anchor its leading `-` off that second dash instead of requiring a genuine single-dash flag token — silently suppressing this hint for some of the most common rg/grep flags in real commands.
  if (/(?:^|\s)-[a-qA-Qs-zS-Z]*[rR][a-zA-Z]*(?=\s|$)/.test(cmd) || /(?:^|\s)--recursive(?=\s|$)/.test(cmd)) return null

  return { filePath, identifier: pattern }
}

/** Extracts the file path from `cat <file> | jq` or `jq ... <file>` commands restricted to structured config files. Emits a CONTEXT hint (not deny) so the jq pipeline still runs if the agent proceeds. */
export function extractCatJsonPipe(cmd: string): { filePath: string; isDirectJq?: boolean } | null {
  const m = /^cat\s+(?:"([^"]+)"|'([^']+)'|(\S+))\s*\|\s*jq\b/.exec(cmd)
  if (m) {
    const filePath = m[1] ?? m[2] ?? m[3]
    if (filePath && !isTempPath(filePath) && /\.(?:json|yaml|yml|toml)$/i.test(filePath)) {
      return { filePath, isDirectJq: false }
    }
  }
  const jqDirect = /^jq(?:\s+(?:-[a-zA-Z]+|--[a-zA-Z0-9-]+(?:=\S+)?))*\s+(?:"[^"]*"|'[^']*'|(?:\.[a-zA-Z0-9_.*[\]]+))\s+(?:"([^"]+)"|'([^']+)'|(\S+))\s*$/.exec(cmd)
  if (jqDirect) {
    const filePath = jqDirect[1] ?? jqDirect[2] ?? jqDirect[3]
    if (filePath && !isTempPath(filePath) && /\.(?:json|yaml|yml|toml)$/i.test(filePath)) {
      return { filePath, isDirectJq: true }
    }
  }
  return null
}

/** Extracts info when a command involves PowerShell `ConvertFrom-Json`. Detects pipelines like `Get-Content <file> | ConvertFrom-Json`, `cat <file> | ConvertFrom-Json`, `[IO.File]::ReadAllText(<file>) | ConvertFrom-Json`, or assignment expressions. */
export function extractPowerShellJsonPipeline(cmd: string): { filePath: string | null } | null {
  let inner = cmd.trim()
  const w = POWERSHELL_WRAP_RE.exec(inner)
  if (w) {
    inner = (w[1] ?? w[2] ?? '').trim()
  }

  if (!/\bConvertFrom-Json\b/i.test(inner)) return null

  const parseTarget = (segment: string): string | null => {
    const readAll = /\[(?:System\.)?IO\.File\]::ReadAllText\(\s*['"]?([^'")\s]+)['"]?\s*\)/i.exec(segment)
    if (readAll) {
      const p = readAll[1]
      return p && /\.(?:json|txt|log|temp)$/i.test(p) ? p : null
    }

    const tokens = segment.trim().split(/\s+/)
    const cmdlets = new Set(['get-content', 'gc', 'cat', 'type'])
    const idx = tokens.findIndex((t) => cmdlets.has(t.toLowerCase()))
    if (idx === -1) return null

    let argIdx = idx + 1
    while (argIdx < tokens.length) {
      const tok = tokens[argIdx]
      if (!tok) break
      if (tok.startsWith('-')) {
        const flag = tok.toLowerCase()
        if (flag === '-path' && argIdx + 1 < tokens.length) {
          const next = tokens[argIdx + 1]
          if (next && !next.startsWith('-')) {
            const clean = next.replace(/^['"]|['"]$/g, '')
            return /\.(?:json|txt|log|temp)$/i.test(clean) ? clean : null
          }
        }
        if ((flag === '-encoding' || flag === '-totalcount') && argIdx + 1 < tokens.length) {
          argIdx += 2
          continue
        }
        argIdx++
        continue
      }
      const clean = tok.replace(/^['"(]|['")]$/g, '')
      return /\.(?:json|txt|log|temp)$/i.test(clean) ? clean : null
    }
    return null
  }

  const pipeIdx = inner.search(/\|\s*ConvertFrom-Json\b/i)
  if (pipeIdx !== -1) {
    const upstream = inner.slice(0, pipeIdx).trim()
    return { filePath: parseTarget(upstream) }
  }

  const parenMatch = /ConvertFrom-Json\s*\(([^)]+)\)/i.exec(inner)
  if (parenMatch) {
    const inside = parenMatch[1] ?? ''
    return { filePath: parseTarget(inside) }
  }

  if (/ConvertFrom-Json\s*\(/i.test(inner)) {
    return { filePath: null }
  }

  return null
}

/** Extracts the file path from a WSL-proxied cat command like `wsl bash -c "cat /mnt/c/..."` or `wsl -d Ubuntu bash -c "cat /mnt/c/..."`. Converts /mnt/X/ paths to X:/ and applies the same filtering as extractCatFile. */
export function extractWslCatFile(cmd: string): { filePath: string; isDoc: boolean; isEnv: boolean; isConfig: boolean; isSql: boolean; isXml: boolean } | null {
  // Match: wsl [optional -d DISTRO] bash -c "cat [flags] /mnt/X/..." Anchored after the closing quote and no blank, pipe, redirect, `;`, `&`, `$` or backtick in the path, as extractCatFile does: a pipe, redirect or second command means the file is not printed whole. A trailing `2>&1` is accepted as extractCatFile accepts it. A path holding a space is left unjudged rather than cut at the space.
  const wslMatch = /^wsl(?:\s+-d\s+\S+)?\s+bash\s+-c\s+"cat(?:\s+(?:-[a-zA-Z]+|--[a-zA-Z-]+))*\s+\/mnt\/([a-z])\/([^"\s|<>;&$`]+)"(?:\s+2>&1)?\s*$/.exec(cmd)
  if (!wslMatch) return null
  const drive = wslMatch[1]?.toUpperCase()
  const pathRest = wslMatch[2]
  if (!drive || !pathRest) return null
  const filePath = drive + ':/' + pathRest
  if (isTempPath(filePath)) return null
  const flags = classifyFileExtensions(filePath)
  if (flags === null) return null
  return { filePath, ...flags }
}

/** The Python snippet inside `text`, paired with a copy of it that has string contents blanked out. The guards below look for `open(` and `.write(`, and a snippet is free to carry either as ordinary text inside a string, so they scan a masked copy. But masking only makes sense on Python. What arrives here is usually a shell command line with the snippet inside the shell's own quotes, and masking that as it stands treats the shell's opening quote as the start of a Python string and blanks the whole snippet, leaving the guards nothing to find. So the snippet is lifted out of `python -c` first. A command whose snippet cannot be lifted cleanly (a pipeline, a trailing `&&`) is scanned unmasked, which is what these guards did before. A heredoc body is already Python and is masked as it stands. `source` and `masked` always share offsets, so a caller can find an opener in `masked` and read the real arguments out of `source`. */
export function pythonScanText(text: string): { source: string; masked: string } {
  const dashC = /^python3?\s+-c\s*(['"])([\s\S]*)\1\s*$/.exec(text)
  if (dashC) {
    const source = dashC[2] ?? ''
    return { source, masked: maskPythonStrings(source) }
  }
  if (/^python3?\b/.test(text)) return { source: text, masked: text }
  return { source: text, masked: maskPythonStrings(text) }
}

/** The same text with the contents of every Python string literal replaced by spaces, quotes and length left alone. The guards below look for `open(` and `.write(` in a one-liner, and a one-liner is free to carry either of those as ordinary text inside a string. Searching the raw command let `print(open('src/cli.ts').read()); note='logger.write('` look like a file write and escape the read check entirely. Offsets are preserved so a caller can find an opener in this masked copy and then read the real arguments, quotes and all, out of the original: the mode a call asks for is itself a string literal, so it cannot be masked away. */
export function maskPythonStrings(text: string): string {
  const out = text.split('')
  let i = 0
  while (i < text.length) {
    const ch = text[i]
    if (ch !== "'" && ch !== '"') { i += 1; continue }
    const triple = text.slice(i, i + 3)
    const delim = triple === ch + ch + ch ? triple : ch
    let j = i + delim.length
    while (j < text.length) {
      if (text[j] === '\\') { j += 2; continue }
      if (text.slice(j, j + delim.length) === delim) break
      out[j] = ' '
      j += 1
    }
    i = j + delim.length
  }
  return out.join('')
}

/** One `open(...)` call found in a Python snippet. */
export interface PythonOpenCall {
  /** The first argument's string literal, or null when the path is a variable or an expression. */
  pathLiteral: string | null
  /** True when the call passes a mode at all, positionally or as `mode=`. */
  hasMode: boolean
  /** The mode's string literal, or null when a mode is passed but is not written out literally. */
  modeLiteral: string | null
}

/** Every `open(...)` call in `text`, with its path and mode as far as they can be read off. The arguments are walked with a depth counter rather than matched with a regex, because the argument list is not a flat span: the span this replaces was `open\s*\([^)]*,\s*['"][wa]`, and `[^)]*` cannot reach past a nested call, so `open(os.path.join(d, name), 'w')` never looked like a write and a command that only ever created a file was denied as if it were reading one. The walk ignores commas inside quotes and inside a nested call, so the top-level arguments come out whole. */
export function pythonOpenCalls(text: string): PythonOpenCall[] {
  const { source, masked } = pythonScanText(text)
  const calls: PythonOpenCall[] = []
  for (const opener of masked.matchAll(/\bopen\s*\(/g)) {
    const start = (opener.index ?? 0) + opener[0].length
    const args: string[] = []
    let current = ''
    let depth = 0
    let quote = ''
    let closed = false
    for (let i = start; i < source.length; i++) {
      const ch = source[i] ?? ''
      if (quote !== '') {
        // A backslash inside a quote escapes the next character, so an escaped quote does not end the string and its commas stay part of this argument.
        if (ch === '\\') { current += ch + (source[i + 1] ?? ''); i += 1; continue }
        if (ch === quote) quote = ''
        current += ch
        continue
      }
      if (ch === "'" || ch === '"') { quote = ch; current += ch; continue }
      if (ch === '(' || ch === '[' || ch === '{') { depth += 1; current += ch; continue }
      if (ch === ')' && depth === 0) { args.push(current); closed = true; break }
      if (ch === ')' || ch === ']' || ch === '}') { depth -= 1; current += ch; continue }
      if (ch === ',' && depth === 0) { args.push(current); current = ''; continue }
      current += ch
    }
    // An unterminated call says nothing either way; skip it rather than guess at its arguments.
    if (!closed) continue
    const literalOf = (arg: string): string | null => {
      const m = /^\s*r?(['"])([^'"]*)\1\s*$/.exec(arg)
      return m?.[2] ?? null
    }
    const keyword = args.find((a) => /^\s*mode\s*=/.test(a))
    // `open(p, encoding='utf-8')` puts a keyword argument in the slot a positional mode would use; reading it as an unreadable mode would call a plain read a write.
    const positional = args[1] !== undefined && /^\s*[A-Za-z_]\w*\s*=[^=]/.test(args[1]) ? undefined : args[1]
    const modeArg = keyword !== undefined ? keyword.replace(/^\s*mode\s*=/, '') : positional
    calls.push({
      pathLiteral: args.length > 0 ? literalOf(args[0] ?? '') : null,
      hasMode: modeArg !== undefined,
      modeLiteral: modeArg === undefined ? null : literalOf(modeArg),
    })
  }
  return calls
}

/** True when any `open(...)` in `text` asks for a mode that creates or modifies a file. A mode that is passed but not written out as a literal (`open(p, m)`, `open(p, mode=m)`) counts as writing. The two mistakes are not equal: denying a write blocks a command outright and hands back advice to extract a symbol from a file that is about to be created, while letting a read past only costs the hint. When the mode cannot be read, the harmless answer is the one to give. */
export function pythonOpenWritesAFile(text: string): boolean {
  return pythonOpenCalls(text).some(
    (call) => call.hasMode && (call.modeLiteral === null || /[wax+]/.test(call.modeLiteral)),
  )
}

/** True when `text` writes through a file object, as opposed to a standard stream. `.write(` alone used to be the signal, and it exempted the command from the whole-file-read check. A standard stream has a .write too, so `sys.stdout.write(open('src/cli.ts').read())` put exactly as much of a file into the conversation as the `print` spelling of the same read and only the second one was caught. Writing to a stream is output, not a file write. The receiver is read back off the text rather than required to be a plain name, so a write straight onto the result of a call (`open(p, m).write(...)`) still counts as one. */
export function pythonWritesThroughFileObject(text: string): boolean {
  const { masked } = pythonScanText(text)
  for (const call of masked.matchAll(/\.write(?:lines)?\s*\(/g)) {
    const receiver = masked.slice(0, call.index ?? 0)
    // `.buffer` is how the byte-level half of a standard stream is reached; it is the same stream.
    if (/(?:^|[^\w.])(?:sys\s*\.\s*)?(?:stdout|stderr|stdin)(?:\s*\.\s*buffer)?$/.test(receiver)) continue
    return true
  }
  return false
}


/** True when every `open(...)` in `text` names its file with a plain string literal. The indirect branches below exist for `open(path_variable)`, where the file being read can only be guessed at from a literal somewhere else in the command. That guess is wrong whenever the command already says outright what it opens: `path='src/cli.ts'; print(open('notes').read())` opens `notes`, which has no source extension and is not the hook's business, yet the scan found `src/cli.ts` elsewhere in the line and denied the command naming a file it never touched. When every call already names its own path, there is nothing left to infer. */
export function pythonOpenPathsAreAllLiteral(text: string): boolean {
  const calls = pythonOpenCalls(text)
  return calls.length > 0 && calls.every((call) => call.pathLiteral !== null)
}

/** `body` as the open() scans below should see it: a `python -c` snippet lifted and its strings blanked, a pure-Python body (heredoc, here-string) blanked as it stands, and a command line that cannot be lifted (`py -c`, `python.exe`) or code that evaluates a string (`exec`, `eval`, `compile`, where a real call can sit inside the text) left whole, which is what these scans read before. */
function pythonOpenScanView(body: string): { source: string; masked: string } {
  const trimmed = body.trim()
  const liftable = /^python3?\s+-c\s*(['"])([\s\S]*)\1\s*$/.test(trimmed)
  if (/\b(?:exec|eval|compile)\s*\(/.test(body) || (!liftable && /^(?:python3?|py)(?:\.exe)?\b/i.test(trimmed))) return { source: body, masked: body }
  return pythonScanText(trimmed)
}

/** The first `open(<literal>.<ext>)` call in `body` that is code and not text inside a string, as the literal's path, or null. */
function firstPythonOpenLiteral(body: string, extPattern: string): string | null {
  const { source, masked } = pythonOpenScanView(body)
  const literal = new RegExp(`^\\s*r?['"]([^'"]+\\.(?:${extPattern}))['"]`, 'i')
  for (const opener of masked.matchAll(/open\s*\(/g)) {
    const found = literal.exec(source.slice((opener.index ?? 0) + opener[0].length))
    if (found?.[1]) return found[1]
  }
  return null
}

export interface PythonFileReadResult {
  filePath: string
  isDoc: boolean
  isConfig: boolean
  isEnv: boolean
  isSql: boolean
  isXml?: boolean
  isOutputFile: boolean
}

export const KNOWN_PYTHON_EXT_STR = 'java|py|ts|tsx|js|jsx|go|rb|rs|cpp|cc|cxx|c|h|hpp|kt|swift|cs|php|scala|clj|css|scss|sass|less|md|mdx|rst|txt|json|yaml|yml|toml|xml|dtsx|ampkg|xaml|html|htm|conf|cfg|ini|properties|sql|ps1|psm1|env'
export const OPEN_EXT = new RegExp(`\\.(?:${KNOWN_PYTHON_EXT_STR})$`, 'i')

/** Returns the file path and metadata if the bash command is a Python snippet that reads a known-extension file via open(). Returns null otherwise. */
export function extractPythonFileRead(cmd: string): PythonFileReadResult | null {
  let inner = cmd.trim()
  const w = POWERSHELL_WRAP_RE.exec(inner)
  if (w) {
    inner = (w[1] ?? w[2] ?? '').trim()
  }

  // Check for PowerShell here-string piped to Python: @' ... '@ | python -
  const psHereMatch =
    /^@'([\s\S]*?)'@\s*\|\s*(?:python3?|py)(?:\.exe)?(?:\s+-\S*|\s+-)?\s*$/i.exec(inner) ??
    /^@"([\s\S]*?)"@\s*\|\s*(?:python3?|py)(?:\.exe)?(?:\s+-\S*|\s+-)?\s*$/i.exec(inner)
  let pythonBody: string | null = null
  if (psHereMatch) {
    pythonBody = (psHereMatch[1] ?? '').trim()
  } else if (/^(?:python3?|py)(?:\.exe)?\b/i.test(inner)) {
    pythonBody = inner
    // A heredoc program has its own `<<` and newlines; any other form ends at its closing quote.
    if (!/<<-?\s*['"]?\w/.test(inner) && hasUnquotedTail(inner, w ? 'powershell' : 'posix', w ? '|<>' : TAIL_OPERATORS)) return null
  }

  if (pythonBody === null) return null

  // Return null when the command shows write intent — these are edits, not reads
  if (pythonOpenWritesAFile(pythonBody) || pythonWritesThroughFileObject(pythonBody)) return null

  // .output files are task artifacts, not source, so neither a symbol read nor a section read fits. Which recall command fits is decided by the caller, which can look at the bytes; the extension alone does not say whether this is an agent transcript or a background command's stdout.
  const outputOpen = firstPythonOpenLiteral(pythonBody, 'output')
  if (outputOpen) {
    const filePath = outputOpen
    if (isOrchestratorStateFile(filePath)) return null
    return { filePath, isDoc: false, isConfig: false, isEnv: false, isSql: false, isOutputFile: true }
  }

  const classifyResult = (filePath: string): PythonFileReadResult => {
    const flags = classifyFileExtensions(filePath)
    if (flags !== null) {
      return { filePath, isDoc: flags.isDoc, isConfig: flags.isConfig, isEnv: flags.isEnv, isSql: flags.isSql, isXml: flags.isXml, isOutputFile: false }
    }
    const { isDoc, isConfig, isSql, isXml } = classifyDocConfig(filePath)
    const isEnv = /\.env(\.\w+)?$/i.test(filePath)
    return { filePath, isDoc, isConfig, isEnv, isSql, isXml, isOutputFile: false }
  }

  // Heredoc form: python3 - << 'PYEOF'\n...\nPYEOF
  const heredocHeader = /^python3?\s+-\s+<<\s*'?(\w+)'?\s*\n/.exec(pythonBody)
  const heredocTail = heredocHeader
    ? new RegExp(`\\n${escapeRegExp(heredocHeader[1]!)}\\s*$`).exec(pythonBody.slice(heredocHeader[0].length))
    : null
  if (heredocHeader && heredocTail) {
    const body = pythonBody.slice(heredocHeader[0].length, heredocHeader[0].length + heredocTail.index)
    // Write-mode exclusion in the heredoc body
    if (pythonOpenWritesAFile(body) || pythonWritesThroughFileObject(body)) return null
    // Direct: open(r'path.ext') or open("path.ext") in body
    const heredocOpen = firstPythonOpenLiteral(body, KNOWN_PYTHON_EXT_STR)
    if (heredocOpen) {
      const filePath = heredocOpen
      if (isOrchestratorStateFile(filePath)) return null
      return classifyResult(filePath)
    }
    // Indirect: open(var, ...) where a string literal with known ext appears in the body
    if (/open\s*\(/.test(pythonOpenScanView(body).masked) && !pythonOpenPathsAreAllLiteral(body)) {
      const literal = new RegExp(`['"]([^'"]+\\.(?:${KNOWN_PYTHON_EXT_STR}))['"]`, 'i').exec(body)
      if (literal?.[1]) {
        const filePath = literal[1]
        if (isOrchestratorStateFile(filePath)) return null
        if (OPEN_EXT.test(filePath)) {
          return classifyResult(filePath)
        }
      }
    }
    return null
  }

  // Direct: open('path.ext') or open("path.ext")
  const direct = firstPythonOpenLiteral(pythonBody, KNOWN_PYTHON_EXT_STR)
  if (direct !== null) {
    const filePath = direct
    if (!filePath) return null
    if (isOrchestratorStateFile(filePath)) return null
    return classifyResult(filePath)
  }
  // Indirect: open(var, ...) where a string literal with a known extension appears elsewhere in the cmd
  if (/open\s*\(/.test(pythonOpenScanView(pythonBody).masked) && !pythonOpenPathsAreAllLiteral(pythonBody)) {
    const literal = new RegExp(`['"]([^'"]+\\.(?:${KNOWN_PYTHON_EXT_STR}))['"]`, 'i').exec(pythonBody)
    if (literal) {
      const filePath = literal[1] ?? ''
      if (filePath) {
        if (isOrchestratorStateFile(filePath)) return null
        if (OPEN_EXT.test(filePath)) {
          return classifyResult(filePath)
        }
      }
    }
  }
  return null
}

/** Extracts file path from `head -n X <path>` or `head -X <path>` commands. Returns null for unrecognized patterns or temp files. Also checks N < 10 (already surgical). */
export function extractHeadFile(cmd: string): { filePath: string; isDoc: boolean; isConfig: boolean; isSql: boolean; isXml: boolean; n: number } | null {
  const direct = /^head(?:\s+-n\s+(\d+)|\s+-(\d+))?\s+(?:"([^"]+)"|'([^']+)'|(\S+))\s*$/.exec(cmd)
  // Piped spelling of the same leading-lines read: `cat [flags] FILE [2>&1|2>/dev/null] | head -N`. Loop-46 census (8,179 real cat-headed commands): 284 qualifying reads used this spelling and got no hint, while the direct `head -N FILE` form was already admitted.
  const piped = direct === null ? /^cat(?:\s+(?:-[a-zA-Z]+|--[a-zA-Z-]+))*\s+(?:"([^"]+)"|'([^']+)'|(\S+?))(?:\s+2>(?:&1|\/dev\/null))?\s*\|\s*head(?:\s+-n\s+(\d+)|\s+-(\d+))?\s*$/.exec(cmd) : null
  if (direct === null && piped === null) return null
  const n = parseInt((direct !== null ? (direct[1] ?? direct[2]) : (piped![4] ?? piped![5])) ?? '0', 10)
  if (n <= 10) return null // already surgical, no need to advise (0 means default 10 lines) -- matches extractTailFile's <=10 threshold so `head -n 10`/`tail -n 10` on the same file behave identically
  const filePath = direct !== null ? (direct[3] ?? direct[4] ?? direct[5]) : (piped![1] ?? piped![2] ?? piped![3])
  if (filePath === undefined) return null
  if (isTempPath(filePath)) return null
  if (!/\.(?:ts|tsx|js|jsx|py|go|java|rs|rb|cs|md|mdx|rst|txt|json|yaml|yml|toml|sql|sh|xml|dtsx|ampkg|xaml)$/i.test(filePath)) return null
  const { isDoc, isConfig, isSql, isXml } = classifyDocConfig(filePath)
  return { filePath, isDoc, isConfig, isSql, isXml, n }
}

export function extractSedRange(cmd: string): { filePath: string; ranges: Array<readonly [number, number]> } | null {
  // Multi-range `sed -n 'N,Mp;X,Yp' file` is legal: a semicolon-separated list of `N,Mp` clauses inside a single quoted address block, followed by the same file-path argument and optional `2>/dev/null` suffix as the single-range form. The earlier single-range regex required exactly one range then end-of-string, so any `;`-joined command silently fell through with no hint at all, leaving an agent that grabs N+M ranges in one sed call getting zero guidance. The regex below matches the leading `N,Mp` plus zero or more `;N,Mp` continuations sharing the same surrounding quotes; the range list is reparsed from cmd so each clause is independently validated (start >= 1, end >= start) and empty/malformed inputs are rejected uniformly. Corpus measurement (loop 45, 19,380 real sed commands): the quoted form dominates but 480 commands spell the identical read with no quotes (`sed -n 120,180p file`), and a further slice suffixes `2>&1` instead of `2>/dev/null`. Both are the same read class, so the address block accepts an unquoted single range (an unquoted `;` would be a shell separator, so multi-range stays quoted-only) and the stderr suffix accepts either spelling.
  const m = /^sed\s+-n\s+(?:['"]((?:\d+,\d+p)(?:;\d+,\d+p)*)['"]|(\d+,\d+p))\s+(?:"([^"]+)"|'([^']+)'|(\S+))(?:\s+2>(?:\/dev\/null|&1))?\s*$/.exec(cmd)
  if (!m) return null
  const addressList = m[1] ?? m[2]
  if (addressList === undefined) return null
  const ranges: Array<readonly [number, number]> = []
  for (const clause of addressList.split(';')) {
    const cm = /^(\d+),(\d+)p$/.exec(clause ?? '')
    if (!cm) return null
    const start = parseInt(cm[1] as string, 10)
    const end = parseInt(cm[2] as string, 10)
    if (start < 1 || end < start) return null
    ranges.push([start, end])
  }
  if (ranges.length === 0) return null
  const filePath = m[3] ?? m[4] ?? m[5]
  if (filePath === undefined) return null
  if (isTempPath(filePath)) return null
  return { filePath, ranges }
}

/** `awk` spelling of the same line-range read `extractSedRange` handles: `awk 'NR>=A && NR<=B' file` and `awk 'NR==A,NR==B' file` show exactly the lines a `sed -n 'A,Bp' file` would, bypass the read hooks the same way, and cost the same context -- but matched none of the sed patterns, so they drew neither the surgical-read hint nor the overlap dedup the sed spelling has had all along. Recognized here so both spellings of one read reach the same machinery, including sharing a dedup ledger: reading lines 1-40 with `sed` and then with `awk` is one file read twice, not two files. */
export function extractAwkRange(cmd: string): { filePath: string; ranges: Array<readonly [number, number]> } | null {
  const m = /^awk\s+(?:'([^']+)'|"([^"]+)")\s+(?:"([^"]+)"|'([^']+)'|(\S+))(?:\s+2>(?:\/dev\/null|&1))?\s*$/.exec(cmd)
  if (!m) return null
  const program = m[1] ?? m[2]
  if (program === undefined) return null
  // Two spellings of one range: a program carrying a further condition, or an action that transforms the line (substr/length projections, %.Ns truncation), is doing more than showing a span, so it is left alone rather than described wrongly. But an action that prints each whole line, at most prefixed with its line number (`{print}`, `{print $0}`, `{print NR": "$0}`, `{printf "%d: %s\n", NR, $0}`), emits exactly the span and is the same read respelled — loop-46 census (916 real awk-headed commands): 91 qualifying range reads carried such an action and got no hint, vs 41 genuinely transforming actions which stay unhinted.
  const trimmedProgram = program.trim()
  const actionStart = trimmedProgram.indexOf('{')
  const action = actionStart < 0 ? undefined : trimmedProgram.slice(actionStart)
  const rangeExpression = actionStart < 0 ? trimmedProgram : trimmedProgram.slice(0, actionStart).trimEnd()
  const cmp = /^NR\s*>=\s*(\d+)\s*&&\s*NR\s*<=\s*(\d+)$/.exec(rangeExpression)
  const rng = /^NR\s*==\s*(\d+)\s*,\s*NR\s*==\s*(\d+)$/.exec(rangeExpression)
  const hit = cmp ?? rng
  if (action !== undefined && !/^\{\s*(?:print(?:\s+NR\s*"[^"%]*"\s*\$0|\s+\$0)?|printf\s*"%d[^%"]*%s\\n"\s*,\s*NR\s*,\s*\$0)\s*\}$/.test(action)) return null
  if (!hit) return null
  const start = parseInt(hit[1] as string, 10)
  const end = parseInt(hit[2] as string, 10)
  if (start < 1 || end < start) return null
  const filePath = m[3] ?? m[4] ?? m[5]
  if (filePath === undefined) return null
  if (isTempPath(filePath)) return null
  return { filePath, ranges: [[start, end]] }
}

/** The line-range read this command is, whichever tool spells it, or null when it is neither. */
// `cat FILE [2>&1|2>/dev/null] | sed -n 'N,Mp[;...]'` is the same line-range read as `sed -n 'N,Mp' FILE` with the file fed through stdin (loop-46 census: 35 qualifying commands). Rewrite it into the direct form so extractSedRange's own address validation applies unchanged.
export function normalizeCatSedPipe(cmd: string): string | null {
  const m = /^cat(?:\s+(?:-[a-zA-Z]+|--[a-zA-Z-]+))*\s+(?:"([^"]+)"|'([^']+)'|(\S+?))(?:\s+2>(?:&1|\/dev\/null))?\s*\|\s*sed\s+-n\s+('[^']+'|"[^"]+"|\d+,\d+p)\s*$/.exec(cmd)
  if (!m) return null
  const filePath = m[1] ?? m[2] ?? m[3]
  if (filePath === undefined || filePath.includes('"')) return null
  return 'sed -n ' + m[4]! + ' "' + filePath + '"'
}

export function extractLineRangeRead(cmd: string): { filePath: string; ranges: Array<readonly [number, number]>; tool: 'sed' | 'awk' } | null {
  const catSed = normalizeCatSedPipe(cmd)
  if (catSed !== null) cmd = catSed
  const sed = extractSedRange(cmd)
  if (sed !== null) return { ...sed, tool: 'sed' }
  const awk = extractAwkRange(cmd)
  if (awk !== null) return { ...awk, tool: 'awk' }
  return null
}

// Only a plain cat passes every line through; head, tail, cut, fold and nl can drop or rewrite lines.
export const PASS_EVERY_LINE_STAGE_RE = /^cat\s*$/

/** Per-file line-range reads of a compound command, or null if a segment is not a range, echo or cat. */
export function extractLineRangeReadsCompound(cmd: string): Array<{ filePath: string; ranges: Array<readonly [number, number]>; tool: 'sed' | 'awk' }> | null {
  // `2>&1` and `2>/dev/null` are stripped up front: splitShellSegments treats a bare `&` as a separator, so an inline `2>&1` would otherwise shear the segment in two.
  const cleaned = cmd.replace(/\s2>(?:&1|\/dev\/null)/g, '')
  const segments = splitShellSegments(cleaned)
  if (segments.length < 2) return null
  const reads: Array<{ filePath: string; ranges: Array<readonly [number, number]>; tool: 'sed' | 'awk' }> = []
  for (const seg of segments) {
    const r = extractLineRangeRead(seg)
    if (r !== null) {
      reads.push(r)
      continue
    }
    if (/^echo\b[^<>]*$/.test(seg)) continue
    if (PASS_EVERY_LINE_STAGE_RE.test(seg)) continue
    return null
  }
  if (reads.length === 0) return null
  const merged = new Map<string, { filePath: string; ranges: Array<readonly [number, number]>; tool: 'sed' | 'awk' }>()
  for (const r of reads) {
    const prev = merged.get(r.filePath)
    if (prev !== undefined) pushAll(prev.ranges, r.ranges)
    else merged.set(r.filePath, { filePath: r.filePath, ranges: [...r.ranges], tool: r.tool })
  }
  return [...merged.values()]
}

/** Builds the recall hint for a `sed -n 'N,Mp' file` read (or multi-range `sed -n 'N,Mp;X,Yp' file`) that has already been priced and found cheaper than the read it replaces -- see bash_range_savings.ts, which owns that comparison and whose result `sub` is. This used to be a language ladder that named the file and left the agent to supply the heading, key or symbol: `token-goat section "CHANGELOG.md::<heading>"`. Measured, that advice cost more than it saved and could not be followed well even in principle -- the obvious substitution on the largest real case returned 15,150 bytes against the 10,572 the `sed` window asked for, and the heading whose name an agent would guess (`Unreleased`) is not the one the index holds (`[Unreleased]`) -- recoverable, as it happens, because `section` resolves fuzzily and prints "redirected from", but only by a fallback catching it, not because the advice was answerable as written. So the hint now names the exact regions the pricing resolved and the saving it measured, rather than a shape for the agent to fill in. */
export function sedRangeHint(
  filePath: string,
  ranges: ReadonlyArray<readonly [number, number]>,
  tool: 'sed' | 'awk',
  sub: RangeSubstituteFigures,
): string {
  return '`' + (tool === 'awk' ? 'awk' : 'sed -n') + '` line-range reads bypass read hooks. ' + substituteSentence(filePath, ranges, sub)
}

/** The figures bash_range_savings.ts's pricing produces, as the hint builders consume them. Declared structurally rather than imported so this module keeps its no-index-access property (see the note above surgicalHintFor). */
export interface RangeSubstituteFigures {
  requestedBytes: number
  replacementBytes: number
  commands: readonly string[]
}

/** The one sentence both range-hint shapes share: what was asked for, what the priced replacement costs instead, and the exact commands that return it. */
function substituteSentence(filePath: string, ranges: ReadonlyArray<readonly [number, number]>, sub: RangeSubstituteFigures): string {
  const spans = ranges.map(([s, e]) => s + '-' + e).join(', ')
  const reads = sub.commands.map((c) => '`' + c + '`')
  const allReads = reads.length === 2
    ? reads.join(' and ')
    : reads.length >= 3
      ? reads.slice(0, -1).join(', ') + ', and ' + reads[reads.length - 1]
      : reads[0]!
  return (
    'Lines ' + spans + ' of ' + filePath + ' cost ' + sub.requestedBytes + ' bytes; ' + allReads +
    ' returns the same content as ' + sub.replacementBytes + ' bytes, resolved to whole regions and robust to line shifts.'
  )
}

// Returns the previously-served range that overlaps [start, end] the most (by shared line count), or null if none overlap.
/** Hint for a leading-lines read (`head -n N file`, `Get-Content file | Select-Object -First N`): the overlap warning when those lines were already served this session, the ordinary surgical hint when they were not. The lead-in plus a language-shaped surgical suggestion used to be the unconditional else-branch here. It is now the priced substitute sentence instead, for the reason recorded on {@link sedRangeHint}: the language ladder named the file and left the agent to supply a heading or symbol, and on the largest measured real case the obvious substitution cost 43% more than the read it objected to. These commands have always *written* to the line-range ledger -- `recordBashFileReadsForSessionCache` records 1..n once the command succeeds, because leading-lines reads are the one truncated shape whose absolute range is known -- but nothing ever read that entry back. So a second `head -30 CHANGELOG.md` produced the same generic advice as the first, and never mentioned that the lines were already in context. A ledger's write half and read half are separately observable, and a guard holding only one of them is indistinguishable from a working guard from the outside. `tail` deliberately stays out of this: its absolute start line depends on the file's total length, which this hook does not know, so it is recorded as truncated rather than as a range and there is no trustworthy range here to compare against. Checks without recording, because for these shapes the recording is the post-hook's job and happens only if the command actually succeeds. Returns null when there is nothing worth saying: the lines were not already served AND the caller's pricing (`substitute`, null when the replacement could not be priced or was not cheaper -- see bash_range_savings.ts) found no saving to offer. The already-served overlap warning is never gated on that pricing: it reports that this content is already in context, which is a saving of the whole read and owes nothing to whatever command replaces it. */
export function leadingLinesHint(
  lead: string,
  hintPath: string,
  start: number,
  end: number,
  preHookCwd: string | null,
  substitute: RangeSubstituteFigures | null,
  event: HookEvent,
): string | null {
  const key = resolveIndexPath(hintPath, preHookCwd ?? process.cwd())
  // Lines served before the file changed on disk are not in context any more, so their ranges go before this read is measured against them. Stat'ing the path is gated the way pricing it is: this runs before the command is approved.
  if (commandPathIsTouchable(hintPath, event)) dropFileLineRangesIfChanged(key, true)
  const prior = findRangeOverlap(getFileLineRanges(key), start, end)
  if (prior !== null) return sedOverlapHint(hintPath, prior, start, end)
  if (substitute === null) return null
  return lead + substituteSentence(hintPath, [[start, end]], substitute)
}

export function findRangeOverlap(prior: ReadonlyArray<readonly [number, number]>, start: number, end: number): readonly [number, number] | null {
  let best: readonly [number, number] | null = null
  let bestOverlap = 0
  for (const range of prior) {
    const overlap = Math.min(range[1], end) - Math.max(range[0], start) + 1
    if (overlap > bestOverlap) {
      bestOverlap = overlap
      best = range
    }
  }
  return best
}

// Builds the recall hint when a line range overlaps one already served this session: name the prior range and point at a `read "file@delta"` for only the not-yet-seen lines. Deliberately does not name the tool that served the prior range: the ledger stores ranges, not the command behind each, so an `awk` read followed by a `sed` read of the same span would otherwise be told it had already read them "via an earlier `sed`".
export function sedOverlapHint(filePath: string, prior: readonly [number, number], start: number, end: number): string {
  const base = 'You already read lines ' + prior[0] + '-' + prior[1] + ' of ' + filePath + ' via an earlier line-range read this session; this read (' + start + '-' + end + ') overlaps. '
  // The never-served portion of [start, end] is whatever falls outside [prior[0], prior[1]]: a leading segment when the new request starts before the prior range, a trailing segment when it ends after, or both when the new request straddles the prior range on both sides.
  const segments: Array<readonly [number, number]> = []
  if (start < prior[0]) segments.push([start, Math.min(end, prior[0] - 1)])
  if (end > prior[1]) segments.push([Math.max(start, prior[1] + 1), end])
  if (segments.length === 0) {
    return base + 'These lines were already served - recall them from your earlier output instead of re-reading.'
  }
  const reads = segments.map(([s, e]) => '`token-goat read ' + quotedArg(filePath + '@' + s + '-' + e) + '`').join(' and ')
  return base + 'For only the new lines, ' + reads + '.'
}

/** Extracts file path from `node -e "fs.readFileSync(...)"` or `node -e "require('....json')"` patterns. Returns null if not this pattern or if temp file. */
export function extractNodeFileRead(cmd: string): { filePath: string; isDoc: boolean; isConfig: boolean; isSql: boolean } | null {
  if (!/^node\s+-e/.test(cmd)) return null
  if (hasUnquotedTail(cmd, 'posix', TAIL_OPERATORS)) return null
  const readSync = /readFileSync\(['"]([^'"]+\.(?:ts|tsx|js|jsx|py|go|java|rs|rb|cs|md|mdx|rst|txt|json|yaml|yml|toml|xml|conf|cfg|ini|properties|sql))['"]/i.exec(cmd)
  if (readSync?.[1]) {
    const filePath = readSync[1]
    if (isOrchestratorStateFile(filePath)) return null
    if (isTempPath(filePath)) return null
    if (writesBackSamePath(cmd, filePath, NODE_WRITE_METHODS)) return null
    const { isDoc, isConfig, isSql } = classifyDocConfig(filePath)
    return { filePath, isDoc, isConfig, isSql }
  }
  // Also catch require('path/to/file.json') — common for one-liner version lookups
  const requireM = /require\(['"]([^'"]+\.json)['"]\)/i.exec(cmd)
  if (requireM?.[1]) {
    const filePath = requireM[1]
    // Only intercept project files — node_modules paths are resolved internally
    if (filePath.includes('node_modules')) return null
    if (isOrchestratorStateFile(filePath)) return null
    if (isTempPath(filePath)) return null
    if (writesBackSamePath(cmd, filePath, NODE_WRITE_METHODS)) return null
    return { filePath, isDoc: false, isConfig: true, isSql: false }
  }
  return null
}

/** Extracts file path from `tail -n X <path>` or `tail -X <path>` commands on source files. Excludes -f (follow), -c (byte mode), and +N (offset). */
export function extractTailFile(cmd: string): { filePath: string; isDoc: boolean; isConfig: boolean; isSql: boolean; isXml: boolean } | null {
  // No whole-command `-f`/`-c`/`-n +` guard: both regexes below admit only `-n N` or `-N` between `tail` and the file, so follow, byte and offset forms already fail them, and such a guard matched the same letters inside a name (`appendix-c.md`, `notes-f.md`), declining a plain trailing-lines read (BE-22).
  const direct = /^tail(?:\s+-n\s+(\d+)|\s+-(\d+))?\s+(?:"([^"]+)"|'([^']+)'|(\S+))\s*$/.exec(cmd)
  // Piped spelling of the same trailing-lines read: `cat [flags] FILE [2>&1|2>/dev/null] | tail -N` (loop-46 census: 26 qualifying reads). Its `tail` stage admits only `-n N` or `-N`, so streaming, byte and offset variants fail it as they fail the direct form.
  const piped = direct === null ? /^cat(?:\s+(?:-[a-zA-Z]+|--[a-zA-Z-]+))*\s+(?:"([^"]+)"|'([^']+)'|(\S+?))(?:\s+2>(?:&1|\/dev\/null))?\s*\|\s*tail(?:\s+-n\s+(\d+)|\s+-(\d+))?\s*$/.exec(cmd) : null
  if (direct === null && piped === null) return null
  const n = parseInt((direct !== null ? (direct[1] ?? direct[2]) : (piped![4] ?? piped![5])) ?? '0', 10)
  if (n <= 10) return null // already surgical
  const filePath = direct !== null ? (direct[3] ?? direct[4] ?? direct[5]) : (piped![1] ?? piped![2] ?? piped![3])
  if (!filePath) return null
  if (isTempPath(filePath)) return null
  if (!/\.(?:ts|tsx|js|jsx|py|go|java|rs|rb|cs|md|mdx|rst|txt|json|yaml|yml|toml|sql|sh|xml|dtsx|ampkg|xaml)$/i.test(filePath)) return null
  const { isDoc, isConfig, isSql, isXml } = classifyDocConfig(filePath)
  return { filePath, isDoc, isConfig, isSql, isXml }
}

// Extracts file path from `Get-Content <path> -Tail N` or `Get-Content -Tail N <path>` (PowerShell).
export function extractGetContentTail(cmd: string): { filePath: string; isDoc: boolean; isConfig: boolean; isSql: boolean; isXml: boolean } | null {
  // Match: Get-Content <file> -Tail <N> or Get-Content -Tail <N> <file>
  const tailMatch = /-Tail\s+(\d+)/i.exec(cmd)
  if (!tailMatch) return null
  const n = parseInt(tailMatch[1]!, 10)
  if (n <= 10) return null
  const getnMatch = /^(Get-Content|gc)\s+/i.exec(cmd)
  if (!getnMatch) return null
  // Extract filePath: everything between command and -Tail, or between -Tail N and end. A `-Path` flag is stripped wherever it falls (it names the very positional argument that follows it, e.g. `Get-Content -Path src/auth.ts -Tail 50` or `Get-Content -Tail 50 -Path src/auth.ts`), matching PS_GETCONTENT_INNER_RE and extractCatFile's own leading-flag skip -- without it, "-Path " itself became a permanent prefix of the extracted path.
  const afterCmd = cmd.slice(getnMatch[0].length).replace(/-Path\s+/i, '')
  const stripSwitches = (s: string): string => s.replace(/(?:^|\s)-(?:Encoding|Delimiter)\s+\S+/gi, ' ').replace(/(?:^|\s)-[a-zA-Z]+(?=\s|$)/g, ' ').trim()
  const beforeTail = stripSwitches(afterCmd.split(/(?:^|\s)-Tail\b/i)[0] ?? '')
  const afterTail = stripSwitches(afterCmd.split(/-Tail\s+\d+/i)[1] ?? '')
  const filePath = (beforeTail || afterTail).replace(/^["']|["']$/g, '')
  if (!filePath || filePath.startsWith('-')) return null
  if (isTempPath(filePath)) return null
  if (!/\.(?:ts|tsx|js|jsx|py|go|java|rs|rb|cs|md|mdx|rst|txt|json|yaml|yml|toml|sql|sh|ps1|psm1|xml|dtsx|ampkg|xaml)$/i.test(filePath)) return null
  const { isDoc, isConfig, isSql, isXml } = classifyDocConfig(filePath)
  return { filePath, isDoc, isConfig, isSql, isXml }
}

// Extracts file path from `Get-Content <path> | Select-Object -First N` (PowerShell).
export function extractGetContentSelectFirst(cmd: string): { filePath: string; isDoc: boolean; isConfig: boolean; isSql: boolean; isXml: boolean; n: number } | null {
  const pipeIndex = cmd.indexOf('|')
  if (pipeIndex < 0) return null
  const source = /^(Get-Content|gc)\s+(.+)$/i.exec(cmd.slice(0, pipeIndex).trimEnd())
  // -First N must be the whole selector: a later -Skip or -Last changes the shown lines.
  const selector = /^\s*(Select-Object|select)\s+(-First\s+(\d+))\s*(?:\||$)/i.exec(cmd.slice(pipeIndex + 1))
  if (!source || !selector) return null
  // A `-Path` flag names the very positional argument that follows it (e.g. `Get-Content -Path src/auth.ts | ...`); left unstripped it became a permanent prefix of the extracted path, matching the same fix in extractGetContentTail.
  const filePath = (source[2]?.trim() ?? '').replace(/^-Path\s+/i, '').replace(/^["']|["']$/g, '')
  const n = parseInt(selector[3] ?? '0', 10)
  if (n <= 10) return null // already surgical -- matches extractGetContentTail's <=10 threshold
  if (!filePath || filePath.startsWith('-')) return null // a leftover switch (-Encoding, -Wait) is not a path; refuse rather than strip it
  if (isTempPath(filePath)) return null
  if (!/\.(?:ts|tsx|js|jsx|py|go|java|rs|rb|cs|md|mdx|rst|txt|json|yaml|yml|toml|sql|sh|ps1|psm1|xml|dtsx|ampkg|xaml)$/i.test(filePath)) return null
  const { isDoc, isConfig, isSql, isXml } = classifyDocConfig(filePath)
  return { filePath, isDoc, isConfig, isSql, isXml, n }
}

/** True when a counted Get-Content (`-TotalCount N`, or `| Select-Object -First N`) is the whole command, or is followed only by `Out-String`, which joins the lines it was given without dropping any. A later `Select-Object -Skip 200`, `Where-Object`, `Select-String` or a redirect shows other lines than the first N, so the count is no proof of what was shown. */
export function countedReadIsAlone(cmd: string, shape: 'head' | 'select'): boolean {
  const bare = cmd.replace(/\s2>&1/g, '').replace(/\s*\|\s*Out-String(?:\s+-\w+(?:\s+\d+)?)*\s*$/i, '')
  if (/[<>;&`]|\$\(/.test(bare)) return false
  const pipes = bare.split('|').length - 1
  return pipes === (shape === 'select' ? 1 : 0)
}

// Extracts file path from `Get-Content <path> -TotalCount N` / `-Head N` / `-First N` (PowerShell).
export function extractGetContentHead(cmd: string): { filePath: string; isDoc: boolean; isConfig: boolean; isSql: boolean; isXml: boolean; n: number } | null {
  // A parameter starts a token and a hyphen inside a name does not, so every pattern here is anchored to the start or a space: unanchored, the switch strip turned `docs/loop-ledger.md` into `docs/loop.md`, and the hint named, and the pricing stat-ed, a file the command never reads.
  const headMatch = /(?:^|\s)-(?:TotalCount|Head|First)\s+(\d+)/i.exec(cmd)
  if (!headMatch) return null
  const n = parseInt(headMatch[1]!, 10)
  if (n <= 10) return null // already surgical -- matches extractHeadFile's <=10 threshold
  const getnMatch = /^(Get-Content|gc)\s+/i.exec(cmd)
  if (!getnMatch) return null
  const afterCmd = cmd.slice(getnMatch[0].length).replace(/(?:^|\s)-Path\s+/i, ' ')
  const [beforeHead = '', afterHead = ''] = afterCmd.split(/(?:^|\s)-(?:TotalCount|Head|First)\s+\d+/i, 2)
  const cleanedBefore = beforeHead.replace(/(?:^|\s)-(?:Encoding|Delimiter|Wait)\s+\S+/gi, ' ').replace(/(?:^|\s)-[a-zA-Z]+(?=\s|$)/g, ' ').trim()
  const cleanedAfter = afterHead.replace(/(?:^|\s)-(?:Encoding|Delimiter|Wait)\s+\S+/gi, ' ').replace(/(?:^|\s)-[a-zA-Z]+(?=\s|$)/g, ' ').trim()
  const filePath = (cleanedBefore || cleanedAfter).replace(/^["']|["']$/g, '')
  if (!filePath) return null
  if (isTempPath(filePath)) return null
  if (!/\.(?:ts|tsx|js|jsx|py|go|java|rs|rb|cs|md|mdx|rst|txt|json|yaml|yml|toml|sql|sh|ps1|psm1|xml|dtsx|ampkg|xaml)$/i.test(filePath)) return null
  const { isDoc, isConfig, isSql, isXml } = classifyDocConfig(filePath)
  return { filePath, isDoc, isConfig, isSql, isXml, n }
}

/** The head of a Claude Code JSONL transcript: an object whose first key is one the harness writes first. A leading `{` alone is not enough, because a background command that prints JSON starts with one too. CAPTURE (this machine, 2026-09-24): 42 of 62 brace-first `tasks/*.output` files were agent transcripts, every one starting `{"parentUuid":null,"isSidechain":true,`; the other 20 were command output such as `{"transcripts":514,...`, `{"timestamp":"2026-09-07T...` and `{\n  "summary": ...`. Of 2,736 subagent transcripts 2,735 start `{"parentUuid":` and one `{"type":"fork-context-ref",`, and no task transcript was seen leading with any other `type`. So `type` counts only with that value: machine-readable event streams lead with `type` too, e.g. CAPTURE (same machine and day) `codex exec --json` stdout starting `{"type":"thread.started",`, which run as a background task was refused as a transcript. */
const JSONL_TRANSCRIPT_HEAD_RE = /^\{\s*"(?:(?:parentUuid|isSidechain)"\s*:|type"\s*:\s*"fork-context-ref")/

/** Detects `cat` or `tail` commands on a tasks output path and returns the task ID so the caller can emit a `token-goat bash-output` recall hint. Tasks output files follow the pattern `…/tasks/<id>.output`. They are written to disk by the harness (not through the bash-output cache), so re-reading via cat/tail wastes tokens that `token-goat bash-output --file <path>` returns surgically. The matched path is returned so the recall hint can name a command that actually works (`bash-output <id>` misses, since the task id is not a bash-output cache key). */
/** Whether a `…/tasks/<id>.output` file holds an agent's JSONL transcript rather than a background command's stdout. Both kinds land in the same directory under the same extension, so the extension answers nothing: an agent task's file is JSONL and worth several hundred kilobytes, while a background bash task's file is whatever the command printed and is meant to be read. The head tells them apart ({@link JSONL_TRANSCRIPT_HEAD_RE}), and only the head is read -- the transcripts this guards against are large enough that pulling the whole file in to look at its first line is the cost the guard exists to avoid. Anything unreadable answers false, so a missing file leaves the command alone. `normalizePath` first: Git Bash yields `/c/Users/...` and WSL `/mnt/c/Users/...`, neither of which Node can resolve on Windows, so an unnormalized read always throws ENOENT and silently turns the guard off for those shells. */
export function taskOutputIsJsonlTranscript(outPath: string): boolean {
  let fd: number | null = null
  try {
    fd = openSync(hostPathOfIndexKey(normalizePath(outPath)), 'r')
    const buf = Buffer.alloc(64)
    const read = readSync(fd, buf, 0, buf.length, 0)
    return JSONL_TRANSCRIPT_HEAD_RE.test(buf.subarray(0, read).toString('utf-8').trim())
  } catch {
    return false
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd)
      } catch {
        /* already closed or never opened cleanly */
      }
    }
  }
}

export function extractTasksOutput(cmd: string): { id: string; path: string; n?: number } | null {
  // `tasks` may also open the path: `cat tasks/<id>.output` run from the directory holding it.
  const taskOutputRe = /(?:^|[/\\])tasks[/\\]([a-z0-9]+)\.output$/

  // cat command (same regex structure as extractCatFile, checked before isTempPath)
  const catM = /^cat(?:\s+(?:-[a-zA-Z]+|--[a-zA-Z-]+))*\s+(?:"([^"]+)"|'([^']+)'|(\S+))\s*$/.exec(cmd)
  if (catM) {
    const fp = catM[1] ?? catM[2] ?? catM[3]
    if (fp) {
      const m = taskOutputRe.exec(fp)
      if (m) return { id: m[1]!, path: fp }
    }
  }

  // tail command — handles -n (line-count) and -c (byte-count) modes. Follow and +N offset forms fail both anchored regexes, so there is no whole-command `-f` guard: one matched the `-f` in a project folder like `C--Projects-f-droid` and declined the read (BE-22).
  {
    // Standard line-count tail: -n N or -N or no count
    const tailM = /^tail(?:\s+-n\s+(\d+)|\s+-(\d+))?\s+(?:"([^"]+)"|'([^']+)'|(\S+))\s*$/.exec(cmd)
    if (tailM) {
      const fp = tailM[3] ?? tailM[4] ?? tailM[5]
      if (fp) {
        const m = taskOutputRe.exec(fp)
        if (m) {
          const nStr = tailM[1] ?? tailM[2]
          const n = nStr !== undefined ? parseInt(nStr, 10) : undefined
          return n !== undefined ? { id: m[1]!, path: fp, n } : { id: m[1]!, path: fp }
        }
      }
    }
    // Byte-mode tail: -c N (common in session mining: `tail -c 1500 <id>.output`)
    const byteTailM = /^tail\s+-c\s+\d+\s+(?:"([^"]+)"|'([^']+)'|(\S+))\s*$/.exec(cmd)
    if (byteTailM) {
      const fp = byteTailM[1] ?? byteTailM[2] ?? byteTailM[3]
      if (fp) {
        const m = taskOutputRe.exec(fp)
        if (m) return { id: m[1]!, path: fp }
      }
    }
  }

  return null
}

/** Extracts file path from `cat`, `tail` commands on tool-results/*.txt. Returns { path } for valid matches. */
export function extractToolResultsFile(cmd: string): { path: string } | null {
  const toolResultsRe = new RegExp('[/\\\\]tool-results[/\\\\](' + TOOL_RESULTS_ID_CHARS + ')\\.txt$', 'i')

  // cat command (same regex structure as extractCatFile, checked before isTempPath)
  const catM = /^cat(?:\s+(?:-[a-zA-Z]+|--[a-zA-Z-]+))*\s+(?:"([^"]+)"|'([^']+)'|(\S+))\s*$/.exec(cmd)
  if (catM) {
    const fp = catM[1] ?? catM[2] ?? catM[3]
    if (fp) {
      const m = toolResultsRe.exec(fp)
      if (m) return { path: fp }
    }
  }

  // tail command — handles -n (line-count) and -c (byte-count) modes. Follow and +N offset forms fail both anchored regexes, so there is no whole-command `-f` guard: one matched the `-f` in a project folder like `C--Projects-f-droid` and declined the read (BE-22).
  {
    // Standard line-count tail: -n N or -N or no count
    const tailM = /^tail(?:\s+-n\s+(\d+)|\s+-(\d+))?\s+(?:"([^"]+)"|'([^']+)'|(\S+))\s*$/.exec(cmd)
    if (tailM) {
      const fp = tailM[3] ?? tailM[4] ?? tailM[5]
      if (fp) {
        const m = toolResultsRe.exec(fp)
        if (m) return { path: fp }
      }
    }
    // Byte-mode tail: -c N
    const byteTailM = /^tail\s+-c\s+\d+\s+(?:"([^"]+)"|'([^']+)'|(\S+))\s*$/.exec(cmd)
    if (byteTailM) {
      const fp = byteTailM[1] ?? byteTailM[2] ?? byteTailM[3]
      if (fp) {
        const m = toolResultsRe.exec(fp)
        if (m) return { path: fp }
      }
    }
  }

  return null
}

/** Returns true when the command is a directory listing (eza --long or ls … | head) for which `token-goat map --compact` is a cheaper alternative. */
export function extractDirectoryListing(cmd: string): boolean {
  const isEza = /^eza\s+/.test(cmd)
  const isLongEza = isEza && cmd.includes('--long') && /--long\s+\S+/.test(cmd)
  const isTreeEza = isEza && cmd.includes('--tree')
  return (
    isLongEza ||
    isTreeEza ||
    /^tree(\s|$)/.test(cmd) ||
    /^ls\s+(?:\S+\s+)*-[a-qA-Qs-zS-Z]*R[a-zA-Z]*(?:\s|$)/.test(cmd) ||
    /^ls\s+(?:-[la]+\s+)?(\S+)\s*[|]\s*head/.test(cmd) ||
    /^ls\s+(?:-[la]+\s+)?(\S+)\s*[|]\s*grep/.test(cmd) ||
    /^ls\s+(?:-[la]+\s+)?(\S+)\s*[|]\s*wc/.test(cmd) ||
    /^(?:Get-ChildItem|gci|dir)\b.*(?:-Recurse|-r\b|\/s\b)/i.test(cmd)
  )
}

/** Detects `for f in FILES; do wc -l $f; done` size-probing idioms. */
export function extractForLoopWcL(cmd: string): boolean {
  const loopHeader = /^for\s+\w+\s+in\s+/.exec(cmd)
  if (!loopHeader) return false
  const remainder = cmd.slice(loopHeader[0].length)
  const semicolon = remainder.indexOf(';')
  if (semicolon < 0 || /[\r\n]/.test(remainder.slice(0, semicolon))) return false
  return /^\s*do\s+wc\s+-l/.test(remainder.slice(semicolon + 1))
}

/** Returns a parsed find command descriptor when the command is a `find` invocation. - `extGlob`: the glob pattern from `-name "*.ext"`, or null when absent. - `isXargsGrepL`: true when the pipeline ends with `| xargs grep -l` (symbol search anti-pattern). Returns null when the command does not start with `find`. */
export function extractFindCommand(cmd: string): { extGlob: string | null; isXargsGrepL: boolean } | null {
  if (!/^find\b/.test(cmd)) return null
  const findOnlyNamesAndTypes = (cmd.split('|')[0] ?? '').match(/\s-[A-Za-z]\w*|\s[!(]/g)?.every((flag) => /^\s-(?:name|iname|type|maxdepth|mindepth|print0?)$/.test(flag)) ?? true
  const isXargsGrepL = findOnlyNamesAndTypes && cmd.split('|').some((part, index) => {
    if (index === 0) return false
    const grepCommand = /^\s*xargs\s+(?:grep|rg)\s+/.exec(part)
    return grepCommand !== null && /-l\b/.test(part.slice(grepCommand[0].length))
  })
  const nameMatch = /-name\s+['"]([^'"]+)['"]/i.exec(cmd)
  const extGlob = nameMatch ? (nameMatch[1] ?? null) : null
  return { extGlob, isXargsGrepL }
}

/** Returns the file path when the command is a grep/rg -n heading-anchor search on a markdown file (`.md` or `.markdown`). These are used as a hand-rolled "show me the table of contents" idiom; `token-goat outline` is cheaper and gives line ranges. Triggers on patterns like: `^#`, `^##`, `^###`, `^#+`, `^## |^### `, `^#\+`. Does NOT trigger for non-markdown files (e.g. `.sh`, `.ts`) or patterns that are not heading anchors. */
export function extractMarkdownHeadingGrep(cmd: string): { filePath: string } | null {
  if (!/^(?:rg|grep)\s+/.test(cmd)) return null

  // Must have the -n (line-number) flag
  if (!hasLineNumberFlag(cmd)) return null

  // Pattern must be a markdown heading anchor: starts with ^# in some form. Allow: "^#", '^##', "^#+" , "^#+", "^## |^### ", /^#/ variants, '^#\+'
  const hasHeadingPattern = (
    /["']?\^#{1,6}["']?/.test(cmd) ||
    /["']?\^#\+["']?/.test(cmd) ||
    /["']?\^#\\+["']?/.test(cmd)
  )
  if (!hasHeadingPattern) return null

  // Target must be a single markdown file (not a directory or non-md extension)
  const fileMatch = /(?:^|\s)(?:"([^"]+\.(?:md|markdown))"|'([^']+\.(?:md|markdown))'|([^\s"'|<>]+\.(?:md|markdown)))\s*(?:\||$)/.exec(cmd)
  if (!fileMatch) return null

  const filePath = fileMatch[1] ?? fileMatch[2] ?? fileMatch[3]
  if (!filePath) return null

  return { filePath }
}

/** Returns the file path when the command is an rg/grep structural definition search on a single source file. Structural patterns are those that find function/class/import definitions (^def, ^class, ^function, ^import, etc.) — the common "show me the structure of this file" idiom that token-goat skeleton does better. */
export function extractRgStructuralSearch(cmd: string): { filePath: string } | null {
  if (!/^(?:rg|grep)\s+/.test(cmd)) return null

  // Must be a structural/definition search pattern (including indented Python methods)
  const hasStructural = (
    /["']?\^?(?:def\s|class\s|function\s|func\s|fn\s|pub fn\s|import\s|from\s)/.test(cmd) ||
    /["']\^(?:def|class|function|func|import|from)["']/.test(cmd) ||
    /\\bdef\\b|\\bclass\\b/.test(cmd) ||
    /["']?\^[ \t]+def\b/.test(cmd)
  )
  if (!hasStructural) return null

  // Must end with a single source file (has a known code extension) — not a directory
  const fileMatch = /(?:^|\s)(?:"([^"]+\.(?:py|ts|tsx|js|jsx|go|rs|rb|cs|java|cpp|cc|cxx|c|h|sh|bash))"|('([^']+\.(?:py|ts|tsx|js|jsx|go|rs|rb|cs|java|cpp|cc|cxx|c|h|sh|bash))')|([^\s"']+\.(?:py|ts|tsx|js|jsx|go|rs|rb|cs|java|cpp|cc|cxx|c|h|sh|bash)))\s*$/.exec(cmd)
  if (!fileMatch) return null

  const filePath = fileMatch[1] ?? fileMatch[3] ?? fileMatch[4]
  if (!filePath) return null
  if (isTempPath(filePath)) return null

  return { filePath }
}

/** Splits a command into shell-ish words, honouring single and double quotes and dropping the quote characters, so a flag value that contains spaces stays one word. */
export function splitCommandWords(cmd: string): string[] {
  return splitCommandWordsAt(cmd).words
}

/** {@link splitCommandWords} with the offset in `cmd` where each word begins, for a caller that has to hand back part of `cmd` itself rather than words rebuilt without their quotes. */
function splitCommandWordsAt(cmd: string): { words: string[]; starts: number[] } {
  const words: string[] = []
  const starts: number[] = []
  let cur = ''
  let quote: string | null = null
  let started = false
  let start = 0
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i] as string
    if (quote !== null) {
      // Inside double quotes a backslash still escapes the quote character, so `"X: \" y"` is one word holding a literal `"`. Reading it as the closing quote split the word there and left the rest of the command parsed as if it were positional arguments.
      if (ch === '\\' && quote === '"' && i + 1 < cmd.length) {
        const next = cmd[i + 1] as string
        if (next === '"' || next === '\\') {
          cur += next
          i++
          continue
        }
      }
      if (ch === quote) quote = null
      else cur += ch
      continue
    }
    if (!started) start = i
    if (ch === '\\' && i + 1 < cmd.length) {
      cur += cmd[i + 1] as string
      i++
      started = true
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      started = true
      continue
    }
    if (/\s/.test(ch)) {
      if (started) {
        words.push(cur)
        starts.push(start)
      }
      cur = ''
      started = false
      continue
    }
    cur += ch
    started = true
  }
  if (started) {
    words.push(cur)
    starts.push(start)
  }
  return { words, starts }
}

const COMPRESS_OPT_OUT_VAR = 'TOKEN_GOAT_BASH_COMPRESS'

/** A heredoc opener, `<<EOF`, `<<-'EOF'` or `<< "EOF"`, capturing its terminator. `(?<!<)` and `(?!<)` leave a `<<<` here-string alone. */
const HEREDOC_OPENER_RE = /(?<!<)<<(?!<)-?[\t ]*(['"]?)([A-Za-z_]\w*)\1/g

/** `cmd` without its heredoc bodies: each opener's line is kept and the lines after it are dropped through the one holding its terminator. */
function stripHeredocBodies(cmd: string): string {
  const kept: string[] = []
  const pending: string[] = []
  for (const line of cmd.split('\n')) {
    if (pending.length > 0) {
      if (line.trim() === pending[0]) pending.shift()
      continue
    }
    kept.push(line)
    for (const m of line.matchAll(HEREDOC_OPENER_RE)) pending.push(m[2] as string)
  }
  return kept.join('\n')
}

/** Words that can stand in front of a command's own assignments without being the command: `time X=0 cmd`, `do X=0 cmd; done`, `export X=0`. */
const ASSIGNMENT_PREFIX_WORDS = new Set(['env', 'export', 'time', 'command', 'nohup', 'exec', '!', '{', 'do', 'then', 'else'])

/** `env` flags whose value is the next word, which would otherwise end the scan before the assignments that follow it. */
const ENV_VALUE_FLAGS = new Set(['-u', '--unset', '-C', '--chdir'])

/** An `env` flag that runs the command in another directory: `-C DIR`, `-CDIR`, a short cluster ending in `C`, or `--chdir` in any spelling GNU getopt accepts, which includes every prefix (`--ch=DIR`). Fails closed on any `--c*`: no other `env` long option starts with `c`. */
const ENV_CHDIR_FLAG = /^(?:--c|-[A-BD-Za-z]*C)/

/** The one prefix word that exists only to set a command's environment: `env -u X FOO=1 cat x` runs `cat x` just as `FOO=1 cat x` does. */
const ENV_PREFIX_WORDS = new Set(['env'])

/** Walks the assignments leading one simple command, and the `prefixWords` (with their own flags) that can stand in front of them. Returns each assignment met and the index of the first word that is the command itself, `words.length` when there is none. A PowerShell `$env:NAME = value` is a statement of its own rather than a prefix, so the walk ends at it; its name comes back upper-cased because PowerShell names are case-insensitive, while a POSIX assignment is neither case-insensitive nor spaced around `=`. */
function walkCommandPrefix(words: readonly string[], prefixWords: ReadonlySet<string>): { command: number; assignments: Array<{ name: string; value: string | undefined }>; chdir: boolean } {
  const assignments: Array<{ name: string; value: string | undefined }> = []
  let prefixed = false
  let chdir = false
  for (let i = 0; i < words.length; i++) {
    const word = words[i] as string
    const pwsh = /^\$env:([A-Za-z_]\w*)(?:=(.*))?$/i.exec(word)
    if (pwsh !== null) {
      assignments.push({ name: pwsh[1]!.toUpperCase(), value: pwsh[2] ?? (words[i + 1] === '=' ? words[i + 2] : undefined) })
      return { command: i, assignments, chdir }
    }
    const posix = /^([A-Za-z_]\w*)=(.*)$/.exec(word)
    if (posix !== null) {
      assignments.push({ name: posix[1]!, value: posix[2] })
      continue
    }
    if (prefixWords.has(word)) {
      prefixed = true
      continue
    }
    // A prefix's own flags (`env -i`, `time -p`) sit between it and the assignments it sets.
    if (prefixed && word.startsWith('-')) {
      if (ENV_CHDIR_FLAG.test(word)) chdir = true
      if (ENV_VALUE_FLAGS.has(word) || /^-[A-Za-z]+C$/.test(word)) i++
      continue
    }
    return { command: i, assignments, chdir }
  }
  return { command: words.length, assignments, chdir }
}

/** A literal as a regex source that matches it in either case, since Windows environment names are case-insensitive and `path=x` swaps the program like `PATH=x` does. */
const caseless = (literal: string): string => literal.replace(/[A-Za-z]/g, (c) => `[${c.toUpperCase()}${c.toLowerCase()}]`)

/** Variables whose value changes which program runs or how it loads (`PATH`, the dynamic loader's `LD_*` and `DYLD_*`, the shell's `BASH_ENV` and `ENV`), where a peeled `cd` lands (`CDPATH`, `HOME`, `SHELL`, `IFS`, `PROMPT_COMMAND`), where a tool looks for its config or modules (`XDG_*`, `PYTHON*` but the output and bytecode switches `PYTHONIOENCODING`, `PYTHONUTF8`, `PYTHONUNBUFFERED` and `PYTHONDONTWRITEBYTECODE`, `GIT_*`, `NODE_*` but `NODE_ENV`, `NPM_CONFIG_*`, `PIP_*`, `UV_*`, `PERL*`, `RUBY*`), or what token-goat's own hook does (every `TOKEN_GOAT_*` but `TOKEN_GOAT_BASH_COMPRESS`, which only switches output compression and is the one these commands are written with). A command setting one is not the command without it, so it is left as written. Matched in either case. */
export const CHANGES_WHAT_RUNS_NAMES = ['PATH', 'BASH_ENV', 'ENV', 'CDPATH', 'HOME', 'SHELL', 'IFS', 'PROMPT_COMMAND', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'PAGER'].map(caseless).join('|') + `|(?:${caseless('LD_')}|${caseless('DYLD_')}|${caseless('XDG_')}|${caseless('GIT_')}|${caseless('NPM_CONFIG_')}|${caseless('PIP_')}|${caseless('UV_')}|${caseless('PERL')}|${caseless('RUBY')})\\w*|${caseless('NODE_')}(?!${caseless('ENV')}\\b)\\w*|${caseless('PYTHON')}(?!${['IOENCODING', 'UTF8', 'UNBUFFERED', 'DONTWRITEBYTECODE'].map(caseless).join('|')}\\b)\\w*|${caseless('TOKEN_GOAT_')}(?!${caseless('BASH_COMPRESS')}\\b)\\w*`
export const CHANGES_WHAT_RUNS = new RegExp(`^(?:${CHANGES_WHAT_RUNS_NAMES})$`)

/** `cmd` past the environment assignments leading it, so an extractor anchored at `^cat` or `^python` reads `FOO=1 cat x` and `env -u X FOO=1 cat x` as the `cat x` they run. A slice of `cmd`, so the command keeps its own quoting byte for byte. `cmd` itself when nothing leads it, when nothing follows the assignments, or when the leading words fail the single-command test the compression gate applies (`FOO=1; cat x`, `FOO=1 && cat x`, `FOO=$(pwd) cat x`): what follows those is not the command the assignments belong to. Only for matching: anything run or suggested to run keeps the assignments. */
export function stripLeadingAssignments(cmd: string): string {
  const { words, starts } = splitCommandWordsAt(cmd)
  const { command, assignments, chdir } = walkCommandPrefix(words, ENV_PREFIX_WORDS)
  const at = starts[command]
  if (at === undefined || at === 0) return cmd
  // `env -C DIR cmd` runs `cmd` in DIR, which a caller resolving paths against its own directory would get wrong, so the command is left as written.
  if (chdir) return cmd
  if (assignments.some(({ name }) => CHANGES_WHAT_RUNS.test(name))) return cmd
  // Through the command's first character too, so an operator standing where the command should be (`FOO=1 && cat x`) fails the test like one inside the assignments does.
  return isCompressibleSingleCommand(cmd.slice(0, at + 1)) ? cmd.slice(at) : cmd
}

/** True when the command itself switches Bash compression off: `TOKEN_GOAT_BASH_COMPRESS=0` (or `false`/`no`/`off`) as a leading assignment of any simple command in it, including after `export`, `env` and its flags, `time`, `do`, or an opening `(`, or PowerShell's `$env:TOKEN_GOAT_BASH_COMPRESS = 0`. The hooks read their own environment, which an inline prefix never reaches, so this is the only place that prefix is seen at all. One segment is enough for the whole command: in the shell the assignment scopes the variable to one stage of a pipeline, but whoever wrote it asked for the output uncompressed, and the output the hook would compress is the whole pipeline's. */
function commandOptsOutOfCompression(cmd: string): boolean {
  if (!cmd.toUpperCase().includes(COMPRESS_OPT_OUT_VAR)) return false
  const optsOut = (value: string | undefined): boolean => value !== undefined && FALSY_ENV_VALUES.has(value.trim().toLowerCase())
  // A heredoc body is text being written or fed to a program, not commands: a README line reading `TOKEN_GOAT_BASH_COMPRESS=0 cmd` asks for nothing.
  const commands = cmd.includes('<<') ? stripHeredocBodies(cmd) : cmd
  for (const segment of splitShellSegments(commands)) {
    // An opening subshell `(` sits glued to the first word it opens.
    const words = splitCommandWords(segment).map((word) => word.replace(/^\(+/, ''))
    if (walkCommandPrefix(words, ASSIGNMENT_PREFIX_WORDS).assignments.some(({ name, value }) => name === COMPRESS_OPT_OUT_VAR && optsOut(value))) return true
  }
  return false
}

/** Whether compression is switched off for this command: `bash_compress.enabled` false in the config, the hook's own `TOKEN_GOAT_BASH_COMPRESS` set to any falsy spelling (both read the way `loadConfig` folds them), or the command's own `TOKEN_GOAT_BASH_COMPRESS=0` prefix. Takes the raw command: the one the extractors match has had its leading assignments stripped, that prefix among them. Switching compression off never switches off a refusal or secret masking, which no caller gates on this. */
export function compressionOptedOut(rawCmd: string): boolean {
  return !compressionEnabled() || commandOptsOutOfCompression(rawCmd)
}

/** The configured switch, which `loadConfig` already folds the environment variable into; a config that cannot load leaves the environment variable alone to decide. */
function compressionEnabled(): boolean {
  try {
    return loadConfig().bash_compress.enabled
  } catch {
    return !FALSY_ENV_VALUES.has((process.env['TOKEN_GOAT_BASH_COMPRESS'] ?? '').trim().toLowerCase())
  }
}

/** curl flags whose next word is a value rather than the request target. A URL sitting in one of these is not what curl fetches -- `-H 'Referer: https://cdn…'` and `-A 'Bot https://bot…'` both carry one -- so the target has to be picked by argument position, not by "first URL in the string". */
export const CURL_VALUE_FLAGS = new Set([
  '-H', '--header', '-A', '--user-agent', '-e', '--referer', '-b', '--cookie', '-c', '--cookie-jar',
  '-o', '--output', '--output-dir', '-u', '--user', '-U', '--proxy-user', '-x', '--proxy', '-X',
  '--request', '-d', '--data', '--data-raw', '--data-binary', '--data-urlencode', '-F', '--form',
  '-T', '--upload-file', '-K', '--config', '-w', '--write-out', '-m', '--max-time', '--connect-to',
  '--resolve', '--retry', '--cacert', '-E', '--cert', '--key', '--range', '-r', '--interface',
  // Options whose own value is a URL or a host. Leaving these out was the same defect as reading the first URL in the string: `curl --doh-url https://doh/ -o f https://target` answered with the DoH resolver rather than the file being fetched. `--url-query` belongs here too -- it appends query data to the request, it does not name the request target.
  '--url-query', '--doh-url', '--preproxy', '--proxy1.0', '--socks4', '--socks4a', '--socks5',
  '--socks5-hostname', '--proxy-header', '--noproxy', '--dns-servers', '--aws-sigv4', '--proxy-cacert',
  '--proxy-cert', '--proxy-key', '--oauth2-bearer', '--hsts', '--alt-svc', '--etag-save',
  '--etag-compare', '--trace', '--trace-ascii', '--dump-header', '-D',
])

/** The URL curl actually requests: the first bare (non-flag-value) `https?://` argument, or the value of an explicit `--url`. Returns null when none is present. Used to key the bash-output cache and the download-recall map on the URL rather than the full command string, so `curl -s <url> | jq …` and `curl -s <url> | python3 …` share one entry. Reading the first URL anywhere in the string instead made every command carrying a URL in a header collapse onto that header's URL: two genuinely different downloads shared one key, and the second was refused as "already downloaded" to the first one's file. */
export function extractCurlUrl(cmd: string): string | null {
  const words = splitCommandWords(cmd)
  let positional: string | null = null
  for (let i = 0; i < words.length; i++) {
    const w = words[i] as string
    if (w === '--url') {
      const next = words[i + 1]
      if (next !== undefined && /^https?:\/\//.test(next)) return next
      i++
      continue
    }
    const eq = w.indexOf('=')
    if (w.startsWith('--') && eq > 0) {
      // `--header=...` / `--url=...`: the value rides on the same word.
      if (w.slice(0, eq) === '--url' && /^https?:\/\//.test(w.slice(eq + 1))) return w.slice(eq + 1)
      continue
    }
    if (CURL_VALUE_FLAGS.has(w)) {
      i++
      continue
    }
    // A short flag written glued to its value (`-H'Referer: …'`, `-ohttps://x`) carries no positional argument of its own.
    if (w.startsWith('-') && w !== '-') continue
    if (/^https?:\/\//.test(w)) return w
    // The target written through a substitution or a variable (`"$(printf https://x)"`, `"${BASE}/a"`) is still a positional argument, so the URL inside it is the one being fetched. Only positionals are searched this way: a URL inside a header value was skipped above as a flag value and never reaches here. `)` and `}` end the enclosing substitution rather than belonging to the URL.
    positional ??= /https?:\/\/[^\s'")}`]+/.exec(w)?.[0] ?? null
  }
  if (positional !== null) return positional
  return null
}

/** The text before its first unquoted shell operator (; & | ) < >), honouring quotes and backslashes. */
function cutAtUnquotedOperator(text: string): string {
  let quote: string | null = null
  for (let i = 0; i < text.length; i++) {
    const ch = text[i] as string
    if (quote !== null) {
      if (ch === '\\' && quote === '"') i++
      else if (ch === quote) quote = null
      continue
    }
    if (ch === '\\') i++
    else if (ch === '"' || ch === "'") quote = ch
    else if (';&|)<>'.includes(ch)) return text.slice(0, i)
  }
  return text
}

/** Match a token-goat image inspection and resolve its file path against cwd. */
export function extractTgImageProbe(
  cmd: string,
  cwd: string | null,
): { kind: 'image-meta' | 'image-text'; filePath: string } | null {
  const match = /^(?:token-goat|tg)\s+(image-meta|image-text)(?=\s|$)/.exec(cmd)
  if (match === null) return null
  const words = splitCommandWords(cutAtUnquotedOperator(cmd.slice(match[0].length).trim()))
  let rawPath: string | undefined
  for (let i = 0; i < words.length; i++) {
    const word = words[i]!
    if (word === '--json' || word === '-j') continue
    if (word === '--lang') {
      i++
      continue
    }
    if (word.startsWith('-')) continue
    rawPath = word
    break
  }
  if (rawPath === undefined) return null
  return {
    kind: match[1] === 'image-meta' ? 'image-meta' : 'image-text',
    filePath: resolveIndexPath(rawPath, cwd ?? process.cwd()),
  }
}

/** The booking key of a surgical read: a signature-only run keeps its own key so it never stands for the plain run of the same spec. */
export function cliReadKey(sub: string, spec: string, cmd: string, filePath?: string | null, runDir?: string | null): string {
  // A command that names no file (`symbol NAME`) answers from the folder it runs in, so that folder is part of the key.
  const folder = filePath === null && runDir !== undefined && runDir !== null ? '::in=' + runDir : ''
  const sig = /\s--sig(?:nature)?\b/.test(cmd)
  // Any other cut, flag or pipe changes what was printed, so that run keeps a key of its own and never stands for the plain query.
  const rest = cmd.replace(/\s--sig(?:nature)?\b/g, '')
  const cut = NARROWING_FLAG.test(rest) || hasUnquotedOperator(rest.replace(STDERR_ONLY_TAIL, ''), ['|', '<', '>', ';', '&'])
  return sub + '::' + spec + (sig ? '::sig' : '') + (cut ? '::cut=' + rest.trim() : '') + folder
}

/** Match a `token-goat symbol|read|section|skill-body|skill-compact|map <spec>` invocation. `spec` mirrors read_commands.ts's `file::target` split for read/section; skill-body/skill-compact/map dedup on the raw remainder (map's remainder is just an optional `--compact` flag, or empty). `stats` is intentionally excluded -- its output changes as the session progresses, so deduping it would suppress a legitimately different result. `cwd` is the bash command's working directory (from the hook event), used to resolve a relative file path the same way the CLI itself would. */
export function extractTgSurgicalRead(
  cmd: string,
  cwd: string | null,
): { sub: string; spec: string; filePath: string | null; sectionReceiptNonce?: string; sectionReadSessionKey?: string; sectionReadShortReceipt?: string } | null {
  const m = /^(?:token-goat|tg)\s+(symbol|read|section|skill-body|skill-compact|map)(?=\s|$)/.exec(cmd)
  if (!m) return null
  const sub = m[1]!
  const rest = cmd.slice(m[0].length).trim()

  // map takes no file::symbol spec, only an optional --compact flag (or nothing) -- dedup on the raw remainder, same as skill-body/skill-compact without a --path.
  if (sub === 'map') {
    return { sub, spec: rest, filePath: null }
  }

  // skill-body/skill-compact take a name (or --path/--all flags), not a file::symbol spec.
  if (sub === 'skill-body' || sub === 'skill-compact') {
    // `--path <file>` takes an actual file path — resolve it the same way read/section do (against cwd, normalized) so relative/differently-cased/slash-direction variants of the same file collide under one dedup key, instead of the raw --path text differing byte-for-byte across equivalent invocations. A plain NAME arg (or --all) isn't a file path, so it still dedups on the raw remainder unchanged.
    const pathFlagMatch = /--path\s+(?:"([^"]+)"|'([^']+)'|(\S+))/.exec(rest)
    if (pathFlagMatch !== null) {
      const rawPathArg = pathFlagMatch[1] ?? pathFlagMatch[2] ?? pathFlagMatch[3] ?? ''
      const resolvedPath = resolveIndexPath(rawPathArg, cwd ?? process.cwd())
      const spec = rest.slice(0, pathFlagMatch.index) + '--path ' + resolvedPath + rest.slice(pathFlagMatch.index + pathFlagMatch[0].length)
      return { sub, spec, filePath: null }
    }
    return { sub, spec: rest, filePath: null }
  }

  let sectionReceiptNonce: string | undefined
  let sectionReadSessionKey: string | undefined
  let hasSectionReadSessionKey = false
  let sectionReadShortReceipt: string | undefined
  let rawSpec: string | null
  if (sub === 'section') {
    const positional: string[] = []
    const words = splitCommandWords(rest)
    for (let i = 0; i < words.length; i++) {
      const word = words[i]!
      if (word === '--_sr') {
        sectionReadShortReceipt = words[i + 1] ?? ''
        if (words[i + 1] !== undefined) i++
      } else if (word.startsWith('--_sr=')) {
        sectionReadShortReceipt = word.slice('--_sr='.length)
      } else if (word === '--_section-read-session-key') {
        hasSectionReadSessionKey = true
        sectionReadSessionKey = words[i + 1] ?? ''
        if (words[i + 1] !== undefined) i++
      } else if (word.startsWith('--_section-read-session-key=')) {
        hasSectionReadSessionKey = true
        sectionReadSessionKey = word.slice('--_section-read-session-key='.length)
      } else if (word === '--_section-read-receipt') {
        sectionReceiptNonce = words[i + 1]
        if (sectionReceiptNonce !== undefined) i++
      } else if (word.startsWith('--_section-read-receipt=')) {
        sectionReceiptNonce = word.slice('--_section-read-receipt='.length)
      } else if (word === '--grep' || word === '--max-lines' || word === '--head') {
        i++
      } else if (
        word === '-j' ||
        word === '--json' ||
        word === '--list' ||
        word.startsWith('--grep=') ||
        word.startsWith('--max-lines=') ||
        word.startsWith('--head=') ||
        word.startsWith('-')
      ) {
        continue
      } else {
        positional.push(word)
      }
    }

    rawSpec =
      positional.length === 2 && !positional[0]!.includes('::') && !positional[1]!.includes('::')
        ? `${positional[0]}::${positional[1]}`
        : positional[0] ?? null
  } else {
    const specMatch = /^(?:"([^"]+)"|'([^']+)'|(\S+))/.exec(rest)
    rawSpec = specMatch?.[1] ?? specMatch?.[2] ?? specMatch?.[3] ?? null
    // `read <file> <symbol-or-range>` is a different question from the file alone, so the second word joins the key; a flag is not part of it.
    if (sub === 'read' && rawSpec !== null) {
      // A glued stderr-only redirect (`2>&1`, `2>/dev/null`, `2>$null`) is no second operand: counting it keyed the read as a symbol named after the redirect.
      const positional = splitCommandWords(rest).filter((word) => !word.startsWith('-') && !/^2>(?:&1|\/dev\/null|\$null)$/.test(word))
      if (positional.length === 2 && !positional[0]!.includes('::') && !positional[1]!.includes('::')) rawSpec = `${positional[0]}::${positional[1]}`
    }
  }
  if (rawSpec === null) return null
  let filePath: string | null = null
  let spec = rawSpec
  if (sub === 'read' || sub === 'section') {
    // A `read` spec may carry a `@N-M`/`@N` line-range suffix (read_commands.ts's own parseLineRange, mirrored here so the split stays in sync) ahead of any `::symbol` split. Strip it before extracting the file path so the dedup/pending-hint key is the bare path a plain-path lookup expects — otherwise a range read's filePath still carries the @N-M suffix and never matches the file it actually reads.
    const rangeMatch = /^(.+)@(\d+)(?:-(\d+))?$/.exec(rawSpec)
    const rangeSuffix = rangeMatch !== null ? '@' + rangeMatch[2] + (rangeMatch[3] !== undefined ? '-' + rangeMatch[3] : '') : ''
    const specWithoutRange = rangeMatch !== null ? rangeMatch[1]! : rawSpec
    const colonIdx = specWithoutRange.indexOf('::')
    const rawFilePath = colonIdx === -1 ? specWithoutRange : specWithoutRange.slice(0, colonIdx)
    // Resolve against the command's cwd (falling back to this hook process's own cwd, which is wrong but the best available signal, when the event carries none) before normalizing: a relative spec run from two different directories must NOT collide under one dedup key, and a relative spec run twice from the SAME directory must — bare normalizePath does neither, since it only canonicalizes drive-letter case and slash direction, never resolves cwd.
    filePath = resolveIndexPath(rawFilePath, cwd ?? process.cwd())
    spec = (colonIdx === -1 ? filePath : filePath + specWithoutRange.slice(colonIdx)) + rangeSuffix
  }
  return {
    sub,
    spec,
    filePath,
    ...(sectionReceiptNonce !== undefined ? { sectionReceiptNonce } : {}),
    ...(hasSectionReadSessionKey ? { sectionReadSessionKey: sectionReadSessionKey ?? '' } : {}),
    ...(sectionReadShortReceipt !== undefined ? { sectionReadShortReceipt } : {}),
  }
}

/** True when curl fetches localhost, 127.x.x.x or [::1]; `localhost.example.com` is not loopback. */
const LOOPBACK_URL_RE = /^https?:\/\/(?:localhost|127(?:\.\d{1,3}){3}|\[::1\])(?::\d+)?(?:$|[?#/])/i
function curlTargetsLoopback(cmd: string): boolean {
  const url = extractCurlUrl(cmd)
  return url !== null && LOOPBACK_URL_RE.test(url)
}

// Short curl flags that take no value and leave a request a plain GET; upper and lower case differ (`-i` keeps the body, `-I` does not; `-R` is a timestamp switch, `-r` a range).
const CURL_PLAIN_SWITCHES = new Set('sSLfkvgGiNOJZR#0123456789')
// Short curl flags whose value (glued to the flag or the next word) changes neither the method nor the body.
const CURL_PLAIN_VALUE_FLAGS = new Set('AbcCDHemowxyYz')
// A word that ends one program of a command line; the word after it names the next program.
const COMMAND_SEPARATOR_RE = /^(?:\|\|?|\|&|&&?|;)$/

/** True when a bundled short flag (`-sX POST`, `-sSd '{}'`, `-su name:pw`, `-dfoo=bar`) sends a body, credentials or any method but GET, or when a short flag is not one known to leave a plain GET (the cheap direction). The flags of a program after a pipe or `;` are its own, so only curl's words are judged; each word is read one letter at a time, so the work is linear in the command. */
function curlShortFlagsUnsafe(cmd: string): boolean {
  const words = splitCommandWords(cmd)
  let ofCurl = true
  for (let i = 0; i < words.length; i++) {
    const word = words[i] ?? ''
    if (COMMAND_SEPARATOR_RE.test(word)) ofCurl = words[i + 1] === 'curl'
    if (!ofCurl || word.length < 2 || word[0] !== '-' || word[1] === '-') continue
    for (let j = 1; j < word.length; j++) {
      const letter = word.charAt(j)
      if (CURL_PLAIN_SWITCHES.has(letter)) continue
      const glued = word.slice(j + 1)
      if (letter === 'X' && (glued !== '' ? glued : (words[i + 1] ?? '')).toUpperCase() !== 'GET') return true
      if (letter !== 'X' && !CURL_PLAIN_VALUE_FLAGS.has(letter)) return true
      if (glued === '') i++
      break
    }
  }
  return false
}

/** Returns true when `cmd` carries an explicit non-GET method, a request-body or upload flag, auth credentials, or a loopback target -- the curl-unsafe-to-cache conditions shared by {@link isCurlGetCommand} and {@link extractCurlDownload}. Callers still check `^curl\b` themselves since only they know whether to return `false` or `null` on mismatch. */
export function curlHasUnsafeFlags(cmd: string): boolean {
  // Explicit non-GET method, attached (`-XPOST`) or spaced (`-X POST`)
  if (/-X\s*['"]?(?:POST|PUT|PATCH|DELETE|HEAD|OPTIONS)/i.test(cmd)) return true
  if (/--request(?:\s+|=)['"]?(?:POST|PUT|PATCH|DELETE|HEAD|OPTIONS)/i.test(cmd)) return true
  // Request body (implies non-GET); `--json` sends its value as a POST body, and `-T` / `--upload-file` send a file
  if (/(?:^|\s)(?:-d|--data(?:-raw|-binary|-urlencode)?|-F|--form|--json)\b/.test(cmd)) return true
  if (/(?:^|\s)(?:-T|--upload-file)/.test(cmd)) return true
  // A header-only reply (--head) or a byte range (--range) is not the body a plain fetch gets; curlShortFlagsUnsafe reads the short spellings.
  if (/(?:^|\s)--(?:head|range)(?:\s|=|$)/.test(cmd)) return true
  // A local server answers differently after each change to it, so its response is never recalled or downloaded again
  if (curlTargetsLoopback(cmd)) return true
  if (curlShortFlagsUnsafe(cmd)) return true
  // Auth credentials — skip caching to avoid leaking tokens into the output store. The header check covers both curl's short (-H) and long (--header) spellings — the long form was previously unmatched, so `curl --header 'Authorization: ...' <url>` slipped past this guard and got cached (and recall-hinted) with the credential embedded in the stored command string. It also allows `=` as well as whitespace between the long flag and its value, since curl accepts both `--header 'Authorization: ...'` and `--header='Authorization: ...'` (and same for --user) -- the space-only form previously let the `=` spelling slip past uncached.
  if (/(?:^|\s)(?:-u|--user)\b/.test(cmd)) return true
  if (/(?:-H|--header)(?:\s+|=)['"]?Authorization/i.test(cmd)) return true
  return false
}

/** True when curl fails on an HTTP error (`-f`, `--fail`, `--fail-with-body`, the short flag alone or in a bundle such as `-fsS`), so a run that exits 0 saved the body the server meant, not an error page. */
export function curlFailsOnHttpError(cmd: string): boolean {
  return /(?:^|\s)-[sSLkvgGiNOJZ#0-9]*f/.test(cmd) || /(?:^|\s)--fail(?:-with-body)?(?=\s|$)/.test(cmd)
}

/** Returns true when the command is a `curl` GET request whose response is safe to cache (no -X POST/PUT/PATCH/DELETE, no request body flags, no auth credentials). */
export function isCurlGetCommand(cmd: string): boolean {
  if (!/^curl\b/.test(cmd)) return false
  return !curlHasUnsafeFlags(cmd)
}

/** Returns true when the command is a read-only `gh api` GET whose response is safe to cache: not GraphQL (always a POST query), no mutating method, and no request-body/field flags (gh defaults to POST when -f/-F/--field/--raw-field/--input are present). An explicit `--method GET` / `-X GET` is honored even with other flags. An embedded Authorization header is skipped so a credential is never persisted into the cached command string. */
export function isReadOnlyGhApi(cmd: string): boolean {
  if (!/^gh\s+api\b/.test(cmd)) return false
  if (/\bgraphql\b/.test(cmd)) return false
  // gh (Go's pflag) accepts `=` as well as whitespace between a long OR short flag and its value (`-X=GET`, `--method=GET`, `-H=...`, `--header=...`), unlike curl's getopt-style short flags -- the space-only form previously let the `=` spelling slip past these guards uncached/miscategorized.
  if (/(?:-H|--header)(?:\s+|=)['"]?Authorization/i.test(cmd)) return false
  // The short flag may also carry its value glued on (`-XPOST`) and either flag may quote it (`-X 'POST'`, `--method="POST"`).
  if (/(?:-X\s*=?|--method(?:\s+|=))['"]?GET\b/i.test(cmd)) return true
  if (/(?:-X\s*=?|--method(?:\s+|=))['"]?(?:POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\b/i.test(cmd)) return false
  if (/\s(?:-f|-F|--field|--raw-field|--input)\b/.test(cmd)) return false
  return true
}

export const GH_VIEW_BATCH_HINT_KEY = 'gh-view-field-batch'

export const GH_VIEW_RE = /^gh\s+(pr|issue)\s+view\b(.*)$/i

/** Detects a read-only `gh pr view`/`gh issue view` that is NOT already batching fields, returning the subcommand and the positional ref (PR/issue number or branch, undefined for the current-branch form) so a concrete `--json a,b,c` example can be built. Returns null when the command already passes a multi-field `--json a,b` (the model is already batching, so no advisory) or is not a gh view. `gh pr view`/`gh issue view` have no mutating variant, so matching `view` is sufficient for the read-only guard. */
export function extractGhViewForBatchAdvisory(cmd: string): { sub: 'pr' | 'issue'; ref: string | undefined } | null {
  const m = GH_VIEW_RE.exec(cmd)
  if (!m) return null
  const sub = (m[1] ?? '').toLowerCase() === 'issue' ? 'issue' : 'pr'
  const rest = m[2] ?? ''
  // Already batching multiple --json fields (a comma-separated list) means the model is doing the right thing; do not advise.
  if (/--json\s+\S*,/.test(rest)) return null
  // First positional token that is not a flag is the PR/issue ref; its absence means the current-branch form.
  const refMatch = /^\s+(?!-)(\S+)/.exec(rest)
  const ref = refMatch?.[1]
  return { sub, ref }
}

/** Builds the one-time field-batching advisory for a `gh pr view`/`gh issue view`, naming a concrete batched `--json` example tailored to the subcommand and the viewed ref. */
export function buildGhViewBatchAdvisory(sub: 'pr' | 'issue', ref: string | undefined): string {
  const target = ref ? ref + ' ' : ''
  const fields = sub === 'pr' ? 'number,title,state,body,labels,reviews,files' : 'number,title,state,body,labels,comments'
  const example = 'gh ' + sub + ' view ' + target + '--json ' + fields
  return '`gh ' + sub + ' view` field queries can be batched: fetch every field you need in one round-trip with `' + example + '` (slice it with `--jq`) instead of querying field-by-field across multiple calls.'
}

/** Curl options that change what a server sends back: each is a request header or becomes one (`-A` sets User-Agent, `-e` Referer, `-b` Cookie). */
const CURL_HEADER_FLAGS = new Map<string, string>([
  ['-H', 'H'], ['--header', 'H'], ['-A', 'A'], ['--user-agent', 'A'], ['-e', 'e'], ['--referer', 'e'], ['-b', 'b'], ['--cookie', 'b'],
])

/** The request headers a curl line sets, one `flag:value` entry per use, in the order written (a different order counts as a different request). Stops at the first shell operator word, so a chained command's own options are not taken for curl's. */
function curlRequestHeaders(cmd: string): string[] {
  const out: string[] = []
  const words = splitCommandWords(cmd)
  for (let i = 0; i < words.length; i++) {
    const w = words[i] as string
    if (w === '&&' || w === '||' || w === ';' || w === '|') break
    const eq = w.indexOf('=')
    if (w.startsWith('--') && eq > 0) {
      const kind = CURL_HEADER_FLAGS.get(w.slice(0, eq))
      if (kind !== undefined) out.push(kind + ':' + w.slice(eq + 1))
      continue
    }
    const kind = CURL_HEADER_FLAGS.get(w)
    if (kind !== undefined) {
      out.push(kind + ':' + (words[i + 1] ?? ''))
      i++
      continue
    }
    // A short flag glued to its value: `-H'Accept: x'`.
    if (w.length > 2 && w.startsWith('-') && !w.startsWith('--') && 'HAeb'.includes(w[1] as string)) out.push((w[1] as string) + ':' + w.slice(2))
  }
  return out
}

/** Extracts {url, outputPath} from a `curl -o <file> <url>` download command. Returns null for non-curl commands, commands without `-o`/`--output`, or commands with auth/POST/body flags that should not be cached. */
export function extractCurlDownload(cmd: string): { url: string; outputPath: string; key?: string } | null {
  if (!/^curl\b/.test(cmd)) return null
  // Must have -o / --output flag
  const outputMatch = /(?:^|\s)(?:-o|--output)\s+(?:"([^"]+)"|'([^']+)'|(\S+))/.exec(cmd)
  if (!outputMatch) return null
  const outputPath = outputMatch[1] ?? outputMatch[2] ?? outputMatch[3]
  if (!outputPath) return null
  if (curlHasUnsafeFlags(cmd)) return null
  // The request target, picked by argument position -- a URL inside a header or user-agent value is not what is being downloaded, and keying on it made two different downloads collide.
  const url = extractCurlUrl(cmd)
  if (url === null) return null
  const headers = curlRequestHeaders(cmd)
  // `key` (set only when headers are present) carries a digest of the header text, never the text: a header can hold a credential, and the recall map built on it reaches the session file.
  return headers.length === 0 ? { url, outputPath } : { url, outputPath, key: url + '\n' + shortFingerprint(headers.join('\n')) }
}

/** True when the command is a TypeScript compiler invocation. */
export function isTscCommand(cmd: string): boolean {
  return /^\s*tsc(\s|$)/i.test(cmd)
}

/** True when the command is a JS/TS dev server (vite dev, next dev, nuxt dev). */
export function isDevServerCommand(cmd: string): boolean {
  return /^\s*(vite\s+dev|next\s+dev|nuxt\s+dev)\b/i.test(cmd)
}

/** Build the recall hint text for a cached build command output. Returns a hint tailored to the command type (tsc, dev server, or generic). */
export function buildRecallHint(cmd: string, outputId: string): string {
  const cmdPreview = cmd.length > 60 ? safeSlice(cmd, 57) + '...' : cmd
  if (isTscCommand(cmd)) {
    return (
      'Output from a prior `' + cmdPreview + '` run is cached. ' +
      'Use `token-goat bash-output ' + outputId + ' --grep "error TS"` to filter TypeScript errors, ' +
      'or `--grep "Cannot find"` for missing module errors.'
    )
  }
  if (isDevServerCommand(cmd)) {
    return (
      'Dev server output cached (`' + cmdPreview + '`). ' +
      'Use `token-goat bash-output ' + outputId + ' --tail 20` to see the latest output, ' +
      'or `--grep "error|warn"` to filter issues.'
    )
  }
  return (
    'Output from a prior `' + cmdPreview + '` run is cached. ' +
    'Use `token-goat bash-output ' + outputId + '` (or `--tail 50`, `--grep ERROR`) ' +
    'to re-inspect it without re-running.'
  )
}

/** Single-quote a string as one POSIX shell argument (escapes embedded quotes). */
export function shellQuoteSingle(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`
}

/** True when `cmd` is a single command with no shell control operators — the same shape {@link detectFromCommand} requires. Gates the generic-filter fallback so a pipeline / compound / command-substitution / redirect is never wrapped (its `&&`/`|`/`>` would confuse both the outer shell and the `compress -c` arg). */
export function isCompressibleSingleCommand(cmd: string): boolean {
  if (!cmd || cmd.length > 65536) return false
  if (['$(', '`'].some((op) => cmd.includes(op))) return false
  // Quote-aware, matching detectFromCommand's own gate: a `&&`/`||`/`|`/`;`/`<`/`>` inside a quoted argument (e.g. an environment value like `--environment PATTERN='foo|bar'`) is literal text, not a control operator, and must not disqualify an otherwise-single command from the generic compression fallback. `$(`/backtick stay an unmasked substring check: double quotes do not suppress command substitution, so masking double-quoted spans would wave through `echo "$(rm -rf /)"` (see hasUnquotedOperator's own doc comment).
  if (hasUnquotedOperator(cmd, ['&&', '||', '|', ';', '<', '>'])) return false
  if (hasBareBackgroundOrNewline(cmd)) return false
  return true
}

/** Result from terminal XML parsing command detection. */
export interface TerminalXmlParsingResult {
  filePath?: string | undefined
  toolOrScript: string
}

/** Detects terminal commands attempting to parse XML via PowerShell (Select-Xml, [xml]), Python (xml.etree, BeautifulSoup, minidom, lxml), scratch PowerShell inspect scripts (inspect_*.ps1), or shell XML tools (xmllint, xmlstarlet, xidel). */
export function extractTerminalXmlParsing(cmd: string): TerminalXmlParsingResult | null {
  const trimmed = cmd.trim()
  if (!trimmed) return null

  // 1. PowerShell Select-Xml: `Select-Xml ...`
  const selectXmlM = /\bSelect-Xml\b(?:\s+(?:-Path\s+)?["']?([^"'\s|;]+(?:\.xml|\.dtsx|\.ampkg|\.xaml))["']?)?/i.exec(trimmed)
  if (selectXmlM) {
    const rawPath = selectXmlM[1]
    const filePath = rawPath && !rawPath.startsWith('-') ? rawPath : undefined
    return { filePath, toolOrScript: 'Select-Xml' }
  }

  // 2. PowerShell [xml] cast or XmlDocument
  const psXmlCastM = /\[(?:xml|System\.Xml\.XmlDocument)\]/i.exec(trimmed)
  if (psXmlCastM) {
    const fileM = /["']([^"'\r\n]+\.(?:xml|dtsx|ampkg|xaml))["']/i.exec(trimmed) ||
                  /(?:Get-Content|gc|ReadAllText)\s+["']?([^"'\s|;)]+\.(?:xml|dtsx|ampkg|xaml))["']?/i.exec(trimmed)
    const filePath = fileM?.[1]
    return { filePath, toolOrScript: psXmlCastM[0] }
  }

  // 3. Scratch inspect scripts (e.g. inspect_exported*.ps1, inspect_*.ps1)
  const inspectScriptM = /(?:powershell|pwsh|&|\.)?\s*["']?(\.?[/\\]?inspect_[^"'\s|;]+\.ps1)["']/i.exec(trimmed) ||
                         /\b(inspect_[^"'\s|;]+\.ps1)\b/i.exec(trimmed)
  if (inspectScriptM) {
    const fileM = /["']([^"'\r\n]+\.(?:xml|dtsx|ampkg|xaml))["']/i.exec(trimmed)
    const filePath = fileM?.[1]
    return { filePath, toolOrScript: inspectScriptM[1] ?? 'inspect script' }
  }

  // 4. Python XML one-liners: `python ... -c ... (xml.etree|BeautifulSoup|minidom|lxml)`
  const pyXmlM = /\bpython(?:\d+(?:\.\d+)?)?(?:\.exe)?\b.*-c\s+["'].*?\b(xml\.etree|BeautifulSoup|minidom|lxml)\b/i.exec(trimmed)
  if (pyXmlM) {
    const fileM = /["']([^"'\r\n]+\.(?:xml|dtsx|ampkg|xaml))["']/i.exec(trimmed)
    const filePath = fileM?.[1]
    return { filePath, toolOrScript: `python ${pyXmlM[1]}` }
  }

  // 5. Shell XML CLI utilities: xmllint, xmlstarlet, xidel
  const cliXmlM = /\b(xmllint|xmlstarlet|xidel)\b/i.exec(trimmed)
  if (cliXmlM) {
    const fileM = /["']?([^"'\s|;]+\.(?:xml|dtsx|ampkg|xaml))["']?/i.exec(trimmed)
    const rawPath = fileM?.[1]
    const filePath = rawPath && !rawPath.startsWith('-') ? rawPath : undefined
    return { filePath, toolOrScript: cliXmlM[1]! }
  }

  return null
}

