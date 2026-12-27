// The write marker markMcpServerWrite stores beside real command output is bookkeeping, never output: no listing may offer it. HAND-DERIVED: the marker's own fields (command 'mcp-write-marker', empty output) are read from markMcpServerWrite in src/mcp_cache.ts, and the listing shapes from the commands' --json output.
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { analyzeMcpCache } from '../src/cli_mcp_audit.js'
import { cmdBashHistory, cmdMcpHistory } from '../src/cache_session_commands.js'
import { cmdHistory } from '../src/config_commands.js'
import { getMcpOutput, markMcpServerWrite, mcpHash, mcpOutputId } from '../src/mcp_cache.js'
import { BASH_OUTPUT_SUBDIR } from '../src/bash_output_cache.js'
import { storeBlob } from '../src/disk_cache.js'
import { captureStdout } from './helpers/capture-stdout.js'

const SID = 'sess-marker-listings'
let prevHome: string | undefined
let home: string

beforeEach(() => {
  prevHome = process.env['TOKEN_GOAT_HOME']
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-mcp-marker-'))
  process.env['TOKEN_GOAT_HOME'] = home
})

afterEach(() => {
  if (prevHome === undefined) delete process.env['TOKEN_GOAT_HOME']
  else process.env['TOKEN_GOAT_HOME'] = prevHome
  fs.rmSync(home, { recursive: true, force: true })
})

const markerId = (): string => mcpOutputId(SID, 'write:srv')

describe('the MCP write marker is not offered as stored output', () => {
  it('bash-history lists real output and not the marker', () => {
    markMcpServerWrite(SID, 'mcp__srv__create_thing')
    storeBlob(BASH_OUTPUT_SUBDIR, 'real1', { id: 'real1', command: 'npm test', output: 'ok', exitCode: 0, storedAt: Date.now(), sizeBytes: 2 })
    const text = captureStdout(() => cmdBashHistory({ json: true }))
    expect(text).toContain('real1')
    expect(text).not.toContain(markerId())
    expect(text).not.toContain('mcp-write-marker')
  })

  it('mcp-history lists real results and not the marker', () => {
    markMcpServerWrite(SID, 'mcp__srv__create_thing')
    storeBlob(BASH_OUTPUT_SUBDIR, 'mcp_real', { id: 'mcp_real', command: 'mcp:mcp__srv__get_thing {}', output: 'x', exitCode: 0, storedAt: Date.now(), sizeBytes: 1 })
    const text = captureStdout(() => cmdMcpHistory({ json: true }))
    expect(text).toContain('mcp_real')
    expect(text).not.toContain(markerId())
  })

  it('history lists real output and not the marker', () => {
    markMcpServerWrite(SID, 'mcp__srv__create_thing')
    storeBlob(BASH_OUTPUT_SUBDIR, 'real2', { id: 'real2', command: 'npm run build', output: 'ok', exitCode: 0, storedAt: Date.now(), sizeBytes: 2 })
    const text = captureStdout(() => cmdHistory({}))
    expect(text).toContain('npm run build')
    expect(text).not.toContain('mcp-write-marker')
  })

  it('mcp-audit counts no call for the marker', () => {
    markMcpServerWrite(SID, 'mcp__srv__create_thing')
    expect(analyzeMcpCache().size).toBe(0)
  })

  it('still stops serving a result stored before the write', () => {
    const id = mcpOutputId(SID, mcpHash('mcp__srv__get_thing', {}))
    storeBlob(BASH_OUTPUT_SUBDIR, id, { id, command: 'mcp:mcp__srv__get_thing {}', output: 'x', exitCode: 0, storedAt: Date.now() - 5000, sizeBytes: 1 })
    expect(getMcpOutput(SID, 'mcp__srv__get_thing', {})).toBe(id)
    markMcpServerWrite(SID, 'mcp__srv__create_thing')
    expect(getMcpOutput(SID, 'mcp__srv__get_thing', {})).toBeNull()
  })
})
