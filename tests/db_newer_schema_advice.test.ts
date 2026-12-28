import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { closeAllDbs, getDb, NewerSchemaError, SCHEMA_VERSION } from '../src/db.js'
import Database from '../src/sqlite_driver.js'

/** PROVENANCE: HAND-DERIVED from the report that an older install printed "delete the stale index database" for a file a newer build wrote; the wanted wording is the maintainer's ruling in the brief, not output of the code. */
describe('the refusal for a database a newer build stamped', () => {
  let dir: string
  let dbPath: string

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), '.tg-newer-schema-'))
    dbPath = path.join(dir, 'global.db')
    getDb(dbPath)
    closeAllDbs()
    const raw = new Database(dbPath)
    raw.pragma(`user_version = ${SCHEMA_VERSION + 1}`)
    raw.close()
  })

  afterEach(() => {
    closeAllDbs()
    fs.rmSync(dir, { recursive: true, force: true })
  })

  function refusal(): string {
    try {
      getDb(dbPath)
    } catch (e) {
      expect(e).toBeInstanceOf(NewerSchemaError)
      return (e as Error).message
    }
    return ''
  }

  it('does not call the newer file stale or tell the person to delete it', () => {
    const message = refusal()
    expect(message).toContain(`schema version ${SCHEMA_VERSION + 1}`)
    expect(message).not.toMatch(/stale/i)
    expect(message).not.toMatch(/\bdelete\b/i)
  })

  it('names updating this install or running the newer one, and what a moved-aside file holds', () => {
    const message = refusal()
    expect(message).toMatch(/update token-goat/i)
    expect(message).toMatch(/newer/i)
    expect(message).toMatch(/notes/i)
    expect(message).toMatch(/stats/i)
    expect(message).toMatch(/every project/i)
  })
})
