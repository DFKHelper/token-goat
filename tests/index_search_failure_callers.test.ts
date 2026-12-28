import { afterEach, describe, expect, it, vi } from 'vitest'

import type * as IndexReaderModule from '../src/index_reader.js'

vi.mock('../src/index_reader.js', async (importOriginal) => {
  const real = await importOriginal<typeof IndexReaderModule>()
  return { ...real, searchSymbolsFts: vi.fn(() => { throw new Error('database disk image is malformed\nsecond line') }) }
})

import { runAsk } from '../src/graph_commands.js'
import { runContextFor } from '../src/graph_analysis.js'

// HAND-DERIVED: searchSymbolsFts is replaced by a throwing stub, standing for a database error it rethrows (tests/search_symbols_fts_db_error.test.ts covers the real rethrow). HAND-DERIVED: the repair line is the one src/command_error.ts adds under a database corruption error, and the stub's second message line must stay cut off.
const REPLY = ['token-goat: The symbol index could not be searched: database disk image is malformed', 'run: token-goat doctor --repair']

describe('a symbol-index search that fails on a database error', () => {
  afterEach(() => vi.restoreAllMocks())

  function captureStderr(): { text: () => string } {
    let err = ''
    vi.spyOn(process.stderr, 'write').mockImplementation(((s: string) => { err += s; return true }) as typeof process.stderr.write)
    vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => { err += `${a.join(' ')}\n` })
    return { text: () => err }
  }

  it('context-for prints the error line and the repair line once and returns 1', () => {
    const cap = captureStderr()
    expect(runContextFor({ task: 'find the parser' })).toBe(1)
    expect(cap.text().trim().split('\n')).toEqual(REPLY)
  })

  it('ask prints the error line and the repair line once and returns 1', async () => {
    const cap = captureStderr()
    expect(await runAsk({ question: 'where is the parser' })).toBe(1)
    expect(cap.text().trim().split('\n')).toEqual(REPLY)
  })
})
