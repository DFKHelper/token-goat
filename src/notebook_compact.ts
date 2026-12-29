/** Strip cell outputs from Jupyter notebooks to reduce token burn. `stripNotebook()` strips all cell outputs and execution counts from a notebook dict in-place-safe (returns a new dict). `getOrCreateSidecar()` caches the stripped version keyed on the SHA-256 of the original bytes so subsequent reads of an unchanged notebook skip the stripping work. */

import * as fs from 'node:fs'
import * as path from 'node:path'

import { fingerprintContent } from './fingerprint.js'
import { WITHHELD_PLACEHOLDER } from './redact_or_withhold.js'
import { redactSecrets } from './secret_redact.js'
import { ensureDirSync, atomicWriteBytes } from './util.js'

// Written beside each stripped copy once its text went through redactSecrets; a copy lacking it came from a version that did not redact or laid the copy out with its own indent and line ends (v2 adds the source layout).
const SIDECAR_REDACTED_MARKER = 'redacted.v2'

// Minimum bytes saved by output stripping before a redirect is worth emitting.
export const NB_STRIP_MIN_SAVINGS = 4096

/** The whole lines of `text` that fit in `capBytes` (each counted with its newline), with the line count of `text`: what a caller shows and what it withholds. */
export function cutLinesToCap(text: string, capBytes: number): { shown: string; shownLines: number; totalLines: number } {
  const lines = text.split('\n')
  if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop()
  let usedBytes = 0
  let shownLines = 0
  for (const line of lines) {
    const cost = Buffer.byteLength(line, 'utf8') + 1
    if (usedBytes + cost > capBytes) break
    usedBytes += cost
    shownLines++
  }
  const shown = shownLines === 0 ? '' : lines.slice(0, shownLines).join('\n') + '\n'
  return { shown, shownLines, totalLines: lines.length }
}

export interface NotebookCell {
  cell_type: string
  outputs?: unknown[]
  execution_count?: number | null
  [key: string]: unknown
}

export interface NotebookDict {
  cells?: NotebookCell[]
  [key: string]: unknown
}

/** Return a new notebook dict with all code-cell outputs cleared. Markdown and raw cells are left untouched. `execution_count` on code cells is set to `null` so re-execution counts are not misleading. The `outputs` array is replaced with `[]`; other fields are preserved. */
export function stripNotebook(nbDict: NotebookDict): NotebookDict {
  const cells: NotebookCell[] = []
  for (const cell of nbDict.cells ?? []) {
    if (cell?.cell_type === 'code') {
      cells.push({
        ...cell,
        outputs: [],
        execution_count: null,
      })
    } else {
      cells.push(cell)
    }
  }
  return { ...nbDict, cells }
}

// Default retention for stripped-notebook sidecars: bounded by count and age, mirroring disk_cache's pruneBlobs convention.
const SIDECAR_DEFAULT_MAX_COUNT = 200
const SIDECAR_DEFAULT_MAX_AGE_MS = 24 * 3600 * 1000

// getOrCreateSidecar keys each cached sidecar on the content hash of the source notebook, so every distinct notebook version that ever gets compacted leaves its own directory behind forever with no cleanup -- unbounded growth over a long-lived cache root. Prune after each write, evicting sidecars older than maxAgeMs and, beyond that, the least-recently-modified ones past maxCount, same fail-soft "write, then prune" shape as disk_cache's storeBlob.
export function pruneSidecars(
  cacheRoot: string,
  maxCount: number = SIDECAR_DEFAULT_MAX_COUNT,
  maxAgeMs: number = SIDECAR_DEFAULT_MAX_AGE_MS,
): number {
  const nbStripDir = path.join(cacheRoot, 'nb_strip')
  let removed = 0
  try {
    if (!fs.existsSync(nbStripDir)) return 0
    const cutoff = Date.now() - maxAgeMs
    const kept: Array<[string, number]> = []
    for (const entry of fs.readdirSync(nbStripDir)) {
      const dir = path.join(nbStripDir, entry)
      let mtime: number
      try {
        mtime = fs.statSync(dir).mtimeMs
      } catch {
        continue
      }
      if (mtime < cutoff) {
        try {
          fs.rmSync(dir, { recursive: true, force: true })
          removed++
        } catch {
          continue
        }
      } else {
        kept.push([dir, mtime])
      }
    }
    if (kept.length > maxCount) {
      kept.sort((a, b) => a[1] - b[1])
      for (const [dir] of kept.slice(0, kept.length - maxCount)) {
        try {
          fs.rmSync(dir, { recursive: true, force: true })
          removed++
        } catch {
          continue
        }
      }
    }
  } catch {
    return removed
  }
  return removed
}

/** The indent and line end the notebook file itself was saved with (Jupyter saves one space), read from its first lines, so a run of lines copied from the stripped copy is also a run of lines of the file. Two spaces and LF when the file shows neither. */
function sourceLayout(rawBytes: Buffer): { indent: string; eol: string } {
  const head = rawBytes.subarray(0, 4096).toString('utf-8')
  const found = /^\uFEFF?\{(\r?\n)([ \t]{1,10})"/.exec(head)
  return found === null ? { indent: '  ', eol: '\n' } : { indent: found[2] ?? '  ', eol: found[1] ?? '\n' }
}

/** Return `[sidecarPath, created]` for the stripped version of `rawBytes`. If a sidecar already exists for this exact content (same SHA-256), return it directly without re-stripping (`created=false`). Otherwise parse, strip, write, and return (`created=true`). Throws `Error` if `rawBytes` is not valid JSON or not a recognisable notebook dict. */
export function getOrCreateSidecar(
  rawBytes: Buffer,
  cacheRoot: string,
  opts: { maxCount?: number; maxAgeMs?: number } = {},
): [string, boolean] {
  const sha = fingerprintContent(rawBytes)
  const sidecarDir = path.join(cacheRoot, 'nb_strip', sha)
  const sidecarPath = path.join(sidecarDir, 'stripped.ipynb')

  // A copy without the marker was stored by a version that kept secrets in plain form: it is never served, and the rewrite below replaces it.
  const markerPath = path.join(sidecarDir, SIDECAR_REDACTED_MARKER)
  if (fs.existsSync(sidecarPath) && fs.existsSync(markerPath)) {
    return [sidecarPath, false]
  }

  let nb: unknown
  try {
    nb = JSON.parse(rawBytes.toString('utf-8'))
  } catch (err) {
    throw new Error(`Failed to parse notebook JSON: ${String(err)}`, { cause: err })
  }

  if (typeof nb !== 'object' || nb === null || !('cells' in nb)) {
    throw new Error('Not a notebook')
  }

  const nbDict = nb as NotebookDict
  const stripped = stripNotebook(nbDict)

  // Create directory with retry for Windows race conditions.
  try {
    ensureDirSync(sidecarDir)
  } catch (err) {
    if (!fs.existsSync(sidecarDir)) {
      throw err
    }
  }

  // A redactor that threw leaves the placeholder as the copy, with no marker, so the raw text is never stored or served and the next Read of the notebook tries again.
  let strippedJson = WITHHELD_PLACEHOLDER
  let redacted = false
  try {
    const layout = sourceLayout(rawBytes)
    const text = redactSecrets(JSON.stringify(stripped, null, layout.indent) + '\n', undefined, { keepLineCount: true }).text
    strippedJson = layout.eol === '\n' ? text : text.replace(/\n/g, layout.eol)
    redacted = true
  } catch {
    // The placeholder stands.
  }
  atomicWriteBytes(sidecarPath, Buffer.from(strippedJson, 'utf-8'))
  if (redacted) atomicWriteBytes(markerPath, Buffer.from('1\n', 'utf-8'))

  pruneSidecars(cacheRoot, opts.maxCount ?? SIDECAR_DEFAULT_MAX_COUNT, opts.maxAgeMs ?? SIDECAR_DEFAULT_MAX_AGE_MS)

  return [sidecarPath, true]
}
