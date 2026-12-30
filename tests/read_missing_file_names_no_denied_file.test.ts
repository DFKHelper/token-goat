/** `read` and `brief` on a `file::symbol` whose file does not exist name neither a near path nor a definition in a file the host's Read rules deny. Provenance: HAND-DERIVED. Rules use Claude Code's documented Read(...) syntax; the files are small TypeScript sources written here and indexed through the real parser. */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import { globalDbPath } from '../src/constants.js'
import { closeAllDbs } from '../src/db.js'
import { indexFileSync } from '../src/parser.js'
import { normalizePath } from '../src/paths.js'
import { resetReadDenyCache } from '../src/read_deny.js'
import { runBriefCore } from '../src/read_brief.js'
import { runRead } from '../src/read_commands.js'
import { resetPermissionSourceCache } from '../src/rewrite_permission.js'

let root: string
let cfg: string
const saved: Record<string, string | undefined> = {}
let cwdSpy: ReturnType<typeof vi.spyOn>

function seed(rel: string, body: string): void {
  const file = join(root, rel)
  mkdirSync(join(file, '..'), { recursive: true })
  writeFileSync(file, body, 'utf-8')
  indexFileSync(normalizePath(file), globalDbPath())
}

beforeAll(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), 'tg-missing-denied-')))
  cfg = realpathSync.native(mkdtempSync(join(tmpdir(), 'tg-missing-denied-cfg-')))
  for (const k of ['CLAUDE_CONFIG_DIR', 'CLAUDE_PROJECT_DIR']) saved[k] = process.env[k]
  process.env['CLAUDE_CONFIG_DIR'] = cfg
  process.env['CLAUDE_PROJECT_DIR'] = root
  mkdirSync(join(root, '.git'))
  mkdirSync(join(root, '.claude'), { recursive: true })
  writeFileSync(join(root, '.claude', 'settings.json'), JSON.stringify({ permissions: { deny: ['Read(vault/**)'] } }))
  resetReadDenyCache()
  resetPermissionSourceCache()
  seed('src/server.ts', 'export function handleRequest(): number {\n  return 1\n}\n')
  seed('vault/servr.ts', 'export function handleRequest(): number {\n  return 2\n}\n')
  cwdSpy = vi.spyOn(process, 'cwd').mockReturnValue(root)
})

afterAll(() => {
  cwdSpy.mockRestore()
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
  resetReadDenyCache()
  resetPermissionSourceCache()
  closeAllDbs()
  rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 })
  rmSync(cfg, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 })
})

describe('a missing file part names no file the Read rules deny', () => {
  it('read names the allowed near path and the allowed definition only', () => {
    const r = runRead({ spec: 'src/sever.ts::handleRequest', projectRoot: root })
    expect(r.code).toBe(1)
    expect(r.text).toContain('src/server.ts')
    expect(r.text).not.toContain('vault')
  })

  it('brief names the allowed near path and the allowed definition only', () => {
    const r = runBriefCore({ spec: 'src/sever.ts::handleRequest', projectRoot: root })
    expect(r.code).toBe(1)
    expect(r.text).toContain('src/server.ts')
    expect(r.text).not.toContain('vault')
  })
})
