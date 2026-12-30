/** `expandSpecPath()` and `resolveSpecPath()`: `~` and Windows shell mount paths in a typed file spec, shared by every file-spec command and its MCP tool. Covers `read`, `symbol --file`, `outline`, `skeleton`, `section`, `brief`, `refs` and the graph commands. Kept apart from paths.ts on purpose: resolveIndexPath is also the key canonicalizer for hook-parsed shell words, where a quoted `"~/x"` is literal and only the hook knows whether it was quoted, and paths.ts sits in the hook entry's eager bundle, which tests/guards/dist_chunks_deduped.test.ts caps. */

import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { foldPath, isInsideRoot } from './path_containment.js'
import { findProject } from './project.js'
import { MSYS_PATH_RE, WSL_PATH_RE, resolveIndexPath, shellMountToWindowsPath } from './paths.js'

/** The front end applied to a typed path before it is resolved against anything. A leading `~` alone or followed by a separator becomes the home directory: a quoted spec reaches the program with its tilde intact, and PowerShell never expands one for a native command. `~user` is left alone, since it names another account's home, which this process has no portable way to look up. On Windows a shell mount path (`/c/x`, `/mnt/c/x`) becomes drive-letter form via shellMountToWindowsPath; not elsewhere, because this spelling is also the one opened on disk, and on Linux `/mnt/c/x` is the real path while `c:/x` is a relative one. Separators are only rewritten when a mount path matched, so every other path keeps its spelling. */
export function expandSpecPath(p: string): string {
  const expanded = p === '~' ? os.homedir() : /^~[/\\]/.test(p) ? path.join(os.homedir(), p.slice(2)) : p
  if (process.platform !== 'win32') return expanded
  const fwd = expanded.includes('\\') ? expanded.replace(/\\/g, '/') : expanded
  return WSL_PATH_RE.test(fwd) || MSYS_PATH_RE.test(fwd) ? shellMountToWindowsPath(fwd) : expanded
}

let rootFallbackOff = false

// limit: one remembered folder, so a marker added to it after a miss is not seen by this process; revisit-when: a long-lived caller of the fallback appears.
let lastRootLookup: { base: string; root: string | undefined } | undefined

/** The project root that holds `base`, looked up once per folder: a command that misses on many paths (grep over a list, section over many files) walks up for the marker once, not once per path. */
function rootOfBase(base: string): string | undefined {
  if (lastRootLookup?.base !== base) lastRootLookup = { base, root: findProject(base)?.root }
  return lastRootLookup.root
}

/** Turns {@link projectRootFallback} off for this process, for good. The MCP server calls it at start: its callers name a project root per call, and a file above a named root is never answered, even when the root named is the server's own current folder. */
export function disableProjectRootFallback(): void {
  rootFallbackOff = true
}

/** A relative path that is absent under `base` but present under the project root that holds `base`, as an absolute path inside that root; otherwise null. Only for the command line's own current folder: a `base` that is any other folder is a root somebody named, and that root is the limit, so it gets null, as does every call after {@link disableProjectRootFallback}. A file under `base` always wins, an absolute spelling is left alone, and a path that climbs out of the root is never returned, so this widens where a printed path is looked up and never what may be read. */
export function projectRootFallback(file: string, base: string): string | null {
  if (rootFallbackOff || foldPath(path.resolve(expandSpecPath(base))) !== foldPath(path.resolve(process.cwd()))) return null
  const f = expandSpecPath(file)
  if (path.isAbsolute(f)) return null
  const here = path.resolve(expandSpecPath(base), f)
  if (fs.existsSync(here)) return null
  const root = rootOfBase(expandSpecPath(base))
  if (root === undefined) return null
  const there = path.resolve(root, f)
  return there !== here && isInsideRoot(there, root) && fs.existsSync(there) ? there : null
}

/** resolveIndexPath for a typed file spec: the index key for the same file {@link expandSpecPath} opens on disk. A relative path absent under `base` but present under the project root is the one under the root ({@link projectRootFallback}). */
export function resolveSpecPath(file: string, base: string = process.cwd()): string {
  const rooted = projectRootFallback(file, base)
  return resolveIndexPath(rooted ?? expandSpecPath(file), expandSpecPath(base))
}
