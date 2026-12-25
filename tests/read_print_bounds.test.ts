import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type * as fenceCap from '../src/fence_cap.js'
import { redactReadTree } from '../src/fence_cap.js'
import { runJsonQuery, runYamlQuery } from '../src/read_structured_data.js'

// Spy on the redaction chokepoint: a bounded document must never reach it, because redacting first expands every shared anchor.
vi.mock('../src/fence_cap.js', async (importOriginal) => {
  const actual = await importOriginal<typeof fenceCap>()
  return { ...actual, redactReadTree: vi.fn(actual.redactReadTree) }
})

// Each anchor refers to the one before it twice, so the expanded document has 2^depth leaves.
function aliasChainYaml(depth: number): string {
  const lines = ['a0: &a0 [1, 2]']
  for (let i = 1; i <= depth; i++) lines.push(`a${i}: &a${i} [*a${i - 1}, *a${i - 1}]`)
  return `${lines.join('\n')}\n`
}

let dir: string
let out: string[]

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'tg-print-bounds-'))
  out = []
  vi.mocked(redactReadTree).mockClear()
  vi.spyOn(process.stdout, 'write').mockImplementation((chunk: string | Uint8Array) => {
    out.push(String(chunk))
    return true
  })
  vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
})

afterEach(() => {
  vi.restoreAllMocks()
  rmSync(dir, { recursive: true, force: true })
})

describe('json-query and yaml-query print bound', () => {
  it('hides an integer over 2^53 under a secret key and prints one under an ordinary key as written', () => {
    const file = join(dir, 'secrets.json')
    writeFileSync(file, '{"password": 12345678901234567890, "count": 12345678901234567890}\n')

    expect(runJsonQuery({ file, path: 'password' })).toBe(0)
    expect(out.join('')).not.toContain('12345678901234567890')

    out.length = 0
    expect(runJsonQuery({ file, path: 'count' })).toBe(0)
    expect(out.join('')).toContain('12345678901234567890')
  })

  it('outlines a shared anchor past the print limit without handing its expansion to redaction', () => {
    const file = join(dir, 'chain.yaml')
    writeFileSync(file, aliasChainYaml(12))

    expect(runYamlQuery({ file, path: '$' })).toBe(0)
    expect(out.join('')).toContain('print limit')
    expect(redactReadTree).not.toHaveBeenCalled()
  })

  it('prints the first --head items of a root array past the print limit instead of its outline', () => {
    const file = join(dir, 'rows.json')
    writeFileSync(file, JSON.stringify(Array.from({ length: 500 }, (_, i) => ({ id: i, label: `row-${i}-${'x'.repeat(40)}` }))))

    expect(runJsonQuery({ file, path: '$', head: '5' })).toBe(0)
    const text = out.join('')
    expect(text).not.toContain('print limit')
    expect(text).toContain('"id":0')
    expect(text).toContain('"id":4')
    expect(text).not.toContain('"id":5')
    expect(text).toContain('495')
  })

  it('prints the first --head items of a root array past the print limit as JSON', () => {
    const file = join(dir, 'rows-json.json')
    writeFileSync(file, JSON.stringify(Array.from({ length: 500 }, (_, i) => ({ id: i, label: `row-${i}-${'x'.repeat(40)}` }))))

    expect(runJsonQuery({ file, path: '$', head: '5', json: true })).toBe(0)
    const parsed = JSON.parse(out.join('')) as { items: unknown[]; totalCount: number; truncated: boolean }
    expect(parsed.items).toHaveLength(5)
    expect(parsed.totalCount).toBe(500)
    expect(parsed.truncated).toBe(true)
  })

  it('prints the first --head items of a shared-anchor root sequence whose items are small', () => {
    const file = join(dir, 'shared-rows.yaml')
    const pad = 'p'.repeat(300)
    const lines = [`- &s {pad: "${pad}"}`]
    for (let i = 1; i < 500; i++) lines.push('- *s')
    writeFileSync(file, `${lines.join('\n')}\n`)

    expect(runYamlQuery({ file, path: '$', head: '5' })).toBe(0)
    const text = out.join('')
    expect(text).not.toContain('print limit')
    expect(text.split(pad).length - 1).toBe(5)
  })

  it('outlines a deep alias item that --head keeps, without expanding or redacting it', () => {
    const file = join(dir, 'alias-head.yaml')
    const lines = ['- &a0 [1, 2]']
    for (let i = 1; i <= 12; i++) lines.push(`- &a${i} [*a${i - 1}, *a${i - 1}]`)
    writeFileSync(file, `${lines.join('\n')}\n`)

    expect(runYamlQuery({ file, path: '$', head: '13' })).toBe(0)
    expect(out.join('')).toContain('print limit')
    expect(redactReadTree).not.toHaveBeenCalled()
  })

  it('prints a small shared document exactly as its unanchored copy', () => {
    const anchored = join(dir, 'anchored.yaml')
    const plain = join(dir, 'plain.yaml')
    writeFileSync(anchored, 'base: &b {x: 1}\ncopy: *b\n')
    writeFileSync(plain, 'base: {x: 1}\ncopy: {x: 1}\n')

    expect(runYamlQuery({ file: anchored, path: 'copy' })).toBe(0)
    const anchoredOut = out.join('')
    out.length = 0
    expect(runYamlQuery({ file: plain, path: 'copy' })).toBe(0)
    expect(out.join('')).toBe(anchoredOut)
  })
})
