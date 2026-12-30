/** The drift sweep must not queue a tracked file that a `permissions.deny` Read rule hides and that has no index row: the worker never indexes it, so queueing it re-reported the same files as changed at every session start. A file no rule matches stays queued, a denied file that already has a row is handled as before, and rules that cannot be read mean today's behaviour. Provenance: FORMAT-DERIVED for the settings file: a `permissions.deny` array of `Read(<glob>)` strings in `<project>/.claude/settings.json`, as src/rewrite_permission.ts (the `permissions` block merge, `doc.json['permissions']`) reads it and https://code.claude.com/docs/en/permissions documents it; HAND-DERIVED for the expectations, which follow from the worker's own drop of a denied path (src/worker.ts, the `verdict === 'denied'` branch of the drain). */
import * as fs from 'node:fs'
import * as path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import { closeAllDbs } from '../src/db.js'
import { indexFileSync } from '../src/parser.js'
import { reconcileProjectWith } from '../src/reconcile.js'
import { resolveIndexPath } from '../src/paths.js'
import { resetReadDenyCache } from '../src/read_deny.js'
import { tempDir } from './helpers/temp-config.js'

const priorConfigDir = process.env['CLAUDE_CONFIG_DIR']

afterEach(() => {
  closeAllDbs()
  resetReadDenyCache()
  if (priorConfigDir === undefined) delete process.env['CLAUDE_CONFIG_DIR']
  else process.env['CLAUDE_CONFIG_DIR'] = priorConfigDir
})

function project(): { dir: string; dbPath: string; put: (rel: string) => string; rules: (deny: string[] | string) => void } {
  // A user settings folder with no rules of its own, so only the project's file decides.
  process.env['CLAUDE_CONFIG_DIR'] = tempDir()
  // Outside this repository's work tree: inside it the host settings of the enclosing checkout are the ones found, not the fixture's.
  const dir = fs.realpathSync.native(tempDir())
  const dbPath = path.join(tempDir(), 'global.db')
  const put = (rel: string): string => {
    const full = path.join(dir, rel)
    fs.mkdirSync(path.dirname(full), { recursive: true })
    fs.writeFileSync(full, `export const v = ${rel.length}\n`)
    return resolveIndexPath(rel, dir)
  }
  const rules = (deny: string[] | string): void => {
    const file = path.join(dir, '.claude', 'settings.json')
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, typeof deny === 'string' ? deny : JSON.stringify({ permissions: { deny } }))
    resetReadDenyCache()
  }
  return { dir, dbPath, put, rules }
}

describe('reconcile sweep and host Read rules', () => {
  it('does not add a rowless file a deny rule hides, and still adds one no rule matches', () => {
    const { dir, dbPath, put, rules } = project()
    const hidden = put('secrets/a.ts')
    const plain = put('src/b.ts')
    rules(['Read(secrets/**)'])

    const result = reconcileProjectWith({ cwd: dir, dbPath, dryRun: true }, { files: [hidden, plain], timedOut: false })

    expect(result.added).not.toContain(hidden)
    expect(result.added).toContain(plain)
  })

  it('queues the file again once its rule is taken away', () => {
    const { dir, dbPath, put, rules } = project()
    const hidden = put('secrets/a.ts')
    rules(['Read(secrets/**)'])
    expect(reconcileProjectWith({ cwd: dir, dbPath, dryRun: true }, { files: [hidden], timedOut: false }).added).toEqual([])

    rules([])

    expect(reconcileProjectWith({ cwd: dir, dbPath, dryRun: true }, { files: [hidden], timedOut: false }).added).toEqual([hidden])
  })

  it('keeps queueing a rowless file when the settings cannot be read', () => {
    const { dir, dbPath, put, rules } = project()
    const hidden = put('secrets/a.ts')
    rules('{ not json')

    const result = reconcileProjectWith({ cwd: dir, dbPath, dryRun: true }, { files: [hidden], timedOut: false })

    expect(result.added).toEqual([hidden])
  })

  it('still reports an indexed file a deny rule hides when its content changed', () => {
    const { dir, dbPath, put, rules } = project()
    const hidden = put('secrets/a.ts')
    indexFileSync(hidden, dbPath)
    rules(['Read(secrets/**)'])
    fs.writeFileSync(hidden, 'export const edited = "different bytes now"\n')
    const future = new Date(Date.now() + 60_000)
    fs.utimesSync(hidden, future, future)

    const result = reconcileProjectWith({ cwd: dir, dbPath, dryRun: true }, { files: [hidden], timedOut: false })

    expect(result.changed).toEqual([hidden])
  })
})
