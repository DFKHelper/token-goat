// HAND-DERIVED: file contents are written by this test and each stored chunk is the text the indexer cuts from them (lines joined with LF, then trimmed, as chunkFile does in src/embeddings.ts); the disk is then changed or left alone, and the expected line range is counted by hand.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type * as SemanticQueryModule from '../src/semantic_query.js'
import type { SearchHit } from '../src/embeddings.js'

const searchSemanticMock = vi.fn()

vi.mock('../src/semantic_query.js', async (importOriginal) => {
  const actual = await importOriginal<typeof SemanticQueryModule>()
  return {
    ...actual,
    searchSemantic: (...args: Parameters<typeof actual.searchSemantic>) => searchSemanticMock(...args),
  }
})

const { run } = await import('../src/cli.js')

async function runSemanticCli(file: string, ...chunks: { startLine: number; endLine: number; text: string }[]): Promise<{ stdout: string; warnings: string }> {
  searchSemanticMock.mockResolvedValue(chunks.map((chunk) => ({ filePath: file, kind: 'window', distance: 0.1, ...chunk }) satisfies SearchHit))
  const out: string[] = []
  const warned: string[] = []
  const prev = process.exitCode
  const write = vi.spyOn(process.stdout, 'write').mockImplementation((c) => {
    out.push(String(c))
    return true
  })
  const warn = vi.spyOn(console, 'warn').mockImplementation((...a) => {
    warned.push(a.join(' '))
  })
  try {
    await run(['node', 'token-goat', 'semantic', 'alpha beta'])
    return { stdout: out.join(''), warnings: warned.join('\n') }
  } finally {
    write.mockRestore()
    warn.mockRestore()
    process.exitCode = prev
  }
}

describe('semantic: a stored chunk that no longer matches the file', () => {
  let dir: string
  let prevEmbedEnv: string | undefined

  beforeEach(() => {
    prevEmbedEnv = process.env['TOKEN_GOAT_EMBEDDINGS_ENABLED']
    process.env['TOKEN_GOAT_EMBEDDINGS_ENABLED'] = 'true'
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-outdated-chunk-'))
  })

  afterEach(() => {
    if (prevEmbedEnv === undefined) delete process.env['TOKEN_GOAT_EMBEDDINGS_ENABLED']
    else process.env['TOKEN_GOAT_EMBEDDINGS_ENABLED'] = prevEmbedEnv
    fs.rmSync(dir, { recursive: true, force: true })
  })

  it('prints the chunk at its new lines when the same text moved down', async () => {
    const file = path.join(dir, 'moved.txt')
    fs.writeFileSync(file, 'inserted line\nalpha one\nbeta two\nomega\n')
    const { stdout, warnings } = await runSemanticCli(file, { startLine: 1, endLine: 2, text: 'alpha one\nbeta two' })
    expect(stdout).toContain('moved.txt:2-3')
    expect(stdout).toContain('alpha one')
    expect(stdout).not.toContain('moved.txt:1-2')
    expect(warnings).toBe('')
  })

  it('drops the hit and says so in one line when the text is gone from the file', async () => {
    const file = path.join(dir, 'gone.txt')
    fs.writeFileSync(file, 'something else entirely\nnothing alike\n')
    const { stdout, warnings } = await runSemanticCli(file, { startLine: 1, endLine: 2, text: 'alpha one\nbeta two' })
    expect(stdout).not.toContain('alpha one')
    expect(warnings).toMatch(/outdated/i)
    expect(warnings).toContain('Left out 1 match whose')
    expect(warnings.split('\n')).toHaveLength(1)
  })

  it('counts two dropped hits as matches', async () => {
    const file = path.join(dir, 'gone2.txt')
    fs.writeFileSync(file, 'something else entirely\nnothing alike\n')
    const { warnings } = await runSemanticCli(file, { startLine: 1, endLine: 1, text: 'alpha one' }, { startLine: 2, endLine: 2, text: 'beta two' })
    expect(warnings).toContain('Left out 2 matches whose')
  })

  it('keeps a chunk of an unchanged file that holds a secret-shaped value', async () => {
    const file = path.join(dir, 'secret.txt')
    const text = 'alpha one\npassword = "hunter2hunter2hunter2"'
    fs.writeFileSync(file, `${text}\nomega\n`)
    const { stdout, warnings } = await runSemanticCli(file, { startLine: 1, endLine: 2, text })
    expect(stdout).toContain('secret.txt:1-2')
    expect(warnings).toBe('')
  })

  it('keeps a chunk of an unchanged CRLF file', async () => {
    const file = path.join(dir, 'crlf.txt')
    fs.writeFileSync(file, 'alpha one\r\nbeta two\r\nomega\r\n')
    const { stdout, warnings } = await runSemanticCli(file, { startLine: 1, endLine: 2, text: 'alpha one\nbeta two' })
    expect(stdout).toContain('crlf.txt:1-2')
    expect(warnings).toBe('')
  })

  // FORMAT-DERIVED: the virtual document layout is what ipynbToVirtualSource in src/languages/ipynb_idx.ts returns for this notebook (captured from a run of it); the dotenv form is what redactIfDotenv in src/dotenv_redact.ts returns (captured).
  it('keeps a chunk of an unchanged notebook, whose chunks are cut from the flattened cell source', async () => {
    const file = path.join(dir, 'nb.ipynb')
    const notebook = { cells: [{ cell_type: 'code', source: ['alpha = 1\n', 'beta = 2\n'] }, { cell_type: 'code', source: 'gamma = 3' }], metadata: { kernelspec: { language: 'python' } }, nbformat: 4 }
    fs.writeFileSync(file, JSON.stringify(notebook))
    const { stdout, warnings } = await runSemanticCli(file, { startLine: 2, endLine: 3, text: 'alpha = 1\nbeta = 2' })
    expect(stdout).toContain('nb.ipynb:2-3')
    expect(warnings).toBe('')
  })

  it('keeps a chunk of an unchanged dotenv file, whose chunks are stored with the values redacted', async () => {
    const file = path.join(dir, '.env')
    fs.writeFileSync(file, 'A=1\nTOKEN=abcdefghijklmnop12345\nB=2\n')
    const { stdout, warnings } = await runSemanticCli(file, { startLine: 1, endLine: 3, text: 'A=[REDACTED:dotenv_value]\nTOKEN=[REDACTED:dotenv_value]\nB=[REDACTED:dotenv_value]' })
    expect(stdout).toContain('.env:1-3')
    expect(warnings).toBe('')
  })

  it('does not judge a document chunk, whose text was extracted and has no lines on disk', async () => {
    const file = path.join(dir, 'report.pdf')
    fs.writeFileSync(file, '%PDF-1.4 binary bytes, not the extracted words')
    const { stdout, warnings } = await runSemanticCli(file, { startLine: 1, endLine: 2, text: 'alpha one\nbeta two' })
    expect(stdout).toContain('report.pdf:1-2')
    expect(warnings).toBe('')
  })
})
