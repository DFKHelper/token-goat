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
    const maxShared = Math.min(...all.map((s) => s.length - 1))
    while (skip < maxShared && all.every((s) => s[skip] === first[skip])) skip++
  }
  const counts = new Map<string, number>()
  for (const segs of all) {
    const dir = segs.length - 1 > skip ? (segs[skip] as string) : '.'
    counts.set(dir, (counts.get(dir) ?? 0) + 1)
  }
  return [...counts.entries()].map(([dir, count]) => ({ dir, count })).sort((a, b) => b.count - a.count || (a.dir < b.dir ? -1 : a.dir > b.dir ? 1 : 0))
}

/** A directory name that works as the literal `--grep` filter of a suggested command: letters, digits, `.`, `_` and `-` only, so it means the same as a pattern and as plain text, and nothing in it needs a shell's care. Any other name gets no example; quotedArg still writes the one that is offered. */
function isPlainDirName(dir: string): boolean {
  return /^[A-Za-z0-9._-]+$/.test(dir) && dir !== '.'
}

/** A folded Glob result in two parts: `lead` is token-goat's own voice (the notice with the recall pointer, then the per-directory counts) and `head` is the first paths, verbatim and third-party. They are kept apart so the caller can fence `head` while `lead` stays outside the tag. */
export interface FoldedGlob {
  readonly lead: readonly string[]
  readonly head: readonly string[]
}

/** The parts of a folded Glob result. The notice leads, because it carries the only pointer back to the full list and the harness truncates from the end; the head paths follow verbatim; no path is rewritten, so what the model sees of those is what the tool returned. `recallId` is the bash-output cache id the full list was stored under. */
export function foldGlobPaths(paths: readonly string[], recallId: string): FoldedGlob {
  const head = paths.slice(0, GLOB_FOLD_HEAD_PATHS)
  const rest = paths.length - head.length
  const dirs = countByTopLevelDir(paths)
  const named = dirs.slice(0, GLOB_FOLD_MAX_DIRS)
  const other = dirs.slice(GLOB_FOLD_MAX_DIRS).reduce((n, d) => n + d.count, 0)
  const counts = named.map((d) => `${displaySafePath(d.dir)}${d.dir === '.' ? '' : '/'} ${d.count}`)
  if (other > 0) counts.push(`other ${other}`)
  const recall = 'token-goat bash-output ' + quotedArg(recallId)
  const biggest = named.find((d) => isPlainDirName(d.dir))
  const filter = biggest === undefined ? '' : `; narrow it with \`${recall} --grep ${quotedArg(biggest.dir)}\``
  return {
    lead: [
      `[tg] Glob returned ${paths.length} paths; the first ${head.length} follow and ${rest} more are withheld. \`${recall} --full\` prints all of them${filter}.`,
      `[tg] Paths per top-level directory: ${counts.join(', ')}.`,
    ],
    head,
  }
}

/** The Claude Code wire shape of a folded Glob result: the response cloned with only `filenames` replaced by the folded lines, which keeps `numFiles`, `durationMs` and every other key the tool's output schema carries. Claude Code rejects a `updatedToolOutput` that does not match the tool's own output shape (hook_registry.ts shapedUpdatedToolOutput), and a Glob result has no string field for the generic replacement to land in. Null when this is not a Glob result with a `filenames` array, so the caller falls back to its generic shaping. */
export function shapeGlobToolOutput(toolName: string | undefined, resp: Record<string, unknown>, updatedOutput: string): Record<string, unknown> | null {
  if (toolName !== 'Glob' || !Array.isArray(resp['filenames'])) return null
  return { ...resp, filenames: updatedOutput.split('\n') }
}
