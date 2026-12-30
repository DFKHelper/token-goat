// Provenance: FORMAT-DERIVED. Entry shapes are read off the installers (src/bridges/cursor_install.ts, vscode_install.ts, jetbrains_install.ts); the rows only vary which file exists.
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { cursorMcpPath } from '../src/bridges/cursor_install.js'
import { jetbrainsManagedEntry, jetbrainsProjectMcpPath, jetbrainsUserMcpPath } from '../src/bridges/jetbrains_install.js'
import { checkCursor, checkJetbrains, checkVscodeProjectMcp } from '../src/cli_doctor_platforms.js'

let dir: string
let node: string
let bundle: string

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), '.tg-mcp-paths-gone-'))
  node = path.join(dir, 'node-bin')
  bundle = path.join(dir, 'token-goat.mjs')
  fs.writeFileSync(node, '')
  fs.writeFileSync(bundle, '')
})
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true })
})

function write(file: string, text: unknown): string {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, JSON.stringify(text))
  return file
}

const cursorFile = () => path.join(dir, 'cursor', 'mcp.json')
const cursorText = () => ({ mcpServers: { 'token-goat': { command: node, args: [bundle, 'mcp-serve'] } } })
const vscodeText = () => ({ servers: { 'token-goat': { type: 'stdio', command: node, args: [bundle, 'mcp-serve'] } } })
const jetbrainsText = () => ({ mcpServers: { 'token-goat': { command: node, args: [bundle, 'mcp-serve'], env: { TOKEN_GOAT_HARNESS_OVERRIDE: 'jetbrains' } } } })

describe('Cursor MCP entry whose Node or bundle is gone', () => {
  it('stays ok while both files exist', () => {
    expect(checkCursor(write(cursorFile(), cursorText()), false)?.status).toBe('ok')
  })
  it('warns and names the install command when the bundle is gone', () => {
    const file = write(cursorFile(), cursorText())
    fs.rmSync(bundle)
    const row = checkCursor(file, false)
    expect(row?.status).toBe('warn')
    expect(row?.message).toContain('token-goat install --cursor')
    expect(row?.message).toContain(bundle)
  })
  it('warns when the Node binary is gone', () => {
    const file = write(cursorFile(), cursorText())
    fs.rmSync(node)
    expect(checkCursor(file, true)?.status).toBe('warn')
  })
  it('does not call a bare command name missing', () => {
    const file = write(cursorFile(), { mcpServers: { 'token-goat': { command: 'node', args: [bundle, 'mcp-serve'] } } })
    expect(checkCursor(file, false)?.status).toBe('ok')
  })
})

describe('a dead MCP entry in a project file names the command that rewrites that file', () => {
  // The user-scope paths are read from the home folder, so it is pinned under the temp dir and no real ~/.cursor or ~/.config/JetBrains is read or written.
  let savedHome: string | undefined
  let savedProfile: string | undefined
  beforeEach(() => {
    savedHome = process.env['HOME']
    savedProfile = process.env['USERPROFILE']
    process.env['HOME'] = path.join(dir, 'home')
    process.env['USERPROFILE'] = path.join(dir, 'home')
  })
  afterEach(() => {
    if (savedHome === undefined) delete process.env['HOME']
    else process.env['HOME'] = savedHome
    if (savedProfile === undefined) delete process.env['USERPROFILE']
    else process.env['USERPROFILE'] = savedProfile
  })

  it('Cursor: a project file is rewritten by install --cursor --project', () => {
    const file = write(cursorMcpPath({ project: true, projectRoot: path.join(dir, 'proj') }), cursorText())
    fs.rmSync(bundle)
    expect(checkCursor(file, false)?.message).toContain('token-goat install --cursor --project')
  })
  it('Cursor: the user file is rewritten by install --cursor alone', () => {
    const file = write(cursorMcpPath(), cursorText())
    fs.rmSync(bundle)
    expect(checkCursor(file, false)?.message).not.toContain('--project')
  })
  it('JetBrains: a project file is removed by uninstall --jetbrains --project', () => {
    const file = write(jetbrainsProjectMcpPath(path.join(dir, 'proj')), jetbrainsText())
    fs.rmSync(bundle)
    expect(checkJetbrains([file])?.message).toContain('token-goat uninstall --jetbrains --project')
  })
  it('JetBrains: the user file is removed by uninstall --jetbrains alone', () => {
    const file = write(jetbrainsUserMcpPath(), jetbrainsText())
    fs.rmSync(bundle)
    expect(checkJetbrains([file])?.message).toContain('token-goat uninstall --jetbrains')
    expect(checkJetbrains([file])?.message).not.toContain('--project')
  })
})

describe('VS Code project MCP entry whose Node or bundle is gone', () => {
  const mcp = () => path.join(dir, 'proj', '.vscode', 'mcp.json')
  it('stays quiet while both files exist', () => {
    write(mcp(), vscodeText())
    expect(checkVscodeProjectMcp(path.join(dir, 'proj'))).toBeNull()
  })
  it('warns and names the install command when the bundle is gone', () => {
    write(mcp(), vscodeText())
    fs.rmSync(bundle)
    const row = checkVscodeProjectMcp(path.join(dir, 'proj'))
    expect(row?.status).toBe('warn')
    expect(row?.message).toContain('token-goat install --vscode')
    expect(row?.message).toContain(bundle)
  })
  it('warns when the Node binary is gone', () => {
    write(mcp(), vscodeText())
    fs.rmSync(node)
    expect(checkVscodeProjectMcp(path.join(dir, 'proj'))?.status).toBe('warn')
  })
})

describe('JetBrains MCP entry whose Node or bundle is gone', () => {
  const files = () => [path.join(dir, 'idea', 'mcp.json')]
  it('reads the entry back', () => {
    expect(jetbrainsManagedEntry(write(files()[0]!, jetbrainsText()))).toEqual({ command: node, bundlePath: bundle })
  })
  it('adds no row without an entry', () => {
    expect(checkJetbrains(files())).toBeNull()
  })
  it('stays ok while both files exist', () => {
    write(files()[0]!, jetbrainsText())
    expect(checkJetbrains(files())?.status).toBe('ok')
  })
  it('warns and names uninstall, never the install that writes nothing, when the bundle is gone', () => {
    write(files()[0]!, jetbrainsText())
    fs.rmSync(bundle)
    const row = checkJetbrains(files())
    expect(row?.status).toBe('warn')
    expect(row?.message).toContain('token-goat uninstall --jetbrains')
    expect(row?.message).not.toMatch(/token-goat install --jetbrains/)
    expect(row?.message).not.toContain('again to rewrite')
  })
  it('warns when the Node binary is gone', () => {
    write(files()[0]!, jetbrainsText())
    fs.rmSync(node)
    expect(checkJetbrains(files())?.status).toBe('warn')
  })
})
