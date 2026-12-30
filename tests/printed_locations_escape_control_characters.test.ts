/** A symbol's stored name and path, and a manifest's parse error, are file-derived text that token-goat prints in its own voice. A name or path carrying an ESC or a newline must come out escaped and a credential must come out redacted. A filesystem such as Windows' cannot hold such a path, so the index rows are rewritten at the query seam. Fixtures are HAND-DERIVED: the control characters are chosen here, and the expected text is computed from displaySafeText's documented escapes (src/paths.ts), not from the callers. */
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

const ESC = String.fromCharCode(27)
// Node's JSON.parse error quotes the whole text only when it is short (about 20 characters), so the credential is an AWS-shaped id. CAPTURE: node v26 printed `Unexpected token 'A', "AKIAIOSFODNN7EXAMPLE" is not valid JSON` for that text.
const KEY = 'AKIA' + 'Q7XK2MNB4PLR9TVD'

vi.mock('../src/index_reader.js', async (importActual) => {
  const actual = await importActual<Record<string, unknown> & { querySymbols: (f: never) => unknown[] }>()
  const dirty = <T extends { filePath: string; name: string }>(rows: T[]): T[] =>
    rows.map((r) => ({ ...r, name: r.name === 'alphaCtl9k' ? `alphaCtl9k${String.fromCharCode(27)}[31m` : r.name, filePath: r.filePath.replace('alpha.ts', `al${String.fromCharCode(27)}[31mpha.ts`) }))
  return { ...actual, querySymbols: (filter: { filePath?: string }) => {
    const real = { ...filter }
    if (real.filePath !== undefined) real.filePath = real.filePath.replace(`al${String.fromCharCode(27)}[31mpha.ts`, 'alpha.ts')
    return dirty(actual.querySymbols(real as never) as { filePath: string; name: string }[])
  } }
})

import { indexFileSync } from '../src/parser.js'
import { normalizePath } from '../src/paths.js'
import { runSymbol } from '../src/read_symbol.js'
import { collectManifestSweep } from '../src/manifest_sweep.js'
import { cmdTrace } from '../src/text_trace.js'

const roots: string[] = []
afterEach(() => {
  for (const r of roots.splice(0)) fs.rmSync(r, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 })
})

function scratch(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-ctl-loc-'))
  roots.push(root)
  return root
}

describe('printed symbol locations escape control characters', () => {
  it('runSymbol: the exact-matches notice escapes the stored path', () => {
    const root = scratch()
    const file = path.join(root, 'alpha.ts')
    fs.writeFileSync(file, 'export function alphaCtl9k(): number {\n  return 1\n}\n')
    indexFileSync(normalizePath(file))
    const { text } = runSymbol({ name: 'alphaCtl9k', kind: 'class', projectRoot: normalizePath(root) })
    expect(text).not.toContain(ESC)
    expect(text).toContain('al\\x1b[31mpha.ts:1')
  })

  it('trace --bodies: the # body: header escapes the stored name and path', () => {
    const root = scratch()
    const file = path.join(root, 'alpha.ts')
    fs.writeFileSync(file, 'export function alphaCtl9k(): number {\n  return 1\n}\n')
    indexFileSync(normalizePath(file))
    const tb = path.join(root, 'tb.txt')
    fs.writeFileSync(tb, ['Traceback (most recent call last):', `  File "${file}", line 2, in alphaCtl9k`, '    return 1', 'ValueError: boom', ''].join('\n'))
    const cwd = process.cwd()
    process.chdir(root)
    let out = ''
    const spy = vi.spyOn(process.stdout, 'write').mockImplementation(((c: string | Uint8Array) => { out += String(c); return true }) as never)
    try {
      cmdTrace(tb, { bodies: true })
    } finally {
      spy.mockRestore()
      process.chdir(cwd)
    }
    const header = out.split('\n').find((l) => l.includes('# body:')) ?? ''
    expect(header).not.toBe('')
    expect(header).not.toContain(ESC)
    expect(header).toContain('alphaCtl9k\\x1b[31m')
    expect(header).toContain('al\\x1b[31mpha.ts')
  })
})

describe('manifest-sweep parse detail', () => {
  it('redacts a credential the JSON parser echoes',() => {
    const root = scratch()
    fs.writeFileSync(path.join(root, 'package.json'), KEY, 'utf8')
    let message = ''
    try {
      collectManifestSweep({ root })
    } catch (err) {
      message = err instanceof Error ? err.message : String(err)
    }
    expect(message).toContain('Invalid package manifest')
    expect(message).not.toContain(KEY)
  })
})
