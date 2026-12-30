import * as fs from 'node:fs'

import { querySymbols } from './index_reader.js'
import { displaySafeText, toDisplayPath } from './paths.js'
import { redactReadText } from './fence_cap.js'
import { foreignProjectRoot } from './path_suggest.js'
import { resolveSpecPath } from './spec_path.js'
import { resolveProjectRoot } from './project.js'
import { fileIsGone, healStaleResultFiles, readFileText } from './read_commands.js'
import { parseYamlDocument } from './read_structured_data.js'
import { SUGGEST_NAME_BUDGET, projectSymbolNames, symbolNameFiles } from './symbol_scan.js'
import { foldPath } from './util.js'
import { echoedValue, quotedArg } from './hint_suggestion_guard.js'

export const DIDYOUMEAN_LIMIT = 5
export const TYPO_TWO_EDIT_MIN_LEN = 8
export const TYPO_MAX_QUERY_LEN = 64
export const MIN_REVERSE_MATCH_LEN = 3
export const MIN_WORD_SIMILARITY_LEN = 3

export const STRUCTURED_MISS_MAX_BYTES = 128 * 1024
export const STRUCTURED_MISS_MAX_FILES = 12
export const STRUCTURED_MISS_MAX_NODES = 20_000

export function endsWithPathBoundary(full: string, suffix: string): boolean {
  if (!full.endsWith(suffix)) return false
  if (full.length === suffix.length) return true
  const boundaryChar = full[full.length - suffix.length - 1]
  return boundaryChar === '/' || boundaryChar === '\\'
}

export function sortByLengthCloseness(items: string[], query: string): string[] {
  return [...items].sort((a, b) => {
    const diff = Math.abs(a.length - query.length) - Math.abs(b.length - query.length)
    if (diff !== 0) return diff
    return a < b ? -1 : a > b ? 1 : 0
  })
}

export function withinEditDistance(a: string, b: string, max: number): boolean {
  if (Math.abs(a.length - b.length) > max) return false
  if (a === b) return true
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i)
  for (let i = 1; i <= a.length; i++) {
    const cur = [i]
    let rowMin = i
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1
      const v = Math.min((cur[j - 1] ?? 0) + 1, (prev[j] ?? 0) + 1, (prev[j - 1] ?? 0) + cost)
      cur.push(v)
      if (v < rowMin) rowMin = v
    }
    if (rowMin > max) return false
    prev = cur
  }
  return (prev[b.length] ?? Number.MAX_SAFE_INTEGER) <= max
}

export function typoBudget(queryLen: number): number {
  return queryLen >= TYPO_TWO_EDIT_MIN_LEN ? 2 : 1
}

/** Lower is a closer match: the query itself ignoring case, then a name that begins with the query (or that the query begins with), then any other name sharing the query's first character, then the rest. Length closeness only breaks ties inside a tier, so `renderAll` outranks `prerender` for `render` instead of losing an alphabetical tie to it. */
function similarityTier(candidate: string, queryLower: string): number {
  const c = candidate.toLowerCase()
  if (c === queryLower) return 0
  if (c.startsWith(queryLower) || queryLower.startsWith(c)) return 1
  if (c[0] === queryLower[0]) return 2
  return 3
}

function sortByTierThenLength(items: string[], query: string): string[] {
  const queryLower = query.toLowerCase()
  const tiers = new Map(items.map((c) => [c, similarityTier(c, queryLower)]))
  return sortByLengthCloseness(items, query).sort((a, b) => (tiers.get(a) ?? 3) - (tiers.get(b) ?? 3))
}

export function rankSimilarNames(candidates: string[], query: string): string[] {
  const queryLower = query.toLowerCase()
  const filtered = candidates.filter((c) => {
    const cLower = c.toLowerCase()
    return cLower.includes(queryLower) || (cLower.length >= MIN_REVERSE_MATCH_LEN && queryLower.includes(cLower))
  })
  if (filtered.length === 0 && queryLower.length <= TYPO_MAX_QUERY_LEN) {
    const budget = typoBudget(queryLower.length)
    const near = candidates.filter((c) => withinEditDistance(c.toLowerCase(), queryLower, budget))
    return sortByTierThenLength([...new Set(near)], query)
  }
  const ranked = sortByTierThenLength([...new Set(filtered)], query)
  if (queryLower.length < TYPO_TWO_EDIT_MIN_LEN || queryLower.length > TYPO_MAX_QUERY_LEN) return ranked
  const budget = typoBudget(queryLower.length)
  const near = candidates.filter((c) => withinEditDistance(c.toLowerCase(), queryLower, budget))
  return [...new Set([...sortByTierThenLength([...new Set(near)], query), ...ranked])]
}

export function filterSimilarHeadings(available: string[], query: string): string[] {
  const queryLower = query.toLowerCase()
  const queryWords = queryLower.split(/[^a-z0-9]+/).filter((w) => w.length >= MIN_WORD_SIMILARITY_LEN)
  const matched = available.filter((heading) => {
    const headingLower = heading.toLowerCase()
    if (headingLower.includes(queryLower)) return true
    if (queryLower.length >= MIN_WORD_SIMILARITY_LEN && queryLower.includes(headingLower)) return true
    if (queryWords.length === 0) return false
    const headingWords = headingLower.split(/[^a-z0-9]+/).filter((w) => w.length > 0)
    return queryWords.every((qw) => headingWords.some((hw) => hw.includes(qw)))
  })
  if (matched.length === 0 && queryWords.length > 0) {
    const near = available.filter((heading) => {
      const headingWords = heading.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 0)
      return queryWords.some((qw) => qw.length <= TYPO_MAX_QUERY_LEN && headingWords.some((hw) => withinEditDistance(hw, qw, typoBudget(qw.length))))
    })
    return sortByLengthCloseness(near, query)
  }
  return sortByLengthCloseness(matched, query)
}

export function didYouMean(candidates: string[]): string {
  return didYouMeanLines(candidates).join('\n')
}

/** {@link didYouMean} as separate lines, for a CliError built from lines: its printer escapes a newline inside a line, so a suggestion passed as one joined string reaches stderr with a literal backslash-n before every candidate. */
export function didYouMeanLines(candidates: string[]): string[] {
  const unique = [...new Set(candidates)]
  if (unique.length === 0) return []
  const lines = ['Did you mean:']
  for (const c of unique.slice(0, DIDYOUMEAN_LIMIT)) {
    // A candidate is a stored symbol name or a heading, which is file text: a TOML table or a JSON key can be a credential.
    lines.push(`  - ${redactReadText(c)}`)
  }
  if (unique.length > DIDYOUMEAN_LIMIT) {
    lines.push(`  (${unique.length - DIDYOUMEAN_LIMIT} more not shown)`)
  }
  return lines
}

/** How many of a miss's top-ranked near names are checked against disk in one window: the first screen of suggestions and well past it, without turning one miss into a check of every file a broad ranking touches. */
export const NEAR_NAME_LIVE_CHECK = 50

/** The most names a miss checks against disk in all, window after window. A window whose names were all renamed or deleted since the last index does not decide what is offered: the next one is checked, up to this cap, and a name past the cap is dropped rather than offered unchecked. */
export const NEAR_NAME_LIVE_CHECK_MAX = 250

/** The rows `query` returns once the files behind them are healed, without the rows whose file is gone from disk. A suggestion is a command the reader is invited to run, so one drawn from an outdated row leads to a second miss: a name since renamed in a file that was edited outside the index, or a file since deleted. A heal that reindexed anything means the first answer was read from old rows, so the query runs once more. */
function liveRows<T extends { filePath: string }>(query: () => T[]): T[] {
  let rows = query()
  if (healStaleResultFiles(rows.map((r) => r.filePath)).healed) rows = query()
  return rows.filter((r) => !fileIsGone(r.filePath))
}

/** The near names a miss on `name` should offer from `rootDir`, or `skipped` when the project has more distinct names than {@link SUGGEST_NAME_BUDGET}. Ranked over every name in the project rather than a capped page of rows: a near-name suggestion drawn from the alphabetically first slice of a large project proposes whatever happens to sort early, which reads as the closest match and points away from the real one. For the same reason a project past the budget gets no ranking at all rather than a ranking of the names read so far. The top {@link NEAR_NAME_LIVE_CHECK} names are checked the way {@link liveRows} checks rows: their files are healed first, the ranking is redone once if that reindexed anything, and a name offered only by files gone from disk is dropped. */
export function nearSymbolNames(name: string, rootDir: string): { skipped: false; candidates: string[] } | { skipped: true } {
  const rank = (): string[] | null => {
    const names = projectSymbolNames(rootDir, SUGGEST_NAME_BUDGET)
    return names === null ? null : rankSimilarNames(names, name)
  }
  let ranked = rank()
  if (ranked === null) return { skipped: true }
  // Files whose rows are known to match disk (fresh, or reindexed by the heal), and files the heal tried and could not refresh. A row from a file in neither set is unchecked, and an unchecked row is not evidence that its name exists.
  const verified = new Set<string>()
  const unrefreshable = new Set<string>()
  let examined = Math.min(NEAR_NAME_LIVE_CHECK, ranked.length)
  for (;;) {
    let sites: Array<{ name: string; filePath: string }>
    // A round heals at most one window of files, so a window of renamed names can need several rounds before every name in it is judged against current rows.
    for (;;) {
      const order = new Map(ranked.slice(0, examined).map((n, i) => [n, i]))
      // In rank order, so the heal's file cap is spent on the names a reader sees first.
      sites = symbolNameFiles(rootDir, [...order.keys()]).sort((x, y) => (order.get(x.name) ?? 0) - (order.get(y.name) ?? 0))
      const unchecked = [...new Set(sites.map((x) => x.filePath))].filter((f) => !fileIsGone(f) && !verified.has(f) && !unrefreshable.has(f))
      if (unchecked.length === 0) break
      let healed = false
      for (const f of unchecked.slice(0, NEAR_NAME_LIVE_CHECK)) {
        const result = healStaleResultFiles([f])
        healed ||= result.healed
        ;(result.stillStale.has(f) ? unrefreshable : verified).add(f)
      }
      if (!healed) break
      ranked = rank()
      if (ranked === null) return { skipped: true }
      examined = Math.min(examined, ranked.length)
    }
    // Rows are unchanged since the last fetch unless a heal re-ranked, and a heal loops back to fetch again, so the window's rows are already in hand.
    const live = new Set(sites.filter((x) => verified.has(x.filePath)).map((x) => x.name))
    const enough = live.size >= DIDYOUMEAN_LIMIT
    if (enough || examined >= ranked.length || examined >= NEAR_NAME_LIVE_CHECK_MAX) {
      // Past the cap with too few live names, the unchecked tail is left out; with enough live names it only feeds the "N more not shown" count.
      return { skipped: false, candidates: ranked.filter((n, i) => (i < examined ? live.has(n) : enough)) }
    }
    examined = Math.min(examined + NEAR_NAME_LIVE_CHECK, ranked.length, NEAR_NAME_LIVE_CHECK_MAX)
  }
}

/** What a miss prints in place of "Did you mean" when {@link nearSymbolNames} skipped the ranking, so the absence of a suggestion is not read as "nothing is close". */
export function nearNamesSkippedNote(): string {
  return `Near-name suggestions skipped: this project indexes more than ${SUGGEST_NAME_BUDGET.toLocaleString('en-US')} distinct symbol names, too many to rank on a miss.`
}

/** The lines a miss on a symbol name adds after `Symbol not found`: the near names, the note that ranking was skipped, or none. Separate lines, for a CliError built from lines: its printer escapes a newline inside a line, so a joined string would print a literal backslash-n. */
export function unknownSymbolSuggestion(name: string, rootDir: string): string[] {
  const near = nearSymbolNames(name, rootDir)
  if (near.skipped) return [nearNamesSkippedNote()]
  return didYouMeanLines(near.candidates)
}

export function formatBareNameSpecError(command: string, name: string, projectRoot?: string): string {
  const rootDir = projectRoot ?? resolveProjectRoot({ project: process.cwd() })
  const matches = liveRows(() => querySymbols({ name, limit: 50, rootDir }))
  const seen = new Set<string>()
  const specs: string[] = []
  for (const m of matches) {
    const spec = `${toDisplayPath(rootDir, m.filePath)}::${m.name}`
    if (seen.has(spec)) continue
    seen.add(spec)
    specs.push(spec)
  }
  if (specs.length === 0) {
    return `Invalid spec - expected "file::symbol", got: ${name}`
  }
  const lines = [`Not a file: ${echoedValue(name)}. Did you mean:`]
  for (const spec of specs.slice(0, DIDYOUMEAN_LIMIT)) {
    lines.push(`  - token-goat ${command} ${quotedArg(spec)}`)
  }
  if (specs.length > DIDYOUMEAN_LIMIT) {
    lines.push(`  (${specs.length - DIDYOUMEAN_LIMIT} more not shown)`)
  }
  return lines.join('\n')
}

/** `isAllowed` leaves a denied file out of the lead, which then names the allowed candidates and is empty only when none is left. `exactOnly` keeps just the files that define `name` exactly and leaves out the near-name suggestions. Returned as lines, like {@link didYouMeanLines}: a message that joins them into one string prints a literal backslash-n before each line. */
export function formatCrossFileLead(
  command: string,
  name: string,
  excludeFilePath: string,
  projectRoot?: string,
  isAllowed: (filePath: string) => boolean = () => true,
  exactOnly = false,
): string[] {
  const homeRoot = projectRoot ?? process.cwd()
  const excludeResolved = resolveSpecPath(excludeFilePath, homeRoot)
  // A file of another project is looked up in that project and named by full path: a relative path would be read against the current one, and name a different file.
  const foreignRoot = foreignProjectRoot(excludeResolved, homeRoot)
  const rootDir = foreignRoot ?? homeRoot
  const shownPath = (filePath: string): string => (foreignRoot === null ? toDisplayPath(rootDir, filePath) : filePath.replace(/\\/g, '/'))
  const allMatches = liveRows(() => querySymbols({ name, limit: 50, rootDir }))
  const matches = allMatches.filter((m) => isAllowed(m.filePath))
  const seen = new Set<string>()
  const specs: string[] = []
  for (const m of matches) {
    if (foldPath(m.filePath) === foldPath(excludeResolved)) continue
    const spec = `${shownPath(m.filePath)}::${redactReadText(m.name)}`
    if (seen.has(spec)) continue
    seen.add(spec)
    specs.push(spec)
  }
  if (specs.length > 0) {
    const firstSpec = specs[0]
    const lines = [`${echoedValue(redactReadText(name))} is defined in ${firstSpec !== undefined ? displaySafeText(firstSpec.split('::')[0] ?? '') : ''}`]
    for (const spec of specs.slice(0, DIDYOUMEAN_LIMIT)) {
      lines.push(`  - token-goat ${command} ${quotedArg(spec)}`)
    }
    if (specs.length > DIDYOUMEAN_LIMIT) {
      lines.push(`  (${specs.length - DIDYOUMEAN_LIMIT} more not shown)`)
    }
    return lines
  }

  // `exactOnly` is for a caller whose file does not exist: the names that merely resemble the query are not what it asked about.
  if (exactOnly) return []
  // Exact match failed across files: search project-wide near symbols (fuzzy/casing/typo)
  const near = nearSymbolNames(name, rootDir)
  if (!near.skipped && near.candidates.length > 0) {
    const cappedCandidates = near.candidates.slice(0, 50)
    const rankOf = new Map(cappedCandidates.map((candidate, i) => [candidate, i]))
    // The rows come back in database order; the closest name leads, as it does in nearSymbolNames.
    const nearSites = liveRows(() => symbolNameFiles(rootDir, cappedCandidates))
      .filter((s) => isAllowed(s.filePath))
      .sort((x, y) => (rankOf.get(x.name) ?? 0) - (rankOf.get(y.name) ?? 0))
    const fuzzySpecs: string[] = []
    const fuzzySeen = new Set<string>()
    for (const s of nearSites) {
      if (foldPath(s.filePath) === foldPath(excludeResolved)) continue
      const spec = `${shownPath(s.filePath)}::${redactReadText(s.name)}`
      if (fuzzySeen.has(spec)) continue
      fuzzySeen.add(spec)
      fuzzySpecs.push(spec)
    }
    if (fuzzySpecs.length > 0) {
      const lines = [`Did you mean:`]
      for (const spec of fuzzySpecs.slice(0, DIDYOUMEAN_LIMIT)) {
        lines.push(`  - token-goat ${command} ${quotedArg(spec)}`)
      }
      if (fuzzySpecs.length > DIDYOUMEAN_LIMIT) {
        lines.push(`  (${fuzzySpecs.length - DIDYOUMEAN_LIMIT} more not shown)`)
      }
      return lines
    }
  }

  return []
}

export function formatNoMatchesHelp(options: {
  kind: 'grep' | 'symbol'
  pattern?: string | undefined
  targetPath?: string | undefined
  hasUpper?: boolean | undefined
  isCaseSensitive?: boolean | undefined
}): string[] {
  const suggestions: string[] = []
  if (options.kind === 'grep') {
    if (options.isCaseSensitive && options.hasUpper) {
      suggestions.push('Try case-insensitive search: re-run with inline flag `(?i)` or case-insensitive matching')
    }
    if (options.targetPath !== undefined && options.targetPath.length > 0) {
      suggestions.push(`Try inspecting file outline: token-goat outline ${quotedArg(options.targetPath)}`)
    }
  } else if (options.kind === 'symbol') {
    if (options.targetPath !== undefined && options.targetPath.length > 0) {
      suggestions.push(`Try: token-goat outline ${quotedArg(options.targetPath)}`)
    }
  }
  return suggestions
}

export function trimBlankLines(lines: string[]): string[] {
  let start = 0
  let end = lines.length
  while (start < end && lines[start]?.trim() === '') start++
  while (end > start && lines[end - 1]?.trim() === '') end--
  return lines.slice(start, end)
}

// End index just past one `@name` / `@a.b(args)` decorator or annotation at `from`, or -1 when none starts there (`@interface` declares, so it is not one)
function decoratorEnd(text: string, from: number): number {
  if (text[from] !== '@') return -1
  let i = from + 1
  const nameStart = i
  while (i < text.length && /[\w.$]/.test(text[i] as string)) i++
  const name = text.slice(nameStart, i)
  if (name === '' || name === 'interface') return -1
  if (text[i] !== '(') return i
  let depth = 0
  let quote = ''
  for (; i < text.length; i++) {
    const ch = text[i] as string
    if (quote) {
      if (ch === '\\') i++
      else if (ch === quote) quote = ''
    } else if (ch === '"' || ch === "'" || ch === '`') quote = ch
    else if (ch === '(') depth++
    else if (ch === ')' && --depth === 0) return i + 1
  }
  return text.length
}

// Offset of the declaration in a symbol body, past leading whitespace and any `@...` decorators (tree-sitter spans start at the first decorator); `decorated` says whether one was skipped
function declarationStart(body: string): { pos: number; decorated: boolean } {
  let pos = 0
  let decorated = false
  for (;;) {
    while (pos < body.length && /\s/.test(body[pos] as string)) pos++
    const end = decoratorEnd(body, pos)
    if (end < 0) return { pos, decorated }
    pos = end
    decorated = true
  }
}

// A symbol body from its declaration on, or the whole body when it holds nothing but decorators
export function bodyFromDeclaration(body: string): string {
  const { pos } = declarationStart(body)
  return pos >= body.length ? body : body.slice(pos)
}

// The declaration line of a symbol body: leading `@...` lines (and their multi-line argument lists) are skipped
export function firstBodyLine(body: string): string {
  const { pos, decorated } = declarationStart(body)
  if (pos >= body.length) return body.split('\n').find((l) => l.trim() !== '') ?? ''
  const lineStart = body.lastIndexOf('\n', pos - 1) + 1
  const lineEnd = body.indexOf('\n', pos)
  const line = body.slice(lineStart, lineEnd < 0 ? undefined : lineEnd)
  return /^\s*@/.test(line) ? body.slice(pos, lineEnd < 0 ? undefined : lineEnd) : decorated ? line.trimStart() : line
}

export function findStructuredKeyPath(name: string, filePaths: string[]): { filePath: string; dotPath: string; command: string } | null {
  let filesTried = 0
  for (const filePath of filePaths) {
    if (filesTried >= STRUCTURED_MISS_MAX_FILES) break
    const lower = filePath.toLowerCase()
    const isYaml = lower.endsWith('.yaml') || lower.endsWith('.yml')
    if (!isYaml && !lower.endsWith('.json')) continue
    let size: number
    try {
      size = fs.statSync(filePath).size
    } catch {
      continue
    }
    if (size > STRUCTURED_MISS_MAX_BYTES) continue
    filesTried += 1
    let data: unknown
    try {
      const text = readFileText(filePath)
      if (text === null) continue
      data = isYaml ? parseYamlDocument(text) : (JSON.parse(text) as unknown)
    } catch {
      continue
    }
    const dotPath = findKeyDotPath(data, name)
    if (dotPath !== null) return { filePath, dotPath, command: isYaml ? 'yaml-query' : 'json-query' }
  }
  return null
}

export function isDotPathSafeKey(key: string): boolean {
  return !key.includes('.') && !key.includes('[') && !key.includes(']')
}

export function findKeyDotPath(root: unknown, name: string): string | null {
  const queue: Array<{ value: unknown; prefix: string; depth: number; safe: boolean }> = [
    { value: root, prefix: '', depth: 0, safe: true },
  ]
  let visited = 0
  while (queue.length > 0) {
    const node = queue.shift()
    if (node === undefined) break
    if (visited++ >= STRUCTURED_MISS_MAX_NODES) return null
    const { value, prefix, depth, safe } = node
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i++) queue.push({ value: value[i], prefix: `${prefix}[${i}]`, depth, safe })
      continue
    }
    if (value === null || typeof value !== 'object') continue
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      const keySafe = safe && isDotPathSafeKey(key)
      const childPath = prefix === '' ? key : `${prefix}.${key}`
      if (key === name && depth + 1 >= 2 && keySafe) return childPath
      queue.push({ value: child, prefix: childPath, depth: depth + 1, safe: keySafe })
    }
  }
  return null
}
