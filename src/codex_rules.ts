/** Codex's half of rewrite_permission.ts: Codex matches its execpolicy rules (https://developers.openai.com/codex/rules) against a command's words, which `token-goat compress` moves behind the wrapper, so a Codex shell rewrite ships only when no rule could match the original. Loaded by rewrite_permission.ts's loadCodexRules only for a Codex Bash call, so this parser stays off every other hook's eager path. */

import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import type * as RewritePermission from './rewrite_permission.js'
import type { RewriteRequest, RewriteVerdict } from './rewrite_permission.js'

/** The rewrite_permission.ts helpers this check shares, which loadCodexRules passes in rather than this module importing them: a static import from this lazily loaded module would split rewrite_permission.ts out of the hook's eager chunk into chunks of its own. */
export type CodexRuleHelpers = Pick<typeof RewritePermission, 'containsPiece' | 'haystacks' | 'readIfExists' | 'selfAndAncestors' | 'sourceAllowed'>

// Shells Codex hands a script it cannot split to whole, as `[shell, "-lc", script]`, so a rule naming one can match a command that holds no such word (https://developers.openai.com/codex/rules, "When Codex does not split the script").
const CODEX_SHELL = /^(?:.*[/\\])?(?:bash|sh|zsh|dash|ksh|fish|pwsh|powershell|cmd)(?:\.exe)?$/i
const STARLARK_ESCAPES: Readonly<Record<string, string>> = { n: '\n', t: '\t', '\\': '\\', '"': '"', "'": "'" }
type StarlarkValue = string | null | StarlarkValue[]

/** The tokens of a Codex `.rules` file: a string as `"` and its value, a name or punctuation mark as itself. Throws on what this Starlark subset does not read (triple-quoted or prefixed strings, other escapes), so such a file fails closed. */
function starlarkTokens(text: string): string[] {
  const out: string[] = []
  const word = /[A-Za-z_]\w*|[()[\],=]/y
  for (let i = 0; i < text.length; ) {
    const ch = text[i] as string
    if (/\s/.test(ch)) i++
    else if (ch === '#') i = text.includes('\n', i) ? text.indexOf('\n', i) : text.length
    else if (ch === '"' || ch === "'") {
      let value = '"'
      for (i++; text[i] !== ch; i++) {
        const c = text[i]
        if (c === undefined || c === '\n') throw new Error('unterminated string')
        const escaped = c === '\\' ? STARLARK_ESCAPES[text[++i] ?? ''] : c
        if (escaped === undefined) throw new Error('unsupported escape')
        value += escaped
      }
      i++
      out.push(value)
    } else {
      word.lastIndex = i
      const m = word.exec(text)
      if (m === null) throw new Error(`unexpected ${ch}`)
      out.push(m[0])
      i = word.lastIndex
    }
  }
  return out
}

/** The prefix patterns of a Codex `.rules` file, each the alternatives at every position, from the builtins of https://github.com/openai/codex/blob/main/codex-rs/execpolicy/src/parser.rs: top-level `prefix_rule`, `network_rule` and `host_executable` calls with string, list and True/False/None arguments. Throws on anything else. */
function codexPrefixPatterns(text: string): string[][][] {
  const toks = starlarkTokens(text)
  let at = 0
  const take = (want?: string): string => {
    const t = toks[at++]
    if (t === undefined || (want !== undefined && t !== want)) throw new Error(`expected ${want ?? 'more'}`)
    return t
  }
  const value = (): StarlarkValue => {
    const t = take()
    if (t.startsWith('"')) return t.slice(1)
    if (t === 'True' || t === 'False' || t === 'None') return null
    if (t !== '[') throw new Error(`unexpected ${t}`)
    const items: StarlarkValue[] = []
    while (toks[at] !== ']') {
      items.push(value())
      if (toks[at] !== ']') take(',')
    }
    at++
    return items
  }
  const patterns: string[][][] = []
  while (at < toks.length) {
    const fn = take()
    if (fn !== 'prefix_rule' && fn !== 'network_rule' && fn !== 'host_executable') throw new Error(`unsupported statement ${fn}`)
    take('(')
    const args = new Map<string, StarlarkValue>()
    while (toks[at] !== ')') {
      const named = toks[at + 1] === '=' && /^[A-Za-z_]/.test(toks[at] ?? '')
      const key = named ? take() : `#${String(args.size)}`
      if (named) take('=')
      args.set(key, value())
      if (toks[at] !== ')') take(',')
    }
    at++
    if (fn !== 'prefix_rule') continue
    const pattern = args.get('pattern') ?? args.get('#0')
    // An empty pattern, which Codex refuses to load, matches every command in decideCodex, so it fails closed like any other unreadable rule.
    if (!Array.isArray(pattern)) throw new Error('prefix_rule without a pattern')
    patterns.push(pattern.map((el) => {
      const alts = typeof el === 'string' ? [el] : el
      if (!Array.isArray(alts) || alts.length === 0 || !alts.every((a) => typeof a === 'string')) throw new Error('unreadable pattern element')
      return alts as string[]
    }))
  }
  return patterns
}

// The most a cloud-delivered admin file may hold and still be read: past it the file counts as unreadable.
const CLOUD_FILE_MAX_BYTES = 1024 * 1024
const CLOUD_FILE_NAME = /^(?:cloud-config-bundle-cache|managed-config-.+)\.json$/

/** Whether command rules an administrator delivers from the cloud may apply: a `cloud-config-bundle-cache.json` or `managed-config-*.json` in the Codex home that names `prefix_rules`, or that is too large, unreadable or not JSON (so it may hold rules this check cannot see). One folder listing when none is there. Throws when the folder cannot be listed, which the caller reads as unreadable too. */
function cloudRulesMayApply(codexHome: string, readIfExists: CodexRuleHelpers['readIfExists']): boolean {
  return (readIfExists(codexHome, true) ?? []).filter((name) => CLOUD_FILE_NAME.test(name)).some((name) => {
    const file = path.join(codexHome, name)
    const info = fs.statSync(file)
    if (!info.isFile() || info.size > CLOUD_FILE_MAX_BYTES) return true
    const text = readIfExists(file) ?? ''
    JSON.parse(text)
    return text.includes('prefix_rules')
  })
}

/** The prefix patterns of every Codex rules file that could apply to a command run in `cwd` (https://developers.openai.com/codex/rules: `rules/*.rules` beside each config layer, the system's, the user's and a trusted project's `.codex`), read whether or not Codex trusts the project. Null when one cannot be read or parsed, or an admin requirements source could add rules: a requirements.toml naming `prefix_rules`, or a macOS managed preference (https://developers.openai.com/codex/enterprise/managed-configuration). */
function loadCodexRulePatterns(cwd: string, { readIfExists, selfAndAncestors, sourceAllowed }: CodexRuleHelpers): string[][][] | null {
  try {
    const system = process.platform === 'win32' ? path.join(process.env['ProgramData'] ?? 'C:\\ProgramData', 'OpenAI', 'Codex') : '/etc/codex'
    if (/prefix_rules/.test(readIfExists(path.join(system, 'requirements.toml')) ?? '')) return null
    if (process.platform === 'darwin' && ['/Library/Managed Preferences/com.openai.codex.plist', path.join('/Library/Managed Preferences', os.userInfo().username, 'com.openai.codex.plist')].some((p) => sourceAllowed(p) && fs.existsSync(p))) return null
    const codexHome = process.env['CODEX_HOME']
    const userCodex = path.join(os.homedir(), '.codex')
    if (cloudRulesMayApply(codexHome !== undefined && codexHome !== '' ? path.resolve(codexHome) : userCodex, readIfExists)) return null
    const layers = [system, userCodex, ...(codexHome !== undefined && codexHome !== '' ? [path.resolve(codexHome)] : []), ...selfAndAncestors(path.resolve(cwd)).map((d) => path.join(d, '.codex'))]
    const seen = new Set<string>()
    const patterns: string[][][] = []
    for (const layer of layers) {
      const dir = path.join(layer, 'rules')
      const key = process.platform === 'win32' ? dir.toLowerCase() : dir
      if (seen.has(key)) continue
      seen.add(key)
      for (const name of readIfExists(dir, true) ?? []) {
        if (name.endsWith('.rules')) patterns.push(...codexPrefixPatterns(fs.readFileSync(path.join(dir, name), 'utf8')))
      }
    }
    return patterns
  } catch {
    return null
  }
}

// Heads that run text they are given as a command, so a deletion named anywhere in their words may run.
const RUNS_ITS_ARGUMENT = /^(?:bash|sh|zsh|dash|ksh|fish|pwsh|powershell|cmd|eval|xargs|env|exec|nohup|time|nice|command|builtin|start-process|invoke-expression|iex|invoke-command|icm|wsl|ssh|then|do|else|elif|if|while|until|!)$/
// Global git options that take the next word as their value, so that word is not the subcommand.
const GIT_VALUE_OPTION = /^(?:-C|-c|--git-dir|--work-tree|--namespace|--exec-path|--config-env|--super-prefix)$/
// A deletion word anywhere in the text a command runner is handed.
const DELETION_WORD = /(?:^|[\s;&|(`'"])(?:rm|rmdir|sudo|doas|unlink|shred|del|erase|rd|ri|remove-item|git\s+(?:reset|rm|clean))(?![\w-])/i
// A PowerShell switch that is a prefix of -Force or -Recurse, with or without `:value`.
const PWSH_FORCE_OR_RECURSE = /^-(?:f(?:o(?:r(?:c(?:e)?)?)?)?|r(?:e(?:c(?:u(?:r(?:s(?:e)?)?)?)?)?)?)(?::.*)?$/i

/** Whether a word is a short-option bundle (`-rf`, `-Recurse`) holding an `f` or an `r`. */
function forceOrRecurseLetters(word: string): boolean {
  return /^-[a-z]+$/i.test(word) && /[fr]/i.test(word)
}

/** The segments of a shell line as word lists, split on `;`, `&`, `|`, newlines, parentheses, braces, backticks and `$(`, quotes removed; null when a quote is left open, so the line cannot be told apart from what it hides. */
function shellSegments(line: string): string[][] | null {
  const segments: string[][] = []
  let words: string[] = []
  let word = ''
  let inWord = false
  let quote = ''
  const endWord = (): void => {
    if (inWord || word !== '') words.push(word)
    word = ''
    inWord = false
  }
  const endSegment = (): void => {
    endWord()
    if (words.length > 0) segments.push(words)
    words = []
  }
  for (let i = 0; i < line.length; i++) {
    const c = line[i] as string
    if (quote === "'") {
      if (c === "'") quote = ''
      else word += c
      continue
    }
    if (quote === '"') {
      if (c === '"') quote = ''
      else if (c === '\\' && (line[i + 1] === '"' || line[i + 1] === '\\')) word += line[++i]
      else if (c === '`' || (c === '$' && line[i + 1] === '(')) {
        // A substitution runs its text as a command: read it unquoted, so the closing quote left over opens one that never ends and the line counts as unsplittable.
        quote = ''
        if (c === '$') i++
        endSegment()
      } else word += c
      continue
    }
    if (c === "'" || c === '"') {
      quote = c
      inWord = true
    } else if (/\s/.test(c) && c !== '\n' && c !== '\r') endWord()
    else if (';&|(){}`\n\r'.includes(c)) endSegment()
    else {
      word += c
      inWord = true
    }
  }
  if (quote !== '') return null
  endSegment()
  return segments
}

/** Whether a line holds, in any segment of its chain, a command Codex asks about before it runs: a forced or recursive delete (`rm -rf`, `Remove-Item -Recurse -Force`, `del /f`, `rd /s`), `sudo`, `git reset`, `git rm`, `git clean`, `find -delete` and `-exec`, or a shell or runner handed text that names one. A rewrite moves the line into an argument of `token-goat compress`, where Codex's own check would no longer see the delete. The list was written without Codex's own source at hand, so it errs toward true: a rewrite skipped costs tokens, a delete hidden from the prompt costs files. True too when the line cannot be split. */
export function codexMayAskAboutLine(line: string): boolean {
  const segments = shellSegments(line)
  if (segments === null) return true
  return segments.some((words) => {
    let at = 0
    while (at < words.length && /^[A-Za-z_]\w*=/.test(words[at] as string)) at++
    const head = ((words[at] ?? '').split(/[/\\]/).pop() ?? '').replace(/\.exe$/i, '').toLowerCase()
    const rest = words.slice(at + 1)
    if (head === 'sudo' || head === 'doas') return true
    if (RUNS_ITS_ARGUMENT.test(head)) return DELETION_WORD.test(rest.join(' '))
    if (head === 'rm') return rest.some((w) => forceOrRecurseLetters(w) || w === '--force' || w === '--recursive' || w === '--no-preserve-root')
    if (head === 'git') return /^(?:reset|rm|clean)$/.test(rest.find((w, i) => !w.startsWith('-') && !GIT_VALUE_OPTION.test(rest[i - 1] ?? '')) ?? '')
    if (head === 'find') return rest.some((w) => w === '-delete' || w === '-exec' || w === '-execdir' || w === '-ok')
    if (['remove-item', 'ri', 'del', 'erase', 'rd', 'rmdir'].includes(head)) return rest.some((w) => PWSH_FORCE_OR_RECURSE.test(w) || /^\/[fsq]$/i.test(w) || (head !== 'rmdir' && forceOrRecurseLetters(w)))
    return false
  })
}

/** The verdict for a Codex shell rewrite: it ships only when no rule of any decision could match the original, since a forbidden or prompt rule would stop applying to it, and an allow rule, which runs the command outside the sandbox, would stop doing so. */
export function decideCodex(req: RewriteRequest, helpers: CodexRuleHelpers): RewriteVerdict {
  const { containsPiece, haystacks } = helpers
  if (codexMayAskAboutLine(req.original)) return 'skip'
  const patterns = loadCodexRulePatterns(req.cwd, helpers)
  if (patterns === null) return 'skip'
  const hays = haystacks([req.original])
  // Each token is folded the way its haystack was, and an empty one matches anything (containsPiece would never return on it).
  const has = (h: string, i: number, t: string): boolean => {
    const text = haystacks([t])[i] as string
    return text === '' || containsPiece(h, { text, openLeft: false, openRight: false })
  }
  // A rule naming a shell can match the call Codex makes for a script it cannot split, `[shell, flag, script]`, whose shell and flags the hook never sees, so only its other tokens (the script, as a saved approval spells it) must appear.
  const mayMatch = (pattern: string[][]): boolean => {
    const rest = pattern[0]?.some((t) => CODEX_SHELL.test(t)) === true ? pattern.slice(1).filter((alts) => !alts.every((t) => t.startsWith('-'))) : pattern
    return hays.some((h, i) => rest.every((alts) => alts.some((t) => has(h, i, t))))
  }
  return patterns.some(mayMatch) ? 'skip' : 'rewrite'
}
