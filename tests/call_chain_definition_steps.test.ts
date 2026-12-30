/** call-chain follows each step by its own definition, and call-chain and impact leave out callers in files the Read rules deny. */
// Provenance: HAND-DERIVED. Fixture files and chains are written by hand; the Read(...) rule uses the documented permissions.deny syntax.
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { globalDbPath } from '../src/constants.js'
import { closeAllDbs } from '../src/db.js'
import { runCallChain, runImpact } from '../src/graph_commands.js'
import { indexFileSync } from '../src/parser.js'
import { resetReadDenyCache } from '../src/read_deny.js'
import { resetPermissionSourceCache } from '../src/rewrite_permission.js'

let root: string
let cfg: string
let cwdSpy: ReturnType<typeof vi.spyOn>
const saved: Record<string, string | undefined> = {}

function run(fn: () => number): { code: number; stdout: string; stderr: string } {
  let stdout = ''
  let stderr = ''
  const outW = process.stdout.write.bind(process.stdout)
  const errW = process.stderr.write.bind(process.stderr)
  process.stdout.write = ((c: string | Uint8Array) => ((stdout += String(c)), true)) as typeof process.stdout.write
  process.stderr.write = ((c: string | Uint8Array) => ((stderr += String(c)), true)) as typeof process.stderr.write
  try {
    return { code: fn(), stdout, stderr }
  } finally {
    process.stdout.write = outW
    process.stderr.write = errW
  }
}

function put(rel: string, text: string): void {
  const full = path.join(root, rel)
  fs.mkdirSync(path.dirname(full), { recursive: true })
  fs.writeFileSync(full, text)
  indexFileSync(full, globalDbPath())
}

function writeRules(deny: string[]): void {
  fs.mkdirSync(path.join(root, '.claude'), { recursive: true })
  fs.writeFileSync(path.join(root, '.claude', 'settings.json'), JSON.stringify({ permissions: { deny } }))
  resetReadDenyCache()
  resetPermissionSourceCache()
}

beforeEach(() => {
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-chain-def-')))
  cfg = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-chain-def-cfg-')))
  for (const k of ['CLAUDE_CONFIG_DIR', 'CLAUDE_PROJECT_DIR']) saved[k] = process.env[k]
  process.env['CLAUDE_CONFIG_DIR'] = cfg
  process.env['CLAUDE_PROJECT_DIR'] = root
  fs.writeFileSync(path.join(root, 'package.json'), '{}')
  cwdSpy = vi.spyOn(process, 'cwd').mockReturnValue(root)
})

afterEach(() => {
  cwdSpy.mockRestore()
  closeAllDbs()
  resetReadDenyCache()
  resetPermissionSourceCache()
  for (const k of ['CLAUDE_CONFIG_DIR', 'CLAUDE_PROJECT_DIR']) {
    if (saved[k] === undefined) delete process.env[k]
    else process.env[k] = saved[k]
  }
  fs.rmSync(root, { recursive: true, force: true })
  fs.rmSync(cfg, { recursive: true, force: true })
})

describe('call-chain follows each step by its own definition', () => {
  beforeEach(() => {
    put('target.ts', 'export function target(): number {\n  return 1\n}\n')
    put('c.ts', "import { target } from './target'\nexport function step(): number {\n  return target()\n}\n")
    put('d.ts', 'export function step(): number {\n  return 2\n}\n')
    put('outer_c.ts', "import { step } from './c'\nexport function outerC(): number {\n  return step()\n}\n")
    put('outer_d.ts', "import { step } from './d'\nexport function outerD(): number {\n  return step()\n}\n")
  })

  it('does not continue from c.ts step into the callers of the unrelated d.ts step', () => {
    const r = run(() => runCallChain({ symbol: `${path.join(root, 'target.ts')}::target`, json: true }))
    expect(r.code, r.stderr).toBe(0)
    const chains = (JSON.parse(r.stdout) as { chains: string[][] }).chains
    expect(chains).toEqual([['target', 'step', 'outerC']])
  })

  it('counts only the chains of the definition it follows against --top', () => {
    put('outer_c2.ts', "import { step } from './c'\nexport function outerC2(): number {\n  return step()\n}\n")
    const exact = run(() => runCallChain({ symbol: `${path.join(root, 'target.ts')}::target`, json: true, top: 2 }))
    expect(exact.code, exact.stderr).toBe(0)
    const exactJson = JSON.parse(exact.stdout) as { chains: string[][]; truncated?: boolean }
    expect(exactJson.chains.map((c) => c.join('>')).sort()).toEqual(['target>step>outerC', 'target>step>outerC2'])
    expect(exactJson.truncated).toBeUndefined()
    const cut = run(() => runCallChain({ symbol: `${path.join(root, 'target.ts')}::target`, json: true, top: 1 }))
    const cutJson = JSON.parse(cut.stdout) as { chains: string[][]; truncated?: boolean; top?: number }
    expect(cutJson.chains).toHaveLength(1)
    expect(cutJson.chains.flat()).not.toContain('outerD')
    expect([cutJson.truncated, cutJson.top]).toEqual([true, 1])
  })

  it('keeps the whole chain when every definition on it is the one called', () => {
    const r = run(() => runCallChain({ symbol: `${path.join(root, 'd.ts')}::step`, json: true }))
    expect(r.code, r.stderr).toBe(0)
    expect((JSON.parse(r.stdout) as { chains: string[][] }).chains).toEqual([['step', 'outerD']])
  })
})

describe('call-chain and impact leave out callers in denied files', () => {
  beforeEach(() => {
    put('lib/target.ts', 'export function target(): number {\n  return 1\n}\n')
    put('src/user.ts', "import { target } from '../lib/target'\nexport function openUser(): number {\n  return target()\n}\n")
    put('vault/secret.ts', "import { target } from '../lib/target'\nexport function secretCaller(): number {\n  return target()\n}\n")
    writeRules(['Read(vault/**)'])
  })

  it('call-chain with a file spec shows the allowed caller and never names the denied one', () => {
    const r = run(() => runCallChain({ symbol: `${path.join(root, 'lib/target.ts')}::target`, json: true }))
    expect(r.code, r.stderr).toBe(0)
    expect(r.stdout).toContain('openUser')
    expect(r.stdout).not.toContain('secretCaller')
  })

  it('impact with a file spec shows the allowed caller and never names the denied one', () => {
    const r = run(() => runImpact({ symbol: `${path.join(root, 'lib/target.ts')}::target`, json: true }))
    expect(r.code, r.stderr).toBe(0)
    expect(r.stdout).toContain('openUser')
    expect(r.stdout).not.toContain('secretCaller')
  })
})
