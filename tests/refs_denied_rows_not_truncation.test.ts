/** `refs NAME --json` said `truncated: true` and counted a call site in a denied file, though the page held every allowed row. Provenance: HAND-DERIVED. Rules use Claude Code's documented Read(...) syntax; the call sites are written by hand and indexed through the real parser. */
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { globalDbPath } from '../src/constants.js'
import { closeAllDbs } from '../src/db.js'
import { indexFileSync } from '../src/parser.js'
import { normalizePath } from '../src/paths.js'
import { resetReadDenyCache } from '../src/read_deny.js'
import { runRefs } from '../src/read_refs.js'
import { resetPermissionSourceCache } from '../src/rewrite_permission.js'

import { captureStdout } from './helpers/capture-stdout.js'

let root: string
let cfg: string
let cwdSpy: ReturnType<typeof vi.spyOn>
const saved: Record<string, string | undefined> = {}

function seed(rel: string, body: string): void {
  const file = path.join(root, rel)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, body)
  indexFileSync(normalizePath(file), globalDbPath())
}

beforeEach(() => {
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-refsdeny-')))
  cfg = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-refsdeny-cfg-')))
  for (const k of ['CLAUDE_CONFIG_DIR', 'CLAUDE_PROJECT_DIR']) saved[k] = process.env[k]
  process.env['CLAUDE_CONFIG_DIR'] = cfg
  process.env['CLAUDE_PROJECT_DIR'] = root
  fs.mkdirSync(path.join(root, '.git'))
  fs.mkdirSync(path.join(root, '.claude'), { recursive: true })
  fs.writeFileSync(path.join(root, '.claude', 'settings.json'), JSON.stringify({ permissions: { deny: ['Read(vault/**)'] } }))
  resetReadDenyCache()
  resetPermissionSourceCache()
  seed('lib.ts', 'export function fetchWidget(id: number): number {\n  return id\n}\n')
  seed('src/ok.ts', "import { fetchWidget } from '../lib'\nexport function shown(): number {\n  return fetchWidget(1)\n}\n")
  seed('vault/secret.ts', "import { fetchWidget } from '../lib'\nexport function hidden(): number {\n  return fetchWidget(2)\n}\n")
  cwdSpy = vi.spyOn(process, 'cwd').mockReturnValue(root)
})

afterEach(() => {
  cwdSpy.mockRestore()
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
  resetReadDenyCache()
  resetPermissionSourceCache()
  closeAllDbs()
  fs.rmSync(root, { recursive: true, force: true })
  fs.rmSync(cfg, { recursive: true, force: true })
})

describe('refs --json when deny rules drop rows from a page with room to spare', () => {
  it('is not truncated and counts only the rows it can show', () => {
    let code = -1
    const out = captureStdout(() => {
      code = runRefs({ spec: 'fetchWidget', projectRoot: root, json: true })
    })
    expect(code, out).toBe(0)
    const parsed = JSON.parse(out) as { items: Array<{ file?: string }>; truncated: boolean; totalCount: number }
    expect(JSON.stringify(parsed.items)).toContain('shown')
    expect(JSON.stringify(parsed.items)).not.toContain('hidden')
    expect(parsed.truncated).toBe(false)
    expect(parsed.totalCount).toBe(parsed.items.length)
  })
})
