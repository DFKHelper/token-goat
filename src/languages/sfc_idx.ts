/** Single-File-Component extractor for Vue (`.vue`), Svelte (`.svelte`), and Astro (`.astro`). None of these three have a maintained tree-sitter grammar as an npm dependency in this project, so this is a pure-regex adapter -- the same convention every other non-tree-sitter language here follows (see terraform_idx.ts, html.ts). The three formats share enough structure (a script-ish block of top-level JS/TS declarations + a markup region that may reference other components) that they share block-extraction and declaration-extraction helpers below, parameterized per format. Symbol kinds emitted (shared across all three formats for consistency -- see task discussion, "your call, but be consistent and document the choice"): `vue_component` / `svelte_component` / `astro_component` -- one per file, the whole-file span, named after the file's basename without extension. This is what makes `token-goat symbol MyComponent` findable at all for these files. `sfc_script_function` / `sfc_script_const` / `sfc_script_class` -- top-level declarations found directly in the script block (Vue/Svelte) or frontmatter fence (Astro). Shared kind names across all three formats rather than per-format kinds, since the declarations mean the same thing regardless of which SFC format they're declared in. Refs (not symbols): a `RefEntry` per template-level custom-element/component-tag reference (PascalCase for all three; additionally kebab-case-with-a-hyphen for Vue/Svelte, which both support that authoring convention). Plain lowercase HTML tags with no hyphen are never treated as component references. Known simplifications (documented, not accidental -- proportionate scope per the task): - Block extraction (`<script>`/`<template>`/`<style>`) is a non-greedy regex match to the FIRST matching close tag, not a real tag-depth counter. A `<template>` containing a nested, literal `<template>`/`</template>` pair (rare -- scoped-slot templates use `<template v-slot>`, not a second top-level `<template>` element) would mis-detect the block boundary. Mirrors the level of block-extraction simplicity already accepted elsewhere in this codebase (e.g. `maskHtmlNoise`'s `<script>` body regex). - Top-level declaration detection uses a brace counter to know when it's back at depth 0, not a real parser. The script is run through `blankJsStringLiterals` first, so braces inside single- AND multi-line string/template-literal spans are correctly ignored. A regex literal is copied through whole, so a quote, backtick or comment opener inside one opens nothing. What remains unhandled is a brace inside a regular-expression literal (`/[{]/`), which is rare enough to be out of proportionate scope, and can only ever under- or over-count depth inside a script block, never touch ref extraction or the whole-file component symbol. */

import * as path from 'node:path'

import type { RefEntry, SymbolEntry } from '../parser_types.js'
import {
  buildLineIndex,
  lineTextAt,
  makeLineSymbol,
  offsetToLine,
  regexLiteralEnd,
  scanQuotedStringEnd,
  startsRegexLiteral,
  stripJsComments,
  stripXmlComments,
} from './common.js'
import { pushAll, countContentLines } from '../util.js'

import { findElements } from './markup_scan.js'

export interface SfcResult {
  readonly symbols: SymbolEntry[]
  readonly refs: RefEntry[]
}

const MAX_SYMBOLS = 10_000 // raised from 500: see makeSymbolEmitter's own comment in common.ts for the measurement

function dedupe<T>(values: T[], key: (value: T) => string): T[] {
  const seen = new Set<string>()
  return values.filter((value) => {
    const id = key(value)
    if (seen.has(id)) return false
    seen.add(id)
    return true
  })
}

function finalize(symbols: SymbolEntry[], refs: RefEntry[]): SfcResult {
  return {
    symbols: dedupe(symbols, (s) => `${s.name}\0${s.kind}\0${s.lineStart}`).slice(0, MAX_SYMBOLS),
    refs: dedupe(refs, (r) => `${r.filePath}\0${r.name}\0${r.line}\0${r.col}`).slice(0, MAX_SYMBOLS),
  }
}

function componentName(filePath: string): string {
  const normalized = filePath.replaceAll('\\', '/')
  return path.posix.basename(normalized).replace(/\.[^.]+$/, '')
}

/** Blanks the CONTENT of JS/TS string and backtick-template-literal spans (each non-newline character replaced with a space; a real newline inside a backtick span is preserved as-is so line numbers stay in sync) -- same quote-tracking shape as `stripJsComments` above, but blanking string/template BODIES instead of passing them through untouched. `stripJsComments` deliberately leaves string/template content verbatim (its own doc: "leaving quoted-string and backtick template-literal spans untouched"), so a frontmatter script containing something like `` const sep = `\n---\n` `` -- a template literal whose escaped `\n` sequences are literal backslash-n characters, all on one physical line -- would still hand `detectAstroFrontmatter` a raw `---` substring inside that quoted span. This function is what actually neutralizes it; `detectAstroFrontmatter` runs both this and `stripJsComments` before its line-exact fence scan. */
function blankJsStringLiterals(content: string): string {
  let out = ''
  let i = 0
  const n = content.length
  let lastSig = -1
  let regexGiveUpUntil = -1
  while (i < n) {
    const ch = content[i]
    // A regex literal is copied whole, so a quote or backtick inside it opens no string; a start with no close on its line gives up for that line, which keeps the scan linear.
    if (ch === '/' && i >= regexGiveUpUntil && startsRegexLiteral(content, lastSig)) {
      const end = regexLiteralEnd(content, i)
      if (end > 0) {
        out += content.slice(i, end)
        lastSig = end - 1
        i = end
        continue
      }
      const eol = content.indexOf('\n', i)
      regexGiveUpUntil = eol < 0 ? n : eol
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      const j = scanQuotedStringEnd(content, i)
      out += content[i] + content.slice(i + 1, j).replace(/[^\n]/g, ' ')
      lastSig = j - 1
      i = j
      continue
    }
    if (!/\s/.test(ch ?? '')) lastSig = i
    out += ch
    i++
  }
  return out
}

// The last line of a type alias that starts at `startIdx`: the end `declarationEndIdx` finds, carried on while the line ends in `=`, `|` or `&` or the next non-blank line starts with `|` or `&`, so a union wrapped over lines keeps all its members.
function typeAliasEndIdx(blanked: readonly string[], startIdx: number, index: DepthIndex): number {
  let end = declarationEndIdx(blanked, startIdx, index)
  for (;;) {
    let k = end + 1
    while (k < blanked.length && (blanked[k] ?? '').trim() === '') k++
    if (k >= blanked.length) return end
    const next = (blanked[k] ?? '').trimStart()
    // A line that starts another declaration is never the rest of this one, so a run of `type A =` lines costs each its own line.
    if (startsDeclaration(next)) return end
    if (!/[=|&]\s*$/.test(blanked[end] ?? '') && !/^[|&]/.test(next)) return end
    end = declarationEndIdx(blanked, k, index)
  }
}

function startsDeclaration(trimmed: string): boolean {
  return FUNC_DECL_RE.test(trimmed) || CONST_DECL_RE.test(trimmed) || CLASS_DECL_RE.test(trimmed) || TYPE_DECL_RE.test(trimmed)
}

/** The bracket depth after each line (`prefix[i]` is the depth before line i), and for each position the first later position of strictly smaller depth. Built once per script, so finding where a declaration closes costs its first line's brackets, not the rest of the script. */
interface DepthIndex {
  readonly prefix: Int32Array
  readonly lower: Int32Array
}

function buildDepthIndex(blanked: readonly string[]): DepthIndex {
  const n = blanked.length
  const prefix = new Int32Array(n + 1)
  for (let i = 0; i < n; i++) {
    let depth = prefix[i]!
    for (const ch of blanked[i] ?? '') {
      if (ch === '(' || ch === '[' || ch === '{') depth++
      else if (ch === ')' || ch === ']' || ch === '}') depth--
    }
    prefix[i + 1] = depth
  }
  const lower = new Int32Array(n + 1).fill(-1)
  const stack: number[] = []
  for (let t = n; t >= 0; t--) {
    while (stack.length > 0 && prefix[stack[stack.length - 1]!]! >= prefix[t]!) stack.pop()
    lower[t] = stack.length > 0 ? stack[stack.length - 1]! : -1
    stack.push(t)
  }
  return { prefix, lower }
}

/** The first position `t >= from` whose depth is at most `limit`, or -1. Each jump lands on a strictly smaller depth, so it takes at most as many steps as the depth at `from` exceeds `limit`. */
function firstAtOrBelow(index: DepthIndex, from: number, limit: number): number {
  let t = from
  while (t >= 0 && t < index.prefix.length && index.prefix[t]! > limit) t = index.lower[t]!
  return t >= 0 && t < index.prefix.length ? t : -1
}

// Top-level (depth-0) declaration matchers. Only genuinely top-level `function`/`const`/`class` declarations, optionally `export`ed/`default`-exported -- no attempt at Vue Options API (`methods: { ... }`) member extraction, per task scope.
const FUNC_DECL_RE = /^(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s*\*?\s+([A-Za-z_$][\w$]*)/
const CONST_DECL_RE = /^(?:export\s+)?const\s+([A-Za-z_$][\w$]*)\s*[:=]/
const CLASS_DECL_RE = /^(?:export\s+)?(?:default\s+)?(?:abstract\s+)?class\s+(?!extends\b)([A-Za-z_$][\w$]*)/
// An interface or enum, whose name is followed by `{`, `<`, `extends` or the end of the line (an Allman brace), and a type alias, whose name is followed by `=` or `<`: `type = 5`, `type Value` and `enumerate()` are no declaration.
const TYPE_DECL_RE = /^(?:export\s+)?(?:default\s+)?(?:declare\s+)?(?:(?:const\s+)?(interface|enum)\s+([A-Za-z_$][\w$]*)\s*(?:[{<]|extends\b|$)|(type)\s+([A-Za-z_$][\w$]*)\s*[<=])/
// A nameless `export default` function, class or arrow, indexed as `default` the way extractTsJsSymbols indexes it in a .ts/.js file. Tried only after the named matchers above, so `export default function named()` keeps its name; group 1 is set for a class.
const ANONYMOUS_DEFAULT_RE = /^export\s+default\s+(?:async\s+)?(?:function\b|(class)\b|(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>)/
// A nameless `export default` options object or factory call (`export default {`, `export default defineComponent({`), indexed as a `default` const. Tried after the arrow match, so `export default x => x` stays a function; a bare `export default foo` matches neither and defines nothing here.
const DEFAULT_VALUE_RE = /^export\s+default\s+(?:\{|[A-Za-z_$][\w$.]*\s*\()/

// Last (1-indexed, script-relative) line of the declaration that starts at `startIdx` (0-indexed) in the string-and-comment-blanked `blanked` lines: the first line where every ( [ { opened since the start is closed again. A declaration that opens nothing, `const x = ref(0)`, ends on its own line, so a following statement's braces can never stretch it (the no-semicolon style has no `;` to stop a forward search). A signature whose `{` sits alone on the next line (Allman) still reaches its body.
function declarationEndIdx(blanked: readonly string[], startIdx: number, index: DepthIndex): number {
  const base = index.prefix[startIdx]!
  let closed = firstAtOrBelow(index, startIdx + 1, base)
  if (closed < 0) return startIdx
  if (closed - 1 === startIdx) {
    let k = startIdx + 1
    while (k < blanked.length && (blanked[k] ?? '').trim() === '') k++
    if ((blanked[k] ?? '').trimStart().startsWith('{')) {
      closed = firstAtOrBelow(index, k + 1, base)
      if (closed < 0) return startIdx
    }
  }
  return closed - 1
}

export function extractTopLevelDeclarations(
  scriptContent: string,
  filePath: string,
  startLine: number,
): SymbolEntry[] {
  const symbols: SymbolEntry[] = []
  const commentFree = stripJsComments(scriptContent)
  // Blank string/template-literal BODIES across the whole script before splitting, so a brace inside a multi-line backtick template literal never moves the depth counter and a declaration-shaped line inside one is never indexed as a real declaration. The per-line stripStringLiterals this used to call cannot see that a backtick span opened on an earlier line, so an unbalanced `{` inside one pinned depth above 0 and silently dropped every later top-level declaration.
  const lines = blankJsStringLiterals(commentFree).split('\n')
  const rawLines = scriptContent.split('\n')
  let depth = 0
  const depthIndex = buildDepthIndex(lines)
  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i] ?? ''
    const trimmed = rawLine.trimStart()
    if (depth === 0 && trimmed) {
      const line = startLine + i
      const fm = FUNC_DECL_RE.exec(trimmed)
      const cm = fm ? null : CONST_DECL_RE.exec(trimmed)
      const clm = fm || cm ? null : CLASS_DECL_RE.exec(trimmed)
      const tm = fm || cm || clm ? null : TYPE_DECL_RE.exec(trimmed)
      const am = fm || cm || clm || tm ? null : ANONYMOUS_DEFAULT_RE.exec(trimmed)
      const dm = fm || cm || clm || tm || am ? null : DEFAULT_VALUE_RE.exec(trimmed)
      const typeKind = tm ? (tm[1] ?? 'type') : undefined
      const name = fm?.[1] ?? cm?.[1] ?? clm?.[1] ?? tm?.[2] ?? tm?.[4] ?? (am || dm ? 'default' : undefined)
      if (name) {
        const kind = typeKind ?? (fm || (am && am[1] === undefined) ? 'sfc_script_function' : cm || dm ? 'sfc_script_const' : 'sfc_script_class')
        const sym = makeLineSymbol(filePath, name, kind, line)
        const endIdx = typeKind === 'type' ? typeAliasEndIdx(lines, i, depthIndex) : declarationEndIdx(lines, i, depthIndex)
        symbols.push(endIdx > i ? { ...sym, lineEnd: startLine + endIdx, body: rawLines.slice(i, endIdx + 1).join('\n') } : sym)
      }
    }
    depth += (rawLine.match(/\{/g) ?? []).length - (rawLine.match(/\}/g) ?? []).length
  }
  return symbols
}

// PascalCase tags are treated as component refs for all three formats; kebab-case-with-a-hyphen tags additionally count for Vue/Svelte (both support that authoring convention). A plain lowercase tag with no hyphen (`<div>`, `<button>`) is never a component reference.
const OPEN_TAG_RE = /<\s*([A-Za-z][\w.:-]*)\b/g

function isComponentTag(tag: string, allowKebab: boolean): boolean {
  if (/^[A-Z]/.test(tag)) return true
  if (allowKebab && /^[a-z][\w.:]*-/.test(tag)) return true
  return false
}

function extractComponentRefs(
  markup: string,
  filePath: string,
  startLine: number,
  allowKebab: boolean,
): RefEntry[] {
  const refs: RefEntry[] = []
  // One index over the block, reused by every match. Recomputing a line number by slicing from character 0, and its text by splitting the whole block, costs the block once per match: quadratic on a generated single-line template.
  const lineIndex = buildLineIndex(markup)
  for (const m of markup.matchAll(OPEN_TAG_RE)) {
    const tag = m[1] ?? ''
    if (!tag || !isComponentTag(tag, allowKebab)) continue
    const offset = m.index ?? 0
    const relLine = offsetToLine(lineIndex, offset)
    const line = startLine - 1 + relLine
    refs.push({ filePath, name: tag, line, col: 0, context: lineTextAt(markup, lineIndex, relLine) })
  }
  return refs
}

/** One `<tag ...>...</tag>` block found by {@link extractTagBlocks}. */
interface TagBlock {
  readonly content: string
  /** 1-indexed line of the first character after the opening tag's `>`. */
  readonly contentStartLine: number
  /** Offset of the full match's start/end in the original (unmasked) content, for masking. */
  readonly matchStart: number
  readonly matchEnd: number
}

/** Finds every top-level `<tag ...>...</tag>` block for a fixed tag name (`script`/`style`/ `template`; no regex metacharacters, safe to interpolate). Non-greedy to the first matching close tag -- see the "known simplifications" module doc comment for why that's an accepted limitation here. `lineIndex` must be built from the same `content` this runs against so `contentStartLine` lines up. */
export function extractTagBlocks(content: string, lineIndex: readonly number[], tag: string): TagBlock[] {
  // Match against a string-blanked view so a literal closing tag inside a JS/TS string or template literal in the block's own body (e.g. `document.write('</script>')`) cannot end the match early; blanking preserves length and newlines, so every offset below still applies unchanged to the real `content`.
  const masked = blankJsStringLiterals(content)
  // Scanned for a close tag once per block, not by one regex with a lazy body: that body re-read the rest of the file from every open tag that never closed, so a file of n unclosed `<script` starts cost n squared. The scan stops at the first open tag with no close, since no later one has a close either.
  const blocks: TagBlock[] = []
  for (const el of findElements(masked, new RegExp(`<${tag}\\b`, 'gi'), new RegExp(`<\\/${tag}\\s*>`, 'gi'))) {
    const innerStart = el.bodyEnd - el.body.length
    blocks.push({
      content: content.slice(innerStart, el.bodyEnd),
      contentStartLine: offsetToLine(lineIndex, innerStart),
      matchStart: el.start,
      matchEnd: el.end,
    })
  }
  return blocks
}

/** Blanks the given `[start, end)` offset spans in `content` to spaces (newlines kept in place), so subsequent line-number math against the result stays valid -- same masking discipline as `maskHtmlNoise`/`maskHeredocs`, generalized to arbitrary offset spans instead of a fixed regex. */
function maskSpans(content: string, spans: ReadonlyArray<readonly [number, number]>): string {
  const chars = content.split('')
  for (const [start, end] of spans) {
    for (let i = start; i < end && i < chars.length; i++) {
      if (chars[i] !== '\n') chars[i] = ' '
    }
  }
  return chars.join('')
}

/** The whole-file component symbol, as a list so an empty file can yield none. A file with no lines has no component to point at: emitting one anyway gave it `lineStart: 1, lineEnd: 0`, a backwards span that reached the database and printed to the reader as `Empty.vue:1-0`. Every other language emits nothing for empty content, and so does this now. */
function componentSymbols(filePath: string, name: string, kind: string, totalLines: number): SymbolEntry[] {
  if (totalLines < 1) return []
  return [{ filePath, name, kind, lineStart: 1, lineEnd: totalLines, body: '', docstring: '', parent: '' }]
}

// --------------------------------------------------------------------------- Vue (.vue) ---------------------------------------------------------------------------

/** Vue SFC: explicit `<script>`/`<script setup>` block(s), explicit `<template>` block, and explicit `<style>` block(s) (ignored here beyond not scanning them -- they're simply never visited since only `<script>`/`<template>` blocks are extracted by name). */
export function extractVue(content: string, filePath: string): SfcResult {
  const totalLines = countContentLines(content)
  const lineIndex = buildLineIndex(content)
  const name = componentName(filePath)
  const symbols: SymbolEntry[] = componentSymbols(filePath, name, 'vue_component', totalLines)
  const refs: RefEntry[] = []

  for (const block of extractTagBlocks(content, lineIndex, 'script')) {
    pushAll(symbols, extractTopLevelDeclarations(block.content, filePath, block.contentStartLine))
  }

  for (const block of extractTagBlocks(content, lineIndex, 'template')) {
    const markup = stripXmlComments(block.content)
    pushAll(refs, extractComponentRefs(markup, filePath, block.contentStartLine, true))
  }

  return finalize(symbols, refs)
}

// --------------------------------------------------------------------------- Svelte (.svelte) ---------------------------------------------------------------------------

/** Svelte component: explicit `<script>` (optionally `context="module"`) and `<style>` blocks, but the template is NOT wrapped in a tag -- it's everything else in the file. Modeled as "the whole file with `<script>...</script>` and `<style>...</style>` spans masked to blank lines" (mirrors `maskHtmlNoise`'s masking discipline). */
export function extractSvelte(content: string, filePath: string): SfcResult {
  const totalLines = countContentLines(content)
  const lineIndex = buildLineIndex(content)
  const name = componentName(filePath)
  const symbols: SymbolEntry[] = componentSymbols(filePath, name, 'svelte_component', totalLines)
  const refs: RefEntry[] = []

  const scriptBlocks = extractTagBlocks(content, lineIndex, 'script')
  for (const block of scriptBlocks) {
    pushAll(symbols, extractTopLevelDeclarations(block.content, filePath, block.contentStartLine))
  }

  const styleBlocks = extractTagBlocks(content, lineIndex, 'style')
  const spans: Array<readonly [number, number]> = [...scriptBlocks, ...styleBlocks].map((b) => [
    b.matchStart,
    b.matchEnd,
  ])
  const markup = stripXmlComments(maskSpans(content, spans))
  pushAll(refs, extractComponentRefs(markup, filePath, 1, true))

  return finalize(symbols, refs)
}

// --------------------------------------------------------------------------- Astro (.astro) ---------------------------------------------------------------------------

interface AstroFrontmatter {
  /** 0-indexed line of the opening `---` fence. */
  readonly openLine: number
  /** 0-indexed line of the closing `---` fence. */
  readonly closeLine: number
}

/** Detects Astro's leading `---\n...\n---` frontmatter fence. Only recognized when the opening `---` is the very first non-whitespace content of the file (at most one leading blank line skipped) -- a `---` appearing later in the markup body must never be misdetected as frontmatter. */
function detectAstroFrontmatter(content: string): AstroFrontmatter | null {
  const lines = content.split('\n')
  let openLine = 0
  if ((lines[0] ?? '').trim() === '') openLine = 1
  const fenceLine = lines[openLine]
  if (fenceLine === undefined || fenceLine.replace(/\r$/, '') !== '---') return null
  // Blank comment text and string/template-literal bodies before scanning for the closing fence, so a `---`-shaped line that only exists inside the frontmatter script's own comment or string/template literal is never mistaken for the real closing `---` (see blankJsStringLiterals's doc for the concrete repro this guards against).
  const masked = blankJsStringLiterals(stripJsComments(content)).split('\n')
  for (let j = openLine + 1; j < lines.length; j++) {
    if ((masked[j] ?? '').replace(/\r$/, '') === '---') {
      return { openLine, closeLine: j }
    }
  }
  return null
}

/** Astro component: a leading `---` frontmatter fence of plain TS/JS (Astro's defining syntax -- NOT wrapped in `<script>` tags) followed by JSX-like markup. `<style>` tags in the markup are masked out the same way Vue's are (never scanned for refs), matching "extract that the same way Vue does if you have time" from the task; no `<script>` special-casing beyond the frontmatter fence itself is needed for Astro. */
export function extractAstro(content: string, filePath: string): SfcResult {
  const totalLines = countContentLines(content)
  const lineIndex = buildLineIndex(content)
  const name = componentName(filePath)
  const symbols: SymbolEntry[] = componentSymbols(filePath, name, 'astro_component', totalLines)
  const refs: RefEntry[] = []

  const lines = content.split('\n')
  const fm = detectAstroFrontmatter(content)
  const spans: Array<readonly [number, number]> = []

  if (fm) {
    const frontmatterContent = lines.slice(fm.openLine + 1, fm.closeLine).join('\n')
    const contentStartLine = fm.openLine + 2
    pushAll(symbols, extractTopLevelDeclarations(frontmatterContent, filePath, contentStartLine))

    // Mask the whole frontmatter fence (both `---` lines and everything between) out of the markup pass below, by offset, so frontmatter code is never scanned for component refs.
    const fenceStartOffset = lineIndex[fm.openLine] ?? 0
    const fenceEndOffset = lineIndex[fm.closeLine + 1] ?? content.length
    spans.push([fenceStartOffset, fenceEndOffset])
  }

  const styleBlocks = extractTagBlocks(content, lineIndex, 'style')
  for (const block of styleBlocks) spans.push([block.matchStart, block.matchEnd])

  const markup = stripXmlComments(maskSpans(content, spans))
  pushAll(refs, extractComponentRefs(markup, filePath, 1, false))

  return finalize(symbols, refs)
}
