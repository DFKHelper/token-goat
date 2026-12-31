/** MCP repeat pointers stay out of the output count; old bare-name pointers still resolve. HAND-DERIVED. */
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { getBashOutput } from '../src/bash_output_cache.js'
import { storeBlob } from '../src/disk_cache.js'
import { getMcpOutput, isMcpReadOnly, mcpHash, mcpOutputId, storeMcpOutput } from '../src/mcp_cache.js'
import { clearModuleCaches } from '../src/reset.js'

const POINTER_PREFIX = 'ptr_'
const SESSION = 'mcp-pointer-prune-session'
const TOOL = 'mcp__docs__search'
let home: string
let priorHome: string | undefined
let priorMax: string | undefined

function bashDir(): string {
  return path.join(home, 'bash_outputs')
}

function names(): string[] {
  return fs.readdirSync(bashDir()).sort()
}

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-mcp-ptr-prune-'))
  priorHome = process.env['TOKEN_GOAT_HOME']
  priorMax = process.env['TOKEN_GOAT_BASH_CACHE_MAX_FILES']
  process.env['TOKEN_GOAT_HOME'] = home
  clearModuleCaches()
})

afterEach(() => {
  if (priorHome === undefined) delete process.env['TOKEN_GOAT_HOME']
  else process.env['TOKEN_GOAT_HOME'] = priorHome
  if (priorMax === undefined) delete process.env['TOKEN_GOAT_BASH_CACHE_MAX_FILES']
  else process.env['TOKEN_GOAT_BASH_CACHE_MAX_FILES'] = priorMax
  clearModuleCaches()
  fs.rmSync(home, { recursive: true, force: true })
})

describe('MCP pointer files and the output count', () => {
  it('counts an MCP pointer apart from the outputs, so no output is pruned before the output limit', () => {
    expect(isMcpReadOnly(TOOL, { query: 'alpha' })).toBe(true)
    process.env['TOKEN_GOAT_BASH_CACHE_MAX_FILES'] = '3'
    clearModuleCaches()
    for (const n of ['alpha', 'beta']) {
      expect(storeMcpOutput(SESSION, TOOL, { query: n }, `${n} result\n`.repeat(20), true)).not.toBeNull()
    }
    const files = names()
    expect(files.filter((f) => !f.startsWith(POINTER_PREFIX))).toHaveLength(2)
    expect(files.filter((f) => f.startsWith(POINTER_PREFIX))).toHaveLength(2)
  })

  it('answers an identical repeatable call from the store', () => {
    const id = storeMcpOutput(SESSION, TOOL, { query: 'gamma' }, 'gamma result\n'.repeat(20), true)
    clearModuleCaches()
    expect(getMcpOutput(SESSION, TOOL, { query: 'gamma' })).toBe(id)
  })

  it('still resolves a pointer an older version wrote under the bare call name', () => {
    const id = storeMcpOutput(SESSION, TOOL, { query: 'delta' }, 'delta result\n'.repeat(20), true)
    const callKey = mcpOutputId(SESSION, mcpHash(TOOL, { query: 'delta' }))
    expect(storeBlob('bash_outputs', callKey, { latestId: id })).toBe(true)
    clearModuleCaches()
    expect(getBashOutput(callKey)?.id).toBe(id)
  })
})
