/** Line edit of Hermes config.yaml: adds token-goat's hook entries and plugin name beside the lines already there, so every other line, comment and blank line survives byte-identical. */
import { isDeepStrictEqual } from 'node:util'

import { dump as dumpYaml, load as loadYaml } from 'js-yaml'

/** Whether a line is a block sequence item: a `-` then whitespace, or a bare `-`. */
function isItem(line: string): boolean {
  return /^\s*-(\s|$)/.test(line)
}

/** Block lines: through the last line indented past the key, or a same-indent `-` item; blanks skip. */
function blockEnd(lines: string[], start: number, keyIndent: number): number {
  let end = start
  for (let i = start + 1; i < lines.length; i += 1) {
    const line = lines[i] ?? ''
    if (line.trim() === '' || line.trimStart().startsWith('#')) continue
    const indent = line.length - line.trimStart().length
    if (indent < keyIndent || (indent === keyIndent && !isItem(line))) break
    end = i
  }
  return end
}

/** The indent of the first `-` item under the block key at `keyLine`, or `keyIndent + 2` if none. */
function itemIndent(lines: string[], keyLine: number, keyIndent: number): number {
  const end = blockEnd(lines, keyLine, keyIndent)
  for (let i = keyLine + 1; i <= end; i += 1) {
    const line = lines[i] ?? ''
    if (isItem(line)) return line.length - line.trimStart().length
  }
  return keyIndent + 2
}

/** The line index of a key at exactly `indent` within lines[from..to] that holds a block or an inline empty list (`key: []`), or -1. Any other inline value does not match. */
function findKey(lines: string[], key: string, from: number, to: number, indent: number): number {
  const pattern = new RegExp(`^ {${indent}}${key}:(\\s+\\[\\s*\\])?(\\s+#.*)?\\s*$`)
  for (let i = from; i <= to; i += 1) {
    if (pattern.test(lines[i] ?? '')) return i
  }
  return -1
}

/** Turns an inline empty list on the key line into a block key, so items can follow it. */
function openEmptyList(lines: string[], keyLine: number): void {
  lines[keyLine] = (lines[keyLine] ?? '').replace(/:\s+\[\s*\]/, ':')
}

/** A top-level block key line with no inline value, or -1. */
function findTopKey(lines: string[], key: string): number {
  return findKey(lines, key, 0, lines.length - 1, 0)
}

/** The YAML for `value` at `indent` spaces, one string per line, each ending in `cr`. */
function dumpLines(value: unknown, indent: number, cr = ''): string[] {
  const text = dumpYaml(value, { lineWidth: -1 }).replace(/\n$/, '')
  return text.split('\n').map((line) => ' '.repeat(indent) + line + cr)
}

/** Adds each event's entries under `hooks` at the indent its list uses, or as a new event key. */
function addHooks(lines: string[], hooks: Record<string, unknown>, cr: string): void {
  const events = Object.entries(hooks)
  if (events.length === 0) return
  const h = findTopKey(lines, 'hooks')
  if (h === -1) {
    lines.push(...dumpLines({ hooks }, 0, cr))
    return
  }
  for (const [event, entries] of events) {
    const k = findKey(lines, event, h + 1, blockEnd(lines, h, 0), 2)
    if (k === -1) lines.splice(blockEnd(lines, h, 0) + 1, 0, ...dumpLines({ [event]: entries }, 2, cr))
    else {
      openEmptyList(lines, k)
      lines.splice(blockEnd(lines, k, 2) + 1, 0, ...dumpLines(entries, itemIndent(lines, k, 2), cr))
    }
  }
}

/** Whether `plugins.enabled` already lists `plugin` as a block item, wherever it stands. */
function pluginListed(lines: string[], plugin: string): boolean {
  const p = findTopKey(lines, 'plugins')
  const e = p === -1 ? -1 : findKey(lines, 'enabled', p + 1, blockEnd(lines, p, 0), 2)
  if (e === -1) return false
  for (let i = e + 1; i <= blockEnd(lines, e, 2); i += 1) {
    if ((lines[i] ?? '').trim() === `- ${plugin}`) return true
  }
  return false
}

/** Adds the plugin name to `plugins.enabled` at the list's own indent, or creates the key or block. A name already listed stays where it is. */
function addPlugin(lines: string[], plugin: string, cr: string): void {
  if (pluginListed(lines, plugin)) return
  const p = findTopKey(lines, 'plugins')
  if (p === -1) {
    lines.push(...dumpLines({ plugins: { enabled: [plugin] } }, 0, cr))
    return
  }
  const e = findKey(lines, 'enabled', p + 1, blockEnd(lines, p, 0), 2)
  if (e === -1) lines.splice(blockEnd(lines, p, 0) + 1, 0, ...dumpLines({ enabled: [plugin] }, 2, cr))
  else {
    openEmptyList(lines, e)
    lines.splice(blockEnd(lines, e, 2) + 1, 0, ...dumpLines([plugin], itemIndent(lines, e, 2), cr))
  }
}

/** The config text with token-goat's `hooks` entries and plugin name placed by line edit, or undefined when the placement does not reparse to `want` (a flow-style or aliased hooks key, a duplicated key, anything the edit cannot place). Nothing is written here: the caller refuses on undefined. */
export function placeHermesEntries(original: string, want: Record<string, unknown>, hooks: Record<string, unknown>, plugin: string): string | undefined {
  // Each line keeps its own terminator; a line this adds takes the file's CRLF when the file has one.
  const cr = original.includes('\r\n') ? '\r' : ''
  // The text keeps the original's final newline state, so an install over a config without one uninstalls back to its bytes.
  const endEol = original === '' || original.endsWith('\n') ? '\n' : ''
  const lines = original === '' ? [] : original.split('\n')
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
  addHooks(lines, hooks, cr)
  addPlugin(lines, plugin, cr)
  const text = lines.length > 0 ? `${lines.join('\n')}${endEol}` : ''
  let reparsed: unknown
  try {
    reparsed = loadYaml(text)
  } catch {
    return undefined
  }
  return isDeepStrictEqual(reparsed, want) ? text : undefined
}

/** Parses the text a removal leaves behind. Blank and comment lines only is an empty mapping, which js-yaml refuses to load. */
function parseConfigText(text: string): unknown {
  const hasContent = text.split(/\r?\n/).some((line) => line.trim() !== '' && !line.trimStart().startsWith('#'))
  return hasContent ? (loadYaml(text) ?? {}) : {}
}

/** Removes the last exact run of `block` lines, or reports false when none is there. Install places token-goat's lines at the end of their key's block, so a user's identical line above them is never the run taken. */
function takeBlock(lines: string[], block: string[]): boolean {
  for (let i = lines.length - block.length; i >= 0; i -= 1) {
    if (block.every((line, j) => (lines[i + j] ?? '').replace(/\r$/, '') === line)) {
      lines.splice(i, block.length)
      return true
    }
  }
  return false
}

/** Removes the last `- <plugin>` item of `plugins.enabled`, at any indent; false when none. */
function takePluginItem(lines: string[], plugin: string): boolean {
  const p = findTopKey(lines, 'plugins')
  const e = p === -1 ? -1 : findKey(lines, 'enabled', p + 1, blockEnd(lines, p, 0), 2)
  if (e === -1) return false
  for (let i = blockEnd(lines, e, 2); i > e; i -= 1) {
    if ((lines[i] ?? '').trim() === `- ${plugin}`) {
      lines.splice(i, 1)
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
  // The text keeps the original's final newline state, so an install over a config without one uninstalls back to its bytes.
  const endEol = original === '' || original.endsWith('\n') ? '\n' : ''
  const lines = original === '' ? [] : original.split('\n')
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
  for (const [event, entries] of Object.entries(hooks)) {
    // Our entries alone come first, so a hook the user added under the same event keeps its key; dropEmptyKey clears a key that became empty.
    const taken = takeBlock(lines, dumpLines(entries, 4)) ||
      takeBlock(lines, dumpLines(entries, 2)) ||
      takeBlock(lines, dumpLines({ [event]: entries }, 2))
    if (!taken) return undefined
  }
  if (plugin !== undefined) {
    const taken = takePluginItem(lines, plugin) ||
      takeBlock(lines, dumpLines({ plugins: { enabled: [plugin] } }, 0)) ||
      takeBlock(lines, dumpLines({ enabled: [plugin] }, 2))
    if (!taken) return undefined
  }
  for (const event of Object.keys(hooks)) dropEmptyKey(lines, event, 2)
  if (Object.keys(hooks).length > 0) dropEmptyKey(lines, 'hooks', 0)
  if (plugin !== undefined) {
    dropEmptyKey(lines, 'enabled', 2)
    dropEmptyKey(lines, 'plugins', 0)
  }
  const text = lines.length > 0 ? `${lines.join('\n')}${endEol}` : ''
  let reparsed: unknown
  try {
    reparsed = parseConfigText(text)
  } catch {
    return undefined
  }
  return isDeepStrictEqual(reparsed, want) ? text : undefined
}
