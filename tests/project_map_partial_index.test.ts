/** `map` says when the index covers only part of the project, keeps no saved map built before indexing, and does not send a reader to index a project where that was already done and nothing could be indexed. Fixture provenance: HAND-DERIVED. Four tracked .ts files are eligible for the indexer and the test picks which get rows; the wording under test is indexCoverageLine's own (index_health.ts), asserted here only for the facts it carries. */
import { execFileSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { bundleTg, makeBundleProject } from './helpers/bundle.js'
import { ALL_MCP_TOOLS_ENV } from './helpers/mcp_all_tools.js'
import { createMcpServer } from '../src/mcp_server.js'

import { buildProjectMap, formatProjectMap } from '../src/baseline.js'
import { cmdIndex } from '../src/cli.js'
import { dataDir, globalDbPath } from '../src/constants.js'
import { closeAllDbs } from '../src/db.js'
import { recordIndexedRoot } from '../src/indexed_roots.js'
import { emptyIndexMessage } from '../src/index_health.js'
import { indexFileSync } from '../src/parser.js'
import { loadSavedProjectMap, requestProjectMap, resetSavedProjectMaps, writeSavedProjectMap } from '../src/project_map_briefing.js'
import { servePendingProjectMapRequests } from '../src/project_map_refresh.js'
import { clearModuleCaches } from '../src/reset.js'

let root: string
const FILES = ['a.ts', 'b.ts', 'c.ts', 'd.ts']

beforeEach(() => {
  clearModuleCaches()
  resetSavedProjectMaps(dataDir())
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-map-partial-')))
  for (const f of FILES) fs.writeFileSync(path.join(root, f), `export function fn_${f.slice(0, 1)}(): number {\n  return 1\n}\n`)
  execFileSync('git', ['-c', 'gc.auto=0', '-c', 'maintenance.auto=false', 'init', '-q'], { cwd: root })
  execFileSync('git', ['-c', 'core.autocrlf=false', 'add', '.'], { cwd: root })
})

afterEach(() => {
  closeAllDbs()
  resetSavedProjectMaps(dataDir())
  fs.rmSync(root, { recursive: true, force: true })
})

function indexFiles(names: string[]): void {
  for (const f of names) indexFileSync(path.join(root, f), globalDbPath())
}

describe('map over a partly indexed project', () => {
  it('prints the coverage line under the top-symbols heading and carries it in the JSON field', () => {
    indexFiles(['a.ts'])
    const map = buildProjectMap(root, { compact: true })
    expect(map.indexCoverage).toContain('indexed 1 of 4 files in this project, 3 not indexed')
    const lines = formatProjectMap(map, true).split('\n')
    const heading = lines.indexOf('## Top symbols')
    expect(heading).toBeGreaterThan(-1)
    expect(lines[heading + 1]).toBe(map.indexCoverage)
    expect(JSON.parse(JSON.stringify(map)).indexCoverage).toBe(map.indexCoverage)
  })

  it('prints no coverage line for a fully indexed project', () => {
    indexFiles(FILES)
    const map = buildProjectMap(root, { compact: true })
    expect(map.indexCoverage).toBeUndefined()
    expect(formatProjectMap(map, true)).not.toMatch(/indexed \d+ of \d+/)
  })

  it('keeps the index advice, without a coverage line, for a project never indexed', () => {
    const map = buildProjectMap(root, { compact: true })
    expect(map.indexCoverage).toBeUndefined()
    const text = formatProjectMap(map, true)
    expect(text).toContain('no files indexed for this project; run ')
    expect(text).not.toMatch(/indexed \d+ of \d+/)
  })
})

describe('the other places the map text is shown', () => {
  it('the MCP map tool prints the coverage line', async () => {
    vi.stubEnv('TOKEN_GOAT_HARNESS_OVERRIDE', 'generic')
    vi.stubEnv('TOKEN_GOAT_MCP_TOOLS', ALL_MCP_TOOLS_ENV)
    vi.stubEnv('COPILOT_HOME', undefined)
    vi.stubEnv('CLAUDE_CODE_SESSION_ID', undefined)
    vi.stubEnv('TERM_PROGRAM', undefined)
    indexFiles(['a.ts'])
    const server = await createMcpServer()
    const client = new Client({ name: 'test-client', version: '0.0.1' })
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)])
    try {
      const result = await client.callTool({ name: 'map', arguments: { projectRoot: root, compact: true } })
      const block = (result.content as Array<{ text: string }>)[0]
      expect(block?.text).toContain('indexed 1 of 4 files in this project, 3 not indexed')
    } finally {
      await client.close()
      await server.close()
      vi.unstubAllEnvs()
    }
  })

  it('the saved subagent map carries the coverage line', () => {
    indexFiles(['a.ts'])
    requestProjectMap(dataDir(), root)
    servePendingProjectMapRequests(dataDir())
    expect(loadSavedProjectMap(dataDir(), root)?.text).toContain('indexed 1 of 4 files in this project, 3 not indexed')
  })

  it('the shipped bundle puts the field in map --json', () => {
    const { root: base, project, env } = makeBundleProject('tg-map-partial-json-')
    try {
      for (const f of FILES) fs.writeFileSync(path.join(project, f), `export function fn_${f.slice(0, 1)}(): number {\n  return 1\n}\n`)
      execFileSync('git', ['-c', 'gc.auto=0', '-c', 'maintenance.auto=false', 'init', '-q'], { cwd: project })
      execFileSync('git', ['-c', 'core.autocrlf=false', 'add', '.'], { cwd: project })
      expect(bundleTg(project, env, ['index', '.']).status).toBe(0)
      const full = JSON.parse(bundleTg(project, env, ['map', '--json']).stdout) as { indexCoverage?: string }
      expect(full.indexCoverage).toBeUndefined()
      fs.writeFileSync(path.join(project, 'e.ts'), 'export function fn_e(): number {\n  return 1\n}\n')
      execFileSync('git', ['-c', 'core.autocrlf=false', 'add', '.'], { cwd: project })
      const partial = JSON.parse(bundleTg(project, env, ['map', '--json']).stdout) as { indexCoverage?: string }
      expect(partial.indexCoverage).toContain('indexed 4 of 5 files in this project, 1 not indexed')
    } finally {
      fs.rmSync(base, { recursive: true, force: true })
    }
  })

  it('leaves the field out when coverage cannot be counted, instead of failing the map', () => {
    const plain = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-map-nogit-')))
    try {
      fs.writeFileSync(path.join(plain, 'a.ts'), 'export function fn_a(): number {\n  return 1\n}\n')
      indexFileSync(path.join(plain, 'a.ts'), globalDbPath())
      const map = buildProjectMap(plain, { compact: true })
      expect(map.indexCoverage).toBeUndefined()
      expect(formatProjectMap(map, true)).toContain('fn_a')
    } finally {
      fs.rmSync(plain, { recursive: true, force: true })
    }
  })
})

describe('the saved subagent map', () => {
  function requestAndServe(): void {
    requestProjectMap(dataDir(), root)
    servePendingProjectMapRequests(dataDir())
  }

  it('is not stored while nothing of the project is indexed, and is built once files are', () => {
    requestAndServe()
    expect(loadSavedProjectMap(dataDir(), root)).toBeUndefined()
    indexFiles(['a.ts'])
    requestAndServe()
    const saved = loadSavedProjectMap(dataDir(), root)
    expect(saved?.text).toContain('fn_a')
    expect(saved?.text).not.toContain('no files indexed')
  })

  it('is dropped when an index run finishes', async () => {
    writeSavedProjectMap(dataDir(), root, { createdAt: Date.now(), text: '## Top symbols: none — no files indexed for this project' })
    expect(loadSavedProjectMap(dataDir(), root)).toBeDefined()
    await cmdIndex(root, { walk: true, dbPath: globalDbPath() })
    expect(loadSavedProjectMap(dataDir(), root)).toBeUndefined()
  })
})

describe('a project indexed on purpose with nothing to index', () => {
  const emptyMap = () => ({ rootDir: root, fileCount: 1, languages: {}, topSymbols: [], recentFiles: [], compact: true })

  it('says no file here can be indexed, in the map and in the shared empty-index message', () => {
    recordIndexedRoot(root)
    const text = formatProjectMap(emptyMap(), true)
    expect(text).toContain('no file in it can be indexed')
    expect(text).not.toContain('token-goat index')
    const message = emptyIndexMessage(root)
    expect(message).toContain('no file in it can be indexed')
    expect(message).not.toContain('token-goat index')
  })

  it('still advises indexing for a root that was never indexed', () => {
    expect(formatProjectMap(emptyMap(), true)).toContain('run ')
    expect(emptyIndexMessage(root)).toContain('token-goat index')
  })
})
