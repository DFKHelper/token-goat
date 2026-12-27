import { afterAll, describe, it, expect } from 'vitest'
import { spawnSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { globalDbPath } from '../src/constants.js'
import { getDb } from '../src/db.js'
import { normalizePath } from '../src/paths.js'
import { formatMaintainerCard } from '../src/cli_audit.js'
import { BUNDLE } from './helpers/bundle.js'

// HAND-DERIVED: AKIA plus sixteen capitals is the AWS access key shape the redactor hides; the symbol row is seeded by hand the way the indexer stores a body, and the expected output is "valid JSON, same fields, key gone".
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-map-json-secret-'))
afterAll(() => fs.rmSync(ROOT, { recursive: true, force: true }))
const KEY = 'AKIAQWERTYUIOPASDFGH'

function seed(): void {
  fs.writeFileSync(path.join(ROOT, 'cfg.ts'), `export const awsKey = '${KEY}'\n`)
  const db = getDb(globalDbPath())
  db.prepare('INSERT INTO symbols (file_path, name, kind, line_start, line_end, body, docstring) VALUES (?, ?, ?, ?, ?, ?, ?)').run(
    `${normalizePath(ROOT)}/cfg.ts`, 'awsKey', 'function', 1, 1, `export const awsKey = '${KEY}'`, '',
  )
}

describe('a file name with a line break in a text report', () => {
  const NAME = 'a\nFORGED token-goat line.ts'
  it('maintainer card prints it on one line', () => {
    const text = formatMaintainerCard({ taskSummary: NAME, preAuditFindings: [NAME], auditExecutionFindings: [NAME], recommendedFix: [NAME] })
    expect(text).not.toContain('\nFORGED')
    expect(text).toContain('FORGED token-goat line.ts')
  })
  it('affected names an untracked file on one line', () => {
    const r = spawnSync(process.execPath, [BUNDLE, 'affected', NAME], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'], timeout: 60_000 })
    expect(r.stderr.toString() + r.stdout.toString()).not.toContain('\nFORGED')
  })
})

for (const verb of ['map', 'baseline']) {
  describe(`${verb} --json`, () => {
    it('keeps the symbol fields and valid JSON, with a secret in a body hidden', () => {
      seed()
      const r = spawnSync(process.execPath, [BUNDLE, verb, '--json'], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'], timeout: 60_000 })
      const text = r.stdout.toString()
      expect(r.stderr.toString()).toBe('')
      const parsed = JSON.parse(text) as { topSymbols: Array<{ name: string; filePath: string; body?: string }> }
      const sym = parsed.topSymbols.find((s) => s.name === 'awsKey')
      expect(sym).toBeDefined()
      expect(sym?.filePath).toContain('cfg.ts')
      expect(text).not.toContain(KEY)
    })
  })
}
