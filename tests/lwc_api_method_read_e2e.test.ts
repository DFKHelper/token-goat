/** A Lightning @api method reads by its name through both shipping seams: the worker's real default indexer (no injected callback) and the built bundle; its marker row is no namesake. */

import { execFileSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { closeDb } from '../src/db.js'
import { normalizePath } from '../src/paths.js'
import { findSymbolCandidates } from '../src/read_spec.js'
import { drainOnce, pendingEmbeddings } from '../src/worker.js'

import { runBundle, tgIsolatedEnv } from './helpers/bundle.js'

// HAND-DERIVED: a Lightning web component class with a public property and a public method, written from the @api decorator documentation (https://developer.salesforce.com/docs/platform/lwc/guide/reference-decorators.html); the line numbers are counted by hand.
const CARD = [
  "import { LightningElement, api } from 'lwc';", // 1
  'export default class Card extends LightningElement {', // 2
  '  @api recordId;', // 3
  '', // 4
  '  @api', // 5
  '  refresh() {', // 6
  '    return this.recordId;', // 7
  '  }', // 8
  '}', // 9
  '',
].join('\n')

// HAND-DERIVED: two classes in one file that each declare a method of the same name, so a read of that name is truly ambiguous.
const TWINS = [
  'class First {', // 1
  '  go() {', // 2
  '    return 1;', // 3
  '  }', // 4
  '}', // 5
  'class Second {', // 6
  '  go() {', // 7
  '    return 2;', // 8
  '  }', // 9
  '}', // 10
  '',
].join('\n')

const tempDirs = new Set<string>()

function tempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.add(dir)
  return dir
}

afterEach(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true })
  tempDirs.clear()
})

describe('an @api method read through the real index path', () => {
  it('names one candidate for the method, one for a property that has only the marker, and two for true namesakes', async () => {
    const repo = tempDir('tg-lwc-api-repo-')
    const dataDir = tempDir('tg-lwc-api-data-')
    const card = normalizePath(path.join(repo, 'force-app', 'main', 'default', 'lwc', 'card', 'card.js'))
    const twins = normalizePath(path.join(repo, 'twins.js'))
    fs.mkdirSync(path.dirname(card), { recursive: true })
    fs.writeFileSync(card, CARD)
    fs.writeFileSync(twins, TWINS)
    const queue = path.join(dataDir, 'queue', 'dirty.txt')
    fs.mkdirSync(path.dirname(queue), { recursive: true })
    fs.writeFileSync(queue, `${card}\n${twins}\n`)

    expect(drainOnce(dataDir)).toBe(2)
    await pendingEmbeddings()
    const dbPath = path.join(dataDir, 'global.db')
    try {
      const method = findSymbolCandidates(card, card, 'refresh', repo, dbPath, 'refuse')
      expect(method.candidates.map((c) => `${c.kind} ${c.lineStart}`)).toEqual(['method 5'])
      const property = findSymbolCandidates(card, card, 'recordId', repo, dbPath, 'refuse')
      expect(property.candidates.map((c) => c.kind)).toEqual(['lwc_api_property'])
      const twin = findSymbolCandidates(twins, twins, 'go', repo, dbPath, 'refuse')
      expect(twin.candidates.map((c) => c.lineStart).sort()).toEqual([2, 7])
    } finally {
      closeDb(dbPath)
    }
  })

  it('the built bundle reads the method by name', () => {
    const repo = tempDir('tg-lwc-api-bundle-repo-')
    const dataBase = tempDir('tg-lwc-api-bundle-data-')
    const dir = path.join(repo, 'force-app', 'main', 'default', 'lwc', 'card')
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'card.js'), CARD)
    execFileSync('git', ['init'], { cwd: repo, stdio: 'ignore' })
    execFileSync('git', ['add', '.'], { cwd: repo, stdio: 'ignore' })
    const env = tgIsolatedEnv(dataBase)

    const indexed = runBundle(['index', repo], { cwd: repo, env })
    expect(indexed.status, indexed.stderr).toBe(0)
    const read = runBundle(['read', 'force-app/main/default/lwc/card/card.js::refresh'], { cwd: repo, env })
    expect(read.status, read.stderr + read.stdout).toBe(0)
    expect(read.stdout).toContain('return this.recordId;')
  }, 60_000)
})
