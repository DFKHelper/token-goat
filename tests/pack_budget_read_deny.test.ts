/** `pack --budget` skips a file a Read rule hides, as the pack itself does, and says so. */
// Provenance: HAND-DERIVED. The rule uses Claude Code's documented Read(...) syntax, as in graph_inspection_read_deny.test.ts.
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { collectFiles, estimateBudget } from '../src/pack.js'
import { resetReadDenyCache } from '../src/read_deny.js'
import { resetPermissionSourceCache } from '../src/rewrite_permission.js'

let root: string
let cfg: string
const saved: Record<string, string | undefined> = {}

beforeEach(() => {
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-pack-budget-deny-')))
  cfg = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-pack-budget-cfg-')))
  for (const k of ['CLAUDE_CONFIG_DIR', 'CLAUDE_PROJECT_DIR']) saved[k] = process.env[k]
  process.env['CLAUDE_CONFIG_DIR'] = cfg
  process.env['CLAUDE_PROJECT_DIR'] = root
  fs.mkdirSync(path.join(root, '.claude'), { recursive: true })
  fs.writeFileSync(path.join(root, '.claude', 'settings.json'), JSON.stringify({ permissions: { deny: ['Read(vault/**)'] } }))
  fs.mkdirSync(path.join(root, 'vault'), { recursive: true })
  fs.mkdirSync(path.join(root, 'src'), { recursive: true })
  fs.writeFileSync(path.join(root, 'vault', 'secret.ts'), 'export const hidden = 1\n')
  fs.writeFileSync(path.join(root, 'src', 'ok.ts'), 'export const shown = 1\n')
  resetReadDenyCache()
  resetPermissionSourceCache()
})

afterEach(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
  resetReadDenyCache()
  resetPermissionSourceCache()
  fs.rmSync(root, { recursive: true, force: true })
  fs.rmSync(cfg, { recursive: true, force: true })
})

describe('estimateBudget and a Read rule', () => {
  it('does not count a hidden file and notes its omission, like collectFiles', () => {
    const packed = collectFiles(root, ['vault/secret.ts', 'src/ok.ts'])
    expect(packed.skipped.some((s) => s.includes('vault/secret.ts') && s.includes('denied'))).toBe(true)
    const budget = estimateBudget(root, ['vault/secret.ts', 'src/ok.ts'])
    expect(budget.entries.map((e) => e.rel_path)).toEqual(['src/ok.ts'])
    expect(budget.skipped.some((s) => s.includes('vault/secret.ts') && s.includes('denied'))).toBe(true)
  })
})
