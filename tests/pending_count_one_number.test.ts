/** index_status, doctor and the status line show one pending-file number for one queue, a claimed batch included. Fixtures: HAND-DERIVED (queue text written by hand: 2 live lines, 2 claimed lines, one path in both; two tracked .ts files, one indexed). */
import { execFileSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { checkDirtyQueueHealth } from '../src/cli_doctor_index.js'
import { buildStatuslineData } from '../src/cli_statusline.js'
import { dataDir, globalDbPath } from '../src/constants.js'
import { closeAllDbs } from '../src/db.js'
import { dirtyQueuePathFor } from '../src/dirty_queue.js'
import { createMcpServer } from '../src/mcp_server.js'
import { indexFileSync } from '../src/parser.js'
import { clearModuleCaches } from '../src/reset.js'
import { ALL_MCP_TOOLS_ENV } from './helpers/mcp_all_tools.js'
import { neutralizeMcpHarnessSignals } from './helpers/mcp_test_harness.js'

process.env['TOKEN_GOAT_MCP_TOOLS'] = ALL_MCP_TOOLS_ENV

let root: string
let cleanup: (() => Promise<void>) | undefined

beforeEach(() => {
  neutralizeMcpHarnessSignals()
  clearModuleCaches()
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-pending-one-number-')))
  for (const f of ['a.ts', 'b.ts']) fs.writeFileSync(path.join(root, f), `export function fn_${f.slice(0, 1)}(): number {\n  return 1\n}\n`)
  execFileSync('git', ['-c', 'gc.auto=0', '-c', 'maintenance.auto=false', 'init', '-q'], { cwd: root })
  execFileSync('git', ['-c', 'core.autocrlf=false', 'add', '.'], { cwd: root })
  fs.rmSync(path.dirname(dirtyQueuePathFor(dataDir())), { recursive: true, force: true })
})

afterEach(async () => {
  await cleanup?.()
  cleanup = undefined
  vi.unstubAllEnvs()
  closeAllDbs()
  fs.rmSync(path.dirname(dirtyQueuePathFor(dataDir())), { recursive: true, force: true })
  fs.rmSync(root, { recursive: true, force: true })
  clearModuleCaches()
})

function queueWithClaimedBatch(): void {
  const live = dirtyQueuePathFor(dataDir())
  fs.mkdirSync(path.dirname(live), { recursive: true })
  fs.writeFileSync(live, `${path.join(root, 'a.ts')}\n${path.join(root, 'b.ts')}\n`)
  fs.writeFileSync(`${live}.draining`, `${path.join(root, 'b.ts')}\n${path.join(root, 'c.ts')}\n`)
}

async function indexStatus(): Promise<Record<string, unknown>> {
  const server = await createMcpServer()
  const client = new Client({ name: 'pending-count-test', version: '0.0.1' })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)])
  cleanup = async () => {
    await client.close()
    await server.close()
  }
  const res = await client.callTool({ name: 'index_status', arguments: { projectRoot: root } })
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return JSON.parse((res.content as any[])[0].text as string) as Record<string, unknown>
}

describe('one pending-file number', () => {
  it('doctor counts the claimed batch and a path in both files once', () => {
    queueWithClaimedBatch()
    expect(checkDirtyQueueHealth(dataDir()).message).toContain('3 files pending')
  })

  it('the status line counts the claimed batch and a path in both files once', () => {
    queueWithClaimedBatch()
    expect(buildStatuslineData({}).indexPending).toBe(3)
  })

  it('index_status counts the claimed batch and a path in both files once', async () => {
    queueWithClaimedBatch()
    expect((await indexStatus())['dirtyQueueDepth']).toBe(3)
  })
})

describe('index_status says how much of the project is indexed', () => {
  it('prints the coverage sentence while a file is not indexed', async () => {
    indexFileSync(path.join(root, 'a.ts'), globalDbPath())
    const body = await indexStatus()
    expect(body['indexCoverage']).toMatch(/^indexed 1 of 2 files in this project, 1 not indexed;/)
  })

  it('prints the plain coverage sentence when every file is indexed', async () => {
    indexFileSync(path.join(root, 'a.ts'), globalDbPath())
    indexFileSync(path.join(root, 'b.ts'), globalDbPath())
    expect((await indexStatus())['indexCoverage']).toBe('indexed 2 of 2 files in this project')
  })
})
