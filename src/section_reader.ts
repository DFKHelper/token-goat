/** Named-section extraction from text files. Unlike the Python `read_section` (which queries a tree-sitter-built `sections` index in SQLite), this layer parses sections directly from text so it works before the Layer 7 index exists. It recognises markdown/HTML headings, TOML/INI tables, Python class/function bodies, C#/VB regions, shell banners, and generic `key = value` / `key:` blocks. A section spans from its own header line up to (but not including) the next header at the same or shallower level — exactly the slice a reader means when they ask for "the Install section" or "the [tool.ruff] table". */

import { readFileSync } from 'node:fs'

import { redactIfDotenv } from './dotenv_redact.js'
import { findCsharpRegionHeaders, findVbRegionHeaders } from './section_regions.js'
import { buildLineIndex, offsetToLine, findHtmlHeadingMatches } from './languages/common.js'
import { eachUnfencedLine } from './markdown_lines.js'
import {
  ATX_CLASS_BREAK_RE,
  matchAtxHeading,
  matchRuleBannerTitle,
  matchTableHeaderName,
  isSetextUnderline,
  newSetextState,
  setextText,
} from './line_matchers.js'
import { frontMatterEndIndex } from './markdown_frontmatter.js'
import { detectLanguage, refineLanguageByContent } from './parser_types.js'
import { decodeSource } from './util.js'
import { normalizeSourceText } from './source_text.js'
import { yamlOpenQuoteAfter, yamlLineClosesQuote, lineOpenDelimiterAfter, tomlBracketDelta, stripTomlComment } from './structured_line_scan.js'
import { _detectOpenQuote as envDetectOpenQuote, _lineClosesQuote as envLineClosesQuote } from './languages/ini_idx.js'

/** One extracted section: its header text, body, and 1-based line span. */
export interface SectionResult {
  readonly heading: string
  readonly content: string
  readonly lineStart: number
  readonly lineEnd: number
  /** The original query a prefix redirect resolved from; absent on an exact match. */
  readonly redirectedFrom?: string
  /** 1-based line numbers of every heading the spec matched, present only when the spec carried no ordinal and more than one heading matched. Absent -- not a one-element array -- for the unambiguous case, so a caller that ignores the field keeps the historical first-match result and only a caller that checks it sees the ambiguity. See runSection, which refuses on it. */
  readonly occurrences?: readonly number[]
}

/** A located section header before its end line is resolved. */
interface SectionHeader {
  readonly heading: string
  /** Nesting depth: markdown `#` count, or table-dotted-segment count. */
  readonly level: number
  /** 0-based index of the header line. */
  readonly index: number
  /** 0-based exclusive end for a C# `#endregion` or Visual Basic `#End Region`, rather than the next header. */
  readonly endIndex?: number
}

/** Kind of header finder that produced the headers. */
// 'table-toml' uses dotted-name nesting (tableSectionEndIndex): a later table only ends the current section if it is NOT a strict dotted descendant, matching TOML's real nesting convention (e.g. [tool.ruff] legitimately absorbs [tool.ruff.lint]). 'table-flat' is INI and the unknown-language table sniff, where a `.` in a section name (e.g. [server.pool] or [mysqld:replica]) is just a name, never a nesting operator, so every [header] must end strictly at the next header line regardless of dotted-prefix overlap. 'region' covers C# `#region` ... `#endregion` and Visual Basic `#Region "name"` ... `#End Region`; both are nestable and carry their own endIndex. 'banner' is Shell script comment banner headings (e.g. `# -- Section --`, `## Section`, `# [Section]`), ending at the next banner or EOF.
type HeaderKind = 'markdown' | 'table-toml' | 'table-flat' | 'keyvalue' | 'python' | 'region' | 'banner'

/** Split a heading spec into its base text and optional 1-based ordinal. `"Setup#2"` → `{ base: "Setup", ordinal: 2 }`; `"Setup"` → `{ base: "Setup", ordinal: null }`. Only a trailing `#<digits>` is treated as an ordinal so a heading that legitimately contains `#` mid-text is left intact. */
function parseHeadingSpec(
  spec: string,
  headers?: readonly SectionHeader[],
): { base: string; ordinal: number | null } {
  const m = /^([^\r\n]+)#(\d+)$/.exec(spec)
  if (m !== null && m[1] !== undefined && m[2] !== undefined) {
    // A trailing #<digits> is normally an ordinal disambiguator (e.g. "Install#2"). But if a real heading text matches the full spec verbatim, the digits are part of the heading itself (e.g. "Issue #42") -- use the spec as-is rather than splitting off an ordinal.
    const specLower = spec.trim().toLowerCase()
    const isLiteralHeading = headers?.some((h) => h.heading.trim().toLowerCase() === specLower) ?? false
    if (isLiteralHeading) {
      return { base: spec.trim(), ordinal: null }
    }
    return { base: m[1].trim(), ordinal: Number.parseInt(m[2], 10) }
  }
  return { base: spec.trim(), ordinal: null }
}

/** Normalise a heading string before comparison — "replacement" mode. Replaces em-dash (U+2014) and en-dash (U+2013) with a regular hyphen `-` so a query typed with a hyphen matches a stored heading that uses a typographic dash. Also strips trailing parentheticals and leading numeric prefixes. Apply to BOTH sides of the comparison. */
export function normalizeHeading(s: string): string {
  // Replace em-dash and en-dash with a regular hyphen
  let n = s.replace(/[—–]/g, '-')
  // Strip trailing parenthetical, e.g. " (June 2026)" or " (deprecated)"
  n = n.replace(/\s*\([^)]+\)\s*$/, '')
  // Strip leading numeric prefix, e.g. "5. " or "12. "
  n = n.replace(/^\d+\.\s+/, '')
  // Collapse runs of whitespace; trim
  return n.replace(/\s+/g, ' ').trim()
}

/** Normalise a heading string — "subtitle strip" mode. Em-dash and en-dash often introduce a subtitle (`"Section Index — description"`). This variant strips the dash and everything that follows so a bare prefix query (`"Section Index"`) matches the full stored heading. Also strips trailing parentheticals and leading numeric prefixes. Apply to BOTH sides of the comparison. */
function normalizeHeadingStrip(s: string): string {
  // Strip subtitle: everything from em-dash / en-dash onwards
  let n = s.replace(/\s*[—–].*$/, '')
  // Strip trailing parenthetical
  n = n.replace(/\s*\([^)]+\)\s*$/, '')
  // Strip leading numeric prefix
  n = n.replace(/^\d+\.\s+/, '')
  return n.replace(/\s+/g, ' ').trim()
}

// Minimum length for a query word to count in the widened suffix/word-subset match tier in resolveHeaderPos -- below this, short words like "a"/"of" would match almost any heading.
const MIN_WIDEN_WORD_LEN = 3

// TOML permits a trailing `# comment` after a table header, and INI files very commonly write `; comment` the same way; the trailing `(?:[#;].*)?` lets either follow the closing bracket(s) without treating the header line as anything other than a table header. Deliberately NOT fully unanchored to end-of-line (unlike the indexer's own regex) - this finder is also the unknown-language sniff fallback, so an unanchored match would let a markdown `[link](url)` be misread as a table header, which the comment-only relaxation avoids. A Python def/class header. Indentation = nesting; the name is the section key.
const PYTHON_HEADER_RE = /^(\s*)(?:async\s+)?(?:def|class)\s+([A-Za-z_]\w*)/
// A generic `key = value` or `key:` block header at column zero. A bare URL on its own line (e.g. "https://example.com") must NOT match as a false "https" heading -- the colon there is a URL scheme separator immediately followed by "//", not a key/value split.
const KEYVALUE_HEADER_RE = /^([A-Za-z_][\w.-]*)\s*(?:=|:(?!\/\/))/
// A YAML key in single or double quotes (`'on':` in a workflow file), stored without its quotes; the colon must follow the closing quote, so a quoted text value that holds a colon is no key.
const QUOTED_KEY_HEADER_RE = /^(?:'([^'\n]+)'|"([^"\n]+)")[ \t]*:(?!\/\/)/
// Mirrors ENV_KEY_RE in languages/ini_idx.ts - .env/.envrc files commonly prefix an exported key with `export `, which the plain KEYVALUE_HEADER_RE above does not tolerate.
const ENV_KEYVALUE_HEADER_RE = /^(?:export\s+)?([A-Za-z_][\w.-]*)\s*(?:=|:(?!\/\/))/

/** Locate every section header in `lines` for a markdown-style document. Level is the count of leading `#`. The header text is the trimmed remainder with any trailing closing `#` run (ATX-closed headings) removed. Skips lines inside fenced code blocks so a `#`-comment line inside a fence (common in shell snippets, e.g. `# install deps`) is not mistaken for a header and does not truncate the enclosing section. */
export function findMarkdownHeaders(lines: readonly string[]): SectionHeader[] {
  const headers: SectionHeader[] = []
  // Front matter is metadata, not prose: start after it so its closing fence cannot underline a key as a setext heading.
  const fmEnd = frontMatterEndIndex(lines)
  const unfenced = Array.from(eachUnfencedLine(lines)).filter(([i]) => i >= fmEnd)
  // Index in `unfenced` of the first line of the open paragraph, or -1 when no paragraph is open.
  let paraStart = -1
  const setext = newSetextState()

  for (let u = 0; u < unfenced.length; u++) {
    const [i, line] = unfenced[u]!
    const text = setextText(line, setext, paraStart !== -1, i)
    const atx = matchAtxHeading(line, ATX_CLASS_BREAK_RE, true)
    if (atx !== null) {
      headers.push({ heading: atx.name, level: atx.level, index: i })
      paraStart = -1
      continue
    }

    // Setext headings: a paragraph of adjacent unfenced text lines followed immediately by an underline line (= or -); the whole paragraph is the heading. A gap (blank line, fence) ends the paragraph.
    if (paraStart !== -1 && i !== unfenced[u - 1]![0] + 1) paraStart = -1
    const trimmed = line.trim()
    if (paraStart !== -1 && isSetextUnderline(line, setext)) {
      const heading = unfenced
        .slice(paraStart, u)
        .map(([, text]) => text.trim())
        .join(' ')
      headers.push({ heading, level: trimmed.startsWith('=') ? 1 : 2, index: unfenced[paraStart]![0] })
      paraStart = -1
      continue
    }
    if (!text) paraStart = -1
    else if (paraStart === -1) paraStart = u
  }
  return headers
}

/** Locate every TOML-table / INI-section header in `lines`. Tables are flat in document order: `[tool.ruff]` is a sibling of `[project]`, not a child of it (the dot is part of the table name, not text nesting). So every table is level 1 and a section ends at the very next table header. The full dotted name is kept as the heading so `extractSection("tool.ruff")` works. A TOML `"""`/`'''` multi-line string or a multi-line array can legally contain text that looks like a `[section]` header (a description quoting example TOML, an array-of-arrays row starting with `[`). Track the same open-delimiter/bracket-depth state the TOML indexer (extractTomlSymbols in parser.ts) uses so a line inside one of those spans is never mistaken for a real table header here while the indexer correctly skips it. The triple-quote tracking is inert for INI, which has no such construct, but the bracket-array tracking is NOT inert for INI - an INI value routinely contains a bare, net-unbalanced `[` (a stray bracket, a log format string, a glob fragment) with no structural meaning, and applying TOML's array-depth state machine to it would suppress every real `[section]` header that follows. `isToml` gates that half of the state machine off for INI and the unknown-format sniff fallback. */
function findTableHeaders(lines: readonly string[], isToml: boolean): SectionHeader[] {
  const headers: SectionHeader[] = []
  let openDelim: string | null = null
  let arrayDepth = 0

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (line === undefined) continue

    if (openDelim !== null) {
      const closeIdx = line.indexOf(openDelim)
      if (closeIdx === -1) continue
      const restStart = closeIdx + openDelim.length
      const name = matchTableHeaderName(line.slice(restStart))
      if (name !== null) headers.push({ heading: name.trim(), level: 1, index: i })
      openDelim = lineOpenDelimiterAfter(stripTomlComment(line.slice(restStart)), 0)
      continue
    }

    if (isToml && arrayDepth > 0) {
      arrayDepth = Math.max(0, arrayDepth + tomlBracketDelta(stripTomlComment(line)))
      continue
    }

    const name = matchTableHeaderName(line)
    if (name !== null) headers.push({ heading: name.trim(), level: 1, index: i })
    if (isToml) {
      // Comment text must not feed the delimiter/array trackers, or a note such as `# see [docs` opens a phantom array that hides every table header after it. Shared with extractTomlSymbols so both surfaces agree.
      const code = stripTomlComment(line)
      openDelim = lineOpenDelimiterAfter(code, 0)
      if (openDelim === null) arrayDepth = Math.max(0, tomlBracketDelta(code))
    }
  }
  return headers
}

/** Locate Python `def`/`class` headers, using indentation as nesting level. A top-level def/class is level 1; one indent step deeper is level 2, etc. Nesting is tracked with a stack of indent widths (the same relative-comparison approach Python's own lexer uses for blocks) rather than dividing the raw column count by a fixed 4-space unit - a fixed divisor mis-levels every def/class in a 2-space or 3-space indented file (both indent widths floor-divide to the SAME level as their enclosing class), which truncates the class's section at its very first method instead of spanning the whole body. Tabs are normalised to 4 spaces before comparison so a file mixing tabs and spaces at the same nesting depth still resolves consistently. */
/** Shell script comment banner patterns: 1. Markdown-style comment headers: `## Section Name` or `### Sub-section` 2. Box / rule banners: `# ---------------------------------`, `# -- Section Name --`, `# === Check 1 ===` 3. Bracketed step banners: `# [1. Check Git Status]`, `# [Setup]` 4. Region tags: `# REGION: Name` */
export function extractShellBannerHeading(line: string): { heading: string; level: number } | null {
  const trimmed = line.trim()
  if (!trimmed.startsWith('#')) return null
  // Skip shebang lines: `#!/bin/bash`
  if (trimmed.startsWith('#!')) return null

  // 1. Markdown-style `## Heading` in shell scripts
  const mdMatch = /^(#{2,6})[^\S\r\n]+(\S(?:.*?\S)?)(?:[^\S\r\n]+#+)?$/.exec(trimmed)
  if (mdMatch && mdMatch[1] && mdMatch[2]) {
    const text = mdMatch[2].trim()
    if (text && !/^[-=]+$/.test(text)) {
      return { heading: text, level: mdMatch[1].length }
    }
  }

  // 2. `# -- Section Name --` or `# === Section Name ===`
  const ruleTitle = matchRuleBannerTitle(trimmed)
  if (ruleTitle) {
    const text = ruleTitle.trim()
    if (text && !/^[-=]+$/.test(text)) {
      return { heading: text, level: 1 }
    }
  }

  // 3. `# [Section Name]`
  const bracketMatch = /^#\s*\[([a-zA-Z0-9_.\-\s]+)\]$/.exec(trimmed)
  if (bracketMatch && bracketMatch[1]) {
    const text = bracketMatch[1].trim()
    if (text) {
      return { heading: text, level: 1 }
    }
  }

  // 4. `# REGION: Name` or `# SECTION: Name`
  const regionMatch = /^#\s*(?:REGION|SECTION):\s*(\S.*)$/i.exec(trimmed)
  if (regionMatch && regionMatch[1]) {
    const text = regionMatch[1].trim()
    if (text) {
      return { heading: text, level: 1 }
    }
  }

  return null
}

/** Locate shell script heading banners (e.g. `## Section`, `# -- Section --`, `# [Section]`). */
export function findShellBannerHeaders(lines: readonly string[]): SectionHeader[] {
  const headers: SectionHeader[] = []
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? ''
    const banner = extractShellBannerHeading(line)
    if (banner !== null) {
      headers.push({ heading: banner.heading, level: banner.level, index: i })
    }
  }
  return headers
}

/** A section's 0-based exclusive end: its own explicit end when it has one, otherwise the kind's next-header rule. */
function headerEndIndex(headers: readonly SectionHeader[], kind: HeaderKind, headerPos: number, totalLines: number): number {
  const explicit = headers[headerPos]?.endIndex
  if (explicit !== undefined) return explicit
  return kind === 'table-toml' ? tableSectionEndIndex(headers, headerPos, totalLines) : sectionEndIndex(headers, headerPos, totalLines)
}

function findPythonHeaders(lines: readonly string[]): SectionHeader[] {
  const headers: SectionHeader[] = []
  const indentStack: number[] = []
  // Tracks a `"""`/`'''` triple-quoted string left open across lines, shared with the toml table finder's state machine (lineOpenDelimiterAfter, in parser.ts) so a `def`/`class` line that lives entirely inside a docstring/template string body is not mistaken for a real header - matching what the tree-sitter Python indexer already sees, since a string node never yields symbols.
  let openDelim: string | null = null
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (line === undefined) continue
    if (openDelim !== null) {
      const closeIdx = line.indexOf(openDelim)
      if (closeIdx === -1) continue
      openDelim = lineOpenDelimiterAfter(line, closeIdx + openDelim.length)
      continue
    }
    // A comment line holds no string, so a triple quote after its `#` opens nothing (a `#` inside an open string never gets here).
    if (line.trimStart().startsWith('#')) continue
    const m = PYTHON_HEADER_RE.exec(line)
    if (m === null || m[1] === undefined || m[2] === undefined) {
      openDelim = lineOpenDelimiterAfter(line, 0)
      continue
    }
    const indent = m[1].replace(/\t/g, '    ').length
    while (indentStack.length > 0 && indent <= (indentStack[indentStack.length - 1] ?? -1)) {
      indentStack.pop()
    }
    const level = indentStack.length + 1
    indentStack.push(indent)
    headers.push({ heading: m[2], level, index: i })
    openDelim = lineOpenDelimiterAfter(line, 0)
  }
  return headers
}

/** Locate generic `key = value` / `key:` block headers at column zero. A quoted value can wrap across multiple physical lines (YAML folds an embedded newline into a space; .env values can do the same). Without tracking an open quote across lines, a continuation line that happens to itself look like `word:`/`word=` (wrapped prose, an embedded "ratio: 16:9", part of a multi-line cert/PEM block, etc.) was read as a brand new top-level key, fragmenting the real section and producing phantom ones. Reuses the same quote-tracking helpers the yaml and .env indexers already use (extractYamlSymbols in parser.ts, extractEnv in ini_idx.ts) so the live reader and the index stay consistent. */
function findKeyValueHeaders(lines: readonly string[], language: string): SectionHeader[] {
  const headers: SectionHeader[] = []
  const isEnv = language === 'env_file'
  let openQuote: string | null = null

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (line === undefined) continue

    if (openQuote !== null) {
      const closed = isEnv
        ? envLineClosesQuote(line, openQuote)
        : yamlLineClosesQuote(line, openQuote as '"' | "'")
      if (closed) openQuote = null
      continue
    }

    // dotenv permits leading blanks before a key (its LINE regex opens `^\s*(?:export\s+)?`), so an indented assignment is stripped before matching here, exactly as ini_idx.ts's extractEnv does: without this the indexer would find INDENTED_KEY as a symbol while `section` reported no such heading. YAML indentation is semantic, so only the env branch is trimmed.
    const scanned = isEnv ? line.replace(/^[ \t]+/, '') : line
    const m = (isEnv ? ENV_KEYVALUE_HEADER_RE : KEYVALUE_HEADER_RE).exec(scanned) ?? (isEnv ? null : QUOTED_KEY_HEADER_RE.exec(scanned))
    const key = m?.[1] ?? m?.[2] ?? m?.[3]
    if (m === null || key === undefined) continue
    headers.push({ heading: key, level: 1, index: i })
    openQuote = isEnv
      ? envDetectOpenQuote(scanned.slice(m[0].length))
      : yamlOpenQuoteAfter(line, m[0].length)
  }
  return headers
}

// Uses the same masked, dotall, whole-text heading scan (findHtmlHeadingMatches, in src/languages/common.ts) that the indexer's html.ts/liquid.ts extractors use, so a heading indexed as a symbol is always reachable via the live `section` command and vice versa: a heading formatted across multiple lines is found here too, and a commented-out (or <script>-body / CDATA) heading is excluded here too, instead of two regex implementations that can silently drift apart.
function findHtmlHeaders(text: string): SectionHeader[] {
  const lineIndex = buildLineIndex(text)
  const headers: SectionHeader[] = []
  for (const hm of findHtmlHeadingMatches(text)) {
    if (!hm.heading) continue
    const index = offsetToLine(lineIndex, hm.offset) - 1
    headers.push({ heading: hm.heading, level: hm.level, index })
  }
  return headers
}

/** Choose the right header finder for `text` given a language hint. Markdown and table/INI are detected by their characteristic header lines even when the language hint is `unknown` (so a raw `.txt` of TOML still parses). Python uses the def/class finder; C# and VB use region directives. Everything else falls back to key-value. Returns both the headers and the kind of finder that produced them so termination rules can be tuned per kind (e.g. table headers use prefix-based termination instead of level-based). */
function findHeaders(
  text: string,
  language: string,
  lines: string[] = text.split('\n'),
): { headers: SectionHeader[]; kind: HeaderKind } {
  if (language === 'markdown') return { headers: findMarkdownHeaders(lines), kind: 'markdown' }
  if (language === 'html' || language === 'liquid') return { headers: findHtmlHeaders(text), kind: 'markdown' }
  if (language === 'toml') return { headers: findTableHeaders(lines, true), kind: 'table-toml' }
  if (language === 'python') return { headers: findPythonHeaders(lines), kind: 'python' }
  // Bash and shell scripts: recognize procedural heading comment banners (##, # ---, # ===, # [...], # REGION:)
  if (language === 'bash') {
    const banners = findShellBannerHeaders(lines)
    if (banners.length > 0) return { headers: banners, kind: 'banner' }
  }
  // C# source: `#region` blocks are the named sections; masking strings and comments prevents directive-like text from becoming a section.
  if (language === 'csharp') return { headers: findCsharpRegionHeaders(lines), kind: 'region' }
  // Visual Basic source: only `#Region` blocks are sections; the markdown/table/key-value sniff below would read code lines as headings.
  if (language === 'vb') return { headers: findVbRegionHeaders(lines), kind: 'region' }
  // INI groups under [section] headers like TOML; route to the table finder so a leading `#`/`;` comment line is not mistaken for a markdown heading. Unlike TOML, a `.` in an INI section name is never a nesting operator (see the HeaderKind doc comment above), so this is 'table-flat', not 'table-toml'.
  if (language === 'ini') return { headers: findTableHeaders(lines, false), kind: 'table-flat' }
  // YAML and .env are key/value; their `#` comment lines must not be sniffed as markdown headings (which would hide every real key), so route explicitly.
  if (language === 'yaml' || language === 'env_file')
    return { headers: findKeyValueHeaders(lines, language), kind: 'keyvalue' }

  // Unknown / other: sniff. Prefer markdown headings, then tables, then a key-value fallback so generic config files still yield sections.
  const md = findMarkdownHeaders(lines)
  if (md.length > 0) return { headers: md, kind: 'markdown' }
  // The sniffer cannot tell TOML from INI syntactically (both use bare `[header]` lines) when there is no file extension to consult, so it keeps the pre-existing dotted-nesting behavior here for the ambiguous case - only the language==='ini' branch above, where the file extension makes the language unambiguous, uses the flat (non-nesting) kind. isToml=false is a deliberate, known-imperfect choice for this ambiguous case: it disables findTableHeaders' TOML multi-line-array/triple-quote-string tracking, so an extension-less TOML-flavored file CAN misread a `[section]`-looking line quoted inside a triple-quoted string as a real header. isToml=true would fix that, but was rejected - it reintroduces the regressions the two "does not let a stray, net-unbalanced ..." tests below (in section_reader.test.ts) exist to prevent, where an ordinary INI value containing an unbalanced `[` or a triple-quote-length run gets misread as opening a multi-line TOML construct and silently swallows every following line, including a real `[section]` header. A single isToml boolean can't serve both flavors of ambiguous file at once; INI-style files were prioritized here because they already had regression coverage. Fixing the TOML-flavored case would need a smarter per-file heuristic, not a flag flip - left as a known limitation rather than resolved unilaterally.
  const tbl = findTableHeaders(lines, false)
  if (tbl.length > 0) return { headers: tbl, kind: 'table-toml' }
  return { headers: findKeyValueHeaders(lines, language), kind: 'keyvalue' }
}

/** Resolve a header's end line: the line before the next header at the same or a shallower level, or end-of-file when none follows. Returns a 0-based exclusive end index (the line *after* the section's last content line), which the caller converts to a 1-based inclusive end. */
function sectionEndIndex(
  headers: readonly SectionHeader[],
  headerPos: number,
  totalLines: number,
): number {
  const current = headers[headerPos]
  if (current === undefined) return totalLines
  for (let j = headerPos + 1; j < headers.length; j++) {
    const next = headers[j]
    if (next === undefined) continue
    if (next.level <= current.level) return next.index
  }
  return totalLines
}

/** Resolve a TOML table section's end line by dotted-name nesting rather than a numeric level. A later table ends the section unless it is a strict descendant — its dotted name begins with `<current>.` — so `[tool.ruff]` absorbs `[tool.ruff.lint]` but stops at a sibling like `[tool.mypy]` or a different root like `[project]`. Returns a 0-based exclusive end index. */
function tableSectionEndIndex(
  headers: readonly SectionHeader[],
  headerPos: number,
  totalLines: number,
): number {
  const current = headers[headerPos]
  if (current === undefined) return totalLines
  const prefix = current.heading + '.'
  for (let j = headerPos + 1; j < headers.length; j++) {
    const next = headers[j]
    if (next === undefined) continue
    if (next.heading.startsWith(prefix)) continue
    return next.index
  }
  return totalLines
}

/** Resolve a heading spec to a header index. Tries exact / normalized / stripped equality first; on a miss with no ordinal, falls back to a unique normalized-prefix match (e.g. `"Business"` resolves a lone `"Business / logic"`) and reports the original query via `redirectedFrom`. Returns null when nothing resolves or a prefix is ambiguous across distinct headings. */
function resolveHeaderPos(
  headers: readonly SectionHeader[],
  base: string,
  ordinal: number | null,
  allowFuzzy: boolean = true,
): { headerPos: number; redirectedFrom: string | null; occurrences: number[] | null } | null {
  const target = base.toLowerCase()
  const normalizedTarget = normalizeHeading(base).toLowerCase()
  const strippedTarget = normalizeHeadingStrip(base).toLowerCase()
  // A heading that holds numbers, asked for with numbers none of which it holds, is another section (`Phase 2 results` is not `Phase 1 results`, `2.9.38` is not `2.9.39`): the loose tiers below never open it. A shorter version names the longer one (`2.9` names `2.9.39`).
  const askedNumbers: string[] = normalizedTarget.match(/\d+(?:\.\d+)*/g) ?? []
  const numbersClash = (heading: string): boolean => {
    const own: string[] = normalizeHeading(heading).match(/\d+(?:\.\d+)*/g) ?? []
    if (askedNumbers.length === 0 || own.length === 0) return false
    return !askedNumbers.some((asked) => own.some((n) => n === asked || n.startsWith(asked + '.')))
  }
  const normalizedHeadings: Array<string | undefined> = []
  const strippedHeadings: Array<string | undefined> = []
  const normalizedHeadingWords: Array<string[] | undefined> = []
  const normalizedHeadingAt = (index: number, header: SectionHeader): string => {
    const cached = normalizedHeadings[index]
    if (cached !== undefined) return cached
    const normalized = normalizeHeading(header.heading).toLowerCase()
    normalizedHeadings[index] = normalized
    return normalized
  }
  const strippedHeadingAt = (index: number, header: SectionHeader): string => {
    const cached = strippedHeadings[index]
    if (cached !== undefined) return cached
    const stripped = normalizeHeadingStrip(header.heading).toLowerCase()
    strippedHeadings[index] = stripped
    return stripped
  }
  const normalizedWordsAt = (index: number, header: SectionHeader): string[] => {
    const cached = normalizedHeadingWords[index]
    if (cached !== undefined) return cached
    const words = normalizedHeadingAt(index, header).split(/\s+/)
    normalizedHeadingWords[index] = words
    return words
  }
  // Tiered matching: exact equality wins over normalized equality, which wins over stripped equality. Sibling headings that only differ by a parenthetical or subtitle (e.g. "Setup (Windows)" / "Setup (Linux)") both normalize to the same text, so an exact-text query must never fall back to an earlier normalized-tier match — each header is assigned to the single best tier it qualifies for.
  const exactMatches: number[] = []
  const normalizedMatches: number[] = []
  const strippedMatches: number[] = []
  for (let i = 0; i < headers.length; i++) {
    const h = headers[i]
    if (h === undefined) continue
    const headingLower = h.heading.toLowerCase()
    if (headingLower === target) {
      exactMatches.push(i)
    } else if (normalizedHeadingAt(i, h) === normalizedTarget) {
      normalizedMatches.push(i)
    } else if (strippedHeadingAt(i, h) === strippedTarget) {
      strippedMatches.push(i)
    }
  }
  const matches =
    exactMatches.length > 0 ? exactMatches : normalizedMatches.length > 0 ? normalizedMatches : strippedMatches
  if (matches.length > 0) {
    const pick = ordinal === null ? 0 : ordinal - 1
    const headerPos = matches[pick]
    if (headerPos === undefined) return null
    // Report the ambiguity only when the caller did NOT already disambiguate. A spec carrying an ordinal has picked its occurrence deliberately and must stay a plain, silent hit.
    let occurrences: number[] | null = null
    if (ordinal === null && matches.length > 1) {
      occurrences = []
      for (const i of matches) {
        const h = headers[i]
        if (h !== undefined) occurrences.push(h.index + 1)
      }
    }
    // Only the stripped tier drops a subtitle from the query, so a hit there names the query it answered.
    const viaStripped = exactMatches.length === 0 && normalizedMatches.length === 0
    // A query naming its own parenthetical or number met another section through the normalizer, so it names the query too.
    const viaNormalizedDrop = exactMatches.length === 0 && normalizeHeading(base) !== base.replace(/\s+/g, ' ').trim()
    return { headerPos, redirectedFrom: viaStripped || viaNormalizedDrop ? base : null, occurrences }
  }
  // No exact match. Fall back to an unambiguous normalized-prefix match so a slash/ampersand subtitle (which the strip-normalizer doesn't cover) still resolves. An ordinal implies the caller already knows the exact text, so skip the fallback there.
  if (ordinal !== null || normalizedTarget.length === 0) return null
  let prefixPos = -1
  let prefixCount = 0
  const distinct = new Set<string>()
  for (let i = 0; i < headers.length; i++) {
    const h = headers[i]
    if (h === undefined) continue
    const norm = normalizedHeadingAt(i, h)
    if (norm.startsWith(normalizedTarget)) {
      distinct.add(norm)
      prefixCount++
      if (prefixPos === -1) prefixPos = i
    }
  }
  // Identical headings matched by prefix are refused like the wider tier refuses them: taking the first would hide the others.
  if (distinct.size === 1 && prefixCount === 1) {
    const chosen = headers[prefixPos]
    if (chosen === undefined) return null
    return { headerPos: prefixPos, redirectedFrom: base, occurrences: null }
  }
  // Still no match. Last-resort tier: a distinctive suffix or word-subset query, e.g. "Setup" for "Installation and Setup", or "Config Options" for "Configuration Options". Every normalized query word must be a substring (either direction) of some word in the heading. Reached only once exact/normalized/stripped/prefix have all missed, so it can never divert an exact-text query away from its own heading. Ambiguous across 2+ distinct headings is still refused, same as the prefix tier above -- the caller reports a miss and lets the (filtered) "did you mean" suggestions surface the candidates instead of guessing.
  const queryWords = normalizedTarget.split(/\s+/).filter((w) => w.length >= MIN_WIDEN_WORD_LEN)
  if (queryWords.length === 0) return null
  const widenedMatches: number[] = []
  for (let i = 0; i < headers.length; i++) {
    const h = headers[i]
    if (h === undefined) continue
    if (numbersClash(h.heading)) continue
    const headingWords = normalizedWordsAt(i, h)
    // Forward containment only (heading word contains the query word, not the reverse) -- a reverse check would let a short heading word like "title" match an unrelated longer query word that merely happens to contain it (e.g. "subtitle" contains "title").
    const allWordsMatch = queryWords.every((qw) => headingWords.some((hw) => hw.includes(qw)))
    if (allWordsMatch) widenedMatches.push(i)
  }
  if (widenedMatches.length === 1) {
    const widenedPos = widenedMatches[0]
    if (widenedPos !== undefined) {
      return { headerPos: widenedPos, redirectedFrom: base, occurrences: null }
    }
  }

function sectionLevenshtein(a: string, b: string): number {
  if (a === b) return 0
  const la = a.length
  const lb = b.length
  if (la === 0) return lb
  if (lb === 0) return la
  const v0 = new Array<number>(lb + 1)
  const v1 = new Array<number>(lb + 1)
  for (let i = 0; i <= lb; i++) v0[i] = i
  for (let i = 0; i < la; i++) {
    v1[0] = i + 1
    for (let j = 0; j < lb; j++) {
      const cost = a.charCodeAt(i) === b.charCodeAt(j) ? 0 : 1
      v1[j + 1] = Math.min(v1[j]! + 1, v0[j + 1]! + 1, v0[j]! + cost)
    }
    for (let j = 0; j <= lb; j++) v0[j] = v1[j]!
  }
  return v0[lb]!
}

// Fuzzy heading matching tier: catches minor phrasing differences, typos, punctuation differences, stem variations, or extra/missing words (e.g. "Pre-Commit Hook" for "Pre-Commit Hook Configurations", "Fuzzy Heading Matchers" for "Fuzzy Heading Matcher", or "Quick-Start Guide" for "Quick-Start & Usage Guide").
const STOP_WORDS = new Set(['a', 'an', 'the', 'and', 'or', 'in', 'on', 'at', 'to', 'for', 'of', 'with', 'by', 'is', '&'])
const cleanTokens = (str: string): string[] =>
  str.toLowerCase().split(/[^a-z0-9]+/).filter((t) => t.length > 0)

  const rawQTokens = cleanTokens(base)
  const qTokens = rawQTokens.filter((t) => !STOP_WORDS.has(t) || rawQTokens.length <= 2)

  if (allowFuzzy && qTokens.length > 0) {
    interface FuzzyCandidate {
      readonly index: number
      readonly score: number
    }
    const candidates: FuzzyCandidate[] = []

    for (let i = 0; i < headers.length; i++) {
      const h = headers[i]
      if (h === undefined) continue
      if (numbersClash(h.heading)) continue
      const rawHTokens = cleanTokens(h.heading)
      const hTokens = rawHTokens.filter((t) => !STOP_WORDS.has(t) || rawHTokens.length <= 2)
      if (hTokens.length === 0) continue

      const normH = normalizedHeadingAt(i, h)
      const maxLen = Math.max(normalizedTarget.length, normH.length)
      const editDist = sectionLevenshtein(normalizedTarget, normH)
      const strSim = maxLen > 0 ? 1 - editDist / maxLen : 0

      let matchedQ = 0
      for (const qw of qTokens) {
        let best = 0
        for (const hw of hTokens) {
          if (qw === hw) {
            best = 1.0
            break
          }
          if (qw.length >= 3 && hw.length >= 3) {
            if (hw.startsWith(qw) || qw.startsWith(hw)) {
              best = Math.max(best, 0.9)
            } else if (sectionLevenshtein(qw, hw) <= 1) {
              best = Math.max(best, 0.85)
            }
          }
        }
        matchedQ += best
      }

      let matchedH = 0
      for (const hw of hTokens) {
        let best = 0
        for (const qw of qTokens) {
          if (qw === hw) {
            best = 1.0
            break
          }
          if (qw.length >= 3 && hw.length >= 3) {
            if (hw.startsWith(qw) || qw.startsWith(hw)) {
              best = Math.max(best, 0.9)
            } else if (sectionLevenshtein(qw, hw) <= 1) {
              best = Math.max(best, 0.85)
            }
          }
        }
        matchedH += best
      }

      const wordRecall = matchedQ / qTokens.length
      const wordPrecision = matchedH / hTokens.length
      const tokenDice = (2 * matchedQ) / (qTokens.length + hTokens.length)

      let score = 0
      if (strSim >= 0.8) {
        score = strSim
      } else if (tokenDice >= 0.75 && wordRecall >= 0.7 && wordPrecision >= 0.7) {
        score = (tokenDice + wordRecall + wordPrecision) / 3
      }

      if (score >= 0.75) {
        candidates.push({ index: i, score })
      }
    }

    if (candidates.length > 0) {
      candidates.sort((a, b) => b.score - a.score)
      const best = candidates[0]!
      const runnerUp = candidates[1]
      if (
        candidates.length === 1 ||
        (runnerUp !== undefined && best.score - runnerUp.score >= 0.08)
      ) {
        return { headerPos: best.index, redirectedFrom: base, occurrences: null }
      }
    }
  }

  return null
}

/** Build a SectionResult for a resolved header: compute the section's end line, trim a single trailing blank, and slice the body. `redirectedFrom`, when set, is the original query text the spec resolved to via a prefix redirect. */
function buildSectionResult(
  headers: readonly SectionHeader[],
  kind: HeaderKind,
  lines: readonly string[],
  headerPos: number,
  redirectedFrom: string | null,
): SectionResult | null {
  const header = headers[headerPos]
  if (header === undefined) return null
  const endIndex = headerEndIndex(headers, kind, headerPos, lines.length)
  // Trim every trailing blank line (not just one -- the loop below keeps going while the line is blank/CR-only) so adjacent sections don't accrue the separator line(s) into the earlier section's body, regardless of how many blank lines the document places before the next heading.
  let endExclusive = endIndex
  while (
    endExclusive > header.index + 1 &&
    (lines[endExclusive - 1] === '' || lines[endExclusive - 1] === '\r')
  ) {
    endExclusive--
  }
  const content = lines.slice(header.index, endExclusive).join('\n')
  const result: SectionResult = {
    heading: header.heading,
    content,
    lineStart: header.index + 1,
    lineEnd: endExclusive,
  }
  return redirectedFrom === null ? result : { ...result, redirectedFrom }
}

/** Extract a named section from `text`. Returns `null` when not found. `headingSpec` is the section name, optionally suffixed with `#N` to select the Nth (1-based) occurrence among headers sharing that name. Matching is case-insensitive on the trimmed heading text. Without an ordinal the first occurrence by line order is returned. */
/** Shared by {@link extractSection}/{@link readSection}: resolve `headingSpec` against `text`'s header structure (parsed for `language`) and build the section result. */
function resolveSectionFromText(
  text: string,
  headingSpec: string,
  language: string,
  allowFuzzy: boolean = true,
): SectionResult | null {
  const lines = text.split('\n')
  const { headers, kind } = findHeaders(text, language, lines)
  const { base, ordinal } = parseHeadingSpec(headingSpec, headers)
  if (base.length === 0) return null

  const resolved = resolveHeaderPos(headers, base, ordinal, allowFuzzy)
  if (resolved === null) return null
  const built = buildSectionResult(headers, kind, lines, resolved.headerPos, resolved.redirectedFrom)
  if (built === null || resolved.occurrences === null) return built
  return { ...built, occurrences: resolved.occurrences }
}

export function extractSection(text: string, headingSpec: string): SectionResult | null {
  // Language is unknown here (we only have text); the sniffer handles it.
  return resolveSectionFromText(text, headingSpec, 'unknown')
}

/** Read a section from a file on disk. Returns `null` when the file cannot be read or the section is not found. The file's language is detected from its path so the correct header parser is used (e.g. a `.py` file uses the Python def/class finder rather than the markdown sniffer). */
// `readFn`, when supplied, replaces the raw `readFileSync` below -- callers that hold a pin verified by `confineTargets` (see src/mcp_server.ts) pass the pin-aware `readFileText` from read_commands.ts so a section read re-verifies file identity instead of trusting the path a second time. Threading a function rather than importing `readFileText` directly avoids a circular import (read_commands.ts already imports this module), and CLI callers that omit it keep the pre-existing plain-`fs` behavior byte-for-byte.
function readTextForSections(filePath: string, readFn?: (p: string) => string | null): string | null {
  let text: string
  if (readFn !== undefined) {
    const read = readFn(filePath)
    if (read === null) return null
    text = read
  } else {
    try {
      // decodeSource, not a utf-8 read: a UTF-16 file has no headings at all once its bytes are read as UTF-8, so `section --list` on a PowerShell-written document answered "No sections found" for a document full of them.
      text = decodeSource(readFileSync(filePath))
    } catch {
      return null
    }
  }

  // The text the index numbered: a UTF-8 BOM (some editors save files with one) dropped and a lone CR read as a line break, so a CR-only file has the headings and line numbers the index recorded instead of one giant line.
  text = normalizeSourceText(text)
  // A dotenv section is its key and its value, and the value is the secret. Applied here rather than only in the readFn branch so the plain CLI path (`token-goat section ".env::API_KEY"`, which passes no readFn) is covered too. Redacting after the BOM strip keeps both transforms in one place and line-for-line. See dotenv_redact.ts.
  return redactIfDotenv(filePath, text)
}

export function readSection(
  filePath: string,
  headingSpec: string,
  readFn?: (p: string) => string | null,
  allowFuzzy: boolean = true,
): SectionResult | null {
  const text = readTextForSections(filePath, readFn)
  if (text === null) return null

  return resolveSectionFromText(text, headingSpec, refineLanguageByContent(filePath, detectLanguage(filePath), text), allowFuzzy)
}

// Finds the tightest (innermost) heading section whose line range contains a symbol's [lineStart, lineEnd] (1-based, inclusive) -- mirrors enclosingSymbol's containment/tie-break approach in graph_commands.ts, but over heading ranges instead of symbol ranges. Returns null when the file has no heading structure enclosing the symbol, which is the common case for source files without markdown-style doc comments.
function parseForContaining(filePath: string, readFn?: (p: string) => string | null) {
  const text = readTextForSections(filePath, readFn)
  if (text === null) return null

  const language = refineLanguageByContent(filePath, detectLanguage(filePath), text)
  const { headers, kind } = findHeaders(text, language)
  if (headers.length === 0) return null
  return { headers, kind, lines: text.split('\n') }
}

/** A resolver for {@link findContainingSection} over many line ranges of one file: the file is read and its headers parsed on the first call only, so answering each withheld run of a long document costs a lookup instead of a full parse. */
export function containingSectionLocator(
  filePath: string,
  readFn?: (p: string) => string | null,
): (lineStart: number, lineEnd: number) => SectionResult | null {
  let parsed: ReturnType<typeof parseForContaining> | undefined
  return (lineStart, lineEnd) => {
    if (parsed === undefined) parsed = parseForContaining(filePath, readFn)
    return parsed === null ? null : containingSectionIn(parsed, lineStart, lineEnd)
  }
}

export function findContainingSection(
  filePath: string,
  lineStart: number,
  lineEnd: number,
  readFn?: (p: string) => string | null,
): SectionResult | null {
  return containingSectionLocator(filePath, readFn)(lineStart, lineEnd)
}

function containingSectionIn(
  { headers, kind, lines }: NonNullable<ReturnType<typeof parseForContaining>>,
  lineStart: number,
  lineEnd: number,
): SectionResult | null {
  let bestPos = -1
  let bestHeaderLine = -1
  for (let i = 0; i < headers.length; i++) {
    const header = headers[i]
    if (header === undefined) continue
    const endIndex = headerEndIndex(headers, kind, i, lines.length)
    const sectionLineStart = header.index + 1
    if (sectionLineStart <= lineStart && lineEnd <= endIndex) {
      if (header.index > bestHeaderLine) {
        bestHeaderLine = header.index
        bestPos = i
      }
    }
  }

  if (bestPos === -1) return null
  const result = buildSectionResult(headers, kind, lines, bestPos, null)
  if (result === null) return null
  const bestHeader = headers[bestPos]
  if (bestHeader === undefined) return result
  // A heading string alone is ambiguous when the document repeats it (e.g. two "## Fixed" entries under different releases): readSection/resolveHeaderPos always resolves a plain, ordinal-less spec to the FIRST such occurrence, so a pointer built from just header.heading here would silently name the wrong section whenever the containing one is not that first occurrence. Append the same `#<ordinal>` disambiguator resolveHeaderPos already understands, counted case-insensitively over exact matches in document order, exactly how it counts them.
  const target = bestHeader.heading.toLowerCase()
  const matches: number[] = []
  for (let i = 0; i < headers.length; i++) {
    const h = headers[i]
    if (h !== undefined && h.heading.toLowerCase() === target) matches.push(i)
  }
  if (matches.length <= 1) return result
  const ordinal = matches.indexOf(bestPos) + 1
  return { ...result, heading: `${bestHeader.heading}#${ordinal}` }
}

/** List every section heading in a file at all nesting levels, in document order. Returns an empty array when the file cannot be read or has no recognisable sections. */
export function listSections(filePath: string, readFn?: (p: string) => string | null): string[] {
  const text = readTextForSections(filePath, readFn)
  if (text === null) return []

  const language = refineLanguageByContent(filePath, detectLanguage(filePath), text)
  const { headers } = findHeaders(text, language)
  return headers.map((h) => h.heading)
}
