/** Terraform / HCL (.tf, .tfvars, .hcl) extractor. Extracts resource, data, variable, output, module, provider, and locals blocks as symbols, named after Terraform's own addressing convention (`aws_instance.web`, `data.aws_ami.ubuntu`, `var.region`, ...) so `token-goat symbol`/`read`/`outline`/`skeleton` work on Terraform files the same way they do on any other language. No tree-sitter-hcl grammar exists as a maintained npm dependency, and HCL's block syntax (`keyword "label" "label" { ... }`) is regular enough that a brace-counting regex adapter -- the same pattern already used for languages without a bundled grammar, e.g. proto_idx.ts's message/enum/service extraction -- is proportionate. Pure-regex; no tree-sitter. */

import type { SymbolEntry } from '../parser_types.js'
import type { MiniSection } from './common.js'
import {
  assignFlatEndLines,
  buildLineIndex,
  makeSymbolEmitter,
  offsetToLine,
  propagateEndLinesToSymbols,
} from './common.js'
import { findMatchingBraceEndLine } from './brace_spans.js'
import { countContentLines } from '../util.js'

const MAX_SYMBOLS = 10_000 // raised from 500: see makeSymbolEmitter's own comment in common.ts for the measurement
const MAX_HEADING_LEN = 120

// HCL heredocs (`<<EOF ... EOF` / `<<-EOF ... EOF`) can legally contain brace characters, quote characters, and `#`/`//`/`/* */`-looking text in their body (e.g. an embedded JSON or shell snippet). None of that is real HCL syntax, so it must never reach the comment-stripping or brace-counting passes below -- if it did, an unbalanced `"` or `{` inside the heredoc body would desync quote/brace tracking for the rest of the file, mis-parenting every symbol after it (the same class of bug previously fixed for other regex adapters' brace counters). Masking runs first, on the raw content, and blanks each body line to spaces (never removing the line itself) so line numbers stay correct for everything downstream.
const HEREDOC_START_RE = /<<-?([A-Za-z_][A-Za-z0-9_]*)/y

// limit: the holes of one quoted string are read up to this many characters in all and nested no deeper than HOLE_MAX_DEPTH; revisit-when: a real template is longer or deeper.
const HOLE_MAX_CHARS = 4096
const HOLE_MAX_DEPTH = 16

/** The index just past the `}` that closes a template hole whose body starts at `from`, or -1 when it does not close within the bound. Quoted strings inside the hole may hold braces and further holes. */
function holeEnd(text: string, from: number, depth: number, budget: { left: number }): number {
  if (depth > HOLE_MAX_DEPTH) return -1
  let braces = 1
  let j = from
  while (j < text.length && budget.left > 0) {
    const c = text.charAt(j)
    if (c === '"') {
      const end = quotedEnd(text, j, depth + 1, budget)
      budget.left -= end - j
      j = end
      continue
    }
    budget.left--
    if (c === '{') braces++
    else if (c === '}' && --braces === 0) return j + 1
    j++
  }
  return -1
}

/** The index just past a quoted HCL string that starts at `start`: an escape, `$${` and `%%{` stay literal, and a `${...}` or `%{...}` hole is skipped whole so a quote inside it does not end the string. A hole that does not close ends the string at the line break, as before. */
function quotedEnd(text: string, start: number, depth = 0, budget = { left: HOLE_MAX_CHARS }): number {
  const n = text.length
  let j = start + 1
  while (j < n) {
    const c = text.charAt(j)
    if (c === '\\' && j + 1 < n) {
      j += 2
      continue
    }
    if (c === '"') return j + 1
    if (c === '\n') return j + 1
    if ((c === '$' || c === '%') && text.charAt(j + 1) === c && text.charAt(j + 2) === '{') {
      j += 3
      continue
    }
    if ((c === '$' || c === '%') && text.charAt(j + 1) === '{') {
      const end = holeEnd(text, j + 2, depth, budget)
      if (end > 0) {
        j = end
        continue
      }
    }
    j++
  }
  return n
}

/** The heredoc terminator a line opens, or null; an opener inside a quoted string or a `#`, `//` or slash-star comment opens nothing. `inBlock` carries an open slash-star comment across lines. */
function heredocOpener(line: string, state: { inBlock: boolean }): string | null {
  let i = 0
  while (i < line.length) {
    if (state.inBlock) {
      const close = line.indexOf('*/', i)
      if (close < 0) return null
      i = close + 2
      state.inBlock = false
      continue
    }
    const c = line.charAt(i)
    if (c === '"') {
      i = quotedEnd(line, i)
      continue
    }
    if (c === '#' || (c === '/' && line.charAt(i + 1) === '/')) return null
    if (c === '/' && line.charAt(i + 1) === '*') {
      state.inBlock = true
      i += 2
      continue
    }
    if (c === '<' && line.charAt(i + 1) === '<') {
      HEREDOC_START_RE.lastIndex = i
      const m = HEREDOC_START_RE.exec(line)
      if (m) return m[1] ?? null
    }
    i++
  }
  return null
}

function maskHeredocs(text: string): string {
  const lines = text.split('\n')
  let terminator: string | null = null
  const state = { inBlock: false }
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (line === undefined) continue
    if (terminator !== null) {
      if (line.trim() === terminator) {
        terminator = null
      } else {
        lines[i] = ' '.repeat(line.length)
      }
      continue
    }
    terminator = heredocOpener(line, state)
  }
  return lines.join('\n')
}

// One left-to-right pass for all three HCL comment styles, so a `/*` inside a `#` or `//` comment opens nothing; quoted strings are copied through so `//` in a URL is data.
function stripComments(text: string): string {
  let out = ''
  let i = 0
  while (i < text.length) {
    const ch = text.charAt(i)
    if (ch === '"') {
      const end = quotedEnd(text, i)
      out += text.slice(i, end)
      i = end
    } else if (ch === '#' || (ch === '/' && text.charAt(i + 1) === '/')) {
      const eol = text.indexOf('\n', i)
      const end = eol === -1 ? text.length : eol
      out += ' '.repeat(end - i)
      i = end
    } else if (ch === '/' && text.charAt(i + 1) === '*') {
      const close = text.indexOf('*/', i + 2)
      const end = close === -1 ? text.length : close + 2
      out += text.slice(i, end).replace(/[^\n]/g, ' ')
      i = end
    } else {
      out += ch
      i++
    }
  }
  return out
}

// Top-level two-labeled blocks: resource "type" "name" { and data "type" "name" {
const RESOURCE_RE = /^[ \t]*resource\s+"([^"]*)"\s+"([^"]*)"\s*\{/gm
const DATA_RE = /^[ \t]*data\s+"([^"]*)"\s+"([^"]*)"\s*\{/gm

// Top-level single-labeled blocks: variable "name" {, output "name" {, module "name" {, provider "name" {
const VARIABLE_RE = /^[ \t]*variable\s+"([^"]*)"\s*\{/gm
const OUTPUT_RE = /^[ \t]*output\s+"([^"]*)"\s*\{/gm
const MODULE_RE = /^[ \t]*module\s+"([^"]*)"\s*\{/gm
const PROVIDER_RE = /^[ \t]*provider\s+"([^"]*)"\s*\{/gm
// `check "name" {` (Terraform 1.5, Checks) and `ephemeral "type" "name" {` (Terraform 1.10, Ephemeral resources) are top-level labeled blocks that Terraform addresses as `check.name` and `ephemeral.type.name`; neither was matched, so both were absent from the index.
const CHECK_RE = /^[ \t]*check\s+"([^"]*)"\s*\{/gm
const EPHEMERAL_RE = /^[ \t]*ephemeral\s+"([^"]*)"\s+"([^"]*)"\s*\{/gm
// `import {` (1.5), `moved {` (1.1) and `removed {` (1.7) are top-level refactoring blocks with no label, indexed one symbol per block the same way as locals below.
const UNLABELED_REFACTOR_RE = /^[ \t]*(import|moved|removed)\s*\{/gm

// locals { } -- unlabeled; extracted as a single `locals` symbol per block rather than one symbol per assignment inside it (simpler MVP scope, still enough for symbol/read/outline).
const LOCALS_RE = /^[ \t]*locals\s*\{/gm

// terraform { } -- the settings block (required_version, required_providers, backend, cloud), unlabeled just like locals { } above. Present in virtually every real root module, but had no extraction at all until this fix -- unlike locals, it was completely invisible to symbol/outline/skeleton rather than merely under-detailed.
const TERRAFORM_SETTINGS_RE = /^[ \t]*terraform\s*\{/gm

// resource/data/variable/output/module/provider/locals blocks can all contain nested sub-blocks (a resource's `lifecycle { ... }` or `dynamic "..." { ... }`, a provider's nested alias config, ...). The shared assignFlatEndLines/propagateEndLinesToSymbols helpers only do flat "ends where the next section starts" propagation, which truncates an outer block's end to right before its first nested child. Each regex above ends with `\{`, so its offset is known -- find the true matching closing brace instead, via findMatchingBraceEndLine in common.ts (same approach as proto_idx.ts's block extraction).

interface BlockMatch {
  readonly name: string
  readonly kind: string
  readonly matchIndex: number
  readonly openBraceOffsetFromMatchStart: number
}

function collectTwoLabel(
  re: RegExp,
  stripped: string,
  kind: string,
  nameFor: (type: string, label: string) => string,
): BlockMatch[] {
  const out: BlockMatch[] = []
  for (const m of stripped.matchAll(re)) {
    const type = m[1]?.trim() ?? ''
    const label = m[2]?.trim() ?? ''
    if (!type || !label) continue
    out.push({
      name: nameFor(type, label),
      kind,
      matchIndex: m.index ?? 0,
      openBraceOffsetFromMatchStart: m[0].length - 1,
    })
  }
  return out
}

function collectOneLabel(
  re: RegExp,
  stripped: string,
  kind: string,
  nameFor: (label: string) => string,
): BlockMatch[] {
  const out: BlockMatch[] = []
  for (const m of stripped.matchAll(re)) {
    const label = m[1]?.trim() ?? ''
    if (!label) continue
    out.push({
      name: nameFor(label),
      kind,
      matchIndex: m.index ?? 0,
      openBraceOffsetFromMatchStart: m[0].length - 1,
    })
  }
  return out
}

export function extractTerraform(content: string, filePath: string): SymbolEntry[] {
  const symbols: SymbolEntry[] = []
  const sections: MiniSection[] = []
  const seen = new Set<string>()
  const emit = makeSymbolEmitter(symbols, sections, seen, filePath, MAX_SYMBOLS, MAX_HEADING_LEN)

  const stripped = stripComments(maskHeredocs(content))
  const totalLines = countContentLines(content)
  const lineIndex = buildLineIndex(stripped)

  const blockEndLines = new Map<string, number>()

  const matches: BlockMatch[] = [
    ...collectTwoLabel(RESOURCE_RE, stripped, 'tf_resource', (type, label) => `${type}.${label}`),
    ...collectTwoLabel(DATA_RE, stripped, 'tf_data', (type, label) => `data.${type}.${label}`),
    ...collectOneLabel(VARIABLE_RE, stripped, 'tf_variable', (label) => `var.${label}`),
    ...collectOneLabel(OUTPUT_RE, stripped, 'tf_output', (label) => `output.${label}`),
    ...collectOneLabel(MODULE_RE, stripped, 'tf_module', (label) => `module.${label}`),
    ...collectOneLabel(PROVIDER_RE, stripped, 'tf_provider', (label) => `provider.${label}`),
    ...collectOneLabel(CHECK_RE, stripped, 'tf_check', (label) => `check.${label}`),
    ...collectTwoLabel(EPHEMERAL_RE, stripped, 'tf_ephemeral', (type, label) => `ephemeral.${type}.${label}`),
  ]

  for (const m of stripped.matchAll(UNLABELED_REFACTOR_RE)) {
    const keyword = m[1] ?? ''
    matches.push({
      name: keyword,
      kind: `tf_${keyword}`,
      matchIndex: m.index ?? 0,
      openBraceOffsetFromMatchStart: m[0].length - 1,
    })
  }

  for (const m of stripped.matchAll(LOCALS_RE)) {
    matches.push({
      name: 'locals',
      kind: 'tf_locals',
      matchIndex: m.index ?? 0,
      openBraceOffsetFromMatchStart: m[0].length - 1,
    })
  }

  for (const m of stripped.matchAll(TERRAFORM_SETTINGS_RE)) {
    matches.push({
      name: 'terraform',
      kind: 'tf_settings',
      matchIndex: m.index ?? 0,
      openBraceOffsetFromMatchStart: m[0].length - 1,
    })
  }

  for (const bm of matches) {
    const line = offsetToLine(lineIndex, bm.matchIndex)
    const openBraceIndex = bm.matchIndex + bm.openBraceOffsetFromMatchStart
    const endLine = findMatchingBraceEndLine(stripped, openBraceIndex, totalLines, lineIndex)
    blockEndLines.set(`${bm.name}\0${bm.kind}\0${line}`, endLine)
    emit(bm.name, bm.kind, line)
  }

  sections.sort((a, b) => a.line - b.line)
  assignFlatEndLines(sections, totalLines)
  const withFlatEnds = propagateEndLinesToSymbols(symbols, sections)

  // makeSymbolEmitter's dedupe key is (name, kind, line) (see its own comment on why kind must be included), so the true-brace-end lookup keys the same way.
  return withFlatEnds.map((sym) => {
    const braceEndLine = blockEndLines.get(`${sym.name}\0${sym.kind}\0${sym.lineStart}`)
    return braceEndLine !== undefined && braceEndLine !== sym.lineEnd
      ? { ...sym, lineEnd: braceEndLine }
      : sym
  })
}
