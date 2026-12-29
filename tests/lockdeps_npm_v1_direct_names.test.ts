/** An npm v1 lock file has no root entry, so every top-level package used to be called direct. The direct names now come from the neighbouring package.json, or, with none readable, from which top-level packages no other entry requires. */
// Provenance: FORMAT-DERIVED from docs.npmjs.com/cli/v10/configuring-npm/package-lock-json (v1 `requires`, hoisted top-level `dependencies`) and package.json's three dependency maps; the fixtures below are written by hand from that format, and the Read rule uses Claude Code's documented Read(...) syntax.
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { resetReadDenyCache } from '../src/read_deny.js'
import { resetPermissionSourceCache } from '../src/rewrite_permission.js'
import { cmdLockdeps, parseLockFile } from '../src/text_commands.js'

let root: string
let cfg: string
let cwdSpy: ReturnType<typeof vi.spyOn>
const saved: Record<string, string | undefined> = {}

const V1_LOCK = {
  name: 'v1-direct',
  version: '1.0.0',
  lockfileVersion: 1,
  requires: true,
  dependencies: {
    app: { version: '1.0.0', requires: { mid: '^1.0.0' } },
    mid: { version: '1.0.0', requires: { leaf: '^1.0.0' } },
    leaf: { version: '1.0.0' },
    tool: { version: '2.0.0', dev: true },
  },
}

function put(rel: string, text: string): string {
  const file = path.join(root, rel)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, text)
  return file
}

function writeRules(deny: string[]): void {
  fs.writeFileSync(path.join(root, '.claude', 'settings.json'), JSON.stringify({ permissions: { deny } }))
  resetReadDenyCache()
  resetPermissionSourceCache()
}

function kinds(lock: string): Record<string, string> {
  return Object.fromEntries(parseLockFile(lock).deps.map((d) => [d.name, d.kind]))
}

function dependedOnBy(lock: string, pkg: string): string[] {
  let out = ''
  const o = process.stdout.write.bind(process.stdout)
  process.stdout.write = ((c: unknown) => { out += String(c); return true }) as typeof process.stdout.write
  try {
    cmdLockdeps(lock, { json: true, package: pkg })
  } finally {
    process.stdout.write = o
  }
  return (JSON.parse(out) as { dependedOnBy: string[] }).dependedOnBy
}

beforeEach(() => {
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-v1dir-')))
  cfg = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-v1dir-cfg-')))
  for (const k of ['CLAUDE_CONFIG_DIR', 'CLAUDE_PROJECT_DIR']) saved[k] = process.env[k]
  process.env['CLAUDE_CONFIG_DIR'] = cfg
  process.env['CLAUDE_PROJECT_DIR'] = root
  fs.mkdirSync(path.join(root, '.claude'), { recursive: true })
  writeRules([])
  cwdSpy = vi.spyOn(process, 'cwd').mockReturnValue(root)
})

afterEach(() => {
  cwdSpy.mockRestore()
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
  resetReadDenyCache()
  resetPermissionSourceCache()
  fs.rmSync(root, { recursive: true, force: true })
  fs.rmSync(cfg, { recursive: true, force: true })
})

describe('npm v1 lock file: which top-level packages are direct', () => {
  it('takes them from the neighbouring package.json, dev and optional maps included', () => {
    put('p/package.json', JSON.stringify({ dependencies: { app: '^1.0.0' }, devDependencies: { tool: '^2.0.0' } }))
    const lock = put('p/package-lock.json', JSON.stringify(V1_LOCK))
    expect(kinds(lock)).toEqual({ app: 'direct', mid: 'transitive', leaf: 'transitive', tool: 'direct' })
  })

  it('without that file, a top-level package is direct only when no other entry requires it', () => {
    const lock = put('p/package-lock.json', JSON.stringify(V1_LOCK))
    expect(kinds(lock)).toEqual({ app: 'direct', mid: 'transitive', leaf: 'transitive', tool: 'direct' })
  })

  it('a package.json that is not valid JSON counts as absent', () => {
    put('p/package.json', '{ not json')
    const lock = put('p/package-lock.json', JSON.stringify({ ...V1_LOCK, dependencies: { ...V1_LOCK.dependencies, extra: { version: '1.0.0' } } }))
    expect(kinds(lock)['extra']).toBe('direct')
    expect(kinds(lock)['mid']).toBe('transitive')
  })

  it('a package.json the Read rules deny counts as absent', () => {
    put('p/package.json', JSON.stringify({ dependencies: { mid: '^1.0.0' } }))
    writeRules(['Read(p/package.json)'])
    const lock = put('p/package-lock.json', JSON.stringify(V1_LOCK))
    expect(kinds(lock)['mid']).toBe('transitive')
    expect(kinds(lock)['app']).toBe('direct')
  })

  it('the dependency graph starts from the same direct names', () => {
    put('p/package.json', JSON.stringify({ dependencies: { app: '^1.0.0' } }))
    const lock = put('p/package-lock.json', JSON.stringify(V1_LOCK))
    expect(dependedOnBy(lock, 'leaf')).toEqual(['app'])
  })

  it('the dependency graph without package.json starts from the packages nothing requires', () => {
    const lock = put('p/package-lock.json', JSON.stringify(V1_LOCK))
    expect(dependedOnBy(lock, 'leaf')).toEqual(['app'])
  })

  it('a v2 lock file still takes its direct names from its own root entry, not package.json', () => {
    put('p/package.json', JSON.stringify({ dependencies: { mid: '^1.0.0' } }))
    const lock = put(
      'p/package-lock.json',
      JSON.stringify({
        lockfileVersion: 2,
        packages: {
          '': { dependencies: { app: '^1.0.0' } },
          'node_modules/app': { version: '1.0.0' },
          'node_modules/mid': { version: '1.0.0' },
        },
      }),
    )
    expect(kinds(lock)).toEqual({ app: 'direct', mid: 'transitive' })
  })
})
