/** `log --json` parses history under the git settings a user can have: a one-line pretty format, abbreviated hashes and forced colour. Fixture provenance: HAND-DERIVED, a real scratch repo whose own git config sets each option, read back through the real runLog. */
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { indexFileSync } from '../src/parser.js'
import { normalizePath } from '../src/paths.js'
import { runChanged, runLog } from '../src/read_git.js'

function git(args: string[], cwd: string): void {
  execFileSync('git', args, { cwd, stdio: 'ignore' })
}

describe('runLog --json under the user git settings', () => {
  const roots: string[] = []
  afterEach(() => {
    vi.restoreAllMocks()
    for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true })
  })

  function makeRepo(config: Array<[string, string]>): { root: string; file: string } {
    const root = mkdtempSync(join(tmpdir(), 'tg-log-settings-'))
    roots.push(root)
    git(['init'], root)
    git(['config', 'user.email', 'test@example.com'], root)
    git(['config', 'user.name', 'Test'], root)
    git(['config', 'gc.auto', '0'], root)
    const file = join(root, 'a.ts')
    for (const [i, body] of ['return 1', 'return 2 // v2'].entries()) {
      writeFileSync(file, `export function historyFn(): number {\n  ${body}\n}\nexport function otherFn(): number {\n  return 9\n}\n`)
      git(['add', 'a.ts'], root)
      git(['commit', '-m', `historyFn v${i + 1}`], root)
    }
    for (const [k, v] of config) git(['config', k, v], root)
    indexFileSync(normalizePath(file))
    return { root, file }
  }

  function logJson(root: string, file: string): { code: number; out: string } {
    let out = ''
    vi.spyOn(process.stdout, 'write').mockImplementation(((s: string) => { out += s; return true }) as typeof process.stdout.write)
    const code = runLog({ spec: `${file}::historyFn`, projectRoot: root, json: true })
    return { code, out }
  }

  it.each([
    ['format.pretty', 'oneline'],
    ['log.abbrevCommit', 'true'],
    ['color.ui', 'always'],
  ] as Array<[string, string]>)('lists both commits with full hashes when %s=%s', (key, value) => {
    const { root, file } = makeRepo([[key, value]])
    const { code, out } = logJson(root, file)
    expect(code).toBe(0)
    const parsed = JSON.parse(out) as { commits: Array<{ hash: string; message: string }> }
    expect(parsed.commits).toHaveLength(2)
    for (const c of parsed.commits) expect(c.hash).toMatch(/^[0-9a-f]{40}$/)
    expect(parsed.commits.map((c) => c.message).join('\n')).toContain('historyFn v2')
  })

  it.each([
    ['color.ui', 'always'],
    ['diff.noprefix', 'true'],
    ['diff.mnemonicPrefix', 'true'],
  ] as Array<[string, string]>)('changed --symbol still names the edited function when %s=%s', (key, value) => {
    const { root, file } = makeRepo([[key, value]])
    writeFileSync(file, 'export function historyFn(): number {\n  return 3 // v3\n}\nexport function otherFn(): number {\n  return 9\n}\n')
    let out = ''
    vi.spyOn(process.stdout, 'write').mockImplementation(((s: string) => { out += s; return true }) as typeof process.stdout.write)
    const code = runChanged({ ref: 'HEAD', symbolMode: true, json: true, projectRoot: root })
    expect(code).toBe(0)
    expect(out).toContain('historyFn')
    expect(out).not.toContain('otherFn')
    expect(out).not.toContain(String.fromCharCode(27))
  })
})
