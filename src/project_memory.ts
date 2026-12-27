/** Per-project persistent key-value memory for session-start context injection. Stored as TOML for reads at startup. */

import * as fs from 'node:fs';
import * as path from 'node:path';

import { dataDir } from './constants.js';
import { findProject } from './project.js';
import { fenceUntrustedFileContent } from './injection_scan.js';
import { redactOrWithhold } from './redact_or_withhold.js';
import { formatAge } from './skill_cache.js';
import { atomicWriteText, countNoun, ensureDirSync, LOCK_WAIT_MS_HARDENED, sleepSync, withFileLock, withRetryOnLock } from './util.js';
import { getSharedMemoryDb, redactSharedMemoryText, sharedMemoryDigest } from './shared_memory_db.js';

export const MAX_ENTRIES = 30;
const MAX_VALUE_LEN = 300;
const MAX_TOTAL_CHARS = 4000;
const KEY_RE = /^[A-Za-z0-9_-]{1,80}$/;
// A note's set time is a comment on the line before its entry, because older binaries share this file and skip `#` lines, where any other new line shape would land in their unparsed list and make them refuse every later update. Only the shape `new Date().toISOString()` writes is read as a time.
const SET_AT_RE = /^#\s*set\s+(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z)$/;
// An anchored note's symbol is a comment for the same reason. The file is matched greedily and the symbol cannot hold `:` or `@`, so a path containing either still splits on the last `::` and the last `@`.
const ANCHOR_RE = /^#\s*anchor:\s*(\S.*)::([^:@\s]+)@([0-9a-f]{64})$/;
/** The verdicts a note may carry on whether acting on its lesson helped. */
export const NOTE_VERDICTS = ['helped', 'hurt', 'no effect', 'confounded'] as const;
export type NoteVerdict = (typeof NOTE_VERDICTS)[number];
// What triggered a note, the evidence behind it and its verdict are comments too, for the same reason: an older binary skips them, while one more key = "value" line shape would make it refuse every update. `.` stops at a line break, so a field is read back only if it is one line, which {@link normalizeNoteDetails} guarantees.
const CUE_RE = /^#\s*cue:\s*(\S.*)$/;
const EVIDENCE_RE = /^#\s*evidence:\s*(\S.*)$/;
const VERDICT_RE = new RegExp(`^#\\s*verdict:\\s*(${NOTE_VERDICTS.join('|')})$`);
// Neither field is longer than MAX_VALUE_LEN, the longest a note's lesson is shown; the cue is shorter because the session-start block prints it on every note line.
const MAX_CUE_LEN = 200;
const MAX_EVIDENCE_LEN = MAX_VALUE_LEN;

/** The indexed symbol a note describes: its file relative to the project root with forward slashes, its name, and the fingerprint of its body when the note was set. */
export interface NoteAnchor {
  file: string;
  symbol: string;
  sha: string;
}

/** What a note records beside its lesson: the situation that triggered it, the evidence behind it, and whether acting on it helped. A note with no evidence is shown as unverified. */
export interface NoteDetails {
  cue?: string;
  evidence?: string;
  verdict?: NoteVerdict;
}

/** {@link NoteDetails} as a caller hands it over, the verdict still an unchecked string. */
export interface NoteDetailsInput {
  cue?: string;
  evidence?: string;
  verdict?: string;
}

/** A note's value and, when its file records one, the ISO 8601 UTC time setEntry last wrote it, the symbol it is anchored to and its {@link NoteDetails}. A note written before notes carried a time, or saved since by a binary that drops the comment, has none; the same goes for an anchor and for details. */
export interface NoteEntry extends NoteDetails {
  value: string;
  setAt?: string;
  anchor?: NoteAnchor;
}

/** A note's details with each field as one line, trimmed and within its cap, or an error naming the field. A line break (CRLF, CR, LF, NEL, LS, PS) becomes the visible two-character `\n` the note's value uses, because a raw one would write a line the older reader cannot parse and every update by an older binary would then refuse. A blank field is no field. */
export function normalizeNoteDetails(input: NoteDetailsInput): NoteDetails {
  const details: NoteDetails = {};
  for (const [field, max] of [['cue', MAX_CUE_LEN], ['evidence', MAX_EVIDENCE_LEN]] as const) {
    const raw = input[field];
    if (raw === undefined) continue;
    // Trimmed before folding, so line breaks around the text are dropped rather than kept as a visible `\n`, and a field of nothing else is no field.
    const text = oneLineNoteValue(raw.trim());
    if (text.length === 0) continue;
    if (text.length > max) throw new Error(`Invalid ${field}: ${text.length} characters, over the ${max}-character limit`);
    details[field] = text;
  }
  const verdict = input.verdict?.trim();
  if (verdict !== undefined && verdict.length > 0) {
    const known = NOTE_VERDICTS.find((v) => v === verdict);
    if (known === undefined) throw new Error(`Invalid verdict ${JSON.stringify(verdict)}: use one of ${NOTE_VERDICTS.join(', ')}`);
    details.verdict = known;
  }
  return details;
}

/** The comment lines that record `details`, in the order the reader expects them before the note's entry. */
function detailLines(details: NoteDetails): string[] {
  const lines: string[] = [];
  if (details.cue !== undefined) lines.push(`# cue: ${details.cue}`);
  if (details.evidence !== undefined) lines.push(`# evidence: ${details.evidence}`);
  if (details.verdict !== undefined) lines.push(`# verdict: ${details.verdict}`);
  return lines;
}

/** The bracketed marker after a note's age in the session-start block: `[helped; cue: deploy failed]`, or `[unverified]` first when the note has no evidence, so a guess is never read as a finding. Empty for a note that has evidence and neither a verdict nor a cue. */
export function detailsLabel(note: NoteEntry): string {
  const parts: string[] = [];
  if (note.evidence === undefined) parts.push('unverified');
  if (note.verdict !== undefined) parts.push(note.verdict);
  if (note.cue !== undefined) {
    // A hand-edited notes file can hold a line break the set path would have folded, and it must not start a line of its own in the block.
    const cue = oneLineNoteValue(note.cue);
    parts.push(`cue: ${cue.length <= MAX_CUE_LEN ? cue : cue.slice(0, MAX_CUE_LEN) + '…'}`);
  }
  return parts.length === 0 ? '' : ` [${parts.join('; ')}]`;
}

/** Whether an anchored note's symbol still has the body it had when the note was set. `unknown` makes no claim: the file is not indexed, or the index could not be read. */
export type AnchorStatus = 'current' | 'changed' | 'gone' | 'unknown';

/** Resolves an anchor's status under a project root. Passed in rather than imported, because the resolver (note_anchor.ts) pulls in the index reader, and this module sits on every hook's eager import path while only session start and the note command need anchors resolved. */
export type AnchorStatusOf = (root: string, anchor: NoteAnchor) => AnchorStatus;

/** The marker appended to a note's line, empty when there is nothing to flag. */
export function anchorLabel(status: AnchorStatus): string {
  if (status === 'changed') return ' (changed since note)';
  if (status === 'gone') return ' (anchored symbol gone)';
  return '';
}

/** The comment line that records `anchor`, or null when the anchor could not be read back from it (a name holding `:`, `@` or whitespace), so a caller refuses it instead of saving an anchor that silently disappears. */
export function anchorLine(anchor: NoteAnchor): string | null {
  const line = `# anchor: ${anchor.file}::${anchor.symbol}@${anchor.sha}`;
  const back = ANCHOR_RE.exec(line);
  return back !== null && back[1] === anchor.file && back[2] === anchor.symbol ? line : null;
}

/** An empty map for notes keyed by user-supplied names. KEY_RE admits `__proto__`, `constructor`, `toString` and the rest of Object.prototype's names; on a plain object the first is dropped on assignment and the others answer `in` without ever being set. Membership is still tested with Object.hasOwn. */
function noteMap<T>(): Record<string, T> {
  return Object.create(null) as Record<string, T>;
}

// Ordinal (not locale-aware) sort -- an unlocaled localeCompare() orders differently across Node's small-icu vs full-icu builds and different system default locales, which would make key ordering (and thus setEntry's eviction and buildInjection's display order) nondeterministic across machines/CI runners.
function ordinal(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Return the TOML file path for this project's memory entries. */
export function memoryPath(projectHash: string): string {
  // Uses the shared platform-aware data-dir resolver (constants.ts::dataDir), which branches Windows (%LOCALAPPDATA%\dfk-helper\token-goat) vs macOS (~/Library/Application Support/token-goat) vs Linux XDG, and validates any env-var override via safeEnvDir before using it. constants.ts is a dependency-free leaf module (only imports version.js), so there is no circular-dependency risk here.
  return path.join(dataDir(), 'projects', `${projectHash}_memory.toml`);
}

function validateKey(key: string): void {
  if (!KEY_RE.test(key)) {
    throw new Error(
      `Invalid memory key ${JSON.stringify(key)}: use only letters, digits, hyphens, underscores (max 80 chars)`
    );
  }
}

/** Simple TOML parser for key=value format (no nested tables). The 1-based number of every line that is neither blank, a comment, nor an entry is pushed onto `unparsed`. A `# set <ISO time>` comment dates the next entry line only, recorded in `setAt`; an entry with none, or with a time that does not parse, is undated there. A `# anchor: file::symbol@sha` comment anchors the next entry line the same way, recorded in `anchors`, whichever order the two comments come in. The `# cue:`, `# evidence:` and `# verdict:` comments do the same, recorded in `details`; a verdict outside the four known is ignored. */
function parseTOML(content: string, unparsed: number[] = [], setAt = new Map<string, string>(), anchors = new Map<string, NoteAnchor>(), details = new Map<string, NoteDetails>()): Record<string, string> {
  const result = noteMap<string>();
  let pendingSetAt: string | undefined;
  let pendingAnchor: NoteAnchor | undefined;
  let pendingDetails: NoteDetails = {};
  for (const [i, line] of content.split('\n').entries()) {
    const trimmed = line.trim();
    if (!trimmed) {
      continue;
    }
    if (trimmed.startsWith('#')) {
      const time = SET_AT_RE.exec(trimmed)?.[1];
      if (time !== undefined && !Number.isNaN(Date.parse(time))) pendingSetAt = time;
      const anchor = ANCHOR_RE.exec(trimmed);
      if (anchor !== null) pendingAnchor = { file: anchor[1] as string, symbol: anchor[2] as string, sha: anchor[3] as string };
      const cue = CUE_RE.exec(trimmed)?.[1];
      if (cue !== undefined) pendingDetails.cue = cue;
      const evidence = EVIDENCE_RE.exec(trimmed)?.[1];
      if (evidence !== undefined) pendingDetails.evidence = evidence;
      const verdict = NOTE_VERDICTS.find((v) => v === VERDICT_RE.exec(trimmed)?.[1]);
      if (verdict !== undefined) pendingDetails.verdict = verdict;
      continue;
    }
    const entrySetAt = pendingSetAt;
    const entryAnchor = pendingAnchor;
    const entryDetails = pendingDetails;
    pendingSetAt = undefined;
    pendingAnchor = undefined;
    pendingDetails = {};
    // The `s` flag lets `.` cross U+2028/U+2029, which older versions wrote raw inside a value and which would otherwise leave that line unreadable and every later update refused.
    const match = trimmed.match(/^([A-Za-z0-9_-]+)\s*=\s*"(.*)"\s*$/s);
    if (match) {
      const [, key, value] = match;
      if (key && value !== undefined) {
        // Unescape TOML string escapes in a single pass to avoid sequential-replace interference (e.g. "a\\nb" → "a\nb" not "a\<NL>b").
        const unescaped = value.replace(/\\(u202[89]|[\\nrt"])/g, (_, c: string) => {
          switch (c) {
            case 'u2028': return '\u2028'
            case 'u2029': return '\u2029'
            case '\\': return '\\'
            case 'n': return '\n'
            case 'r': return '\r'
            case '"': return '"'
            default: return _
          }
        });
        result[key] = unescaped;
        if (entrySetAt === undefined) setAt.delete(key);
        else setAt.set(key, entrySetAt);
        if (entryAnchor === undefined) anchors.delete(key);
        else anchors.set(key, entryAnchor);
        if (Object.keys(entryDetails).length === 0) details.delete(key);
        else details.set(key, entryDetails);
      }
    } else {
      unparsed.push(i + 1);
    }
  }
  return result;
}

/** Read and parse the TOML file. An absent file is no entries; a read that fails any other way throws, because setEntry and unsetEntry save what this returns, and answering "no entries" to a scanner briefly holding a just-written file made them replace every note with the one they were changing. That brief lock is retried first. For the same reason `forUpdate` refuses a file with a line the parser cannot read, such as a value a hand edit continued onto a second line: a read skips it, and a save of what was read would delete it. */
function loadRaw(filePath: string, forUpdate = false, setAt?: Map<string, string>, anchors?: Map<string, NoteAnchor>, details?: Map<string, NoteDetails>): Record<string, string> {
  let content = '';
  try {
    withRetryOnLock(() => {
      content = fs.readFileSync(filePath, 'utf-8');
    });
  } catch (err) {
    if ((err as { code?: unknown }).code === 'ENOENT') return noteMap<string>();
    throw err;
  }
  const unparsed: number[] = [];
  const entries = parseTOML(content, unparsed, setAt, anchors, details);
  if (forUpdate && unparsed.length > 0) {
    const one = unparsed.length === 1;
    throw new Error(`Not updating ${filePath}: ${one ? 'line' : 'lines'} ${unparsed.join(', ')} ${one ? 'is' : 'are'} not in the key = "value" form, and saving would drop ${one ? 'it' : 'them'}. Fix or remove ${one ? 'it' : 'them'}, then try again.`);
  }
  return entries;
}

/** Serialize entries to TOML and write atomically, each dated entry preceded by its `# set <ISO time>` comment, each anchored one by its `# anchor:` comment, and each with details by their `# cue:`, `# evidence:` and `# verdict:` comments. */
function save(filePath: string, entries: Record<string, string>, setAt = new Map<string, string>(), anchors = new Map<string, NoteAnchor>(), details = new Map<string, NoteDetails>()): void {
  const lines: string[] = [];
  const sorted = Object.entries(entries).sort(([a], [b]) => ordinal(a, b));
  for (const [k, v] of sorted) {
    const escaped = v
      .replace(/\\/g, '\\\\')
      .replace(/"/g, '\\"')
      .replace(/\r/g, '\\r')
      .replace(/\n/g, '\\n')
      .replace(/\u2028/g, '\\u2028')
      .replace(/\u2029/g, '\\u2029');
    const time = setAt.get(k);
    if (time !== undefined) lines.push(`# set ${time}`);
    const anchor = anchors.get(k);
    const anchored = anchor === undefined ? null : anchorLine(anchor);
    if (anchored !== null) lines.push(anchored);
    const noteDetails = details.get(k);
    if (noteDetails !== undefined) lines.push(...detailLines(noteDetails));
    lines.push(`${k} = "${escaped}"`);
  }

  const content = lines.length > 0 ? lines.join('\n') + '\n' : '';
  const dir = path.dirname(filePath);
  ensureDirSync(dir);

  // Atomic write via the shared helper (unique pid+hrtime temp filename, retries on transient Windows file-lock errors) instead of a hand-rolled fixed `.tmp` name that two concurrent processes writing the same project's memory file could collide on.
  atomicWriteText(filePath, content);
}

/** Return all memory entries for project_hash: an empty dict when it has none, an error when its file cannot be read, so `note list` never reports "(no notes set)" for notes it could not open. */
export function loadEntries(projectHash: string): Record<string, string> {
  const entries = loadRaw(memoryPath(projectHash));
  // Masked on every read too: a note stored before the store masked it is still printed clean.
  for (const [k, v] of Object.entries(entries)) entries[k] = redactOrWithhold(v, true);
  return entries;
}

function maskNoteDetails(details: NoteDetails): NoteDetails {
  const out: NoteDetails = { ...details };
  if (out.cue !== undefined) out.cue = redactOrWithhold(out.cue, true);
  if (out.evidence !== undefined) out.evidence = redactOrWithhold(out.evidence, true);
  if (out.verdict !== undefined) out.verdict = NOTE_VERDICTS.find((v) => v === redactOrWithhold(out.verdict as string, true)) ?? out.verdict;
  return out;
}

/** Like {@link loadEntries}, in the same key order, with each note's set time and anchor when its file records them. */
export function loadDatedEntries(projectHash: string): Record<string, NoteEntry> {
  const setAt = new Map<string, string>();
  const anchors = new Map<string, NoteAnchor>();
  const details = new Map<string, NoteDetails>();
  const entries = loadRaw(memoryPath(projectHash), false, setAt, anchors, details);
  const result = noteMap<NoteEntry>();
  for (const [key, value] of Object.entries(entries)) {
    const note: NoteEntry = { value: redactOrWithhold(value, true) };
    const time = setAt.get(key);
    if (time !== undefined) note.setAt = time;
    const anchor = anchors.get(key);
    if (anchor !== undefined) note.anchor = anchor;
    const stored = details.get(key);
    if (stored !== undefined) Object.assign(note, maskNoteDetails(stored));
    result[key] = note;
  }
  return result;
}

/** ` (set 3h ago)` for a dated note, measured against `now`; empty for an undated one. A time ahead of `now`, from a clock that moved back, reads as 0s. */
export function noteAgeLabel(note: NoteEntry, now = Date.now()): string {
  if (note.setAt === undefined) return '';
  return ` (set ${formatAge(Math.max(0, now - Date.parse(note.setAt)))} ago)`;
}

/** A note's value as one line: each line break (CRLF, CR, LF, NEL, LS, PS) becomes a visible two-character `\n`, so a multi-line value cannot start a heading, bullet or code fence of its own in the block it is printed into. */
export function oneLineNoteValue(value: string): string {
  return value.replace(/\r\n|[\r\n\u0085\u2028\u2029]/g, '\\n');
}

/** Order notes newest-set first, then undated ones in ordinal key order; dated notes set in the same millisecond also fall back to ordinal order. setEntry evicts from the tail of this order and buildInjection prints from its head, so the note dropped at capacity and the note omitted at the size cap are both the oldest. */
function byRecency(a: string, aSetAt: string | undefined, b: string, bSetAt: string | undefined): number {
  const ta = aSetAt === undefined ? Number.NEGATIVE_INFINITY : Date.parse(aSetAt);
  const tb = bSetAt === undefined ? Number.NEGATIVE_INFINITY : Date.parse(bSetAt);
  return ta !== tb ? (ta > tb ? -1 : 1) : ordinal(a, b);
}

/** What a `note set` displaced: the key's old value when it already existed, and the keys evicted to stay within MAX_ENTRIES. */
export interface SetResult {
  previous?: string;
  evicted: string[];
}

/** Set key to value in this project's memory, stamped with the current time, with the cue, evidence and verdict in `noteDetails` when given (see {@link normalizeNoteDetails}; a refused field throws before anything is written). Enforces MAX_ENTRIES by evicting the oldest-set entries to make room for new entries; undated entries count as older than any dated one, and among them the alphabetically last goes first. */
export function setEntry(projectHash: string, key: string, value: string, anchor?: NoteAnchor, noteDetails?: NoteDetailsInput): SetResult {
  validateKey(key);
  // Before the lock and the directory, so a refused field leaves the file untouched.
  const newDetails = maskNoteDetails(normalizeNoteDetails(noteDetails ?? {}));
  const maskedValue = redactOrWithhold(value, true);
  const p = memoryPath(projectHash);
  const dir = path.dirname(p);
  ensureDirSync(dir);

  // load-modify-save is a read-modify-write race: two concurrent `token-goat note` calls for the same project could each read the same pre-write state and the second save() would silently clobber the first's entry. Lock the critical section, same as session_store.ts's saveSessionState and config_commands.ts's `config set`, through {@link underNotesLock}, which refuses rather than run the update unlocked. withFileLock returns `undefined` both when fn() could not be run (lock unobtainable) and, indistinguishably, when fn() itself legitimately returns undefined -- so fn must return a non-undefined sentinel or a successful run is misread as a failed acquire and re-run a second time (doubling every write). Mirrors session_store.ts's writeMerged: (): true.
  const result: SetResult = { evicted: [] };
  const doSet = (): true => {
    const setAt = new Map<string, string>();
    const anchors = new Map<string, NoteAnchor>();
    const details = new Map<string, NoteDetails>();
    const entries = loadRaw(p, true, setAt, anchors, details);
    // Read under the lock, so the value reported as replaced is the one this write actually overwrote, even when another process set the key a moment earlier.
    const old = Object.hasOwn(entries, key) ? entries[key] : undefined;
    if (old !== undefined) result.previous = old;

    // If this is a new key and we're at capacity, evict the oldest-set entries to make room: the same notes buildInjection's newest-first order would omit first at its size cap.
    const isNewKey = !Object.hasOwn(entries, key);
    if (isNewKey && Object.keys(entries).length >= MAX_ENTRIES) {
      const keysToKeep = MAX_ENTRIES - 1;
      const allKeys = Object.keys(entries).sort((a, b) => byRecency(a, setAt.get(a), b, setAt.get(b)));
      for (const k of allKeys.slice(keysToKeep)) {
        result.evicted.push(k);
        delete entries[k];
        setAt.delete(k);
        anchors.delete(k);
        details.delete(k);
      }
    }

    entries[key] = maskedValue;
    setAt.set(key, new Date().toISOString());
    // A note set again without an anchor loses the old one: the anchor describes the value it was set with, not the key.
    if (anchor === undefined) anchors.delete(key);
    else anchors.set(key, anchor);
    // Details, like the anchor, describe the value they were set with, so a note set again without them has none.
    if (Object.keys(newDetails).length === 0) details.delete(key);
    else details.set(key, newDetails);
    save(p, entries, setAt, anchors, details);
    return true;
  };
  underNotesLock(p, doSet);
  return result;
}

/** Run a load-modify-save of the notes file at `p` holding its lock, or throw having changed nothing. withFileLock answers `undefined` both for a lock it waited on and never got and for one it could not create at all, and these updates used to run anyway on that answer: the unlocked read-modify-write the lock exists to prevent, where a concurrent writer's note is lost to whichever save lands last. A lock that could not be created is retried briefly, since a scanner holding the directory entry fails the create for a moment; a lock still held by a live process after the long wait is not, because waiting again would not change the answer. */
function underNotesLock(p: string, update: () => true): void {
  const lockPath = `${p}.lock`;
  // The lock lives beside the file, so a project with no notes yet needs the directory before it can be locked at all.
  ensureDirSync(path.dirname(p));
  for (let attempt = 1; attempt <= 3; attempt++) {
    if (withFileLock(lockPath, update, { waitMs: LOCK_WAIT_MS_HARDENED }) !== undefined) return;
    if (fs.existsSync(lockPath)) break;
    if (attempt < 3) sleepSync(50 * attempt);
  }
  throw new Error(`Could not lock ${p} for writing; no note was changed. Another token-goat process may be writing notes: try again.`);
}

/** Remove key from this project's memory; false when the key was not there, decided under the same lock that removes it. */
export function unsetEntry(projectHash: string, key: string): boolean {
  validateKey(key);
  const p = memoryPath(projectHash);
  let removed = false;
  const doUnset = (): true => {
    const setAt = new Map<string, string>();
    const anchors = new Map<string, NoteAnchor>();
    const details = new Map<string, NoteDetails>();
    const entries = loadRaw(p, true, setAt, anchors, details);
    if (Object.hasOwn(entries, key)) {
      delete entries[key];
      save(p, entries, setAt, anchors, details);
      removed = true;
    }
    return true;
  };
  underNotesLock(p, doUnset);
  return removed;
}

/** Remove all memory entries for project_hash. */
export function clearAll(projectHash: string): void {
  const p = memoryPath(projectHash);
  const doClear = (): true => {
    if (fs.existsSync(p)) {
      save(p, {});
    }
    return true;
  };
  underNotesLock(p, doClear);
  clearSymbolDiscoveries(projectHash);
}

/** Build a compact Markdown block of memory entries for session-start injection. Returns null when no entries stored. A note without evidence carries `[unverified]`. With the project `root` and a `statusOf` resolver, an anchored note whose symbol has changed or gone since it was set carries a marker saying so. */
export function buildInjection(projectHash: string, root?: string, statusOf?: AnchorStatusOf): string | null {
  try {
    const entries = loadDatedEntries(projectHash);
    if (Object.keys(entries).length === 0) {
      return null;
    }
    const now = Date.now();

    const header = '### Project notes (`token-goat note set <key> "<finding>"`)';
    // The notes are fenced as data: anything that can write the notes file (a repo script, a tool the agent ran, a hand edit) otherwise speaks in the session's own voice at every start. The header and the trailer are token-goat's words and stay outside the fence.
    const render = (shown: string[], skipped: number): string => {
      const parts = [header];
      if (shown.length > 0) parts.push(fenceUntrustedFileContent(shown.join('\n')));
      if (skipped > 0) parts.push(`- (+${countNoun(skipped, 'more memory entry', 'more memory entries')} omitted)`);
      return parts.join('\n');
    };

    // Newest-set first, undated after in ordinal order, so the size cap below omits the oldest notes, the ones setEntry evicts first. An explicit sort, not raw Object.entries() order: JS engines enumerate canonical-integer-string keys (e.g. "9", "10") in ascending numeric order regardless of insertion order. The age marker and the details marker are part of each line, so the cap counts them; the evidence text itself is never printed here.
    const entries_list = Object.entries(entries).sort(([a, na], [b, nb]) => byRecency(a, na.setAt, b, nb.setAt));
    // Stop at the first note that does not fit rather than skipping it for a shorter one further down, which would show an older note in place of a newer one. Everything not shown, including notes past the first MAX_ENTRIES of a hand-edited file, is counted in the trailer. Each candidate is measured as the block that would be returned if it were the last note shown -- fence, whatever neutralizing the fence does to a note, and the trailer counting the rest -- so the block returned below is always one already measured against the cap.
    const shown: string[] = [];
    for (const [key, note] of entries_list.slice(0, MAX_ENTRIES)) {
      const val = note.value;
      const display = val.length <= MAX_VALUE_LEN ? val : val.slice(0, MAX_VALUE_LEN) + '…';
      // The anchor marker is part of the line too, so the cap counts it. Without the project root there is nothing to resolve the anchored file against, and without a resolver nothing to ask, and the note shows unmarked.
      const flag = root === undefined || statusOf === undefined || note.anchor === undefined ? '' : anchorLabel(statusOf(root, note.anchor));
      const line = `- **${key}**${noteAgeLabel(note, now)}${flag}${detailsLabel(note)}: ${oneLineNoteValue(display)}`;
      if (render([...shown, line], entries_list.length - shown.length - 1).length > MAX_TOTAL_CHARS) break;
      shown.push(line);
    }

    return render(shown, entries_list.length - shown.length);
  } catch {
    return null;
  }
}

/** The notes block for the project containing `cwd`, or null when `cwd` is in no project, the project has no notes, or the lookup fails. Session start and the compaction manifest both carry it, since a finding recorded with `note set` exists precisely to outlive the context it was found in, and both run on hook paths that must never throw. Anchored notes are marked only when the caller passes `statusOf`; see {@link AnchorStatusOf} for why it is a parameter. */
export function projectNotesFor(cwd: string | undefined, statusOf?: AnchorStatusOf): string | null {
  if (cwd === undefined) return null;
  try {
    const project = findProject(cwd);
    return project === null ? null : buildInjection(project.hash, project.root, statusOf);
  } catch {
    return null;
  }
}

const MAX_DISCOVERY_PROJECT_HASH_CHARS = 256;
const MAX_DISCOVERY_FILE_CHARS = 2048;
const MAX_DISCOVERY_SYMBOL_CHARS = 512;
const MAX_DISCOVERY_SUMMARY_CHARS = 32_000;
const MAX_DISCOVERY_DEPENDENCIES = 256;
const MAX_DISCOVERY_DEPENDENCY_CHARS = 512;
const MAX_DISCOVERY_QUERY_CHARS = 512;
const MAX_DISCOVERY_LIMIT = 500;

export interface SymbolDiscoveryInput {
  /** Project-relative source path. Backslashes are normalized to forward slashes. */
  file: string;
  symbol: string;
  /** Concise facts or an API shape recorded for later turns. */
  summary: string;
  dependencies?: readonly string[];
}

export interface SymbolDiscovery {
  file: string;
  symbol: string;
  summary: string;
  dependencies: string[];
  updatedAt: string;
}

interface SymbolDiscoveryRow {
  file_display: string;
  symbol_display: string;
  summary: string;
  dependencies_json: string;
  updated_at: string;
}

function discoveryProjectHash(projectHash: string): string {
  if (
    typeof projectHash !== 'string'
    || projectHash.trim().length === 0
    || projectHash.length > MAX_DISCOVERY_PROJECT_HASH_CHARS
    || projectHash.includes('\0')
  ) {
    throw new Error(`projectHash must be a non-empty string of at most ${MAX_DISCOVERY_PROJECT_HASH_CHARS} characters`);
  }
  return projectHash;
}

function discoveryFile(file: string): string {
  if (typeof file !== 'string' || file.trim().length === 0 || file.length > MAX_DISCOVERY_FILE_CHARS || file.includes('\0')) {
    throw new Error(`file must be a non-empty project-relative path of at most ${MAX_DISCOVERY_FILE_CHARS} characters`);
  }
  const normalized = path.posix.normalize(file.trim().replace(/\\/g, '/'));
  if (normalized === '.' || normalized === '..' || normalized.startsWith('../') || normalized.startsWith('/') || /^[A-Za-z]:/.test(normalized)) {
    throw new Error('file must be a project-relative path');
  }
  return normalized;
}

function discoverySymbol(symbol: string): string {
  if (typeof symbol !== 'string' || symbol.trim().length === 0 || symbol.length > MAX_DISCOVERY_SYMBOL_CHARS || symbol.includes('\0')) {
    throw new Error(`symbol must be a non-empty string of at most ${MAX_DISCOVERY_SYMBOL_CHARS} characters`);
  }
  return symbol.trim();
}

function discoveryText(value: string, label: string, maxLength: number): string {
  if (typeof value !== 'string' || value.trim().length === 0 || value.includes('\0')) {
    throw new Error(`${label} must be a non-empty string without NUL characters`);
  }
  const safeValue = redactSharedMemoryText(value);
  if (safeValue.length > maxLength) throw new Error(`${label} must be at most ${maxLength} characters after redaction`);
  return safeValue;
}

function discoveryDependencies(dependencies: readonly string[] | undefined): string[] {
  if (dependencies === undefined) return [];
  if (!Array.isArray(dependencies) || dependencies.length > MAX_DISCOVERY_DEPENDENCIES) {
    throw new Error(`dependencies must contain at most ${MAX_DISCOVERY_DEPENDENCIES} strings`);
  }
  return [...new Set(dependencies.map((dependency) => {
    if (typeof dependency !== 'string' || dependency.trim().length === 0 || dependency.length > MAX_DISCOVERY_DEPENDENCY_CHARS || dependency.includes('\0')) {
      throw new Error(`each dependency must be a non-empty string of at most ${MAX_DISCOVERY_DEPENDENCY_CHARS} characters`);
    }
    return discoveryText(dependency.trim(), 'dependency', MAX_DISCOVERY_DEPENDENCY_CHARS);
  }))];
}

function discoveryLimit(limit: number | undefined, fallback = 100): number {
  const resolved = limit ?? fallback;
  if (!Number.isInteger(resolved) || resolved < 1 || resolved > MAX_DISCOVERY_LIMIT) {
    throw new Error(`limit must be an integer from 1 to ${MAX_DISCOVERY_LIMIT}`);
  }
  return resolved;
}

function stringArrayFromJson(value: string): string[] {
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string') : [];
  } catch {
    return [];
  }
}

function symbolDiscoveryRow(row: SymbolDiscoveryRow): SymbolDiscovery {
  return {
    file: row.file_display,
    symbol: row.symbol_display,
    summary: row.summary,
    dependencies: stringArrayFromJson(row.dependencies_json),
    updatedAt: row.updated_at,
  };
}

const SYMBOL_DISCOVERY_SELECT = `
  SELECT file_display, symbol_display, summary, dependencies_json, updated_at
  FROM project_symbol_discoveries
`;

/** Publish a redacted project-level finding keyed by its source file and symbol. */
export function recordSymbolDiscovery(projectHash: string, discovery: SymbolDiscoveryInput): SymbolDiscovery {
  if (typeof discovery !== 'object' || discovery === null) throw new Error('discovery must be an object');
  const normalizedProjectHash = discoveryProjectHash(projectHash);
  const file = discoveryFile(discovery.file);
  const symbol = discoverySymbol(discovery.symbol);
  const summary = discoveryText(discovery.summary, 'summary', MAX_DISCOVERY_SUMMARY_CHARS);
  const dependencies = discoveryDependencies(discovery.dependencies);
  const fileDisplay = redactSharedMemoryText(file);
  const symbolDisplay = redactSharedMemoryText(symbol);
  const updatedAt = new Date().toISOString();
  getSharedMemoryDb().prepare(`
    INSERT INTO project_symbol_discoveries (
      project_hash, file_hash, symbol_hash, file_display, symbol_display, summary, dependencies_json, updated_at
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (project_hash, file_hash, symbol_hash) DO UPDATE SET
      file_display = excluded.file_display,
      symbol_display = excluded.symbol_display,
      summary = excluded.summary,
      dependencies_json = excluded.dependencies_json,
      updated_at = excluded.updated_at
  `).run(
    sharedMemoryDigest(normalizedProjectHash),
    sharedMemoryDigest(file),
    sharedMemoryDigest(symbol),
    fileDisplay,
    symbolDisplay,
    summary,
    JSON.stringify(dependencies),
    updatedAt,
  );
  return { file: fileDisplay, symbol: symbolDisplay, summary, dependencies, updatedAt };
}

/** Return the finding for one file/symbol pair, or null when it has not been recorded. */
export function getSymbolDiscovery(projectHash: string, file: string, symbol: string): SymbolDiscovery | null {
  const row = getSharedMemoryDb().prepare(`
    ${SYMBOL_DISCOVERY_SELECT}
    WHERE project_hash = ? AND file_hash = ? AND symbol_hash = ?
  `).get(
    sharedMemoryDigest(discoveryProjectHash(projectHash)),
    sharedMemoryDigest(discoveryFile(file)),
    sharedMemoryDigest(discoverySymbol(symbol)),
  ) as SymbolDiscoveryRow | undefined;
  return row === undefined ? null : symbolDiscoveryRow(row);
}

/** Find exact symbol-name matches across the project's recorded source files. */
export function findSymbolDiscoveries(projectHash: string, symbol: string, limit?: number): SymbolDiscovery[] {
  const rows = getSharedMemoryDb().prepare(`
    ${SYMBOL_DISCOVERY_SELECT}
    WHERE project_hash = ? AND symbol_hash = ?
    ORDER BY updated_at DESC, file_display COLLATE NOCASE ASC, file_hash ASC
    LIMIT ?
  `).all(
    sharedMemoryDigest(discoveryProjectHash(projectHash)),
    sharedMemoryDigest(discoverySymbol(symbol)),
    discoveryLimit(limit),
  ) as SymbolDiscoveryRow[];
  return rows.map(symbolDiscoveryRow);
}

/** Search this project's recorded symbol names, paths, summaries, and dependencies. */
export function searchSymbolDiscoveries(projectHash: string, query: string, limit?: number): SymbolDiscovery[] {
  if (typeof query !== 'string' || query.trim().length === 0 || query.length > MAX_DISCOVERY_QUERY_CHARS || query.includes('\0')) {
    throw new Error(`query must be a non-empty string of at most ${MAX_DISCOVERY_QUERY_CHARS} characters`);
  }
  const safeQuery = redactSharedMemoryText(query.trim());
  const rows = getSharedMemoryDb().prepare(`
    ${SYMBOL_DISCOVERY_SELECT}
    WHERE project_hash = ?
      AND (
        instr(lower(file_display), lower(?)) > 0
        OR instr(lower(symbol_display), lower(?)) > 0
        OR instr(lower(summary), lower(?)) > 0
        OR instr(lower(dependencies_json), lower(?)) > 0
      )
    ORDER BY updated_at DESC, file_display COLLATE NOCASE ASC, symbol_display COLLATE NOCASE ASC
    LIMIT ?
  `).all(
    sharedMemoryDigest(discoveryProjectHash(projectHash)),
    safeQuery,
    safeQuery,
    safeQuery,
    safeQuery,
    discoveryLimit(limit),
  ) as SymbolDiscoveryRow[];
  return rows.map(symbolDiscoveryRow);
}

/** List the project's most recently updated findings. */
export function listSymbolDiscoveries(projectHash: string, limit?: number): SymbolDiscovery[] {
  const rows = getSharedMemoryDb().prepare(`
    ${SYMBOL_DISCOVERY_SELECT}
    WHERE project_hash = ?
    ORDER BY updated_at DESC, file_display COLLATE NOCASE ASC, symbol_display COLLATE NOCASE ASC
    LIMIT ?
  `).all(
    sharedMemoryDigest(discoveryProjectHash(projectHash)),
    discoveryLimit(limit),
  ) as SymbolDiscoveryRow[];
  return rows.map(symbolDiscoveryRow);
}

/** Remove one project-level finding. */
export function deleteSymbolDiscovery(projectHash: string, file: string, symbol: string): boolean {
  return getSharedMemoryDb().prepare(`
    DELETE FROM project_symbol_discoveries
    WHERE project_hash = ? AND file_hash = ? AND symbol_hash = ?
  `).run(
    sharedMemoryDigest(discoveryProjectHash(projectHash)),
    sharedMemoryDigest(discoveryFile(file)),
    sharedMemoryDigest(discoverySymbol(symbol)),
  ).changes > 0;
}

/** Remove every discovery record for a project. */
export function clearSymbolDiscoveries(projectHash: string): number {
  return Number(getSharedMemoryDb().prepare(`
    DELETE FROM project_symbol_discoveries
    WHERE project_hash = ?
  `).run(sharedMemoryDigest(discoveryProjectHash(projectHash))).changes);
}
