/** A tool handler that throws after the call already said a note still returns the note: the registration wrapper in createMcpServer turns the throw into an error result that carries it, where the protocol layer would keep only the message. Provenance: HAND-DERIVED. The note is the one inferredRootNote writes for a `read` spec that names a file of a project other than the server's folder (as tests/mcp_notes_ride_with_the_result.test.ts seeds it); runRead is replaced by one that throws a message chosen here. */
import { execFileSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type * as ReadCommandsModule from '../src/read_commands.js'
import { globalDbPath } from '../src/constants.js'
import { closeAllDbs, getDb } from '../src/db.js'
import { indexFileSync } from '../src/parser.js'
import { normalizePath } from '../src/paths.js'
import { ALL_MCP_TOOLS_ENV } from './helpers/mcp_all_tools.js'
import { neutralizeMcpHarnessSignals } from './helpers/mcp_test_harness.js'

vi.mock('../src/read_commands.js', async (importOriginal) => {
  const actual = await importOriginal<typeof ReadCommandsModule>()
  return {
    ...actual,
    runRead: (): never => {
      throw new Error('handler blew up after the note')
    },
  }
})

const { createMcpServer } = await import('../src/mcp_server.js')

let scratch: string
let cwdSpy: ReturnType<typeof vi.spyOn>

beforeEach(() => {
  neutralizeMcpHarnessSignals()
  vi.stubEnv('TOKEN_GOAT_MCP_TOOLS', ALL_MCP_TOOLS_ENV)
  vi.stubEnv('TOKEN_GOAT_NO_WORKER_SPAWN', '1')
  scratch = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-mcp-throw-')))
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

describe('a tool handler that throws after a note was said', () => {
  it('returns an error result carrying both the failure message and the note', async () => {
    seedProject('alpha')
    const server = await createMcpServer()
    const client = new Client({ name: 'test-client', version: '0.0.1' })
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)])
    try {
      const result = await client.callTool({ name: 'read', arguments: { spec: 'docs/guide.md@1-3' } })
      const text = (result.content as Array<{ text: string }>).map((b) => b.text).join('\n')
      expect(result.isError).toBe(true)
      expect(text).toContain('handler blew up after the note')
      expect(text).toContain('was not found in this server')
    } finally {
      await client.close()
      await server.close()
    }
  })
})
