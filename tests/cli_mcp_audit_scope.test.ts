import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { BASH_OUTPUT_SUBDIR } from '../src/bash_output_cache.js'
import { buildMcpAuditReport, printReport } from '../src/cli_mcp_audit.js'
import { storeBlob } from '../src/disk_cache.js'
import { captureStdout } from './helpers/capture-stdout.js'

// HAND-DERIVED: blobs are shaped like the ones storeMcpOutput writes (command "mcp:mcp__<server>__<tool> ..."), copied from the fixtures in tests/cli_mcp_audit.test.ts; the expected wording is the brief's.

const SCOPE = 'stored results of the last 24 hours in all projects'

let projectDir: string
let homeDir: string
let prevHome: string | undefined

beforeEach(() => {
  projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-mcp-scope-'))
  homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-mcp-scope-home-'))
  prevHome = process.env['TOKEN_GOAT_HOME']
  process.env['TOKEN_GOAT_HOME'] = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-mcp-scope-data-'))
  fs.writeFileSync(path.join(projectDir, '.mcp.json'), JSON.stringify({ mcpServers: { quiet: { command: 'x' }, busy: { command: 'y' } } }))
  storeBlob(BASH_OUTPUT_SUBDIR, 'mcp_busy1', { id: 'mcp_busy1', command: 'mcp:mcp__busy__search {}', output: '{}', exitCode: 0, storedAt: Date.now(), sizeBytes: 400 })
})

afterEach(() => {
  fs.rmSync(projectDir, { recursive: true, force: true })
  fs.rmSync(homeDir, { recursive: true, force: true })
  if (prevHome === undefined) delete process.env['TOKEN_GOAT_HOME']
  else process.env['TOKEN_GOAT_HOME'] = prevHome
})

describe('mcp-audit says what its counts are', () => {
  it('labels the count and total as stored results, and prints "not recorded" for a server with none', () => {
    const output = captureStdout(() => { printReport(buildMcpAuditReport(projectDir, homeDir)) })
    expect(output).toContain(SCOPE)
    const quiet = output.split('\n').find((l) => l.startsWith('| quiet'))
    const busy = output.split('\n').find((l) => l.startsWith('| busy'))
    expect(quiet).toContain('not recorded')
    expect(busy).not.toContain('not recorded')
    expect(busy).toMatch(/\| 1 \|/)
  })

  it('JSON keeps its field names and gains the scope field', () => {
    const report = buildMcpAuditReport(projectDir, homeDir)
    expect(report.callCountScope).toBe(SCOPE)
    const busy = report.servers.find((s) => s.name === 'busy')
    expect(busy).toMatchObject({ name: 'busy', callCount: 1 })
    expect(Object.keys(busy ?? {})).toEqual(expect.arrayContaining(['perCallTokens', 'callCount', 'totalTokens']))
    expect(report.servers.find((s) => s.name === 'quiet')?.callCount).toBe(0)
  })

  it('docs/cli.md no longer promises real call frequency', () => {
    const doc = fs.readFileSync(path.join(__dirname, '..', 'docs', 'cli.md'), 'utf8')
    const line = doc.split('\n').find((l) => l.includes('token-goat mcp-audit'))
    expect(line).toBeDefined()
    expect(line).not.toContain('real call frequency')
    expect(line).toContain(SCOPE)
  })
})
