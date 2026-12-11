/** The text side of folding a large Glob result: a head of the matched paths, a count per top-level directory, and the pointer that recalls the full list. Pure string work with no I/O: hooks_glob.ts owns the delivery (store, worthwhile gate, emitRewrite) and hook_registry.ts the Claude Code wire shape. */
import { quotedArg } from './hint_suggestion_guard.js'
import { displaySafePath } from './paths.js'

/** Smallest Glob body, in UTF-8 bytes of the newline-joined paths, that is folded; anything under it is left untouched. Source: the 4096-byte floor `maybeEmitLargeUncompressedHint` (hooks_bash_post.ts) applies before it calls any tool output large, so Glob and Bash agree on what "large" means. */
export const GLOB_FOLD_MIN_BYTES = 4096

/** Paths kept verbatim at the head of a folded result: enough to see what the pattern matched, few enough that the fold pays for its notice at the floor above. */
export const GLOB_FOLD_HEAD_PATHS = 40

/** Top-level directories named with their count; the rest are summed into one `other` entry. */
export const GLOB_FOLD_MAX_DIRS = 12

/** The paths a Glob tool_response carries, or null when it carries none this module can read. Claude Code sends an object whose `filenames` array is the whole result and has no text field (CAPTURE, tests/hooks_glob.test.ts); Copilot CLI's adapter (hook_adapters.ts) hands over `toolResult.textResultForLlm` as a plain string with one path per line. */
export function globPathsOf(raw: Record<string, unknown>): string[] | null {
  const resp = raw['tool_response']
  if (typeof resp === 'string') {
    const lines = resp.split(/\r\n|\r|\n/).filter((l) => l !== '')
    return lines.length === 0 ? null : lines
  }
  if (resp === null || typeof resp !== 'object') return null
  const filenames = (resp as Record<string, unknown>)['filenames']
  if (!Array.isArray(filenames) || filenames.length === 0) return null
  return filenames.every((f) => typeof f === 'string' && f !== '') ? (filenames as string[]) : null
}

/** Path segments with empty and `.` parts dropped, splitting on either separator because a Windows Glob answers with backslashes. */
function segmentsOf(p: string): string[] {
  return p.split(/[\\/]+/).filter((s) => s !== '' && s !== '.')
}

/** Whether a path is absolute under either spelling (`/x`, `C:\x`, `C:/x`). */
function isAbsolutePath(p: string): boolean {
  return /^([\\/]|[A-Za-z]:[\\/])/.test(p)
}

/** A count per top-level directory, largest first and ties by name. Relative paths group on their first segment. When every path is absolute they all start at the filesystem root, which says nothing, so the directories every path shares are skipped first and the grouping starts below them. A file with no directory above it under that point counts under `.`. */
export function countByTopLevelDir(paths: readonly string[]): Array<{ dir: string; count: number }> {
  const all = paths.map(segmentsOf)
  let skip = 0
  if (paths.length > 0 && paths.every(isAbsolutePath)) {
    const first = all[0] as string[]
    const maxShared = all.reduce((m, s) => Math.min(m, s.length - 1), Number.POSITIVE_INFINITY)
    while (skip < maxShared && all.every((s) => s[skip] === first[skip])) skip++
  }
  const counts = new Map<string, number>()
  for (const segs of all) {
    const dir = segs.length - 1 > skip ? (segs[skip] as string) : '.'
    counts.set(dir, (counts.get(dir) ?? 0) + 1)
  }
  return [...counts.entries()].map(([dir, count]) => ({ dir, count })).sort((a, b) => b.count - a.count || (a.dir < b.dir ? -1 : a.dir > b.dir ? 1 : 0))
}

/** The paths a fold keeps verbatim: the first GLOB_FOLD_HEAD_PATHS. Shared with the Claude Code shape. */
export function keptGlobPaths(paths: readonly string[]): string[] {
  return paths.slice(0, GLOB_FOLD_HEAD_PATHS)
}

/** Folded Glob parts: `notice` has only our words and the recall id; `counts` and `head` carry repo names. */
export interface FoldedGlob {
  readonly notice: string
  readonly counts: string
  readonly head: readonly string[]
}

/** The parts of a folded Glob result; `recallId` is the bash-output id the full list is stored under. */
export function foldGlobPaths(paths: readonly string[], recallId: string): FoldedGlob {
  const head = keptGlobPaths(paths)
  const rest = paths.length - head.length
  const dirs = countByTopLevelDir(paths)
  const named = dirs.slice(0, GLOB_FOLD_MAX_DIRS)
  const other = dirs.slice(GLOB_FOLD_MAX_DIRS).reduce((n, d) => n + d.count, 0)
  const counts = named.map((d) => `${displaySafePath(d.dir)}${d.dir === '.' ? '' : '/'} ${d.count}`)
  if (other > 0) counts.push(`other ${other}`)
  const recall = 'token-goat bash-output ' + quotedArg(recallId)
  return {
    notice: `[tg] Glob returned ${paths.length} paths; the first ${head.length} are kept and ${rest} more are withheld. \`${recall} --full\` prints all of them.`,
    counts: `Paths per top-level directory: ${counts.join(', ')}.`,
    head,
  }
}

/** Claude Code's Glob shape for a fold: `filenames` narrowed to the kept paths, `truncated` set. */
export function shapeGlobToolOutput(toolName: string | undefined, resp: Record<string, unknown>): Record<string, unknown> | null {
  const paths = globPathsOf({ tool_response: resp })
  if (toolName !== 'Glob' || paths === null) return null
  return { ...resp, filenames: keptGlobPaths(paths), truncated: true }
}
