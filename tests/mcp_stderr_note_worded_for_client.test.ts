/** A note a captured tool prints on stderr is worded for the MCP client, and the result it prints on stdout reaches the client byte for byte. Provenance: HAND-DERIVED. The refs stand-in prints a size note with a CLI switch on stderr and a result line holding the same switch on stdout, in the order read_refs.ts's emitErr and emit write them; the expected wording is the mapping in mcp_client_text.ts (the top switch becomes the top parameter). */
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { ALL_MCP_TOOLS_ENV } from './helpers/mcp_all_tools.js'
import { neutralizeMcpHarnessSignals } from './helpers/mcp_test_harness.js'

vi.mock('../src/read_refs.js', () => ({
  runRefs: (): number => {
    process.stderr.write('token-goat: 40 references in 12 files (~3 KB); use a higher --top to see more\n')
    process.stdout.write('result line quoting the switch --top verbatim\n')
    return 0
  },
}))

const { createMcpServer } = await import('../src/mcp_server.js')

async function callRefs(projectRoot: string): Promise<string> {
  const server = await createMcpServer()
  const client = new Client({ name: 'test-client', version: '0.0.1' })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)])
  try {
    const result = await client.callTool({ name: 'refs', arguments: { spec: 'x', projectRoot } })
    return (result.content as Array<{ text: string }>).map((b) => b.text).join('\n')
  } finally {
    await client.close()
    await server.close()
  }
}

let scratch: string

beforeEach(() => {
  neutralizeMcpHarnessSignals()
  vi.stubEnv('TOKEN_GOAT_MCP_TOOLS', ALL_MCP_TOOLS_ENV)
  vi.stubEnv('TOKEN_GOAT_NO_WORKER_SPAWN', '1')
  scratch = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-mcp-worded-')))
})

afterEach(() => {
  vi.unstubAllEnvs()
  fs.rmSync(scratch, { recursive: true, force: true })
})

describe('an MCP answer carrying a note from a captured tool', () => {
  it('words the stderr note for the client and leaves the stdout result untouched', async () => {
    const text = await callRefs(scratch)

    expect(text).toContain('use a higher the top parameter to see more')
    expect(text).not.toContain('higher --top')
    expect(text).toContain('result line quoting the switch --top verbatim')
  })
})
