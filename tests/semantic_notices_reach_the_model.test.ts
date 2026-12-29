/** The notices `semantic` prints on stderr also reach the MCP client, as a second text block, while the CLI path keeps printing them with console.warn. Provenance: HAND-DERIVED. The notice is the one runSemantic prints when TOKEN_GOAT_EMBEDDINGS_ENABLED is false, a documented setting (config.ts); the project is one indexed TypeScript file in a scratch folder. */
import { execFileSync } from 'node:child_process'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { globalDbPath } from '../src/constants.js'
import { closeAllDbs, getDb } from '../src/db.js'
import { createMcpServer } from '../src/mcp_server.js'
import { indexFileSync } from '../src/parser.js'
import { normalizePath } from '../src/paths.js'
import { runSemantic } from '../src/read_semantic.js'
import { neutralizeMcpHarnessSignals } from './helpers/mcp_test_harness.js'

let root: string

beforeEach(() => {
  neutralizeMcpHarnessSignals()
  vi.stubEnv('TOKEN_GOAT_EMBEDDINGS_ENABLED', 'false')
  vi.stubEnv('TOKEN_GOAT_NO_WORKER_SPAWN', '1')
  root = realpathSync.native(mkdtempSync(join(tmpdir(), 'tg-sem-notice-')))
  execFileSync('git', ['-c', 'gc.auto=0', '-c', 'maintenance.auto=false', 'init', '-q'], { cwd: root })
  const file = join(root, 'notice.ts')
  writeFileSync(file, 'export function semNoticeTermZ9q4() { return 1 }\n')
  indexFileSync(normalizePath(file), globalDbPath())
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  getDb(globalDbPath()).prepare('DELETE FROM files WHERE substr(path, 1, ?) = ?').run(normalizePath(root).length, normalizePath(root))
  closeAllDbs()
  rmSync(root, { recursive: true, force: true })
})

describe('runSemantic notices', () => {
  it('collects them in a given sink and prints none', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const sink: string[] = []
    const { code } = await runSemantic('semNoticeTermZ9q4', { projectRoot: root, noticeSink: sink })
    expect(code).toBe(0)
    expect(sink.join('\n')).toContain('keyword search alone')
    expect(warn).not.toHaveBeenCalled()
  })

  it('still prints them with console.warn when no sink is given', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    await runSemantic('semNoticeTermZ9q4', { projectRoot: root })
    expect(warn.mock.calls.map((c) => String(c[0])).join('\n')).toContain('keyword search alone')
  })
})

describe('the semantic tool', () => {
  it('returns the notices as a second text block and keeps them out of the answer', async () => {
    const cwdSpy = vi.spyOn(process, 'cwd').mockReturnValue(root)
    const server = await createMcpServer()
    const client = new Client({ name: 'test-client', version: '0.0.1' })
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)])
    try {
      const result = await client.callTool({ name: 'semantic', arguments: { query: 'semNoticeTermZ9q4', projectRoot: root } })
      const blocks = (result.content as Array<{ text: string }>).map((b) => b.text)
      expect(blocks[0]).toContain('semNoticeTermZ9q4')
      expect(blocks[0]).not.toContain('keyword search alone')
      expect(blocks.slice(1).join('\n')).toContain('keyword search alone')
    } finally {
      await client.close()
      await server.close()
      cwdSpy.mockRestore()
    }
  })
})
