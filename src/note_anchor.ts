// Whether an anchored note's symbol still has the body it had when the note was set. Read-time, against the index the worker's reindex keeps current, so the worker never has to write the notes file. Callers load this module lazily and hand anchorStatus to project_memory.ts as its AnchorStatusOf, which keeps the index reader off every hook's eager import path.

import * as fs from 'node:fs';
import { globalDbPath } from './constants.js';
import { getReadDb } from './db.js';
import { getFileEntry } from './index_reader.js';
import { computeSymbolFingerprints, symbolNamesInFile } from './notes.js';
import { resolveIndexPath } from './paths.js';
import type { AnchorStatus, AnchorStatusOf, NoteAnchor } from './project_memory.js';

/** The resolver for one listing of notes: once the index fails to open it answers `unknown` for every later note without asking again, because each failed open retries until the WAL deadline and a listing of N notes would wait N times. A new one per listing, never shared, so the next listing asks afresh. */
export function listingAnchorStatus(dbPath: string = globalDbPath()): AnchorStatusOf {
  let unreadable = false;
  return (root, anchor) => (unreadable ? 'unknown' : anchorStatus(root, anchor, dbPath, () => { unreadable = true; }));
}

/** A hash that no longer matches is a change only when the parser that cut the symbol is the one that cut it when the note was set: a newer parser may span the same source differently, which the hash cannot tell from an edit. A note with no stamp, or an index with none, keeps the old answer. */
function changedOrUnknown(abs: string, anchor: NoteAnchor, dbPath: string): AnchorStatus {
  if (anchor.stamp === undefined) return 'changed';
  const now = getFileEntry(abs, dbPath)?.parserSha ?? '';
  return now !== '' && now !== anchor.stamp ? 'unknown' : 'changed';
}

/** Compare the anchored symbol's indexed body under `root` against the hash recorded when the note was set. `onUnreadable` is told when the index could not be opened at all. */
export function anchorStatus(root: string, anchor: NoteAnchor, dbPath: string = globalDbPath(), onUnreadable?: () => void): AnchorStatus {
  try {
    const abs = resolveIndexPath(anchor.file, root);
    if (!fs.existsSync(abs)) return 'gone';
    try {
      getReadDb(dbPath);
    } catch {
      onUnreadable?.();
      return 'unknown';
    }
    const now = computeSymbolFingerprints(abs, anchor.symbol, dbPath);
    if (now.length === 1) return now[0] === anchor.sha ? 'current' : changedOrUnknown(abs, anchor, dbPath);
    // A name that has become ambiguous since the note was set is current while the declaration it was bound to is unchanged; otherwise which one it meant is unknowable.
    if (now.length > 1) return now.includes(anchor.sha) ? 'current' : 'unknown';
    // No row for the symbol. That means it is gone only when the file has rows at all; a file the index has not reached yet says nothing about it.
    return symbolNamesInFile(abs, dbPath).length > 0 ? 'gone' : 'unknown';
  } catch {
    return 'unknown';
  }
}
