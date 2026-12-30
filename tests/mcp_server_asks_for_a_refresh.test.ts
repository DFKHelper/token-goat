/** A server that no hook feeds asks the worker for one refresh of the root a call uses, and not again for the same root soon after. Provenance: HAND-DERIVED. Each row calls the real tool through the in-memory client and counts the requests the mocked hooks_index receives; which root is asked for follows from the projectRoot the row passes. */
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type * as HooksIndexModule from '../src/hooks_index.js'
import { resolveProjectRoot } from '../src/project.js'
import { neutralizeMcpHarnessSignals } from './helpers/mcp_test_harness.js'

const requestReconcileMock = vi.fn((_dir: string): boolean => true)

vi.mock('../src/hooks_index.js', async (importOriginal) => {
  const actual = await importOriginal<typeof HooksIndexModule>()
  return { ...actual, requestReconcileSafe: (dir: string) => requestReconcileMock(dir) }
})

const { createMcpServer } = await import('../src/mcp_server.js')

async function connectedClient(): Promise<{ client: Client; close: () => Promise<void> }> {
  const server = await createMcpServer()
  const client = new Client({ name: 'test-client', version: '0.0.1' })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)])
  return {
    client,
    close: async () => {
      await client.close()
      await server.close()
    },
  }
}

describe('mcp tools ask the worker to refresh the project', () => {
  const made: string[] = []
  function scratch(): string {
    const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-mcp-refresh-')))
    made.push(dir)
    return dir
  }

  beforeEach(() => {
    neutralizeMcpHarnessSignals()
    requestReconcileMock.mockClear()
  })
  afterEach(() => {
    for (const dir of made.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
  })

  it('asks once for a root and not again on the next call', async () => {
    const root = scratch()
    const { client, close } = await connectedClient()
    try {
      await client.callTool({ name: 'symbol', arguments: { name: 'zzNoSuchSymbol', projectRoot: root } })
      expect(requestReconcileMock.mock.calls.map((c) => c[0])).toEqual([resolveProjectRoot({ project: root })])
      await client.callTool({ name: 'symbol', arguments: { name: 'zzOtherMissingSymbol', projectRoot: root } })
      await client.callTool({ name: 'outline', arguments: { file: 'nothing.ts', projectRoot: root } })
      expect(requestReconcileMock).toHaveBeenCalledTimes(1)
    } finally {
      await close()
    }
  })

  it('asks separately for a second root', async () => {
    const first = scratch()
    const second = scratch()
    const { client, close } = await connectedClient()
    try {
      await client.callTool({ name: 'symbol', arguments: { name: 'zzNoSuchSymbol', projectRoot: first } })
      await client.callTool({ name: 'symbol', arguments: { name: 'zzNoSuchSymbol', projectRoot: second } })
      expect(requestReconcileMock.mock.calls.map((c) => c[0])).toEqual([resolveProjectRoot({ project: first }), resolveProjectRoot({ project: second })])
    } finally {
      await close()
    }
  })

  it('asks again for a root whose request was not recorded', async () => {
    const root = scratch()
    requestReconcileMock.mockReturnValueOnce(false)
    const { client, close } = await connectedClient()
    try {
      await client.callTool({ name: 'symbol', arguments: { name: 'zzNoSuchSymbol', projectRoot: root } })
      await client.callTool({ name: 'symbol', arguments: { name: 'zzNoSuchSymbol', projectRoot: root } })
      expect(requestReconcileMock).toHaveBeenCalledTimes(2)
    } finally {
      await close()
    }
  })

  it('never asks for the home folder, which no index walks', async () => {
    const home = scratch()
    vi.stubEnv('HOME', home)
    vi.stubEnv('USERPROFILE', home)
    const cwdSpy = vi.spyOn(process, 'cwd').mockReturnValue(home)
    const { client, close } = await connectedClient()
    try {
      await client.callTool({ name: 'symbol', arguments: { name: 'zzNoSuchSymbol' } })
      expect(requestReconcileMock.mock.calls.map((c) => c[0])).toEqual([])
    } finally {
      await close()
      cwdSpy.mockRestore()
      vi.unstubAllEnvs()
    }
  })

  it('still answers when the request throws', async () => {
    const root = scratch()
    requestReconcileMock.mockImplementationOnce(() => {
      throw new Error('worker folder not writable')
    })
    const { client, close } = await connectedClient()
    try {
      const result = await client.callTool({ name: 'symbol', arguments: { name: 'zzNoSuchSymbol', projectRoot: root } })
      expect(JSON.stringify(result.content)).toContain('No matches')
    } finally {
      await close()
    }
  })
})
