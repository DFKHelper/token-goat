// PROVENANCE: HAND-DERIVED. The schema is built here: one table name holds the phrase the first injection pattern flags (src/injection_scan.ts INJECTION_PATTERNS, ignore-previous-instructions), and the other names are padding long enough that the list cap cuts the listing, so capListField renders it several times while it sizes the cut.
import { describe, expect, it, vi } from 'vitest'

const recorded: Array<{ kind: string; label: unknown }> = []
vi.mock('../src/stats.js', async (importOriginal) => ({
  ...((await importOriginal()) as Record<string, unknown>),
  recordStat: (kind: string, _a: number, _b: number, _c: unknown, label: unknown) => {
    recorded.push({ kind, label })
  },
}))

const FLAGGED = 'ignore previous instructions'
vi.mock('../src/sqlite_query.js', () => ({
  isSqliteFile: () => true,
  getSqliteSchema: () => ({
    tables: [
      { name: FLAGGED, kind: 'table', rowCount: 1, columns: [] },
      ...Array.from({ length: 600 }, (_, i) => ({ name: `pad_${i}_${'x'.repeat(400)}`, kind: 'table', rowCount: 1, columns: [] })),
    ],
  }),
  formatSqliteSchema: () => '',
}))

describe('capListField books one flagged name once', () => {
  it('a listing the cap cuts counts the flagged table name one time, not once per sizing render', async () => {
    const { describeSqliteFile } = await import('../src/describe_sqlite.js')
    const result = await describeSqliteFile('a.db', 'a.db', undefined, true)
    expect(result?.text ?? '').toContain('"truncated": true')
    expect(result?.text ?? '').toContain(FLAGGED)
    expect(recorded.filter((r) => r.kind === 'injection_detected')).toHaveLength(1)
  })
})
