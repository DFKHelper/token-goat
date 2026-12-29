/** A server started in the home folder has no project of its own: a call naming a file of an indexed project under home, with no projectRoot, answers from that project, and from none when two projects hold the file. A server started inside a project keeps that project. Provenance: HAND-DERIVED. Each project is a folder with a .git marker and one indexed Markdown file; HOME and USERPROFILE name the scratch home, which is how os.homedir() answers on Linux, macOS and Windows. */
import { execFileSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { globalDbPath } from '../src/constants.js'
import { closeAllDbs, getDb } from '../src/db.js'
import { createMcpServer, inferProjectRootFromTarget } from '../src/mcp_server.js'
import { indexFileSync } from '../src/parser.js'
import { normalizePath } from '../src/paths.js'
import { neutralizeMcpHarnessSignals } from './helpers/mcp_test_harness.js'

const MARKER_A = 'ALPHA-PROJECT-BODY'
const MARKER_B = 'BETA-PROJECT-BODY'

let home: string
let cwdSpy: ReturnType<typeof vi.spyOn>

function seedProject(name: string, marker: string): string {
  const root = path.join(home, name)
  fs.mkdirSync(path.join(root, 'docs'), { recursive: true })
  execFileSync('git', ['-c', 'gc.auto=0', '-c', 'maintenance.auto=false', 'init', '-q'], { cwd: root })
  const file = path.join(root, 'docs', 'guide.md')
  fs.writeFileSync(file, `# Guide\n\n${marker}\n`)
  indexFileSync(normalizePath(file), globalDbPath())
  return root
}

async function callTool(name: string, args: Record<string, unknown>): Promise<{ text: string; isError: boolean }> {
  const server = await createMcpServer()
  const client = new Client({ name: 'test-client', version: '0.0.1' })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)])
  try {
    const result = await client.callTool({ name, arguments: args })
    const blocks = result.content as Array<{ text: string }>
    return { text: blocks.map((b) => b.text).join('\n'), isError: result.isError === true }
  } finally {
    await client.close()
    await server.close()
  }
}

beforeEach(() => {
  neutralizeMcpHarnessSignals()
  home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-mcp-home-')))
  vi.stubEnv('HOME', home)
  vi.stubEnv('USERPROFILE', home)
  vi.stubEnv('TOKEN_GOAT_NO_WORKER_SPAWN', '1')
})

afterEach(() => {
  cwdSpy.mockRestore()
  vi.unstubAllEnvs()
  // The index file is shared by every row of the run, so each row removes what it indexed or the next row's lookup (limited to five rows) sees this row's projects.
  getDb(globalDbPath()).prepare(`DELETE FROM files WHERE substr(path, 1, ?) = ?`).run(normalizePath(home).length, normalizePath(home))
  closeAllDbs()
  fs.rmSync(home, { recursive: true, force: true })
})

describe('a server started in the home folder', () => {
  beforeEach(() => {
    cwdSpy = vi.spyOn(process, 'cwd').mockReturnValue(home)
  })

  it('answers a section call from the one indexed project that holds the file', async () => {
    const root = seedProject('alpha', MARKER_A)
    expect(normalizePath(String(inferProjectRootFromTarget('docs/guide.md::Guide')))).toBe(normalizePath(root))
    const r = await callTool('section', { spec: 'docs/guide.md::Guide' })
    expect(r.isError, r.text).toBe(false)
    expect(r.text).toContain(MARKER_A)
  })

  it('answers a read call from the one indexed project that holds the file', async () => {
    seedProject('alpha', MARKER_A)
    const r = await callTool('read', { spec: 'docs/guide.md@1-3' })
    expect(r.isError, r.text).toBe(false)
    expect(r.text).toContain(MARKER_A)
  })

  it('picks no project and names both when two projects hold the file', async () => {
    const a = seedProject('alpha', MARKER_A)
    const b = seedProject('beta', MARKER_B)
    const r = await callTool('read', { spec: 'docs/guide.md@1-3' })
    expect(r.isError).toBe(true)
    expect(r.text).not.toContain(MARKER_A)
    expect(r.text).not.toContain(MARKER_B)
    expect(r.text).toContain(normalizePath(a))
    expect(r.text).toContain(normalizePath(b))
    expect(r.text).toContain('projectRoot')
  })
})

describe('a server started inside a project', () => {
  it('keeps that project when another project holds the same file', async () => {
    const own = seedProject('alpha', MARKER_A)
    seedProject('beta', MARKER_B)
    cwdSpy = vi.spyOn(process, 'cwd').mockReturnValue(own)
    expect(inferProjectRootFromTarget('docs/guide.md')).toBeNull()
    const r = await callTool('read', { spec: 'docs/guide.md@1-3' })
    expect(r.text).toContain(MARKER_A)
    expect(r.text).not.toContain(MARKER_B)
  })

  it('keeps that project from a nested folder of it', async () => {
    const own = seedProject('alpha', MARKER_A)
    seedProject('beta', MARKER_B)
    const nested = path.join(own, 'docs')
    cwdSpy = vi.spyOn(process, 'cwd').mockReturnValue(nested)
    expect(inferProjectRootFromTarget('docs/guide.md')).toBeNull()
  })
})
