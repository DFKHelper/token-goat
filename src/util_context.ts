/** Source context window building and rendering. */

import { readFileSync } from 'node:fs'

import { redactIfDotenv } from './dotenv_redact.js'
import { decodeSource } from './encoding.js'
import { redactReadText } from './fence_cap.js'
import { indexedSourceText } from './indexed_source.js'
import { displaySafeText } from './paths.js'
import { assertReadAllowed } from './read_deny.js'

/** One line of a source-context window: its 1-indexed line number and verbatim text. */
export interface SourceContextLine {
  readonly line: number
  readonly text: string
}

/** The source lines within `contextLines` of `line` in `absPath`, redacted whole; null if none can be shown. */
export function buildContextWindow(absPath: string, line: number, contextLines: number): SourceContextLine[] | null {
  if (!Number.isFinite(contextLines) || contextLines <= 0) return null
  let text: string
  try {
    // A file the host denies, or a settings loader that throws, yields no window rather than its text.
    assertReadAllowed(absPath)
    text = redactReadText(redactIfDotenv(absPath, indexedSourceText(absPath, decodeSource(readFileSync(absPath)))))
  } catch {
    return null
  }
  const lines = text.split(/\r?\n/)
  const idx = line - 1
  if (idx < 0 || idx >= lines.length) return null
  const start = Math.max(0, idx - contextLines)
  const end = Math.min(lines.length - 1, idx + contextLines)
  const out: SourceContextLine[] = []
  for (let i = start; i <= end; i++) out.push({ line: i + 1, text: lines[i] ?? '' })
  return out
}

/** Render a context window in `grep`'s established form: the matched line as `file:N: text` (plus `matchSuffix`), every surrounding line as `file-N- text`. */
export function renderContextWindow(
  displayFile: string,
  matchLine: number,
  window: readonly SourceContextLine[],
  matchSuffix = '',
  indent = '',
): string[] {
  const shown = displaySafeText(displayFile)
  return window.map((c) =>
    c.line === matchLine
      ? `${indent}${shown}:${c.line}: ${c.text}${matchSuffix}`
      : `${indent}${shown}-${c.line}- ${c.text}`,
  )
}

/** One match of a single-file `grep`: its line, text, tag and optional `-C` window. */
export interface SingleFileHit {
  line: number
  text: string
  suffix: string
  context?: readonly SourceContextLine[]
}

/** Render a single-file `grep` as the path once, then `N: text` for a match and `N- text` for a context line, each source line once in line order even where windows overlap (a match wins over the same line as context). */
export function renderSingleFileHits(displayFile: string, hits: readonly SingleFileHit[]): string[] {
  const rows = new Map<number, { text: string; match: boolean }>()
  for (const hit of hits) {
    for (const c of hit.context ?? []) {
      if (c.line !== hit.line && !rows.has(c.line)) rows.set(c.line, { text: c.text, match: false })
    }
    rows.set(hit.line, { text: `${hit.text}${hit.suffix}`, match: true })
  }
  const out = [displaySafeText(displayFile)]
  for (const line of [...rows.keys()].sort((a, b) => a - b)) {
    const row = rows.get(line) as { text: string; match: boolean }
    out.push(`${line}${row.match ? ':' : '-'} ${row.text}`)
  }
  return out
}
