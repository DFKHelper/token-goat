import * as fs from 'fs'
import { redactIfDotenv } from './dotenv_redact.js'
import { redactReadText } from './fence_cap.js'
import { FILTERS } from './filters.js'
import { assertReadAllowed } from './read_deny.js'
import { displaySafeText, displaySafeJson } from './paths.js'
import { decodeSource, requireNonNegativeStrictInt } from './util.js'

const VOLATILE_SUBS: Array<{ re: RegExp; placeholder: string }> = [
  { re: /\b\d{1,2}:\d{2}:\d{2}(?:\.\d+)?\b/g, placeholder: '[HH:MM:SS]' },
  { re: /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, placeholder: '[UUID]' },
  { re: /\b(?:\d{1,3}\.){3}\d{1,3}\b/g, placeholder: '[IP]' },
  { re: /\b[0-9a-f]{8,}\b/g, placeholder: '[HEX]' },
  { re: /(?<![A-Za-z0-9_])\d+(?![A-Za-z0-9_])/g, placeholder: '[N]' },
]

function normalizeVolatile(line: string): string {
  let out = line
  for (const sub of VOLATILE_SUBS) {
    out = out.replace(sub.re, sub.placeholder)
  }
  return out
}

interface FoldedLine {
  text: string
  count: number
}

const MAX_FOLD_REPEATS_KEYS = 20_000

// Progress filters whose dropped lines are still kept when they name a failure; the leading word alone does not make a line progress.
const KEEP_FAILURE_FILTERS = new Set(['pip-download', 'cargo-progress'])
const NAMES_FAILURE = /\b(?:errors?|failed|failures?|fatal|panicked|cannot|could not|unable to|denied|timed out|refused)\b/i

function applyFiltersAndFold(lines: string[], noNormalize: boolean, foldRepeats: boolean): { folded: FoldedLine[]; dropped: number } {
  const folded: FoldedLine[] = []
  let dropped = 0
  const keyIndex = foldRepeats ? new Map<string, number>() : null
  let prevKey: string | null = null
  let lastText = ''
  let count = 0

  for (const raw of lines) {
    let line: string | null = raw
    for (const filter of FILTERS) {
      if (line === null) break
      if (filter.pattern !== null && !filter.pattern.test(line)) continue
      if (KEEP_FAILURE_FILTERS.has(filter.name) && NAMES_FAILURE.test(line)) break
      line = filter.replacer(line)
      break
    }
    if (line === null) {
      dropped++
      continue
    }

    const key = noNormalize ? line : normalizeVolatile(line)
    if (keyIndex !== null) {
      const seenIdx = keyIndex.get(key)
      if (seenIdx !== undefined) {
        const entry = folded[seenIdx]
        if (entry !== undefined) entry.count++
      } else if (key === prevKey && folded.length > 0) {
        const entry = folded[folded.length - 1]
        if (entry !== undefined) entry.count++
      } else {
        folded.push({ text: line, count: 1 })
        if (keyIndex.size < MAX_FOLD_REPEATS_KEYS) keyIndex.set(key, folded.length - 1)
      }
      prevKey = key
      continue
    }

    if (key === prevKey) {
      count++
    } else {
      if (prevKey !== null) folded.push({ text: lastText, count })
      prevKey = key
      lastText = line
      count = 1
    }
  }

  if (keyIndex === null && prevKey !== null) folded.push({ text: lastText, count })
  return { folded, dropped }
}

function readInput(src: string | undefined): string {
  if (src !== undefined) {
    assertReadAllowed(src)
    // A named env file is masked by its name before anything else reads it; standard input has no name and is left to the shape patterns.
    return redactIfDotenv(src, decodeSource(fs.readFileSync(src)))
  }
  return decodeSource(fs.readFileSync(0))
}

function splitLines(text: string): string[] {
  return text.split(/\r?\n/)
}

export function cmdLogfold(
  src: string | undefined,
  opts: { tail?: string | undefined; noNormalize?: boolean; foldRepeats?: boolean | undefined; json?: boolean | undefined },
): void {
  // Redacted whole before the --tail window and the fold, so a key block the window would cut in half still matches and the folded lines (and the --json payload built from them) carry the placeholder, never the secret.
  const text = redactReadText(readInput(src))
  const rawLines = splitLines(text)
  const allLines = rawLines.length > 1 && rawLines[rawLines.length - 1] === '' ? rawLines.slice(0, -1) : rawLines
  let lines = allLines
  if (opts.tail !== undefined) {
    const n = requireNonNegativeStrictInt('--tail', opts.tail)
    lines = lines.slice(Math.max(0, lines.length - n))
  }
  const inputLines = allLines.length
  const shownLines = lines.length
  const truncated = shownLines < inputLines

  const { folded, dropped } = applyFiltersAndFold(lines, opts.noNormalize === true, opts.foldRepeats === true)

  if (truncated) {
    process.stderr.write(`Showing last ${shownLines} of ${inputLines} lines (raise --tail to see more).\n`)
  }

  if (dropped > 0 && opts.json !== true) {
    process.stderr.write(`Dropped ${dropped} progress lines (lines that name a failure are kept).\n`)
  }

  if (opts.json === true) {
    process.stdout.write(displaySafeJson({ lines: folded, truncated, inputLines, shownLines, ...(dropped > 0 ? { droppedLines: dropped } : {}) }) + '\n')
    return
  }

  for (const item of folded) {
    if (item.count > 1) {
      process.stdout.write(`${displaySafeText(item.text)}  (x${item.count})\n`)
    } else {
      process.stdout.write(`${displaySafeText(item.text)}\n`)
    }
  }
}
