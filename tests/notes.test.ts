/** Unit coverage for src/notes.ts -- the pure DB-layer for the `notes` table (schema in db.ts). Mirrors index_reader.test.ts's convention: a fresh throwaway DB per test, symbol rows inserted directly via raw SQL (no parser/tree-sitter involvement -- that's parser.test.ts's job), and every notes.ts function exercised against it directly. */
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { getDb } from '../src/db.js'
import { fingerprintContent } from '../src/fingerprint.js'
import { clearModuleCaches } from '../src/reset.js'
import {
  WHOLE_FILE_NOTE_SYMBOL,
  computeFileFingerprint,
  computeSymbolFingerprint,
  getNote,
  isNoteStale,
  listNotes,
  resolveSymbolMatch,
  symbolNamesInFile,
  upsertNote,
  type NoteRow,
} from '../src/notes.js'

const tmpDirs: string[] = []

function tmpDbPath(name = 'index.db'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-notes-'))
  tmpDirs.push(dir)
  return path.join(dir, name)
}

function seedSymbol(
  dbPath: string,
  filePath: string,
  name: string,
  kind: string,
  lineStart: number,
  lineEnd: number,
  body: string,
): void {
  getDb(dbPath)
    .prepare(
      'INSERT INTO symbols (file_path, name, kind, line_start, line_end, body, docstring) VALUES (?, ?, ?, ?, ?, ?, ?)',
    )
    .run(filePath, name, kind, lineStart, lineEnd, body, '')
}

// Bulk-insert `count` distinct one-line symbols for `filePath` in a single transaction, ordered by line so the Nth symbol (0-indexed) lands at line N + 1 -- used to build over-the-cap fixtures fast. The indexes the fingerprint query and the one delete in the 1,000,001-row case use; every other index and trigger on symbols only costs inserts there.
const LEAN_KEPT_INDEXES = ['idx_symbols_name', 'idx_symbols_file', 'idx_symbols_file_folded', 'idx_symbols_file_span']

function seedManySymbols(dbPath: string, filePath: string, count: number, lean = false): void {
  const db = getDb(dbPath)
  if (lean) {
    const extras = db
      .prepare("SELECT type, name FROM sqlite_master WHERE tbl_name = 'symbols' AND type IN ('index', 'trigger') AND sql IS NOT NULL")
      .all() as { type: string; name: string }[]
    for (const { type, name } of extras) {
      if (type === 'index' && LEAN_KEPT_INDEXES.includes(name)) continue
      db.exec(`DROP ${type === 'index' ? 'INDEX' : 'TRIGGER'} "${name}"`)
    }
  }
  const insert = db.prepare(
    'INSERT INTO symbols (file_path, name, kind, line_start, line_end, body, docstring) VALUES (?, ?, ?, ?, ?, ?, ?)',
  )
  const insertMany = db.transaction((n: number) => {
    for (let i = 0; i < n; i++) {
      insert.run(filePath, `sym${String(i).padStart(7, '0')}`, 'function', i + 1, i + 1, '', '')
    }
  })
  insertMany(count)
}

beforeEach(() => {
  clearModuleCaches()
})

afterEach(() => {
  clearModuleCaches()
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()
    if (dir === undefined) continue
    try {
      fs.rmSync(dir, { recursive: true, force: true })
    } catch {
      // best-effort; WAL sidecars may briefly linger on Windows
    }
  }
})

describe('resolveSymbolMatch / symbolNamesInFile', () => {
  it('resolves a uniquely-named symbol', () => {
    const dbPath = tmpDbPath()
    seedSymbol(dbPath, 'a.ts', 'login', 'function', 10, 20, 'function login() {}')
    const match = resolveSymbolMatch('a.ts', 'login', dbPath)
    expect(match.kind === 'ok' && match.entry.name).toBe('login')
    expect(match.kind === 'ok' && match.entry.lineStart).toBe(10)
  })

  it('is none for a symbol name that is not indexed in that file', () => {
    const dbPath = tmpDbPath()
    seedSymbol(dbPath, 'a.ts', 'login', 'function', 10, 20, 'function login() {}')
    expect(resolveSymbolMatch('a.ts', 'logout', dbPath)).toEqual({ kind: 'none' })
    expect(resolveSymbolMatch('b.ts', 'login', dbPath)).toEqual({ kind: 'none' })
  })

  // HAND-DERIVED: three same-named top-level functions of one kind are one TypeScript overload set (two signatures and the implementation); the expected body is those three bodies in line order.
  it('treats same-named rows of one kind and container as one declaration, bodied by all of them in line order', () => {
    const dbPath = tmpDbPath()
    seedSymbol(dbPath, 'a.ts', 'run', 'function', 40, 45, 'function run(x: any) { impl }')
    seedSymbol(dbPath, 'a.ts', 'run', 'function', 5, 5, 'function run(x: string): void')
    seedSymbol(dbPath, 'a.ts', 'run', 'function', 6, 6, 'function run(x: number): void')
    const match = resolveSymbolMatch('a.ts', 'run', dbPath)
    expect(match.kind).toBe('ok')
    const entry = match.kind === 'ok' ? match.entry : undefined
    expect(entry?.lineStart).toBe(5)
    expect(entry?.lineEnd).toBe(45)
    expect(entry?.body).toBe('function run(x: string): void\nfunction run(x: number): void\nfunction run(x: any) { impl }')
  })

  // HAND-DERIVED: `type Id = string` and `const Id = ...` are a TypeScript type and value sharing one name in one scope, which a reader names as one thing, so the two rows of different kinds bind as one declaration.
  it('treats same-named rows of different kinds in one container as one declaration', () => {
    const dbPath = tmpDbPath()
    seedSymbol(dbPath, 'a.ts', 'Id', 'type', 1, 1, 'type Id = string')
    seedSymbol(dbPath, 'a.ts', 'Id', 'variable', 2, 2, 'const Id = (s: string): Id => s')
    const match = resolveSymbolMatch('a.ts', 'Id', dbPath)
    expect(match.kind).toBe('ok')
    expect(match.kind === 'ok' && match.entry.body).toBe('type Id = string\nconst Id = (s: string): Id => s')
  })

  // HAND-DERIVED: a top-level `run` at lines 1-3 and a `run` method inside Box (lines 5-9) at lines 6-8; a bare `run` in the source names the top-level one, and `Box.run` names the method.
  it('binds a bare name to the file-level declaration when a class also has a method of that name', () => {
    const dbPath = tmpDbPath()
    seedSymbol(dbPath, 'a.ts', 'run', 'function', 1, 3, 'function run() { return 0 }')
    seedSymbol(dbPath, 'a.ts', 'Box', 'class', 5, 9, 'class Box {}')
    seedSymbol(dbPath, 'a.ts', 'run', 'method', 6, 8, 'run() { return 1 }')
    const bare = resolveSymbolMatch('a.ts', 'run', dbPath)
    expect(bare.kind === 'ok' && bare.entry.body).toBe('function run() { return 0 }')
    const method = resolveSymbolMatch('a.ts', 'Box.run', dbPath)
    expect(method.kind === 'ok' && method.entry.body).toBe('run() { return 1 }')
  })

  // HAND-DERIVED: Alpha spans lines 1-5 and Beta lines 7-11, each containing one `run` method, so the two `run` rows sit in different containers.
  it('is ambiguous for a name two classes each define, and a qualified name picks one', () => {
    const dbPath = tmpDbPath()
    seedSymbol(dbPath, 'a.ts', 'Alpha', 'class', 1, 5, 'class Alpha {}')
    seedSymbol(dbPath, 'a.ts', 'run', 'method', 2, 4, 'run() { return 1 }')
    seedSymbol(dbPath, 'a.ts', 'Beta', 'class', 7, 11, 'class Beta {}')
    seedSymbol(dbPath, 'a.ts', 'run', 'method', 8, 10, 'run() { return 2 }')
    const bare = resolveSymbolMatch('a.ts', 'run', dbPath)
    expect(bare.kind).toBe('ambiguous')
    expect(bare.kind === 'ambiguous' && bare.candidates.map((c) => [c.qualifiedName, c.entry.lineStart])).toEqual([['Alpha.run', 2], ['Beta.run', 8]])
    const beta = resolveSymbolMatch('a.ts', 'Beta.run', dbPath)
    expect(beta.kind === 'ok' && beta.entry.body).toBe('run() { return 2 }')
  })

  it('symbolNamesInFile returns distinct sorted names scoped to the file', () => {
    const dbPath = tmpDbPath()
    seedSymbol(dbPath, 'a.ts', 'zeta', 'function', 1, 2, '')
    seedSymbol(dbPath, 'a.ts', 'alpha', 'function', 3, 4, '')
    seedSymbol(dbPath, 'a.ts', 'alpha', 'function', 5, 6, '') // duplicate name, same file
    seedSymbol(dbPath, 'b.ts', 'other', 'function', 1, 2, '')
    expect(symbolNamesInFile('a.ts', dbPath)).toEqual(['alpha', 'zeta'])
  })

  it('includes a symbol past the old 100,000-name cap (HAND-DERIVED: 100,001 generated symbols, one per line, one past the removed limit)', () => {
    const dbPath = tmpDbPath()
    seedManySymbols(dbPath, 'a.ts', 100_001)
    // sym0100000 is the 100,001st symbol (0-indexed), past the old 100,000-row cap.
    expect(symbolNamesInFile('a.ts', dbPath)).toContain('sym0100000')
  })
})

describe('computeFileFingerprint / computeSymbolFingerprint', () => {
  it('computeSymbolFingerprint hashes the resolved symbol body and is null when the symbol is absent', () => {
    const dbPath = tmpDbPath()
    seedSymbol(dbPath, 'a.ts', 'login', 'function', 10, 20, 'function login() {}')
    expect(computeSymbolFingerprint('a.ts', 'login', dbPath)).toBe(fingerprintContent('function login() {}'))
    expect(computeSymbolFingerprint('a.ts', 'missing', dbPath)).toBeNull()
  })

  it('computeFileFingerprint changes when a symbol is added, removed, or moved, but not when body text alone changes', () => {
    const dbPath = tmpDbPath()
    seedSymbol(dbPath, 'a.ts', 'foo', 'function', 1, 5, 'function foo() { return 1 }')
    const fp1 = computeFileFingerprint('a.ts', dbPath)

    // Same manifest (name/kind/line-range), different body text -> file fingerprint unchanged. This is deliberate: the file-level fingerprint tracks symbol *shape*, not body content -- a whole-file note's staleness anchor is "did the symbol set shift", not "did any single symbol's implementation change" (that finer-grained signal is what a --symbol note gets).
    getDb(dbPath).prepare('DELETE FROM symbols WHERE name = ?').run('foo')
    seedSymbol(dbPath, 'a.ts', 'foo', 'function', 1, 5, 'function foo() { return 2 }')
    expect(computeFileFingerprint('a.ts', dbPath)).toBe(fp1)

    // A genuinely new symbol changes the manifest -> fingerprint changes.
    seedSymbol(dbPath, 'a.ts', 'bar', 'function', 6, 8, 'function bar() {}')
    expect(computeFileFingerprint('a.ts', dbPath)).not.toBe(fp1)
  })

  it('computeFileFingerprint is deterministic regardless of insertion order', () => {
    const dbPathA = tmpDbPath()
    seedSymbol(dbPathA, 'a.ts', 'foo', 'function', 1, 2, '')
    seedSymbol(dbPathA, 'a.ts', 'bar', 'function', 3, 4, '')

    const dbPathB = tmpDbPath()
    seedSymbol(dbPathB, 'a.ts', 'bar', 'function', 3, 4, '')
    seedSymbol(dbPathB, 'a.ts', 'foo', 'function', 1, 2, '')

    expect(computeFileFingerprint('a.ts', dbPathA)).toBe(computeFileFingerprint('a.ts', dbPathB))
  })

  it('changes when the content of a file with no indexed symbols changes', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-notes-src-'))
    tmpDirs.push(dir)
    const file = path.join(dir, 'notes.txt')
    const dbPath = tmpDbPath()
    fs.writeFileSync(file, 'first draft\n')
    const fp1 = computeFileFingerprint(file, dbPath)
    expect(computeFileFingerprint(file, dbPath)).toBe(fp1)
    fs.writeFileSync(file, 'second draft\n')
    expect(computeFileFingerprint(file, dbPath)).not.toBe(fp1)
  })

  // A multi-chunk file must digest to the same value as its whole bytes, so notes saved before chunked hashing stay fresh.
  it('digests a file larger than one read chunk to the same value as its whole content', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-notes-src-'))
    tmpDirs.push(dir)
    const file = path.join(dir, 'big.txt')
    const content = Buffer.alloc(3 * 1024 * 1024 + 17)
    for (let i = 0; i < content.length; i++) content[i] = (i * 31) % 256
    fs.writeFileSync(file, content)
    expect(computeFileFingerprint(file, tmpDbPath())).toBe(fingerprintContent(content))
  })

  // Two same-size rewrites that share one mtime must still differ: the digest is over content, never over size and time.
  it('digests two same-size rewrites at one mtime to different values', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-notes-src-'))
    tmpDirs.push(dir)
    const file = path.join(dir, 'same.txt')
    const dbPath = tmpDbPath()
    const mtime = new Date('2020-01-01T00:00:00Z')
    fs.writeFileSync(file, 'aaaa\n')
    fs.utimesSync(file, mtime, mtime)
    const fp1 = computeFileFingerprint(file, dbPath)
    fs.writeFileSync(file, 'bbbb\n')
    fs.utimesSync(file, mtime, mtime)
    expect(computeFileFingerprint(file, dbPath)).not.toBe(fp1)
  })

  // A directory is not a file we can read, so it must not digest like an empty file that a note could have recorded.
  it('does not digest a directory like an empty file', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-notes-src-'))
    tmpDirs.push(dir)
    expect(computeFileFingerprint(dir, tmpDbPath())).not.toBe(fingerprintContent(''))
  })

  it('changes when a symbol past the old 1,000,000-row cap is removed (HAND-DERIVED: 1,000,001 generated symbols, one past the removed limit)', () => {
    const dbPath = tmpDbPath()
    seedManySymbols(dbPath, 'a.ts', 1_000_001, true)
    const fp1 = computeFileFingerprint('a.ts', dbPath)
    // sym1000000 is the 1,000,001st symbol (0-indexed), past the old 1,000,000-row cap: if the manifest silently dropped it, removing it would leave the fingerprint unchanged.
    getDb(dbPath).prepare('DELETE FROM symbols WHERE name = ?').run('sym1000000')
    expect(computeFileFingerprint('a.ts', dbPath)).not.toBe(fp1)
  }, 300000)
})

describe('upsertNote / getNote / listNotes', () => {
  it('round-trips a whole-file note', () => {
    const dbPath = tmpDbPath()
    upsertNote('a.ts', WHOLE_FILE_NOTE_SYMBOL, 'Rationale for this module.', 'fp-1', dbPath)
    const note = getNote('a.ts', WHOLE_FILE_NOTE_SYMBOL, dbPath)
    expect(note).not.toBeNull()
    expect(note?.filePath).toBe('a.ts')
    expect(note?.symbol).toBe('')
    expect(note?.content).toBe('Rationale for this module.')
    expect(note?.fingerprint).toBe('fp-1')
  })

  it('round-trips a symbol-attached note independently of the whole-file note for the same file', () => {
    const dbPath = tmpDbPath()
    upsertNote('a.ts', WHOLE_FILE_NOTE_SYMBOL, 'file-level note', 'fp-file', dbPath)
    upsertNote('a.ts', 'login', 'symbol-level note', 'fp-sym', dbPath)

    expect(getNote('a.ts', WHOLE_FILE_NOTE_SYMBOL, dbPath)?.content).toBe('file-level note')
    expect(getNote('a.ts', 'login', dbPath)?.content).toBe('symbol-level note')
  })

  it('upserting the same (file, symbol) pair again overwrites rather than duplicates', () => {
    const dbPath = tmpDbPath()
    upsertNote('a.ts', 'login', 'first draft', 'fp-1', dbPath)
    upsertNote('a.ts', 'login', 'revised draft', 'fp-2', dbPath)

    const all = listNotes(dbPath)
    expect(all).toHaveLength(1)
    expect(all[0]?.content).toBe('revised draft')
    expect(all[0]?.fingerprint).toBe('fp-2')
  })

  it('getNote returns null when no note exists for that attachment point', () => {
    const dbPath = tmpDbPath()
    expect(getNote('a.ts', WHOLE_FILE_NOTE_SYMBOL, dbPath)).toBeNull()
  })

  it('listNotes orders by file then symbol', () => {
    const dbPath = tmpDbPath()
    upsertNote('b.ts', WHOLE_FILE_NOTE_SYMBOL, 'b whole', 'fp', dbPath)
    upsertNote('a.ts', 'zeta', 'a zeta', 'fp', dbPath)
    upsertNote('a.ts', WHOLE_FILE_NOTE_SYMBOL, 'a whole', 'fp', dbPath)

    const rows = listNotes(dbPath).map((n) => `${n.filePath}::${n.symbol}`)
    expect(rows).toEqual(['a.ts::', 'a.ts::zeta', 'b.ts::'])
  })
})

// HAND-DERIVED: the stamps are arbitrary strings standing for two parser builds, written to the files.parser_sha column src/index_reader.ts reads.
describe('isNoteStale across parser builds', () => {
  function stampFile(dbPath: string, filePath: string, parserSha: string): void {
    const db = getDb(dbPath)
    db.prepare('DELETE FROM files WHERE path = ?').run(filePath)
    db.prepare('INSERT INTO files (path, sha, mtime, language, indexed_at, embed_sha, parser_sha) VALUES (?, ?, ?, ?, ?, ?, ?)').run(filePath, 'f'.repeat(64), 1, 'typescript', 1, '', parserSha)
  }

  /** Both kinds of note, written while the file carries `stamp`. */
  function writeBoth(dbPath: string, stamp: string | null): { symbolNote: NoteRow; fileNote: NoteRow } {
    seedSymbol(dbPath, 'a.ts', 'login', 'function', 1, 3, 'function login() { return 1 }')
    if (stamp !== null) stampFile(dbPath, 'a.ts', stamp)
    upsertNote('a.ts', 'login', 'symbol note', computeSymbolFingerprint('a.ts', 'login', dbPath)!, dbPath)
    upsertNote('a.ts', WHOLE_FILE_NOTE_SYMBOL, 'file note', computeFileFingerprint('a.ts', dbPath), dbPath)
    return { symbolNote: getNote('a.ts', 'login', dbPath)!, fileNote: getNote('a.ts', WHOLE_FILE_NOTE_SYMBOL, dbPath)! }
  }

  /** The index after a newer build re-cut the symbol: a longer body and span. */
  function recut(dbPath: string): void {
    getDb(dbPath).prepare('UPDATE symbols SET line_end = 4, body = ? WHERE name = ?').run('function login() { return 1 }\n// recut', 'login')
  }

  it('does not call a note stale when only the parser stamp and the cut span changed', () => {
    const dbPath = tmpDbPath()
    const { symbolNote, fileNote } = writeBoth(dbPath, 'parser-old')
    stampFile(dbPath, 'a.ts', 'parser-new')
    recut(dbPath)
    expect(isNoteStale(symbolNote, dbPath)).toBe(false)
    expect(isNoteStale(fileNote, dbPath)).toBe(false)
  })

  it('calls a note stale when the source changed under the same parser stamp', () => {
    const dbPath = tmpDbPath()
    const { symbolNote, fileNote } = writeBoth(dbPath, 'parser-old')
    recut(dbPath)
    expect(isNoteStale(symbolNote, dbPath)).toBe(true)
    expect(isNoteStale(fileNote, dbPath)).toBe(true)
  })

  it('calls an old note with no stamp stale when the source changed, as before', () => {
    const dbPath = tmpDbPath()
    const { symbolNote, fileNote } = writeBoth(dbPath, null)
    stampFile(dbPath, 'a.ts', 'parser-new')
    recut(dbPath)
    expect(isNoteStale(symbolNote, dbPath)).toBe(true)
    expect(isNoteStale(fileNote, dbPath)).toBe(true)
  })
})

describe('isNoteStale', () => {
  it('a whole-file note is fresh when the symbol manifest is unchanged, and stale after a symbol is added', () => {
    const dbPath = tmpDbPath()
    seedSymbol(dbPath, 'a.ts', 'foo', 'function', 1, 5, 'function foo() {}')
    const fp = computeFileFingerprint('a.ts', dbPath)
    upsertNote('a.ts', WHOLE_FILE_NOTE_SYMBOL, 'module rationale', fp, dbPath)

    const note = getNote('a.ts', WHOLE_FILE_NOTE_SYMBOL, dbPath)!
    expect(isNoteStale(note, dbPath)).toBe(false)

    seedSymbol(dbPath, 'a.ts', 'bar', 'function', 6, 8, 'function bar() {}')
    expect(isNoteStale(note, dbPath)).toBe(true)
  })

  it('a symbol note is fresh when the body is unchanged, and stale after the body changes', () => {
    const dbPath = tmpDbPath()
    seedSymbol(dbPath, 'a.ts', 'login', 'function', 10, 20, 'function login() { return 1 }')
    const fp = computeSymbolFingerprint('a.ts', 'login', dbPath)!
    upsertNote('a.ts', 'login', 'why login works this way', fp, dbPath)

    const note = getNote('a.ts', 'login', dbPath)!
    expect(isNoteStale(note, dbPath)).toBe(false)

    getDb(dbPath).prepare('DELETE FROM symbols WHERE name = ?').run('login')
    seedSymbol(dbPath, 'a.ts', 'login', 'function', 10, 22, 'function login() { return 2 }')
    expect(isNoteStale(note, dbPath)).toBe(true)
  })

  it('a symbol note is unconditionally stale once the symbol itself is removed/renamed', () => {
    const dbPath = tmpDbPath()
    seedSymbol(dbPath, 'a.ts', 'login', 'function', 10, 20, 'function login() {}')
    const fp = computeSymbolFingerprint('a.ts', 'login', dbPath)!
    upsertNote('a.ts', 'login', 'note', fp, dbPath)
    const note = getNote('a.ts', 'login', dbPath)!

    getDb(dbPath).prepare('DELETE FROM symbols WHERE name = ?').run('login')
    expect(isNoteStale(note, dbPath)).toBe(true)
  })

  // HAND-DERIVED: the note was bound to Beta.run's body; Alpha.run is another declaration of the same bare name, so the bare name now matches two. The note stays current while some declaration still has the recorded body, and goes stale when none does.
  it('a note recorded against one of two same-named declarations tracks that one, not the other', () => {
    const dbPath = tmpDbPath()
    seedSymbol(dbPath, 'a.ts', 'Alpha', 'class', 1, 5, 'class Alpha {}')
    seedSymbol(dbPath, 'a.ts', 'run', 'method', 2, 4, 'run() { return 1 }')
    seedSymbol(dbPath, 'a.ts', 'Beta', 'class', 7, 11, 'class Beta {}')
    seedSymbol(dbPath, 'a.ts', 'run', 'method', 8, 10, 'run() { return 2 }')
    upsertNote('a.ts', 'run', 'note', fingerprintContent('run() { return 2 }'), dbPath)
    const note = getNote('a.ts', 'run', dbPath)!
    expect(isNoteStale(note, dbPath)).toBe(false)

    getDb(dbPath).prepare('UPDATE symbols SET body = ? WHERE line_start = 8').run('run() { return 3 }')
    expect(isNoteStale(note, dbPath)).toBe(true)
  })

  it('a note on an overloaded function goes stale when the implementation changes, not only the first signature', () => {
    const dbPath = tmpDbPath()
    seedSymbol(dbPath, 'a.ts', 'run', 'function', 1, 1, 'function run(x: string): void')
    seedSymbol(dbPath, 'a.ts', 'run', 'function', 2, 4, 'function run(x: any) { impl 1 }')
    upsertNote('a.ts', 'run', 'note', computeSymbolFingerprint('a.ts', 'run', dbPath)!, dbPath)
    const note = getNote('a.ts', 'run', dbPath)!
    expect(isNoteStale(note, dbPath)).toBe(false)

    getDb(dbPath).prepare('UPDATE symbols SET body = ? WHERE line_start = 2').run('function run(x: any) { impl 2 }')
    expect(isNoteStale(note, dbPath)).toBe(true)
  })
})
