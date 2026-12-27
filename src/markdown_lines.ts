/** A fence line: its marker character, its run length and the text after the run. */
export interface FenceLine {
  ch: string
  len: number
  info: string
}

/** The one fence matcher every markdown reader shares. A run of 3+ backticks or tildes opens or closes a fence, except that a backtick run with another backtick later on its line is an ordinary code span (CommonMark 4.5: a backtick fence's info string holds no backtick), while a tilde fence's info text may hold backticks. `indent` is 'any' (every leading whitespace allowed) or 'up-to-3' (CommonMark's limit, which reads a four-space indent as code). `[^\n]*`, not `.*`: a `\r` ends a JS `.`, so on a CRLF document the un-anchored `$` could never be reached and no fence line would match. */
export function matchFenceLine(line: string, indent: 'any' | 'up-to-3' = 'any'): FenceLine | null {
  if (line.includes('\n')) return null
  let start = 0
  while (start < line.length && (indent === 'any' ? /\s/.test(line[start] ?? '') : line[start] === ' ')) start++
  if (indent === 'up-to-3' && start > 3) return null
  const ch = line[start]
  if (ch !== '`' && ch !== '~') return null
  let end = start
  while (line[end] === ch) end++
  if (end - start < 3) return null
  const info = line.slice(end)
  if (ch === '`' && info.includes('`')) return null
  return { ch, len: end - start, info }
}

/** Iterate markdown lines, skipping fenced-code-block content (``` or ~~~ blocks) and the fence delimiter lines themselves, so a `#` comment inside a code fence is never mistaken for a heading. A fence closes only on its own marker char, so a ``` block is not closed by a ~~~ line. Lines of an HTML comment block (`<!--` through the line holding `-->`) are skipped the same way, so a commented-out `## Old heading` is not a heading either. Yields [lineIndex, lineText] for each content line. Single source of fence handling shared by the markdown symbol extractor and the section header scanner. */
export function* eachUnfencedLine(lines: readonly string[]): Generator<[number, string]> {
  let fence: { ch: string; len: number } | null = null
  let inComment = false
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (line === undefined) continue
    // CommonMark 4.6 HTML block type 2: the block runs through the line holding `-->`, and nothing inside it (a heading-looking line, a fence marker) is markdown.
    if (inComment) {
      if (line.includes('-->')) inComment = false
      continue
    }
    const fm = matchFenceLine(line)
    if (fm !== null) {
      if (fence === null) {
        // An opening fence may carry an info string (e.g. ```js).
        fence = { ch: fm.ch, len: fm.len }
      } else if (fm.ch === fence.ch && fm.len >= fence.len && fm.info.trim() === '') {
        // Per CommonMark, a fence only closes on a run of the same character with length >= the opening run's length AND no trailing info string. A shorter same-char run, a mismatched char, or a marker-looking line with trailing content (e.g. a ```js line immediately following an already-open fence) is literal fenced content, not a closing delimiter, and must not desync the open/closed state.
        fence = null
      }
      continue
    }
    if (fence !== null) continue
    // A line beginning `<!--` (up to 3 spaces of indent) opens the block, and the opening line is tested for `-->` too, so a one-line comment ends where it began. The whole line is skipped, trailing text included.
    if (/^ {0,3}<!--/.test(line)) {
      inComment = !line.includes('-->')
      continue
    }
    yield [i, line]
  }
}
