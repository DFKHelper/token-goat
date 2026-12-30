import * as fs from 'fs'
import * as path from 'path'
import { walkProject } from './baseline.js'
import { redactReadText } from './fence_cap.js'
import { displaySafeText, displaySafeJson } from './paths.js'
import { pushAll, decodeSource, escapeRegExp } from './util.js'
import { sourceLines } from './source_lines.js'
import { noteUnsearchedDenied, readDenialJudge } from './read_deny.js'

const DEFAULT_KINDS = ['TODO', 'FIXME', 'HACK', 'XXX', 'NOTE']

interface TodoItem {
  file: string
  line: number
  kind: string
  text: string
}

function countUnescapedQuotes(text: string, quoteChar: string): number {
  let count = 0
  let backslashes = 0
  for (const ch of text) {
    if (ch === '\\') {
      backslashes++
      continue
    }
    if (ch === quoteChar && backslashes % 2 === 0) count++
    backslashes = 0
  }
  return count
}

function isInsideStringLiteral(line: string, markerIndex: number): boolean {
  const before = line.slice(0, markerIndex)
  const dqCount = countUnescapedQuotes(before, '"')
  return dqCount % 2 !== 0
}

/** Whether an occurrence of a marker word is actually a marker rather than ordinary prose. The match is case-insensitive because `// todo: fix` is as real a marker as `// TODO: fix`, but "NOTE" and "HACK" are also ordinary English words, and matching them in any case turned every sentence containing "a note for this" or "note that" into a reported marker. On this repo that was 681 of 800 hits, nearly all of them changelog prose, which buries the real markers this command exists to surface. Case alone is not enough either (lowercase `note:` in a comment is a genuine annotation) and the colon alone is not enough (`// TODO fix this` carries none), so a marker is one or the other: written in upper case, or carrying the colon that marks it as a label rather than a word in a sentence. */
function isMarkerOccurrence(matched: string, hasColon: boolean): boolean {
  return hasColon || matched === matched.toUpperCase()
}

function scanFileForTodos(filePath: string, kindSet: Set<string>, denialOf: (file: string) => string | null): TodoItem[] {
  // A denied file's text is never read; cmdTodo says how many were left out, once, whatever the file holds.
  if (denialOf(filePath) !== null) return []
  let text: string
  try {
    text = decodeSource(fs.readFileSync(filePath))
  } catch {
    return []
  }
  const found = scanTextForTodos(filePath, text, kindSet)
  // A file with a marker is scanned again from its text redacted whole, so a secret on the marker line (or a key block it opens) prints as the placeholder; redacting only those files keeps the walk over the rest of the tree as cheap as it was, and the placeholders keep every line break, so the line numbers do not move.
  return found.length === 0 ? found : scanTextForTodos(filePath, redactReadText(text), kindSet)
}

function scanTextForTodos(filePath: string, text: string, kindSet: Set<string>): TodoItem[] {
  const kindPattern = [...kindSet].map(escapeRegExp).join('|')
  const re = new RegExp(`\\b(${kindPattern})\\b(\\s*:)?\\s*(.*)`, 'gi')
  const items: TodoItem[] = []
  const lines = sourceLines(text)
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? ''
    // Every occurrence on the line is a candidate, not just the first: judging the line by its first kind word dropped `// Note that this is a hack; FIXME: replace` (prose "Note" rejected, the FIXME after it never looked at) and `label = "Note" // TODO: localize` (quoted "Note" rejected, same loss). The trailing `(.*)` swallows the rest of the line, so lastIndex is put back just past the word to keep scanning.
    re.lastIndex = 0
    let m: RegExpExecArray | null
    while ((m = re.exec(line)) !== null) {
      const word = m[1] ?? ''
      const idx = m.index
      re.lastIndex = idx + Math.max(word.length, 1)
      if (!isMarkerOccurrence(word, m[2] !== undefined)) continue
      if (isInsideStringLiteral(line, idx)) continue
      items.push({ file: filePath, line: i + 1, kind: word.toUpperCase(), text: (m[3] ?? '').trim() })
      break
    }
  }
  return items
}

function collectTodoFiles(patterns: string[]): { files: string[]; missing: string[]; truncated: boolean } {
  if (patterns.length > 0) {
    const files: string[] = []
    const missing: string[] = []
    let truncated = false
    for (const p of patterns) {
      const abs = path.resolve(p)
      try {
        const stat = fs.statSync(abs)
        if (stat.isDirectory()) {
          const walked = walkProject(abs)
          pushAll(files, walked.files)
          if (walked.truncated) truncated = true
        } else {
          files.push(abs)
        }
      } catch {
        missing.push(p)
      }
    }
    return { files, missing, truncated }
  }
  const walked = walkProject(process.cwd())
  return { files: walked.files, missing: [], truncated: walked.truncated }
}

export function cmdTodo(
  patterns: string[],
  opts: { group?: string; kinds?: string; json?: boolean },
): void {
  // Empty entries (a trailing comma, a lone separator) are dropped: an empty kind is a substring of every line. If none survive, the default kinds apply, as for a missing --kinds.
  const requested = (opts.kinds ?? '').split(',').map((k) => k.trim().toUpperCase()).filter((k) => k.length > 0)
  const kindSet = new Set<string>(requested.length > 0 ? requested : DEFAULT_KINDS)
  const { files, missing, truncated } = collectTodoFiles(patterns)
  const items: TodoItem[] = []
  const denialOf = readDenialJudge()
  noteUnsearchedDenied(files.filter((f) => denialOf(f) !== null).length)
  for (const f of files) {
    pushAll(items, scanFileForTodos(f, kindSet, denialOf))
  }
  // A named path that does not exist is an error: the existing paths are still scanned above, but the exit code says something was not searched.
  for (const p of missing) {
    process.stderr.write(`token-goat: todo: no such path: ${displaySafeText(p)}\n`)
  }
  if (missing.length > 0) process.exitCode = 1
  if (truncated) process.stderr.write('token-goat: todo: the file walk stopped at its limit, so this list is partial; name a narrower directory to cover the rest.\n')

  if (opts.json === true) {
    process.stdout.write(displaySafeJson(truncated ? { items, truncated: true } : { items }) + '\n')
    return
  }

  if (items.length === 0) {
    process.stdout.write(truncated ? 'No TODO markers found in the files walked (the walk was cut short).\n' : 'No TODO markers found.\n')
    return
  }

  const groupBy = opts.group ?? 'file'
  if (groupBy === 'kind') {
    const byKind = new Map<string, TodoItem[]>()
    for (const item of items) {
      const arr = byKind.get(item.kind) ?? []
      arr.push(item)
      byKind.set(item.kind, arr)
    }
    for (const [kind, group] of byKind) {
      process.stdout.write(`\n[${kind}]\n`)
      for (const item of group) {
        process.stdout.write(`  ${displaySafeText(item.file)}:${item.line}  ${displaySafeText(item.text)}\n`)
      }
    }
  } else {
    const byFile = new Map<string, TodoItem[]>()
    for (const item of items) {
      const arr = byFile.get(item.file) ?? []
      arr.push(item)
      byFile.set(item.file, arr)
    }
    for (const [file, group] of byFile) {
      for (const item of group) {
        process.stdout.write(`${displaySafeText(file)}:${item.line}  ${displaySafeText(item.kind)}  ${displaySafeText(item.text)}\n`)
      }
    }
  }
}
