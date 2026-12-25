import * as fs from 'node:fs'
import * as path from 'node:path'

import type * as NodeOs from 'node:os'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// vi.mock is hoisted -- point `~` at an isolated temp dir so no install touches the real host config folders (mirrors tests/install_codex.test.ts).
vi.mock('node:os', async (importOriginal) => {
  const original = await importOriginal<typeof NodeOs>()
  return {
    ...original,
    homedir: vi.fn((...args: Parameters<typeof original.homedir>) => original.homedir(...args)),
  }
})

import * as os from 'node:os'

import { antigravityHooksPath, installAntigravity, uninstallAntigravity } from '../src/bridges/antigravity_install.js'
import { hermesConfigPath, installHermes, uninstallHermes } from '../src/bridges/hermes_install.js'
import { installGemini, geminiSettingsPath, uninstallGemini } from '../src/bridges/gemini_install.js'
import { installOpenclaw, openclawConfigPath, uninstallOpenclaw } from '../src/bridges/openclaw_install.js'
import { installQwen, qwenSettingsPath, uninstallQwen } from '../src/bridges/qwen_install.js'
import { installVisualStudio, uninstallVisualStudio, visualStudioMcpPath } from '../src/bridges/visualstudio_install.js'
import { cleanupDeprecatedVscodeProjectMcp, disableVscodeClaudeHooks, installVscode, uninstallVscode, vscodeInstructionsPath } from '../src/bridges/vscode_install.js'
import { recordCreatedConfig } from '../src/bridges/created_configs.js'
import { installJetbrains, jetbrainsInstructionsPath, jetbrainsProjectMcpPath, uninstallJetbrains } from '../src/bridges/jetbrains_install.js'
import { aiderUserConventionsPath, buildAiderGuidanceBlock, installAider, uninstallAider } from '../src/bridges/aider_install.js'
import { buildGuidanceBody, skillDescriptionLine } from '../src/bridges/guidance_block.js'
import { installKimi, kimiConfigPath, kimiSkillDir, kimiSkillPath, uninstallKimi } from '../src/bridges/kimi_install.js'
import { installNeovim, neovimProjectConfigPath, neovimUserConfigPath, uninstallNeovim } from '../src/bridges/neovim_install.js'
import { pinInstalledEntry } from './helpers/installed_entry.js'

// HAND-DERIVED: 0xE9 is "é" in Windows-1252 (cp1252 code table); U+FFFD is the UTF-8 bytes EF BF BD a lossy UTF-8 decode writes in its place.
const E_ACUTE = Buffer.from([0xe9])
const REPLACEMENT_UTF8 = Buffer.from([0xef, 0xbf, 0xbd])

// HAND-DERIVED: a user settings file whose one value holds a Windows-1252 "é" byte, as a Windows editor saves it.
function legacyUserSettings(): Buffer {
  return Buffer.concat([Buffer.from('{\n  "theme": "caf'), E_ACUTE, Buffer.from('",\n  "userNote": "keep"\n}\n')])
}

// HAND-DERIVED: a Hermes config.yaml whose comment holds a Windows-1252 "é" byte, the YAML text a Windows editor saves.
function legacyHermesConfig(): Buffer {
  return Buffer.concat([Buffer.from('model: local\n# caf'), E_ACUTE, Buffer.from(' note, keep\n')])
}

let TMP = ''
// A temp working folder, so project-scope installers never touch the real cwd.
let CWD = ''
const projectScope = () => ({ project: true, projectRoot: CWD })

beforeEach(() => {
  TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-user-bytes-'))
  CWD = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-user-bytes-cwd-'))
  const homedirMock = os.homedir as unknown as ReturnType<typeof vi.fn>
  homedirMock.mockReturnValue(TMP)
})

afterEach(() => {
  fs.rmSync(TMP, { recursive: true, force: true })
  fs.rmSync(CWD, { recursive: true, force: true })
})

describe.each([
  ['gemini', geminiSettingsPath, installGemini, uninstallGemini, legacyUserSettings],
  ['qwen', qwenSettingsPath, installQwen, uninstallQwen, legacyUserSettings],
  ['openclaw', openclawConfigPath, installOpenclaw, uninstallOpenclaw, legacyUserSettings],
  ['antigravity', antigravityHooksPath, installAntigravity, uninstallAntigravity, legacyUserSettings],
  ['hermes', hermesConfigPath, installHermes, uninstallHermes, legacyHermesConfig],
  ['visualstudio', () => visualStudioMcpPath(projectScope()), () => installVisualStudio(projectScope()), () => uninstallVisualStudio(projectScope()), legacyUserSettings],
  ['aider', aiderUserConventionsPath, () => installAider({ user: true }), () => uninstallAider({ user: true }), legacyHermesConfig],
] as const)('%s settings file keeps the encoding of the user bytes', (_name, pathOf, install, uninstall, userBytes) => {
  it('install keeps the Windows-1252 byte of a user value', () => {
    const p = pathOf()
    fs.mkdirSync(path.dirname(p), { recursive: true })
    fs.writeFileSync(p, userBytes())
    install()
    const after = fs.readFileSync(p)
    expect(after.includes(E_ACUTE)).toBe(true)
    expect(after.includes(REPLACEMENT_UTF8)).toBe(false)
  })

  it('install, install again, uninstall leaves the user value bytes unchanged', () => {
    const p = pathOf()
    fs.mkdirSync(path.dirname(p), { recursive: true })
    fs.writeFileSync(p, userBytes())
    install()
    install()
    uninstall()
    const after = fs.readFileSync(p)
    expect(after.includes(E_ACUTE)).toBe(true)
    expect(after.includes(REPLACEMENT_UTF8)).toBe(false)
  })

  it('refuses a file that is not text and writes nothing', () => {
    const p = pathOf()
    fs.mkdirSync(path.dirname(p), { recursive: true })
    // HAND-DERIVED: a NUL byte inside the file marks it as binary, not text.
    const bytes = Buffer.from([0x7b, 0x00, 0x22, 0x7d])
    fs.writeFileSync(p, bytes)
    expect(() => install()).toThrow()
    expect(fs.readFileSync(p).equals(bytes)).toBe(true)
  })
})

describe('vscode user settings keep the encoding of the user bytes', () => {
  // HAND-DERIVED: the bytes of "é" in UTF-8 (C3 A9), the case that must keep working unchanged.
  const UTF8_E_ACUTE = Buffer.from([0xc3, 0xa9])
  it.each([
    ['Windows-1252', E_ACUTE],
    ['UTF-8', UTF8_E_ACUTE],
  ])('turning off chat.useClaudeHooks keeps the %s value bytes', (_label, accent) => {
    const p = path.join(TMP, 'settings.json')
    const before = Buffer.concat([Buffer.from('{\n  "chat.useClaudeHooks": true,\n  "editor.fontFamily": "caf'), accent, Buffer.from('",\n  "userNote": "keep"\n}\n')])
    fs.writeFileSync(p, before)
    expect(disableVscodeClaudeHooks(p)).toBe(true)
    const after = fs.readFileSync(p)
    expect(after.includes(accent)).toBe(true)
    expect(after.includes(REPLACEMENT_UTF8)).toBe(false)
  })
})

describe('jetbrains user files keep the encoding of the user bytes', () => {
  const mcpPath = () => jetbrainsProjectMcpPath(CWD)
  const instrPath = () => jetbrainsInstructionsPath('project', CWD)
  const projectOpts = () => ({ project: true, projectRoot: CWD })

  it('install, install again, uninstall keeps the Windows-1252 byte of a user MCP value', () => {
    const p = mcpPath()
    fs.mkdirSync(path.dirname(p), { recursive: true })
    fs.writeFileSync(p, Buffer.concat([Buffer.from('{\n  "mcpServers": {\n    "other": {\n      "command": "x",\n      "env": { "NOTE": "caf'), E_ACUTE, Buffer.from('" }\n    }\n  }\n}\n')]))
    installJetbrains(projectOpts())
    installJetbrains(projectOpts())
    uninstallJetbrains(projectOpts())
    const after = fs.readFileSync(p)
    expect(after.includes(E_ACUTE)).toBe(true)
    expect(after.includes(REPLACEMENT_UTF8)).toBe(false)
  })

  it('install, install again, uninstall keeps the Windows-1252 byte of a user instructions line', () => {
    const p = instrPath()
    fs.mkdirSync(path.dirname(p), { recursive: true })
    fs.writeFileSync(p, Buffer.concat([Buffer.from('# notes caf'), E_ACUTE, Buffer.from(' stay\n')]))
    installJetbrains(projectOpts())
    installJetbrains(projectOpts())
    const afterInstall = fs.readFileSync(p)
    expect(afterInstall.includes(E_ACUTE)).toBe(true)
    expect(afterInstall.includes(REPLACEMENT_UTF8)).toBe(false)
    uninstallJetbrains(projectOpts())
    const afterUninstall = fs.readFileSync(p)
    expect(afterUninstall.includes(E_ACUTE)).toBe(true)
    expect(afterUninstall.includes(REPLACEMENT_UTF8)).toBe(false)
  })
})

describe('kimi config keeps the encoding of the user bytes', () => {
  let restoreEntry: () => void
  let originalKimiHome: string | undefined
  beforeEach(() => {
    // Kimi resolves its home from KIMI_CODE_HOME first, so clear it to keep the install in TMP.
    originalKimiHome = process.env['KIMI_CODE_HOME']
    delete process.env['KIMI_CODE_HOME']
    restoreEntry = pinInstalledEntry(TMP)
  })
  afterEach(() => {
    restoreEntry()
    if (originalKimiHome === undefined) delete process.env['KIMI_CODE_HOME']
    else process.env['KIMI_CODE_HOME'] = originalKimiHome
  })

  // HAND-DERIVED: a Kimi config.toml whose comment holds a Windows-1252 "é" byte, the TOML text a Windows editor saves.
  function legacyKimiConfig(): Buffer {
    return Buffer.concat([Buffer.from('# caf'), E_ACUTE, Buffer.from(' note, keep\nmodel = "local"\n')])
  }

  it('install, install again, uninstall keeps the Windows-1252 byte of a user comment', () => {
    const p = kimiConfigPath()
    fs.mkdirSync(path.dirname(p), { recursive: true })
    fs.writeFileSync(p, legacyKimiConfig())
    installKimi()
    installKimi()
    uninstallKimi()
    const after = fs.readFileSync(p)
    expect(after.includes(E_ACUTE)).toBe(true)
    expect(after.includes(REPLACEMENT_UTF8)).toBe(false)
  })

  it('refuses a config that is not text and writes nothing', () => {
    const p = kimiConfigPath()
    fs.mkdirSync(path.dirname(p), { recursive: true })
    // HAND-DERIVED: a NUL byte inside the file marks it as binary, not text.
    const bytes = Buffer.from([0x6d, 0x00, 0x22, 0x0a])
    fs.writeFileSync(p, bytes)
    expect(() => installKimi()).toThrow()
    expect(fs.readFileSync(p).equals(bytes)).toBe(true)
  })
})

// HAND-DERIVED: the code points Windows-1252 holds, from the cp1252 code table: U+0000-U+007F, U+00A0-U+00FF, and the 27 mapped in 0x80-0x9F.
const CP1252_HIGH_MAPPED = new Set([0x20ac, 0x201a, 0x0192, 0x201e, 0x2026, 0x2020, 0x2021, 0x02c6, 0x2030, 0x0160, 0x2039, 0x0152, 0x017d, 0x2018, 0x2019, 0x201c, 0x201d, 0x2022, 0x2013, 0x2014, 0x02dc, 0x2122, 0x0161, 0x203a, 0x0153, 0x017e, 0x0178])
const fitsWindows1252 = (cp: number): boolean => cp <= 0x7f || (cp >= 0xa0 && cp <= 0xff) || CP1252_HIGH_MAPPED.has(cp)

describe('every guidance text the installers write fits Windows-1252', () => {
  it.each([
    ['guidance body', () => buildGuidanceBody('fallback')],
    ['skill description without Google Drive', () => skillDescriptionLine(false)],
    ['skill description with Google Drive', () => skillDescriptionLine(true)],
    ['aider guidance block', () => buildAiderGuidanceBlock()],
  ])('%s holds only characters Windows-1252 can hold', (_label, text) => {
    const offending = [...text()].filter((ch) => !fitsWindows1252(ch.codePointAt(0) ?? 0))
    expect(offending).toEqual([])
  })
})

describe.each([
  ['user', () => neovimUserConfigPath(), () => installNeovim({ projectRoot: CWD }), () => uninstallNeovim({ projectRoot: CWD })],
  ['project', () => neovimProjectConfigPath(CWD), () => installNeovim(projectScope()), () => uninstallNeovim(projectScope())],
] as const)('neovim %s lua file without the token-goat marker is left alone', (_scope, pathOf, install, uninstall) => {
  // HAND-DERIVED: a user's own Lua plugin file with no token-goat marker line.
  const userLua = Buffer.from('-- my own plugin\nprint("hello")\n')

  it('install refuses the file, names it, and writes nothing into its folder', () => {
    const p = pathOf()
    fs.mkdirSync(path.dirname(p), { recursive: true })
    fs.writeFileSync(p, userLua)
    expect(() => install()).toThrow(path.basename(p))
    expect(fs.readFileSync(p).equals(userLua)).toBe(true)
    expect(fs.readdirSync(path.dirname(p))).toEqual([path.basename(p)])
  })

  it('uninstall leaves the file in place', () => {
    const p = pathOf()
    fs.mkdirSync(path.dirname(p), { recursive: true })
    fs.writeFileSync(p, userLua)
    expect(uninstall()).toBe(false)
    expect(fs.readFileSync(p).equals(userLua)).toBe(true)
  })

  it('install over a file token-goat wrote replaces it and keeps the marker', () => {
    const p = pathOf()
    install()
    install()
    expect(fs.readFileSync(p, 'utf8')).toContain('TOKEN_GOAT_NEOVIM_BEGIN')
    expect(uninstall()).toBe(true)
    expect(fs.existsSync(p)).toBe(false)
  })
})

describe('deprecated .vscode/mcp.json residue keeps the bytes of a user file', () => {
  const residuePath = () => path.join(CWD, '.vscode', 'mcp.json')
  const writeCreated = (bytes: Buffer): void => {
    const p = residuePath()
    fs.mkdirSync(path.dirname(p), { recursive: true })
    fs.writeFileSync(p, bytes)
    recordCreatedConfig(p)
  }

  it('an empty residue file token-goat created is deleted', () => {
    writeCreated(Buffer.from('{\n  "servers": {}\n}\n'))
    expect(cleanupDeprecatedVscodeProjectMcp(CWD)).toBe(true)
    expect(fs.existsSync(residuePath())).toBe(false)
  })

  it('a residue file with a Windows-1252 comment a user typed keeps every byte', () => {
    // HAND-DERIVED: a comment with a Windows-1252 "é" byte, typed into a residue file token-goat created.
    const bytes = Buffer.concat([Buffer.from('// caf'), E_ACUTE, Buffer.from(' note, keep\n{\n  "servers": {}\n}\n')])
    writeCreated(bytes)
    expect(cleanupDeprecatedVscodeProjectMcp(CWD)).toBe(false)
    expect(fs.readFileSync(residuePath()).equals(bytes)).toBe(true)
  })

  it('a Windows-1252 file with our entry beside a user comment keeps every byte', () => {
    // HAND-DERIVED: our deprecated server entry beside a user comment with a Windows-1252 "é" byte.
    const bytes = Buffer.concat([Buffer.from('// caf'), E_ACUTE, Buffer.from(' note\n{\n  "servers": {\n    "token-goat": {"type": "stdio", "command": "node", "args": ["x"]}\n  }\n}\n')])
    writeCreated(bytes)
    expect(cleanupDeprecatedVscodeProjectMcp(CWD)).toBe(false)
    expect(fs.readFileSync(residuePath()).equals(bytes)).toBe(true)
  })

  it('a file that is not text is left as it is and the error names it', () => {
    // HAND-DERIVED: a NUL byte inside the file marks it as binary, not text.
    const bytes = Buffer.from([0x7b, 0x00, 0x22, 0x7d])
    writeCreated(bytes)
    expect(() => cleanupDeprecatedVscodeProjectMcp(CWD)).toThrow(path.basename(residuePath()))
    expect(fs.readFileSync(residuePath()).equals(bytes)).toBe(true)
  })
})

// FORMAT-DERIVED from commit 449af22cd: the routing gate wrote U+2192 arrows before it switched them to ASCII "->".
const ARROW = '\u2192'
// The lookbehind keeps the "->" inside "-->" marker closers, which stay ASCII so the markers still match.
const withArrows = (text: string): string => text.replace(/(?<!-)->/g, ARROW)

describe('guidance written by an older release, with arrows, is still ours', () => {
  // aider skips the upsert when its marker is present, so reinstall keeps the arrows; uninstall still removes the file.
  it('aider conventions: an arrow block is still ours, uninstall removes the file', () => {
    const p = aiderUserConventionsPath()
    installAider()
    fs.writeFileSync(p, withArrows(fs.readFileSync(p, 'utf8')))
    expect(fs.readFileSync(p, 'utf8')).toContain(ARROW)
    uninstallAider()
    expect(fs.existsSync(p)).toBe(false)
  })

  it('kimi SKILL.md: reinstall rewrites the old skill, uninstall removes its folder', () => {
    const p = kimiSkillPath()
    installKimi()
    fs.writeFileSync(p, withArrows(fs.readFileSync(p, 'utf8')))
    expect(fs.readFileSync(p, 'utf8')).toContain(ARROW)
    installKimi()
    expect(fs.readFileSync(p, 'utf8')).not.toContain(ARROW)
    uninstallKimi()
    expect(fs.existsSync(kimiSkillDir())).toBe(false)
  })

  it('vscode personal instructions: an arrow block beside our frontmatter is stripped and the file removed', () => {
    const p = vscodeInstructionsPath({})
    installVscode({})
    fs.writeFileSync(p, withArrows(fs.readFileSync(p, 'utf8')))
    expect(fs.readFileSync(p, 'utf8')).toContain(ARROW)
    uninstallVscode({})
    expect(fs.existsSync(p)).toBe(false)
  })
})
