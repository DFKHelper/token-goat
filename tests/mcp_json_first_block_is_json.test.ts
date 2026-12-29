/** With `json: true` the first text block of every tool is the JSON document alone, and the notes around it ride in a second block. Provenance: HAND-DERIVED. The note text is the one noteOmittedProjectRoot writes and the tool list comes from a live listTools(); no fixture is copied from the implementation's matcher. */
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { createMcpServer } from '../src/mcp_server.js'
import { ALL_MCP_TOOLS_ENV } from './helpers/mcp_all_tools.js'
import { neutralizeMcpHarnessSignals } from './helpers/mcp_test_harness.js'

let scratch: string
let cwdSpy: ReturnType<typeof vi.spyOn>

beforeEach(() => {
  neutralizeMcpHarnessSignals()
  vi.stubEnv('TOKEN_GOAT_MCP_TOOLS', ALL_MCP_TOOLS_ENV)
  vi.stubEnv('TOKEN_GOAT_NO_WORKER_SPAWN', '1')
  scratch = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-mcp-json-')))
  cwdSpy = vi.spyOn(process, 'cwd').mockReturnValue(scratch)
})

afterEach(() => {
  cwdSpy.mockRestore()
  vi.unstubAllEnvs()
  fs.rmSync(scratch, { recursive: true, force: true })
})

async function withClient<T>(use: (client: Client) => Promise<T>): Promise<T> {
  const server = await createMcpServer()
  const client = new Client({ name: 'test-client', version: '0.0.1' })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)])
  try {
    return await use(client)
  } finally {
    await client.close()
    await server.close()
  }
}

describe('json: true keeps the first block to the JSON document', () => {
  it('moves the omitted-projectRoot note into a second block', async () => {
    const result = await withClient((c) => c.callTool({ name: 'symbol', arguments: { name: 'NoSuchThingAnywhere', json: true } }))
    const blocks = result.content as Array<{ text: string }>
    expect(() => JSON.parse(blocks[0]!.text)).not.toThrow()
    expect(blocks.length).toBe(2)
    expect(blocks[1]!.text).toContain('projectRoot was omitted')
  })

  it('parses the first block of every tool that takes json', async () => {
    const parsed: string[] = []
    const unparsed: string[] = []
    await withClient(async (client) => {
      const { tools } = await client.listTools()
      for (const tool of tools) {
        const props = (tool.inputSchema.properties ?? {}) as Record<string, { type?: string }>
        if (props.json === undefined) continue
        const args: Record<string, unknown> = { json: true }
        for (const key of (tool.inputSchema.required ?? []) as string[]) {
          args[key] = props[key]?.type === 'number' || props[key]?.type === 'integer' ? 1 : props[key]?.type === 'boolean' ? false : 'nothing.md'
        }
        const result = await client.callTool({ name: tool.name, arguments: args })
        if (result.isError === true) continue
        const first = (result.content as Array<{ text: string }>)[0]!.text
        try {
          JSON.parse(first)
          parsed.push(tool.name)
        } catch {
          unparsed.push(tool.name)
        }
      }
    })
    expect(unparsed).toEqual([])
    expect(parsed.length).toBeGreaterThan(0)
  })
})
