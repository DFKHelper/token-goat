import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { ALL_MCP_TOOLS_ENV } from './helpers/mcp_all_tools.js'
import { neutralizeMcpHarnessSignals } from './helpers/mcp_test_harness.js'

// Provenance: HAND-DERIVED. The stand-in prints what the real runRefs prints on a miss (stderr text, a nonzero code, in read_refs.ts's emitErr/emit order); the escaping expectations are computed from the input.
const printed = vi.hoisted(() => ({ stderr: [] as string[], stdout: [] as string[], code: 1 }))

vi.mock('../src/read_refs.js', () => ({
  runRefs: (): number => {
    for (const line of printed.stderr) process.stderr.write(line)
    for (const line of printed.stdout) process.stdout.write(line)
    return printed.code
  },
}))

const { createMcpServer } = await import('../src/mcp_server.js')

async function callRefs(args: Record<string, unknown>): Promise<{ blocks: string[]; isError: boolean }> {
  const server = await createMcpServer()
  const client = new Client({ name: 'test-client', version: '0.0.1' })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)])
  try {
    const result = await client.callTool({ name: 'refs', arguments: args })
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
  scratch = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-mcp-fail-')))
  vi.stubEnv('HOME', scratch)
  vi.stubEnv('USERPROFILE', scratch)
  cwdSpy = vi.spyOn(process, 'cwd').mockReturnValue(scratch)
  printed.stderr = []
  printed.stdout = []
  printed.code = 1
})

afterEach(() => {
  cwdSpy.mockRestore()
  vi.unstubAllEnvs()
  fs.rmSync(scratch, { recursive: true, force: true })
})

describe('a failed json call keeps its message where the model reads it', () => {
  it('puts a refs miss message in the first block', async () => {
    printed.stderr = ['no references to "gone" were found\n']
    const r = await callRefs({ spec: 'gone', json: true, projectRoot: scratch })
    expect(r.isError).toBe(true)
    expect(r.blocks[0]).toContain('no references to "gone" were found')
  })

  it('escapes a control character in a failure text the same as without json', async () => {
    printed.stderr = ['no references to "bad\u001b[31mname" were found\n']
    const r = await callRefs({ spec: 'x', json: true, projectRoot: scratch })
    expect(r.isError).toBe(true)
    expect(r.blocks.join('\n')).not.toContain('\u001b')
    expect(r.blocks[0]).toContain('bad')
  })

  it('words a quoting break-out exactly as the call without json does', async () => {
    printed.stderr = ['no references to "a\' ; rm -rf ~ ; \'" were found. Try: token-goat refs \'a\' ; rm -rf ~ ; \'\'\n']
    const plain = await callRefs({ spec: 'x', projectRoot: scratch })
    const json = await callRefs({ spec: 'x', json: true, projectRoot: scratch })
    expect(json.blocks[0]).toBe(plain.blocks[0])
  })

  it('keeps a document printed with a nonzero code alone in the first block', async () => {
    printed.stdout = ['{"refs":[],"found":false}\n']
    printed.stderr = ['nothing matched\n']
    const r = await callRefs({ spec: 'x', json: true, projectRoot: scratch })
    expect(r.isError).toBe(true)
    expect(JSON.parse(r.blocks[0]!)).toEqual({ refs: [], found: false })
    expect(r.blocks[1]).toContain('nothing matched')
  })

  it('makes the note beside a failed document display-safe', async () => {
    printed.stdout = ['{"refs":[]}\n']
    printed.stderr = ['nothing matched "a\u001b[31mb"\n']
    const r = await callRefs({ spec: 'x', json: true, projectRoot: scratch })
    expect(JSON.parse(r.blocks[0]!)).toEqual({ refs: [] })
    expect(r.blocks.join('\n')).not.toContain('\u001b')
  })
})
