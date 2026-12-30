// The marker that says a session holds a stored MCP result is written again on each store, so a cache that dropped it does not leave a later edit with nothing to end. HAND-DERIVED: each hook is a fresh process, modelled by resetting the module registry; the drop is a deleted marker file, not an elapsed clock. Results are made-up text.
import { rmSync } from 'node:fs'

import { beforeEach, describe, expect, it, vi } from 'vitest'

import { BASH_OUTPUT_SUBDIR } from '../src/bash_output_cache.js'
import { blobPath } from '../src/disk_cache.js'
import type * as McpCacheModule from '../src/mcp_cache.js'

type McpCache = typeof McpCacheModule

const READ = 'mcp__filesystem__read_text_file'
const TEXT = 'line one of the file\nline two of the file\n'.repeat(6)

let seq = 0
let sid = ''

beforeEach(() => {
  seq += 1
  sid = `held-marker-${process.pid}-${seq}`
})

/** A hook process of its own: nothing the earlier one memoized is visible. */
async function freshProcess(): Promise<McpCache> {
  vi.resetModules()
  return import('../src/mcp_cache.js')
}

function storeOne(cache: McpCache, path: string): void {
  expect(cache.storeMcpOutput(sid, READ, { path }, TEXT)).not.toBeNull()
  cache.noteMcpResultHeld(sid)
}

/** One long-lived process stores two results (the second read of the marker is memoized), the cache drops the marker file, the same process stores another. */
async function storeDropStore(): Promise<void> {
  const cache = await freshProcess()
  storeOne(cache, 'first.txt')
  storeOne(cache, 'middle.txt')
  const file = blobPath(BASH_OUTPUT_SUBDIR, cache.mcpOutputId(sid, 'held:*'))
  expect(file).not.toBeNull()
  rmSync(file as string)
  storeOne(cache, 'second.txt')
}

describe('the held marker', () => {
  it('stops a later edit from serving a result stored after the cache dropped the marker', async () => {
    await storeDropStore()
    const edit = await freshProcess()
    expect(edit.markMcpSessionEdit(sid)).toBe(true)
    const again = await freshProcess()
    expect(again.getMcpOutput(sid, READ, { path: 'second.txt' })).toBeNull()
  })

  it('leaves an unchanged result served when no edit ran', async () => {
    await storeDropStore()
    const again = await freshProcess()
    expect(again.getMcpOutput(sid, READ, { path: 'second.txt' })).not.toBeNull()
  })
})
