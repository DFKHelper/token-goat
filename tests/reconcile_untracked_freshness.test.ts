/** A row git does not list (an untracked or ignored file the agent read or edited) is held to the same freshness keys as a tracked one: a stale parser stamp queues it though its bytes and mtime never moved. Fixture provenance: HAND-DERIVED, a file indexed through the real indexer, then its parser_sha overwritten with a value no parser writes. */
import * as fs from 'node:fs'
import * as path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import { closeAllDbs, getDb } from '../src/db.js'
import { indexFileSync } from '../src/parser.js'
import { reconcileProjectWith } from '../src/reconcile.js'
import { resolveIndexPath } from '../src/paths.js'
import { tempDir } from './helpers/temp-config.js'

afterEach(() => {
  closeAllDbs()
})

function indexedFile(rel: string): { dir: string; dbPath: string; file: string } {
  const dir = fs.realpathSync.native(tempDir())
  const dbPath = path.join(tempDir(), 'global.db')
  const full = path.join(dir, rel)
  fs.mkdirSync(path.dirname(full), { recursive: true })
  fs.writeFileSync(full, 'export const v = 1\n')
  const file = resolveIndexPath(rel, dir)
  indexFileSync(file, dbPath)
  return { dir, dbPath, file }
}

describe('reconcile second pass keeps the freshness keys of the first', () => {
  it('queues an untracked row whose parser stamp is stale though its content never moved', () => {
    const { dir, dbPath, file } = indexedFile('scratch/a.ts')
    const clean = reconcileProjectWith({ cwd: dir, dbPath, dryRun: true }, { files: [], timedOut: false })
    expect(clean.changed, 'a freshly indexed untracked file reported drift before it was made stale').toEqual([])

    getDb(dbPath).prepare("UPDATE files SET parser_sha = '0000000000000000'").run()
    const stale = reconcileProjectWith({ cwd: dir, dbPath, dryRun: true }, { files: [], timedOut: false })

    expect(stale.changed).toEqual([file])
    expect(stale.parserStale).toBe(1)
  })

  it('leaves an untracked row with current stamps alone', () => {
    const { dir, dbPath } = indexedFile('scratch/b.ts')
    const result = reconcileProjectWith({ cwd: dir, dbPath, dryRun: true }, { files: [], timedOut: false })
    expect(result.changed).toEqual([])
    expect(result.parserStale).toBe(0)
  })
})
