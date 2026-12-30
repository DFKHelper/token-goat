import { describe, expect, it } from 'vitest'
import { McpServer, type JsonRpcMessage, type McpTransport } from '../src/mcp_jsonrpc.js'
import { explainMissingOwnChunk } from '../src/own_chunk_missing.js'

// Provenance: CAPTURE. The message is what Node printed through a real `mcp-serve` started from a copy of dist whose token-goat-chunk-*.mjs files were deleted after the session opened and then asked for `semantic` (ERR_MODULE_NOT_FOUND, a Windows path, the chunk name from the build).
const GONE = "Cannot find module 'C:\\x\\dist\\token-goat-chunk-24VJ7EGR.mjs' imported from C:\\x\\dist\\token-goat-chunk-37D4B4TZ.mjs"

function missing(message: string): Error {
  return Object.assign(new Error(message), { code: 'ERR_MODULE_NOT_FOUND' })
}

describe('a session that outlived an upgrade', () => {
  it('names the upgrade and the restart when its own chunk is gone', () => {
    const text = explainMissingOwnChunk(missing(GONE))
    expect(text).toContain('token-goat was upgraded while this session was open')
    expect(text).toContain('Restart this session (or the host that started it) to load the new version.')
    expect(text).toContain('token-goat-chunk-24VJ7EGR.mjs')
  })

  it('leaves every other error as it was', () => {
    expect(explainMissingOwnChunk(new Error('disk full'))).toBe('disk full')
    expect(explainMissingOwnChunk(missing("Cannot find module 'lodash' imported from C:\\x\\a.mjs"))).toContain("Cannot find module 'lodash'")
    expect(explainMissingOwnChunk(missing("Cannot find module 'lodash' imported from C:\\x\\a.mjs"))).not.toContain('upgraded')
    expect(explainMissingOwnChunk(new Error(GONE))).toBe(GONE)
    expect(explainMissingOwnChunk('plain string')).toBe('plain string')
  })

  it('reaches the tool answer when a handler throws it', async () => {
    const sent: JsonRpcMessage[] = []
    let notify: () => void = () => undefined
    const transport: McpTransport = {
      start: () => Promise.resolve(),
      send: (m) => {
        sent.push(m)
        notify()
        return Promise.resolve()
      },
      close: () => Promise.resolve(),
    }
    const server = new McpServer({ name: 't', version: '1' })
    server.registerTool('gone', {}, () => Promise.reject(missing(GONE)))
    await server.connect(transport)
    const answered = new Promise<void>((resolve) => (notify = () => sent.length >= 2 && resolve()))
    transport.onmessage?.({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { clientInfo: { name: 'x', version: '1' } } })
    transport.onmessage?.({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'gone' } })
    await answered
    const text = JSON.stringify((sent[1] as { result: unknown }).result)
    expect(text).toContain('token-goat was upgraded while this session was open')
    await server.close()
  })
})
