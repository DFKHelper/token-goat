import { spawnSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { computeAffected } from '../src/affected.js'
import { runArch } from '../src/graph_analysis.js'

// HAND-DERIVED: two sibling packages in one git repo, each with its own package.json; pkg-b's test imports pkg-a's source.
const dirs: string[] = []

afterEach(() => {
  vi.restoreAllMocks()
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true })
})

function monorepo(): { root: string; here: string } {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-affected-sub-')))
  dirs.push(root)
  const put = (rel: string, text: string): void => {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true })
    fs.writeFileSync(path.join(root, rel), text)
  }
  put('pkg-a/package.json', '{"name":"a"}\n')
  put('pkg-b/package.json', '{"name":"b"}\n')
  put('pkg-a/src/lib.ts', 'export const lib = 1\n')
  put('pkg-b/src/use.ts', "import { lib } from '../../pkg-a/src/lib.js'\nexport const use = lib\n")
  put('pkg-b/tests/use.test.ts', "import { use } from '../src/use.js'\nexport const t = use\n")
  const git = (...args: string[]): void => {
    spawnSync('git', args, { cwd: root, encoding: 'utf-8' })
  }
  git('init')
  git('config', 'user.email', 't@example.com')
  git('config', 'user.name', 'T')
  git('add', '-A')
  return { root, here: path.join(root, 'pkg-a') }
}

describe('affected and arch from a subfolder', () => {
  it('affected walks importers in a sibling package', () => {
    const { here } = monorepo()
    vi.spyOn(process, 'cwd').mockReturnValue(here)
    const res = computeAffected({ files: ['src/lib.ts'], cwd: here })
    expect(res.unknownSeeds).toEqual([])
    expect(res.testFiles.map((f) => f.replace(/\\/g, '/')).filter((f) => f.endsWith('use.test.ts'))).toHaveLength(1)
  })

  it('arch counts the sibling package and prints paths that resolve from the folder it ran in', () => {
    const { here } = monorepo()
    vi.spyOn(process, 'cwd').mockReturnValue(here)
    const lines: string[] = []
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk: string | Uint8Array) => {
      lines.push(String(chunk))
      return true
    })
    expect(runArch({ cwd: here, json: true })).toBe(0)
    const payload = JSON.parse(lines.join('')) as { hubs: Array<{ file: string; importedBy: number }> }
    const hub = payload.hubs.find((h) => h.file.replace(/\\/g, '/').endsWith('pkg-a/src/lib.ts'))
    expect(hub?.importedBy).toBe(1)
    lines.length = 0
    expect(runArch({ cwd: here })).toBe(0)
    const text = lines.join('')
    const printed = text.split('\n').map((l) => l.trim().split('\t').pop() ?? '').filter((l) => l.endsWith('lib.ts'))
    expect(printed).toHaveLength(1)
    expect(fs.existsSync(path.resolve(here, printed[0] as string))).toBe(true)
  })
})
