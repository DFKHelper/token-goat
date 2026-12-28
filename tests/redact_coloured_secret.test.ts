import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { mkdtempSync, rmSync } from 'node:fs'

// HAND-DERIVED: the coloured line is a plain `password=<value>` line with an SGR reset (ESC[0m) between key and value, built from the documented ANSI CSI grammar; the value is invented.
const mockDir = mkdtempSync(join(tmpdir(), 'tg-redact-colour-test-'))
process.on('exit', () => {
  try {
    rmSync(mockDir, { recursive: true, force: true })
  } catch {
    // best-effort
  }
})

vi.mock('../src/constants.js', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>()
  return { ...actual, globalDbPath: () => join(mockDir, 'global.db') }
})

import { emit } from '../src/emit.js'
import { redactSecrets } from '../src/secret_redact.js'
import { indexRecallEntry, clearRecallEntriesForTesting, resetRecallFtsCacheForTesting } from '../src/recall_index.js'
import { clearModuleCaches } from '../src/reset.js'
import { getDb } from '../src/db.js'
import { globalDbPath } from '../src/constants.js'

const ESC = String.fromCharCode(27)
const VALUE = 'zebra7quartzmarker'
const coloured = `password=${ESC}[0m${VALUE}`
const plain = `password=${VALUE}`

beforeEach(() => {
  clearModuleCaches()
  resetRecallFtsCacheForTesting()
  clearRecallEntriesForTesting()
})
afterEach(() => {
  vi.restoreAllMocks()
})

describe('a coloured secret is masked where colour is stripped', () => {
  it('the plain twin is masked by the redactor (control)', () => {
    expect(redactSecrets(plain).text).not.toContain(VALUE)
  })

  it('emit never prints the value of a coloured password line', () => {
    const chunks: string[] = []
    vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: string | Uint8Array) => {
      chunks.push(String(chunk))
      return true
    }) as typeof process.stdout.write)
    emit(`line one\n${coloured}\nline three`)
    const printed = chunks.join('')
    expect(printed).not.toContain(VALUE)
    expect(printed).toContain('line one')
    expect(printed).toContain('line three')
  })

  it('emit leaves ordinary coloured text readable', () => {
    const chunks: string[] = []
    vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: string | Uint8Array) => {
      chunks.push(String(chunk))
      return true
    }) as typeof process.stdout.write)
    emit(`${ESC}[32mgreen words here${ESC}[0m and the build passed`)
    const printed = chunks.join('')
    expect(printed).toContain('green words here')
    expect(printed).toContain('and the build passed')
  })

  it('the recall index stores no value of a coloured password line, and keeps ordinary text', () => {
    indexRecallEntry('bash', 'colourid1', 'jq -C .', `${coloured}\n${ESC}[32mordinary green words${ESC}[0m`, Date.now())
    const rows = getDb(globalDbPath()).prepare('SELECT label, content FROM cache_recall WHERE entry_id = ?').all('colourid1') as { label: string; content: string }[]
    expect(rows).toHaveLength(1)
    expect(rows[0]?.content).not.toContain(VALUE)
    expect(rows[0]?.content).toContain('ordinary green words')
  })
})
