/** The paths a compaction summary left out, kept beside the session so the resume packet can name them. postCompactHandler already checks which of the paths the manifest printed reappear in the summary Claude Code wrote, but until now it only counted them for the stats ledger. The model coming out of the compaction learns nothing from a count: the files the summary forgot are the ones it will re-read blind or not know to look at. PostCompact and SessionStart(compact) arrive in either order: when PostCompact comes first the list written here is on disk by the time postCompactRecovery builds the resume packet for that compaction, and when the session start has already answered postCompactHandler queues the list as pending context instead (hooks_compact.ts). One file per state key, rewritten by every compaction that carries a summary, and removed by one that carries none (Codex CLI's post-compact input has no summary field), so a list from an earlier compaction is never presented as this one's. */

import { readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { readCompactedAtEpoch, sessionSidecarPath } from './session_store.js'
import { ensureDirSync } from './util.js'

// Not `.json`: sessionSidecarPath refuses any other file ending in `.json`, because every reader that lists the sessions directory takes one to be a session.
const DROPPED_SUFFIX = '.compact-dropped'

/** Record `paths` as the ones the latest compaction summary for `stateKey` left out, stamped with the epoch of the compaction they belong to. An empty list, or `null` for a compaction whose summary was never seen, removes the record instead. Best-effort: a failed write leaves the packet without the section, never a failed hook. */
export function recordCompactDroppedPaths(stateKey: string, paths: readonly string[] | null): void {
  const target = sessionSidecarPath(stateKey, DROPPED_SUFFIX)
  if (target === null) return
  try {
    if (paths === null || paths.length === 0) {
      rmSync(target, { force: true })
      return
    }
    ensureDirSync(dirname(target))
    writeFileSync(target, JSON.stringify({ epoch: readCompactedAtEpoch(stateKey), paths }), 'utf8')
  } catch {
    // See the doc comment above.
  }
}

/** The paths the latest compaction summary for `stateKey` left out, in the manifest's print order, or an empty list when there is no record, it cannot be read, or it belongs to an earlier compaction than the one `.compacted-at` now names. A record in the old bare-array form carries no epoch and counts as epoch 0, which matches only a session that has never stamped one. */
export function readCompactDroppedPaths(stateKey: string): string[] {
  const target = sessionSidecarPath(stateKey, DROPPED_SUFFIX)
  if (target === null) return []
  try {
    const parsed: unknown = JSON.parse(readFileSync(target, 'utf8'))
    const body = Array.isArray(parsed) ? { epoch: 0, paths: parsed } : (parsed as { epoch?: unknown; paths?: unknown } | null)
    if (body === null || typeof body !== 'object' || !Array.isArray(body.paths)) return []
    if ((typeof body.epoch === 'number' ? body.epoch : 0) !== readCompactedAtEpoch(stateKey)) return []
    return body.paths.filter((p): p is string => typeof p === 'string' && p !== '')
  } catch {
    return []
  }
}

/** The text queued for the next tool call when PostCompact arrives after the session start of its compaction was answered: the same list the packet would have carried. */
export function droppedPathsNotice(paths: readonly string[], cap = 16): string {
  const rows = paths.slice(0, cap).map((p) => `- ${p}`)
  if (paths.length > cap) rows.push(`- ... and ${paths.length - cap} more`)
  return ['The compaction summary left out these files from the manifest (re-read one before relying on it):', ...rows].join('\n')
}
