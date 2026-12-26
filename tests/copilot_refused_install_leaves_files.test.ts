import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import {
  copilotCliConfigPath,
  copilotCliInstructionsPath,
  installCopilotCli,
} from '../src/bridges/copilot_cli_install.js'
import { copilotManagedServer, copilotMcpConfigPath } from '../src/bridges/copilot_mcp_install.js'

// HAND-DERIVED: a Copilot CLI install whose hooks config is malformed is refused before any file is written. The MCP entry, the hooks file and the instructions file must keep their bytes.
describe('a refused Copilot CLI install leaves every file it would have changed', () => {
  let tmp: string
  const saved = { COPILOT_HOME: process.env['COPILOT_HOME'], HOME: process.env['HOME'], USERPROFILE: process.env['USERPROFILE'] }

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-copilot-refused-'))
    process.env['COPILOT_HOME'] = path.join(tmp, 'copilot')
    process.env['HOME'] = tmp
    process.env['USERPROFILE'] = tmp
  })

  afterEach(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    fs.rmSync(tmp, { recursive: true, force: true })
  })

  it('keeps the MCP entry, the malformed hooks file and the instructions file byte-identical', () => {
    const hooksPath = copilotCliConfigPath({ local: false })
    const instrPath = copilotCliInstructionsPath({ local: false })
    fs.mkdirSync(path.dirname(hooksPath), { recursive: true })
    fs.writeFileSync(hooksPath, '{ not json')
    fs.writeFileSync(instrPath, 'my own notes\n')
    const mcpPath = copilotMcpConfigPath()
    fs.mkdirSync(path.dirname(mcpPath), { recursive: true })
    fs.writeFileSync(mcpPath, JSON.stringify({ mcpServers: { 'token-goat': copilotManagedServer() } }, null, 2))
    const before = { mcp: fs.readFileSync(mcpPath), hooks: fs.readFileSync(hooksPath), instr: fs.readFileSync(instrPath) }

    expect(() => installCopilotCli({ local: false, projectRoot: tmp })).toThrow(/malformed Copilot hooks config/)

    expect(fs.readFileSync(mcpPath).equals(before.mcp)).toBe(true)
    expect(fs.readFileSync(hooksPath).equals(before.hooks)).toBe(true)
    expect(fs.readFileSync(instrPath).equals(before.instr)).toBe(true)
  })
})
