import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { installJetbrains, uninstallJetbrains } from '../src/bridges/jetbrains_install.js'

// HAND-DERIVED: the project mcp.json lives at .idea/mcp.json (jetbrains_install.ts projectMcpPath). An install-created file whose only key was token-goat's entry is left as the {"mcpServers":{}} stub, which the created-configs ledger says install made, so uninstall removes it. A file the user wrote with the same empty stub is not in the ledger and stays.
describe('JetBrains uninstall removes an mcp.json it created once token-goat is the only thing in it', () => {
  let tmp: string
  let mcpPath: string

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-jb-mcp-'))
    mcpPath = path.join(tmp, '.idea', 'mcp.json')
  })

  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true })
  })

  it('removes an install-created mcp.json whose only server was token-goat', () => {
    installJetbrains({ project: true, projectRoot: tmp })
    expect(fs.existsSync(mcpPath)).toBe(true)
    uninstallJetbrains({ project: true, projectRoot: tmp })
    expect(fs.existsSync(mcpPath)).toBe(false)
  })

  it('keeps an mcp.json the user wrote with the same empty stub before install', () => {
    fs.mkdirSync(path.dirname(mcpPath), { recursive: true })
    fs.writeFileSync(mcpPath, '{"mcpServers":{}}')
    installJetbrains({ project: true, projectRoot: tmp })
    uninstallJetbrains({ project: true, projectRoot: tmp })
    expect(fs.existsSync(mcpPath)).toBe(true)
    expect(JSON.parse(fs.readFileSync(mcpPath, 'utf8'))).toEqual({ mcpServers: {} })
  })
})
