/** The coverage count behind the sentence `search`, `refs` and `semantic` print on an empty result must leave out a file a host `permissions.deny` Read rule hides: the worker never indexes it, so counting it as missing advised an index run that never adds it. A rowless file no rule matches stays missing, and rules that cannot be read mean today's count. Provenance: FORMAT-DERIVED for the settings file: a `permissions.deny` array of `Read(<glob>)` strings in `<project>/.claude/settings.json`, as src/rewrite_permission.ts (the `permissions` block merge, `doc.json['permissions']`) reads it and https://code.claude.com/docs/en/permissions documents it; HAND-DERIVED for the counts, which follow from which fixture files are given a row below. */
import { execFileSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { globalDbPath } from '../src/constants.js'
import { closeAllDbs } from '../src/db.js'
import { getFileIndexCoverage, indexCoverageLine } from '../src/index_health.js'
import { indexFileSync } from '../src/parser.js'
import { resetReadDenyCache } from '../src/read_deny.js'
import { clearModuleCaches } from '../src/reset.js'

const priorConfigDir = process.env['CLAUDE_CONFIG_DIR']
let root: string

function put(rel: string): string {
  const full = path.join(root, rel)
  fs.mkdirSync(path.dirname(full), { recursive: true })
  fs.writeFileSync(full, `export function unused_${rel.length}(): number {\n  return 1\n}\n`)
  return full
}

function rules(body: unknown): void {
  const file = path.join(root, '.claude', 'settings.json')
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, typeof body === 'string' ? body : JSON.stringify({ permissions: { deny: body } }))
  resetReadDenyCache()
}

beforeEach(() => {
  clearModuleCaches()
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-health-rules-')))
  // A user settings folder with no rules of its own, so only the project's file decides.
  process.env['CLAUDE_CONFIG_DIR'] = path.join(root, 'user-config')
  execFileSync('git', ['-c', 'gc.auto=0', '-c', 'maintenance.auto=false', 'init', '-q'], { cwd: root })
})

afterEach(() => {
  closeAllDbs()
  resetReadDenyCache()
  if (priorConfigDir === undefined) delete process.env['CLAUDE_CONFIG_DIR']
  else process.env['CLAUDE_CONFIG_DIR'] = priorConfigDir
  clearModuleCaches()
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 })
})

describe('coverage and host Read rules', () => {
  it('leaves a rowless hidden file out of the count and prints no advice when only hidden files are missing', () => {
    const a = put('a.ts')
    const hidden = put('secrets/c.ts')
    rules(['Read(secrets/**)'])
    // The settings file git lists is itself a file the index would take, so it gets its row too.
    indexFileSync(a, globalDbPath())
    indexFileSync(path.join(root, '.claude', 'settings.json'), globalDbPath())
    const held = { files: [a, hidden], timedOut: false }

    expect(getFileIndexCoverage(globalDbPath(), root, held)).toEqual({ indexedFiles: 1, eligibleFiles: 1 })
    expect(indexCoverageLine(globalDbPath(), root, true)).toBeUndefined()
  })

  it('still counts a rowless file no rule matches as missing', () => {
    const a = put('a.ts')
    const hidden = put('secrets/c.ts')
    const plain = put('src/d.ts')
    indexFileSync(a, globalDbPath())
    rules(['Read(secrets/**)'])

    expect(getFileIndexCoverage(globalDbPath(), root, { files: [a, hidden, plain], timedOut: false })).toEqual({ indexedFiles: 1, eligibleFiles: 2 })
  })

  it('counts a hidden file as missing when the rules cannot be read', () => {
    const a = put('a.ts')
    const hidden = put('secrets/c.ts')
    indexFileSync(a, globalDbPath())
    rules('{ not json')

    expect(getFileIndexCoverage(globalDbPath(), root, { files: [a, hidden], timedOut: false })).toEqual({ indexedFiles: 1, eligibleFiles: 2 })
  })
})
