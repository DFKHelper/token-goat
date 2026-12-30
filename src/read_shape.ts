/** What the session's last Read of each file actually delivered, when that was less than the whole file, kept beside the session so a later Edit of the file can be booked against it. A structural rewrite (outline, skeleton, body/comment/prose fold) or a partial window hands the model part of a file, and an Edit composed from that part may land on lines it was never shown. Nothing recorded the pairing, so there was no way to say how often it happens. postReadHandler writes the shape here and clears it on the next Read that delivers the whole file; postEditHandler reads it. Read and Edit run as separate hook processes, so the record lives on disk, one small JSON map per state key. Best-effort throughout: a failed read or write loses a measurement, never a hook. */

import { readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { hostPathOfIndexKey } from './paths.js'
import { foldPath } from './path_containment.js'
import { sessionSidecarPath } from './session_store.js'
import { ensureDirSync } from './util.js'

/** How a Read fell short of the whole file: `outline` and `skeleton` replaced it with its structure, `fold` withheld bodies, comments or paragraphs inside it, `truncated` is the harness cutting it at its own cap, and `partial` is a window that did not cover the file. */
export type ReadShape = 'outline' | 'skeleton' | 'fold' | 'truncated' | 'partial'

const SHAPES: ReadonlySet<string> = new Set<ReadShape>(['outline', 'skeleton', 'fold', 'truncated', 'partial'])

// Not `.json`: sessionSidecarPath refuses any other file ending in `.json`, because every reader that lists the sessions directory takes one to be a session.
const SHAPE_SUFFIX = '.read-shape'

// Keys of the own-write marks, which share the map with the shapes: an absolute path never starts with this.
const OWN_WRITE_PREFIX = 'own-write:'

// Keys of the notes an own Edit leaves between its pre and post hooks, for a stamp that held before it.
const OWN_EDIT_PREFIX = 'own-edit:'

// A session touches far fewer files than this; the cap only bounds a runaway one, dropping the oldest entries first.
const MAX_ENTRIES = 512

function load(target: string): Record<string, ReadShape> {
  try {
    const parsed: unknown = JSON.parse(readFileSync(target, 'utf8'))
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, ReadShape>) : {}
  } catch {
    return {}
  }
}

/** Record that the last Read of `file` under `stateKey` delivered `shape`, or, with `null`, that it delivered the whole file. A whole-file Read of a file with no record writes nothing, so the common case costs one failed open. */
export function recordReadShape(stateKey: string, file: string, shape: ReadShape | null): void {
  const target = sessionSidecarPath(stateKey, SHAPE_SUFFIX)
  if (target === null) return
  try {
    const shapes = load(target)
    if (shape === null) {
      if (!Object.hasOwn(shapes, file)) return
      delete shapes[file]
    } else {
      // Re-inserted so the key order stays oldest-first for the cap below.
      delete shapes[file]
      shapes[file] = shape
    }
    const keys = Object.keys(shapes)
    if (keys.length === 0) {
      rmSync(target, { force: true })
      return
    }
    for (const k of keys.slice(0, Math.max(0, keys.length - MAX_ENTRIES))) delete shapes[k]
    ensureDirSync(dirname(target))
    writeFileSync(target, JSON.stringify(shapes), 'utf8')
  } catch {
    // See the module doc comment.
  }
}

/** Whether our copy of a file is still the file: `holds` when the stamp taken at the last whole Read or own Write matches the file now, `moved` when the file has another size or mtime since, `none` when there is no stamp for this compaction epoch or the file cannot be stat'ed. */
export type StampVerdict = 'holds' | 'moved' | 'none'

// The stamp and the pending-edit mark are keyed by the case-folded path, so a Windows path spelled in another case finds the same one; the stat goes to the host path, which a WSL mount spelling resolves.
function stampKey(file: string): string {
  return OWN_WRITE_PREFIX + foldPath(file)
}

function pendingKey(file: string): string {
  return OWN_EDIT_PREFIX + foldPath(file)
}

function currentStamp(file: string, epoch: number): string | null {
  try {
    const st = statSync(hostPathOfIndexKey(file))
    return `${st.size}:${st.mtimeMs}:${epoch}`
  } catch {
    return null
  }
}

function verdictOf(marks: Record<string, unknown>, file: string, epoch: number): StampVerdict {
  const stamp = marks[stampKey(file)]
  if (typeof stamp !== 'string' || !stamp.endsWith(`:${epoch}`)) return 'none'
  const now = currentStamp(file, epoch)
  if (now === null) return 'none'
  return stamp === now ? 'holds' : 'moved'
}

/** Whether the stamp of `file` under `stateKey` still holds at compaction `epoch`. */
export function ownStampVerdict(stateKey: string, file: string, epoch: number): StampVerdict {
  const target = sessionSidecarPath(stateKey, SHAPE_SUFFIX)
  return target === null ? 'none' : verdictOf(load(target), file, epoch)
}

/** The shape of the last Read of `file` under `stateKey` when it fell short of the whole file, or `null` when it did not, or when there is no record. With `epoch` (the compaction epoch), a file whose stamp holds (see {@link recordKnownStamp}) reads as whole too, since every line of it is one the model wrote or read whole. */
export function readShapeOf(stateKey: string, file: string, epoch?: number): ReadShape | null {
  const target = sessionSidecarPath(stateKey, SHAPE_SUFFIX)
  if (target === null) return null
  const shapes = load(target)
  if (epoch !== undefined && verdictOf(shapes, file, epoch) === 'holds') return null
  const shape = Object.hasOwn(shapes, file) ? shapes[file] : undefined
  return shape !== undefined && SHAPES.has(shape) ? shape : null
}

function saveMarks(target: string, marks: Record<string, unknown>): void {
  const keys = Object.keys(marks)
  for (const k of keys.slice(0, Math.max(0, keys.length - MAX_ENTRIES))) delete marks[k]
  ensureDirSync(dirname(target))
  writeFileSync(target, JSON.stringify(marks), 'utf8')
}

/** Stamp `file` under `stateKey` with its size, mtime and the compaction `epoch`: after a whole Read or a whole Write by the session, the file is the one the model holds until the stamp stops matching. Best-effort. */
export function recordKnownStamp(stateKey: string, file: string, epoch: number): void {
  const target = sessionSidecarPath(stateKey, SHAPE_SUFFIX)
  if (target === null) return
  try {
    const stamp = currentStamp(file, epoch)
    if (stamp === null) return
    const marks = load(target) as Record<string, unknown>
    delete marks[stampKey(file)]
    delete marks[pendingKey(file)]
    marks[stampKey(file)] = stamp
    saveMarks(target, marks)
  } catch {
    // See the module doc comment.
  }
}

/** Before an own Edit of `file`: note that the stamp held, so {@link moveStampAfterEdit} may carry it past the edit. A stamp that did not hold leaves no note, and drops a stale one. Best-effort. */
export function armStampForEdit(stateKey: string, file: string, epoch: number): void {
  const target = sessionSidecarPath(stateKey, SHAPE_SUFFIX)
  if (target === null) return
  try {
    const marks = load(target) as Record<string, unknown>
    const holds = verdictOf(marks, file, epoch) === 'holds'
    if (!holds && !Object.hasOwn(marks, pendingKey(file))) return
    delete marks[pendingKey(file)]
    if (holds) marks[pendingKey(file)] = marks[stampKey(file)]
    saveMarks(target, marks)
  } catch {
    // See the module doc comment.
  }
}

/** After an own Edit of `file`: when the stamp held just before the edit, stamp the file as it is now, since the edit is the model's own; otherwise leave the stamp to show the file moved. Best-effort. */
export function moveStampAfterEdit(stateKey: string, file: string, epoch: number): void {
  const target = sessionSidecarPath(stateKey, SHAPE_SUFFIX)
  if (target === null) return
  try {
    const marks = load(target) as Record<string, unknown>
    if (!Object.hasOwn(marks, pendingKey(file))) return
    const stamp = currentStamp(file, epoch)
    delete marks[pendingKey(file)]
    if (stamp !== null) marks[stampKey(file)] = stamp
    saveMarks(target, marks)
  } catch {
    // See the module doc comment.
  }
}
