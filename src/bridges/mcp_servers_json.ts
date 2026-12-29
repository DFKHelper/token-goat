/** Shared reader and writer for the `servers`-keyed MCP JSON files that VS Code (`mcp.json`) and Visual Studio (`.mcp.json`) both read. Both hosts use the same entry shape under the same `servers` root key (not Claude Code's `mcpServers`), so the managed-entry test, the JSONC-preserving edit and the bundle path live here once. Visual Studio's format: https://learn.microsoft.com/en-us/visualstudio/ide/mcp-servers The root-key-agnostic functions below (`serversOf`, `setTokenGoatServer`, `dropEmptyServers`, `hasManagedServer`) take an optional `rootKey` (default `'servers'`) so `./zed_install.ts` can reuse the same JSONC-preserving edit machinery for Zed's `context_servers` root key without duplicating it: Zed's entry *shape* is unrelated (a shell-executed `command` string plus `timeout`, not `type`/`command`/`args`), so `managedServer`/`isManagedServer` stay VS Code/Visual Studio-specific and Zed defines its own pair. */
import * as fs from 'node:fs'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'
import { isDeepStrictEqual } from 'node:util'
import type { ParseError } from 'jsonc-parser'
import { jsonc, stripBom } from '../jsonc_text.js'
import { hasCreatedConfig, recordCreatedRootKey, takeCreatedRootKey } from './created_configs.js'
import { installNodePath } from '../process_util.js'
import { readUserConfigFile } from '../util_config.js'

/** Resolves the shipping `dist/token-goat.mjs` path from within a bridge module; shared with `./zed_install.ts`'s shim script, which needs the identical bundle path but cannot use `managedServer()`'s stdio-args shape (Zed shell-executes a single `command` string, not `command`+`args`). */
export function bundledCliPath(): string {
  const here = path.dirname(fileURLToPath(import.meta.url))
  const bundled = path.join(here, 'token-goat.mjs')
  if (fs.existsSync(bundled)) return bundled
  return path.resolve(here, '..', '..', 'dist', 'token-goat.mjs')
}

/** The stdio entry token-goat registers; both hosts launch MCP commands without a shell, so this is Node plus the resolved bundle rather than an npm .cmd shim, which is not executable on Windows. */
export function managedServer(): Record<string, unknown> {
  return {
    type: 'stdio',
    command: installNodePath(),
    args: [bundledCliPath(), 'mcp-serve'],
  }
}

/** True for an entry token-goat wrote: a stdio server whose args are exactly `[<...>/token-goat.mjs, 'mcp-serve']`. */
export function isManagedServer(value: unknown): boolean {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const entry = value as Record<string, unknown>
  const args = entry['args']
  return (
    entry['type'] === 'stdio' &&
    Array.isArray(args) &&
    args.length === 2 &&
    typeof args[0] === 'string' &&
    path.basename(args[0]).toLowerCase() === 'token-goat.mjs' &&
    args[1] === 'mcp-serve'
  )
}

const leftServerFiles = new Set<string>()

/** Records that uninstall found a `token-goat` entry in `filePath` that it does not take as its own and so left; an absent entry records nothing. */
export function noteLeftServer(filePath: string, entry: unknown): void {
  if (entry !== undefined) leftServerFiles.add(filePath)
}

/** The files {@link noteLeftServer} recorded since the last call, each once; the list is emptied. */
export function takeLeftServerFiles(): string[] {
  const files = [...leftServerFiles]
  leftServerFiles.clear()
  return files
}

export interface ServersJsonConfig {
  text: string
  value: Record<string, unknown>
}

/** Reads an MCP JSON file (a missing one reads as `{}`); `label` names the host in the error, e.g. "VS Code". */
export function readServersJson(filePath: string, label: string): ServersJsonConfig {
  // Read in the file's own encoding (UTF-8 or Windows-1252); a file that is not text throws rather than being rewritten.
  const text = fs.existsSync(filePath) ? stripBom(readUserConfigFile(filePath)) : '{}\n'
  const errors: ParseError[] = []
  const parsed = jsonc().parse(text, errors, { allowTrailingComma: true, disallowComments: false })
  if (errors.length > 0) {
    throw new Error(`malformed ${label} MCP JSON at ${filePath}`)
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`malformed ${label} MCP JSON at ${filePath}: expected a JSON object`)
  }
  return { text, value: parsed as Record<string, unknown> }
}

/** The file's `rootKey` object (`'servers'` unless the caller names another, e.g. Zed's `'context_servers'`), `{}` when absent; throws when present but not an object. */
export function serversOf(config: ServersJsonConfig, filePath: string, label: string, rootKey = 'servers'): Record<string, unknown> {
  const servers = config.value[rootKey]
  if (servers === undefined) return {}
  if (servers === null || typeof servers !== 'object' || Array.isArray(servers)) {
    throw new Error(`malformed ${label} MCP JSON at ${filePath}: ${rootKey} must be an object`)
  }
  return servers as Record<string, unknown>
}

const FORMAT = { insertSpaces: true, tabSize: 2, eol: '\n' } as const

/** Applies one jsonc edit unformatted, then formats only the text that edit inserted: formatting through `modify` re-indents the neighboring property too, so an install-then-uninstall would not give the user's bytes back. */
export function editAt(text: string, jsonPath: string[], value: unknown): string {
  let out = text
  for (const e of [...jsonc().modify(text, jsonPath, value, {})].sort((a, b) => b.offset - a.offset)) {
    out = out.slice(0, e.offset) + e.content + out.slice(e.offset + e.length)
    if (e.content.length > 0) out = jsonc().applyEdits(out, jsonc().format(out, { offset: e.offset, length: e.content.length }, FORMAT))
  }
  return out
}

/** Sets (or, with `undefined`, removes) `rootKey["token-goat"]` in `text`, leaving every other byte, comment and key where it was. */
export function setTokenGoatServer(text: string, value: unknown, rootKey = 'servers'): string {
  // An empty object (a new file reads as `{}`) has no layout to keep, and a range format of `{}` leaves the braces hugging the insert.
  if (value !== undefined && /^\s*\{\s*\}\s*$/.test(text)) return `${JSON.stringify({ [rootKey]: { 'token-goat': value } }, null, 2)}\n`
  return editAt(text, [rootKey, 'token-goat'], value)
}

/** `desired` laid over the user's existing `current` entry: every key token-goat does not write stays, and where both hold an `env` object the two merge by variable with token-goat's value winning. */
export function mergeUserKeys(current: unknown, desired: Record<string, unknown>): Record<string, unknown> {
  if (!isPlainObject(current)) return desired
  const merged: Record<string, unknown> = { ...current, ...desired }
  if (isPlainObject(current['env']) && isPlainObject(desired['env'])) merged['env'] = { ...current['env'], ...desired['env'] }
  return merged
}

/** {@link setTokenGoatServer} for an install: the entry already under `rootKey` keeps the keys the user added to it, and text that already holds the merged entry comes back as it was, so a repeat run changes nothing. */
export function setManagedServer(text: string, desired: Record<string, unknown>, rootKey = 'servers'): string {
  const servers = parseObject(text)?.[rootKey]
  const current = isPlainObject(servers) ? servers['token-goat'] : undefined
  const merged = mergeUserKeys(current, desired)
  if (isPlainObject(current) && isDeepStrictEqual(current, merged)) return text
  return setTokenGoatServer(text, merged, rootKey)
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** True when every key in the parsed config belongs to token-goat: a single server map holding only our own managed entry. This is the one content test uninstall's ownership rule is allowed to make. It is not the "is it empty" reasoning that deleted a user's file, because emptiness is reached by both cases while this shape is reached only by a file token-goat wrote end to end: there is no user data in it to lose. Anything else at all -- a second server, a comment-bearing sibling key, a user's own stub -- fails it, and the file is then never deleted. */
export function holdsOnlyManagedServer(value: Record<string, unknown>): boolean {
  const keys = Object.keys(value)
  if (keys.length !== 1) return false
  const root = keys[0]
  if (root !== 'servers' && root !== 'mcpServers') return false
  const servers = value[root]
  if (servers === null || typeof servers !== 'object' || Array.isArray(servers)) return false
  const names = Object.keys(servers as Record<string, unknown>)
  return names.length === 1 && names[0] === 'token-goat' && isManagedServer((servers as Record<string, unknown>)['token-goat'])
}

/** True when `text` holds no user data at all: blank, or a single empty `rootKey` object. This is the one emptiness test the residue cleanup is allowed to make, and it is shared by every surface that deletes such a file (doctor's check, doctor --repair, and the VS Code uninstall) so they cannot drift apart. A file that holds anything else -- a second key, a comment, a user's own server -- is never empty, no matter how it looks. */
export function isResidueServersJson(text: string, rootKey = 'servers'): boolean {
  const trimmed = text.trim()
  if (trimmed === '') return true
  const parsed = parseObject(trimmed)
  if (parsed === null) return false
  const keys = Object.keys(parsed)
  if (keys.length !== 1 || keys[0] !== rootKey) return false
  const servers = parsed[rootKey]
  return servers !== null && typeof servers === 'object' && !Array.isArray(servers) && Object.keys(servers).length === 0
}

/** Records that an install is about to add the `rootKey` object to `filePath`, so uninstall can tell it from one the user already had. Call it with the config read before the write, and only once the write has happened. */
export function noteRootKeyCreation(filePath: string, config: ServersJsonConfig, rootKey = 'servers'): void {
  if (config.value[rootKey] === undefined) recordCreatedRootKey(filePath, rootKey)
}

/** Drops a `rootKey` object left empty by a removal, but only one an install added: the ledger marker {@link noteRootKeyCreation} wrote, or a file token-goat created whole (installs from before the marker existed). A user's own empty object, and any comment inside it, stays byte for byte. The marker is forgotten either way, since the entry it described is gone. */
export function dropEmptyServers(text: string, filePath: string, rootKey = 'servers'): string {
  const owned = takeCreatedRootKey(filePath, rootKey) || hasCreatedConfig(filePath)
  const parsed = parseObject(text)
  if (!owned || parsed === null) return text
  const servers = parsed[rootKey]
  if (servers === null || typeof servers !== 'object' || Array.isArray(servers) || Object.keys(servers).length > 0) return text
  return editAt(text, [rootKey], undefined)
}

function parseObject(text: string): Record<string, unknown> | null {
  const parsed: unknown = jsonc().parse(text, [], { allowTrailingComma: true, disallowComments: false })
  return parsed === null || typeof parsed !== 'object' || Array.isArray(parsed) ? null : (parsed as Record<string, unknown>)
}

/** Adds `"mcpServers": {}` when `text` has no `mcpServers` key: Claude Code reads every `.mcp.json` from the cwd up to the drive root and rejects one without that key as a fatal config error. */
export function ensureMcpServersKey(text: string): string {
  const parsed = parseObject(text)
  if (parsed === null || 'mcpServers' in parsed) return text
  return editAt(text, ['mcpServers'], {})
}

/** Removes an empty `mcpServers` only when it is the file's last key, so the caller can delete a file that then holds nothing; otherwise `text` comes back unchanged, since a kept `.mcp.json` needs the key for Claude Code. */
export function dropLoneEmptyMcpServers(text: string): string {
  const parsed = parseObject(text)
  if (parsed === null || Object.keys(parsed).length !== 1) return text
  const mcpServers = parsed['mcpServers']
  if (mcpServers === null || typeof mcpServers !== 'object' || Array.isArray(mcpServers) || Object.keys(mcpServers).length > 0) return text
  return editAt(text, ['mcpServers'], undefined)
}

/** The token-goat entry under `rootKey` in `filePath` when `isManaged` recognizes it as one token-goat wrote, else null; a missing, unreadable or malformed file reads as null. `isManaged` defaults to VS Code/Visual Studio's `isManagedServer`; `./cursor_install.ts` and `./zed_install.ts` pass their own predicates for their own entry shapes. */
export function managedServerEntry(filePath: string, label: string, rootKey = 'servers', isManaged: (value: unknown) => boolean = isManagedServer): Record<string, unknown> | null {
  if (!fs.existsSync(filePath)) return null
  try {
    const entry = serversOf(readServersJson(filePath, label), filePath, label, rootKey)['token-goat']
    return isManaged(entry) ? (entry as Record<string, unknown>) : null
  } catch {
    return null
  }
}

/** Whether `filePath` holds a token-goat-managed entry under `rootKey`, by {@link managedServerEntry}'s reading. */
export function hasManagedServer(filePath: string, label: string, rootKey = 'servers', isManaged: (value: unknown) => boolean = isManagedServer): boolean {
  return managedServerEntry(filePath, label, rootKey, isManaged) !== null
}
