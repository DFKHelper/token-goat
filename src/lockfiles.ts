import { FALLBACK_MAX_LINE_CHARS } from './tool_filters/helpers.js'
import { displaySafeText } from './paths.js'
import { countNoun } from './util.js'

// Lockfile names token-goat recognizes, in the order a directory search prefers them.
export const LOCK_PRIORITY = [
  'package-lock.json',
  'yarn.lock',
  'pnpm-lock.yaml',
  'poetry.lock',
  'uv.lock',
  'Pipfile.lock',
  'Cargo.lock',
] as const

// A lockfileVersion 2/3 package entry opens with its `"node_modules/<path>": {` key and `"version"` as its very next line; the removed version line under the key (any other removed lines may follow it) and the added one after them are the old and new version. The bounds keep every entry far under the per-line cap.
const _PACKAGE_RE = /^([ +-]) *"node_modules\/([^"]{1,200})": \{\n(?:- *"version": "([^"]{1,40})",\n(?:-(?! *"node_modules\/).*\n)*)?(?:\+ *"version": "([^"]{1,40})",\n)?/gm
const _VERSION_LINE_RE = /^[+-] *"version"/gm

// A package-lock.json file block -> one version-change list covering every hunk whose package key and version lines are both in view. `rest` holds the preamble plus the hunks left for the raw path; null when the block is not that file or no hunk could be summarized. The other LOCK_PRIORITY formats are not parsed: their package header is not guaranteed to sit in a hunk's context.
export function lockfileDiffSummary(header: string, hunks: string[]): { rest: string[]; lines: string[] } | null {
  if (!header.endsWith(`/${LOCK_PRIORITY[0]}`)) return null
  const entries: string[] = []
  const rest: string[] = []
  let summarized = 0
  for (const hunk of hunks.slice(1)) {
    const found: string[] = []
    let used = 0
    for (const [, mark, path = '', old, next] of hunk.matchAll(_PACKAGE_RE)) {
      const name = displaySafeText(path.split('node_modules/').pop() ?? '')
      const [oldSafe, nextSafe] = [displaySafeText(old ?? ''), displaySafeText(next ?? '')]
      const entry = mark === '+' ? next && `${name} +${nextSafe}` : mark === '-' ? old && `${name} -${oldSafe}` : old && next && `${name} ${oldSafe}→${nextSafe}`
      if (entry) {
        found.push(entry)
        used += mark === ' ' ? 2 : 1
      }
    }
    // Every -/+ version line must belong to a listed package; a hunk that opens below its package key keeps its raw lines.
    if (found.length && used === (hunk.match(_VERSION_LINE_RE) ?? []).length) {
      entries.push(...found)
      summarized += 1
    } else rest.push(hunk)
  }
  if (!entries.length) return null
  const rows = entries.join(', ').match(new RegExp(`.{1,${FALLBACK_MAX_LINE_CHARS - 20}}(?:, |$)`, 'g')) ?? []
  const lines = [`[token-goat: ${LOCK_PRIORITY[0]} version changes, ${countNoun(entries.length, 'package')} in ${countNoun(summarized, 'hunk')}:]`, ...rows.map((r) => `  ${r.trimEnd()}`)]
  if (rest.length) lines.push(`[token-goat: ${countNoun(rest.length, 'hunk')} not summarized, shown below]`)
  lines.push('[use `token-goat bash-output <id>` for full content]')
  return { rest: [hunks[0] ?? '', ...rest], lines }
}
