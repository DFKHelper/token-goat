import Database from '../../src/sqlite_driver.js'
import { closeDb, getDb } from '../../src/db.js'

/** HAND-DERIVED: a database stamped `stamp`, both FTS5 mirrors declared at the pre-step tokenizer (`unicode61`, no remove_diacritics), so the next open has the tokenizer rebuild to do. */
export function seedStaleFtsIndex(p: string, stamp: number): void {
  getDb(p)
  closeDb(p)
  const raw = new Database(p)
  raw.exec('DROP TABLE symbols_fts; DROP TABLE cache_recall_fts;')
  raw.exec(
    "CREATE VIRTUAL TABLE symbols_fts USING fts5(name, body, docstring, content='symbols', content_rowid='id', tokenize='unicode61');" +
      "CREATE VIRTUAL TABLE cache_recall_fts USING fts5(label, content, content='cache_recall', content_rowid='row_id', tokenize='unicode61');",
  )
  // Steps 14-17 add these hint_emissions columns, so a database stamped 13 has none of them.
  if (stamp <= 13) {
    raw.exec(
      'ALTER TABLE hint_emissions DROP COLUMN observable; ALTER TABLE hint_emissions DROP COLUMN displayed; ALTER TABLE hint_emissions DROP COLUMN text_revision;',
    )
  }
  raw.pragma(`user_version = ${stamp}`)
  raw.close()
}

/** The tokenizer each FTS5 mirror is currently declared with, in the order symbols_fts, cache_recall_fts. */
export function storedFtsTokenizers(p: string): string[] {
  const raw = new Database(p)
  try {
    const rows = raw.prepare("SELECT sql FROM sqlite_master WHERE name IN ('symbols_fts','cache_recall_fts')").all() as Array<{ sql: string }>
    return rows.map((r) => /tokenize\s*=\s*'([^']*)'/.exec(r.sql)?.[1] ?? '')
  } finally {
    raw.close()
  }
}
