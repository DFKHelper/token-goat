/** Notes a tool prints on stderr, and the note naming an inferred project, reach the model in the result: a second block with json: true (the first stays the document alone), the answer text otherwise. A project outside allowed_roots is neither counted nor named. Provenance: HAND-DERIVED. The refs handler is replaced by one that prints a bracketed notice line ahead of a JSON document, the shape read_symbol's coverage line and hook-style notices take; the home folder and two projects are scratch folders with a .git marker and one indexed Markdown file. */
import { execFileSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { globalDbPath } from '../src/constants.js'
import { closeAllDbs, getDb } from '../src/db.js'
import { indexFileSync } from '../src/parser.js'
import { normalizePath } from '../src/paths.js'
import { ALL_MCP_TOOLS_ENV } from './helpers/mcp_all_tools.js'
import { neutralizeMcpHarnessSignals } from './helpers/mcp_test_harness.js'

vi.mock('../src/read_refs.js', () => ({
  runRefs: (): number => {
    process.stderr.write('[tg] a notice that starts with a bracket\n')
    process.stdout.write('{"refs":[]}\n')
    process.stderr.write('[token-goat: a second notice] trailing {not json}\n')
    return 0
  },
}))

const { createMcpServer } = await import('../src/mcp_server.js')

async function callTool(name: string, args: Record<string, unknown>): Promise<{ blocks: string[]; isError: boolean }> {
  const server = await createMcpServer()
  const client = new Client({ name: 'test-client', version: '0.0.1' })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)])
  try {
    const result = await client.callTool({ name, arguments: args })
    return { blocks: (result.content as Array<{ text: string }>).map((b) => b.text), isError: result.isError === true }
  } finally {
    await client.close()
    await server.close()
  }
}

let scratch: string
let cwdSpy: ReturnType<typeof vi.spyOn>

beforeEach(() => {
  neutralizeMcpHarnessSignals()
  vi.stubEnv('TOKEN_GOAT_MCP_TOOLS', ALL_MCP_TOOLS_ENV)
  vi.stubEnv('TOKEN_GOAT_NO_WORKER_SPAWN', '1')
  scratch = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-mcp-notes-')))
  vi.stubEnv('HOME', scratch)
  vi.stubEnv('USERPROFILE', scratch)
  cwdSpy = vi.spyOn(process, 'cwd').mockReturnValue(scratch)
})

afterEach(() => {
  cwdSpy.mockRestore()
  vi.unstubAllEnvs()
  getDb(globalDbPath()).prepare(`DELETE FROM files WHERE substr(path, 1, ?) = ?`).run(normalizePath(scratch).length, normalizePath(scratch))
  closeAllDbs()
  fs.rmSync(scratch, { recursive: true, force: true })
})

function seedProject(name: string): string {
  const root = path.join(scratch, name)
  fs.mkdirSync(path.join(root, 'docs'), { recursive: true })
  execFileSync('git', ['-c', 'gc.auto=0', '-c', 'maintenance.auto=false', 'init', '-q'], { cwd: root })
  const file = path.join(root, 'docs', 'guide.md')
  fs.writeFileSync(file, `# Guide\n\n${name}-BODY\n`)
  indexFileSync(normalizePath(file), globalDbPath())
  return root
}

describe('stderr notices around a json document', () => {
  it('keeps the first block the document alone when a bracketed notice comes first', async () => {
    const parse = vi.spyOn(JSON, 'parse')
    try {
      const r = await callTool('refs', { spec: 'x', json: true, projectRoot: scratch })
      expect(JSON.parse(r.blocks[0]!)).toEqual({ refs: [] })
      expect(r.blocks.length).toBe(2)
      expect(r.blocks[1]).toContain('a notice that starts with a bracket')
      expect(r.blocks[1]).toContain('a second notice')
    } finally {
      parse.mockRestore()
    }
  })

  it('searches no text for the document: the server parses nothing of the answer', async () => {
    const parse = vi.spyOn(JSON, 'parse')
    try {
      const before = parse.mock.calls.length
      const r = await callTool('refs', { spec: 'x', json: true, projectRoot: scratch })
      const texts = new Set(r.blocks)
      const searched = parse.mock.calls.slice(before).filter((c) => typeof c[0] === 'string' && texts.has(c[0] as string))
      // the client parses nothing of the text; any parse of an answer block here came from the server
      expect(searched.length).toBe(0)
    } finally {
      parse.mockRestore()
    }
  })

  it('leaves the notices in the answer text without json', async () => {
    const r = await callTool('refs', { spec: 'x', projectRoot: scratch })
    expect(r.blocks.length).toBe(1)
    expect(r.blocks[0]).toContain('{"refs":[]}')
    expect(r.blocks[0]).toContain('a notice that starts with a bracket')
  })
})

describe('the project an inferred answer came from', () => {
  it('is named in the result, not on stderr', async () => {
    seedProject('alpha')
    const write = vi.spyOn(process.stderr, 'write')
    try {
      const r = await callTool('read', { spec: 'docs/guide.md@1-3' })
      expect(r.blocks.join('\n')).toContain('was not found in this server')
      expect(r.blocks.join('\n')).toContain(normalizePath(path.join(scratch, 'alpha')))
      expect(write.mock.calls.some((c) => String(c[0]).includes('was not found in this server'))).toBe(false)
    } finally {
      write.mockRestore()
    }
  })
})

describe('a project outside allowed_roots', () => {
  it('is not named, and the one allowed project answers', async () => {
    const a = seedProject('alpha')
    const b = seedProject('beta')
    vi.stubEnv('TOKEN_GOAT_MCP_ALLOWED_ROOTS', a)
    const r = await callTool('read', { spec: 'docs/guide.md@1-3' })
    const text = r.blocks.join('\n')
    expect(r.isError, text).toBe(false)
    expect(text).toContain('alpha-BODY')
    expect(text).not.toContain(normalizePath(b))
    expect(text).not.toContain('beta-BODY')
  })
})
