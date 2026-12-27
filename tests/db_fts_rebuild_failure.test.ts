// FORMAT-DERIVED: SQLite reports a build without FTS5 as `no such module: fts5` (https://www.sqlite.org/fts5.html, section 1); a full disk is SQLITE_FULL and an I/O error SQLITE_IOERR (https://www.sqlite.org/rescode.html). The connection is a stub so no real disk has to fill.
import { describe, expect, it } from 'vitest'

import { rebuildFtsAtCurrentTokenizer } from '../src/db.js'

type Conn = Parameters<typeof rebuildFtsAtCurrentTokenizer>[0]

function connFailingWith(error: Error): Conn {
  return {
    prepare: () => ({ all: () => [] }),
    exec: () => undefined,
    transaction: () => ({
      immediate: () => {
        throw error
      },
    }),
  } as unknown as Conn
}

function coded(message: string, code: string): Error {
  return Object.assign(new Error(message), { code })
}

describe('the FTS tokenizer migration', () => {
  it('is done, not retried, when this SQLite build has no FTS5 module', () => {
    expect(rebuildFtsAtCurrentTokenizer(connFailingWith(new Error('no such module: fts5')))).toBe(true)
  })

  it('stays undone on a full disk, so the next open runs it again', () => {
    expect(rebuildFtsAtCurrentTokenizer(connFailingWith(coded('database or disk is full', 'SQLITE_FULL')))).toBe(false)
  })

  it('stays undone on an I/O error', () => {
    expect(rebuildFtsAtCurrentTokenizer(connFailingWith(coded('disk I/O error', 'SQLITE_IOERR')))).toBe(false)
  })

  it('stays undone on an error it does not recognise', () => {
    expect(rebuildFtsAtCurrentTokenizer(connFailingWith(new Error('something unexpected')))).toBe(false)
  })
})
