/** Line scanners for YAML quotes and TOML delimiters, shared by the section reader and the structured extractors. */

import { stripStringLiterals } from './languages/common.js'

// Mirrors ini_idx.ts's _detectOpenQuote: a value only opens a (possibly multi-line) quoted scalar when its leading non-whitespace char is a quote. A quote appearing later in the value - an apostrophe in a plain scalar (`title: It's working`), or a stray quote inside a trailing `#` comment - is never a delimiter and must not be scanned for parity, or a plain scalar with an interior apostrophe silently swallows every key after it until a matching quote happens to appear somewhere downstream.
export function yamlOpenQuoteAfter(line: string, startIdx: number): '"' | "'" | null {
  const value = line.slice(startIdx)
  const trimmed = value.replace(/^\s+/, '')
  const q = trimmed[0]
  if (q !== '"' && q !== "'") return null
  if (q === '"') {
    let j = 1
    while (j < trimmed.length) {
      if (trimmed[j] === '\\') { j += 2; continue }
      if (trimmed[j] === '"') return null
      j++
    }
    return '"'
  }
  let j = 1
  while (j < trimmed.length) {
    if (trimmed[j] === "'" && trimmed[j + 1] === "'") { j += 2; continue }
    if (trimmed[j] === "'") return null
    j++
  }
  return "'"
}

export function yamlLineClosesQuote(line: string, quote: '"' | "'"): boolean {
  let i = 0
  while (i < line.length) {
    if (quote === '"') {
      if (line[i] === '\\') { i += 2; continue }
      if (line[i] === '"') return true
    } else {
      if (line[i] === "'" && line[i + 1] === "'") { i += 2; continue }
      if (line[i] === "'") return true
    }
    i++
  }
  return false
}

// Multi-line TOML strings (`"""..."""` or `'''...'''`) can span many lines; text inside them (e.g. a description field quoting example TOML) must never be scanned for key/section syntax. Track whether a triple-quote span opened on an earlier line is still open across the loop, keyed by which delimiter opened it. The two delimiter styles' run counts cannot be tallied independently per line (e.g. via separate regex-match counts) -- only ONE style can be "open" at a time, so a """ string whose body happens to contain a ''' sequence (e.g. a description quoting example TOML syntax) must treat that ''' as inert text, not as its own independent open/close toggle. Counting each style's occurrences separately loses that positional relationship: an ODD number of ''' sequences sitting inertly inside an already-closed """..." span was wrongly read as opening a real multi-line literal string, desyncing every line after it until an unrelated ''' happened to appear later in the file. Scan the line once, left to right, tracking a single open-delimiter slot instead. Exported so the live section reader's TOML table finder (section_reader.ts) can share this exact state machine instead of re-implementing it and drifting out of sync with the indexer.
export function lineOpenDelimiterAfter(line: string, startIdx: number): string | null {
  let pos = startIdx
  let open: string | null = null
  for (;;) {
    if (open === null) {
      const dIdx = line.indexOf('"""', pos)
      const sIdx = line.indexOf("'''", pos)
      if (dIdx === -1 && sIdx === -1) return null
      if (dIdx !== -1 && (sIdx === -1 || dIdx <= sIdx)) {
        open = '"""'
        pos = dIdx + 3
      } else {
        open = "'''"
        pos = sIdx + 3
      }
    } else {
      const closeIdx = line.indexOf(open, pos)
      if (closeIdx === -1) return open
      open = null
      pos = closeIdx + 3
    }
  }
}

// A `#` outside a string starts a TOML comment, and comment prose carries no structure. Neither the triple-quote tracker nor the array-depth counter was comment-aware, so an ordinary note like `# TODO: handle [ nested extras` opened a phantom multi-line array that silently swallowed every table and key after it until an unrelated `]` happened to appear (a `'''` or `"""` inside a comment did the same via the delimiter tracker). Scans left to right tracking basic (`"`, backslash-escapable) and literal (`'`, no escapes) string state, so a `#` inside a value is never mistaken for a comment; a same-line `"""..."""` span stays protected by quote parity, and a span left open from an earlier line is consumed by the callers before this runs.
export function stripTomlComment(line: string): string {
  let inBasic = false
  let inLiteral = false
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]
    if (inBasic) {
      if (ch === '\\') i++
      else if (ch === '"') inBasic = false
      continue
    }
    if (inLiteral) {
      if (ch === "'") inLiteral = false
      continue
    }
    if (ch === '"') inBasic = true
    else if (ch === "'") inLiteral = true
    else if (ch === '#') return line.slice(0, i)
  }
  return line
}

// TOML arrays may legally span multiple physical lines (e.g. a matrix as an array of arrays, one row per line). A continuation row of such an array - especially a nested array-of-arrays row like `[1, 0, 0],` - starts with `[` and would otherwise be misread by the section regex as a new table header. Track the net bracket depth opened by an unclosed array so continuation lines are skipped from key/section matching entirely until the array actually closes. Brackets inside string literals are ignored (a quoted value like "a[b]" must never affect array depth). Exported for the same reason as lineOpenDelimiterAfter above.
export function tomlBracketDelta(line: string): number {
  const stripped = stripStringLiterals(line)
  let delta = 0
  for (const ch of stripped) {
    if (ch === '[') delta++
    else if (ch === ']') delta--
  }
  return delta
}
