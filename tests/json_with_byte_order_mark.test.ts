// Files saved by Notepad or PowerShell 5 carry a UTF-8 byte order mark; every JSON reader here must accept one and still refuse broken JSON. Provenance: HAND-DERIVED, each fixture is JSON text with U+FEFF put in front, which is how a UTF-8 file with a mark reads once decoded as utf8 (the producer is a Windows editor, no capture taken).
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { cmdInsertSection, cmdReplace } from '../src/cli_file_ops.js'
import { buildMcpAuditReport, readMcpConfig } from '../src/cli_mcp_audit.js'
import { runDepDocs } from '../src/dep_docs.js'
import { collectManifestSweep } from '../src/manifest_sweep.js'
import { readDenial, resetReadDenyCache } from '../src/read_deny.js'
import { loadHiddenRuleCheck, readHintCrossesRule, resetPermissionSourceCache } from '../src/rewrite_permission.js'
import { spyOnWrite, type WriteSpy } from './setup/spy-stdio.js'

const BOM = '\uFEFF'
let dir: string
let savedConfigDir: string | undefined
let spy: WriteSpy

beforeEach(() => {
  dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-json-bom-')))
  savedConfigDir = process.env['CLAUDE_CONFIG_DIR']
  process.env['CLAUDE_CONFIG_DIR'] = path.join(dir, 'cfg')
  fs.mkdirSync(path.join(dir, 'cfg'), { recursive: true })
  resetReadDenyCache()
  resetPermissionSourceCache()
  spy = spyOnWrite(process.stdout, [])
})

afterEach(() => {
  spy.mockRestore()
  if (savedConfigDir === undefined) delete process.env['CLAUDE_CONFIG_DIR']
  else process.env['CLAUDE_CONFIG_DIR'] = savedConfigDir
  resetReadDenyCache()
  resetPermissionSourceCache()
  fs.rmSync(dir, { recursive: true, force: true })
})

function put(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, text)
}

describe('host settings saved with a byte order mark', () => {
  const secret = path.join('data', 'secret.txt')
  const ctx = () => ({ cwd: dir, projectDir: dir, home: path.join(dir, 'home'), enabled: true })
  const deny = JSON.stringify({ permissions: { deny: ['Read(./data/**)'] } })
  const files: Array<[string, string]> = [
    ['user', path.join('cfg', 'settings.json')],
    ['project', path.join('.claude', 'settings.json')],
    ['managed', path.join('cfg', 'remote-settings.json')],
  ]

  for (const [role, rel] of files) {
    it(`a marked ${role} file with no rule lets a plain read through`, () => {
      put(path.join(dir, rel), BOM + JSON.stringify({ permissions: { allow: [] } }))
      expect(readDenial(path.join(dir, 'a.txt'), ctx())).toBeNull()
    })

    it(`a marked ${role} file with a deny rule still denies`, () => {
      put(path.join(dir, rel), BOM + deny)
      expect(readDenial(path.join(dir, secret), ctx())).toContain('denied by')
    })

    it(`a marked ${role} file that is broken JSON still refuses`, () => {
      put(path.join(dir, rel), BOM + '{ "permissions": ')
      expect(readDenial(path.join(dir, 'a.txt'), ctx())).toContain('could not read the host permission settings')
    })
  }

  it('the Claude Code and Copilot CLI hint check do not treat a marked, valid file as unreadable', async () => {
    put(path.join(dir, '.claude', 'settings.json'), BOM + JSON.stringify({ permissions: { allow: [] } }))
    await loadHiddenRuleCheck()
    expect(readHintCrossesRule('claudecode', dir, [path.join(dir, 'a.txt')])).toBe(false)
    expect(readHintCrossesRule('copilot_cli',dir, [path.join(dir, 'a.txt')])).toBe(false)
  })
})

describe('other JSON readers given a marked file', () => {
  it('the manifest sweep reads a marked package.json', () => {
    put(path.join(dir, 'package.json'), BOM + JSON.stringify({ name: 'marked-pkg', version: '1.0.0', dependencies: { left: '^1.0.0' } }))
    const report = collectManifestSweep({ root: dir })
    expect(report.manifests[0]?.name).toBe('marked-pkg')
  })

  it('the manifest sweep still names a broken package.json', () => {
    put(path.join(dir, 'package.json'), BOM + '{ "name": ')
    expect(() => collectManifestSweep({ root: dir })).toThrow(/Invalid package manifest/)
  })

  it('dep-docs reads a marked package.json', () => {
    put(path.join(dir, 'node_modules', 'dep-x', 'package.json'), BOM + JSON.stringify({ name: 'dep-x', version: '2.0.0' }))
    const result = runDepDocs({ packageName: 'dep-x', projectRoot: dir })
    expect(result.text).not.toContain('Malformed package.json')
  })

  it('dep-docs still refuses a broken package.json', () => {
    put(path.join(dir, 'node_modules', 'dep-y', 'package.json'), BOM + '{ "name": ')
    expect(runDepDocs({ packageName: 'dep-y', projectRoot: dir }).text).toContain('Malformed package.json')
  })

  it('the MCP audit reads a marked .mcp.json and a marked ~/.claude.json', () => {
    put(path.join(dir, '.mcp.json'), BOM + JSON.stringify({ mcpServers: { projsrv: { command: 'x' } } }))
    expect(Object.keys(readMcpConfig(dir) ?? {})).toEqual(['projsrv'])
    const proj = path.join(dir, 'other')
    fs.mkdirSync(proj, { recursive: true })
    put(path.join(dir, 'cfg', '.claude.json'), BOM + JSON.stringify({ mcpServers: { usersrv: { command: 'y' } } }))
    const names = buildMcpAuditReport(proj, path.join(dir, 'home')).servers.map((s) => s.name)
    expect(names).toContain('usersrv')
  })
})

describe('--content-from and --old-from files saved with a byte order mark', () => {
  it('insert-section leaves U+FEFF out of the target', () => {
    const target = path.join(dir, 't.md')
    const source = path.join(dir, 'c.md')
    fs.writeFileSync(target, '## One\nfirst\n## Two\nsecond\n')
    fs.writeFileSync(source, BOM + '## One.five\nnew\n')
    cmdInsertSection(target, { after: 'One', contentFrom: source })
    const out = fs.readFileSync(target, 'utf8')
    expect(out).not.toContain(BOM)
    expect(out).toContain('## One.five\nnew')
  })

  it('replace matches a marked --old-from and writes no U+FEFF from --new-from', () => {
    const target = path.join(dir, 't.txt')
    fs.writeFileSync(target, 'alpha beta\n')
    fs.writeFileSync(path.join(dir, 'old.txt'), BOM + 'beta')
    fs.writeFileSync(path.join(dir, 'new.txt'), BOM + 'gamma')
    cmdReplace(target, { oldFrom: path.join(dir, 'old.txt'), newFrom: path.join(dir, 'new.txt') })
    expect(fs.readFileSync(target, 'utf8')).toBe('alpha gamma\n')
  })

  it('a mark inside the target file itself is kept', () => {
    const target = path.join(dir, 'm.txt')
    fs.writeFileSync(target, BOM + 'alpha beta\n')
    cmdReplace(target, { oldB64: Buffer.from('beta').toString('base64'), newB64: Buffer.from('gamma').toString('base64') })
    expect(fs.readFileSync(target, 'utf8')).toBe(BOM + 'alpha gamma\n')
  })
})
