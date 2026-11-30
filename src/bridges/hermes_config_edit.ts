/** Line edit of Hermes config.yaml: adds token-goat's hook entries and plugin name beside the lines already there, so every other line, comment and blank line survives byte-identical. */
import { dump as dumpYaml, load as loadYaml } from 'js-yaml'

/** The lines a block key owns: from the key through its last content line indented deeper than it. Blank and comment lines never end the block. */
function blockEnd(lines: string[], start: number, keyIndent: number): number {
  let end = start
  for (let i = start + 1; i < lines.length; i += 1) {
    const line = lines[i] ?? ''
    if (line.trim() === '' || line.trimStart().startsWith('#')) continue
    if (line.length - line.trimStart().length <= keyIndent) break
    end = i
  }
  return end
}

/** The line index of a block key at exactly `indent` within lines[from..to], or -1. An inline value (`key: []`) does not match. */
function findKey(lines: string[], key: string, from: number, to: number, indent: number): number {
  const pattern = new RegExp(`^ {${indent}}${key}:(\\s+#.*)?\\s*$`)
  for (let i = from; i <= to; i += 1) {
    if (pattern.test(lines[i] ?? '')) return i
  }
  return -1
}

/** A top-level block key line with no inline value, or -1. */
function findTopKey(lines: string[], key: string): number {
  return findKey(lines, key, 0, lines.length - 1, 0)
}

/** The YAML for `value` at `indent` spaces, one string per line. */
function dumpLines(value: unknown, indent: number): string[] {
  const text = dumpYaml(value, { lineWidth: -1 }).replace(/\n$/, '')
  return text.split('\n').map((line) => ' '.repeat(indent) + line)
}

/** Adds each event's entries under `hooks`: appended to an existing event's list, or as a new event key, or as a new hooks block. */
function addHooks(lines: string[], hooks: Record<string, unknown>): void {
  const events = Object.entries(hooks)
  if (events.length === 0) return
  const h = findTopKey(lines, 'hooks')
  if (h === -1) {
    lines.push(...dumpLines({ hooks }, 0))
    return
  }
  for (const [event, entries] of events) {
    const k = findKey(lines, event, h + 1, blockEnd(lines, h, 0), 2)
    if (k === -1) lines.splice(blockEnd(lines, h, 0) + 1, 0, ...dumpLines({ [event]: entries }, 2))
    else lines.splice(blockEnd(lines, k, 2) + 1, 0, ...dumpLines(entries, 4))
  }
}

/** Adds the plugin name to `plugins.enabled`: appended to an existing list, or as a new key, or as a new plugins block. */
function addPlugin(lines: string[], plugin: string): void {
  const p = findTopKey(lines, 'plugins')
  if (p === -1) {
    lines.push(...dumpLines({ plugins: { enabled: [plugin] } }, 0))
    return
  }
  const e = findKey(lines, 'enabled', p + 1, blockEnd(lines, p, 0), 2)
  if (e === -1) lines.splice(blockEnd(lines, p, 0) + 1, 0, ...dumpLines({ enabled: [plugin] }, 2))
  else lines.splice(blockEnd(lines, e, 2) + 1, 0, ...dumpLines([plugin], 4))
}

/** The config text with token-goat's `hooks` entries and plugin name placed by line edit, or undefined when the placement does not reparse to `want` (a flow-style or aliased hooks key, a duplicated key, anything the edit cannot place). Nothing is written here: the caller refuses on undefined. */
export function placeHermesEntries(original: string, want: Record<string, unknown>, hooks: Record<string, unknown>, plugin: string): string | undefined {
  const eol = original.includes('\r\n') ? '\r\n' : '\n'
  // The text keeps the original's final newline state, so an install over a config without one uninstalls back to its bytes.
  const endEol = original === '' || original.endsWith('\n') ? eol : ''
  const lines = original === '' ? [] : original.split(/\r?\n/)
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
  addHooks(lines, hooks)
  addPlugin(lines, plugin)
  const text = lines.length > 0 ? `${lines.join(eol)}${endEol}` : ''
  let reparsed: unknown
  try {
    reparsed = loadYaml(text)
  } catch {
    return undefined
  }
  return JSON.stringify(reparsed) === JSON.stringify(want) ? text : undefined
}

/** Parses the text a removal leaves behind. Blank and comment lines only is an empty mapping, which js-yaml refuses to load. */
function parseConfigText(text: string): unknown {
  const hasContent = text.split(/\r?\n/).some((line) => line.trim() !== '' && !line.trimStart().startsWith('#'))
  return hasContent ? (loadYaml(text) ?? {}) : {}
}

/** Removes the last exact run of `block` lines, or reports false when none is there. Install places token-goat's lines at the end of their key's block, so a user's identical line above them is never the run taken. */
function takeBlock(lines: string[], block: string[]): boolean {
  for (let i = lines.length - block.length; i >= 0; i -= 1) {
    if (block.every((line, j) => lines[i + j] === line)) {
      lines.splice(i, block.length)
      return true
    }
  }
  return false
}

/** Drops a block key at `indent` whose block is now empty. */
function dropEmptyKey(lines: string[], key: string, indent: number): void {
  const k = findKey(lines, key, 0, lines.length - 1, indent)
  if (k !== -1 && blockEnd(lines, k, indent) === k) lines.splice(k, 1)
}

/** The config text with the lines placeHermesEntries placed taken out, or undefined when they are not all there as written or the result does not reparse to `want` (the config without token-goat). Nothing is written here: the caller refuses on undefined. */
export function removeHermesEntries(original: string, want: Record<string, unknown>, hooks: Record<string, unknown>, plugin: string | undefined): string | undefined {
  const eol = original.includes('\r\n') ? '\r\n' : '\n'
  // The text keeps the original's final newline state, so an install over a config without one uninstalls back to its bytes.
  const endEol = original === '' || original.endsWith('\n') ? eol : ''
  const lines = original === '' ? [] : original.split(/\r?\n/)
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
  for (const [event, entries] of Object.entries(hooks)) {
    if (!takeBlock(lines, dumpLines({ [event]: entries }, 2)) && !takeBlock(lines, dumpLines(entries, 4))) return undefined
  }
  if (plugin !== undefined) {
    const taken = takeBlock(lines, dumpLines({ plugins: { enabled: [plugin] } }, 0)) ||
      takeBlock(lines, dumpLines({ enabled: [plugin] }, 2)) ||
      takeBlock(lines, dumpLines([plugin], 4))
    if (!taken) return undefined
  }
  for (const event of Object.keys(hooks)) dropEmptyKey(lines, event, 2)
  if (Object.keys(hooks).length > 0) dropEmptyKey(lines, 'hooks', 0)
  if (plugin !== undefined) {
    dropEmptyKey(lines, 'enabled', 2)
    dropEmptyKey(lines, 'plugins', 0)
  }
  const text = lines.length > 0 ? `${lines.join(eol)}${endEol}` : ''
  let reparsed: unknown
  try {
    reparsed = parseConfigText(text)
  } catch {
    return undefined
  }
  return JSON.stringify(reparsed) === JSON.stringify(want) ? text : undefined
}
