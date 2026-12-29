/** An id whose cached file was removed still answers with the text its recall row holds, and says what the row lacks; an id that never existed is still refused; prune-cache with no age leaves no row text. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { buildRecallHint } from '../src/bash_extractors.js'
import { storeBashOutputSync } from '../src/bash_output_cache.js'
import { cmdBashOutput, cmdMcpOutput } from '../src/cli_cached_output.js'
import { priorOutputRecallHint } from '../src/hooks_read.js'
import { recordFileServedOutput } from '../src/session.js'
import { cmdPruneCache } from '../src/cache_session_commands.js'
import { getDb } from '../src/db.js'
import { globalDbPath } from '../src/constants.js'
import { clearRecallEntriesForTesting, heldRecallText, indexRecallEntry } from '../src/recall_index.js'

// HAND-DERIVED: a row as indexRecallEntry writes it (label, then label and output joined by a newline); no blob file exists for any id here, which is the state after the file is pruned.
const NONCE = `${process.pid}${Date.now().toString(36)}`
const BASH_ID = `bash_gone${NONCE}`
const MCP_ID = `mcp_gone${NONCE}`
const BODY = Array.from({ length: 12 }, (_, i) => `row ${i}: compiled ok`).join('\n')

let stdout = ''
let stderr = ''

beforeEach(() => {
  stdout = ''
  stderr = ''
  vi.spyOn(process.stdout, 'write').mockImplementation(((c: string | Uint8Array) => { stdout += String(c); return true }) as typeof process.stdout.write)
  vi.spyOn(process.stderr, 'write').mockImplementation(((c: string | Uint8Array) => { stderr += String(c); return true }) as typeof process.stderr.write)
  indexRecallEntry('bash', BASH_ID, 'npm run build', `npm run build\n${BODY}`, Date.now())
  indexRecallEntry('mcp', MCP_ID, 'srv list', `srv list\n${BODY}`, Date.now())
})

afterEach(() => {
  vi.restoreAllMocks()
  clearRecallEntriesForTesting()
})

describe('a recall pointer names only an id whose file is there', () => {
  it('skips a newer served id that has no file and falls back to the newest one that has', () => {
    const live = storeBashOutputSync(`echo live${NONCE}`, `live output ${NONCE}\n`.repeat(40), 0)
    expect(live).not.toBeNull()
    const path = `C:/proj${NONCE}/served.txt`
    recordFileServedOutput(path, live as string)
    recordFileServedOutput(path, `ghost${NONCE}`)
    const hint = priorOutputRecallHint(path)
    expect(hint).toContain(`bash-output ${live}`)
    expect(hint).not.toContain('ghost')
    const onlyGhost = `C:/proj${NONCE}/only_ghost.txt`
    recordFileServedOutput(onlyGhost, `ghost2${NONCE}`)
    expect(priorOutputRecallHint(onlyGhost)).toBe('')
  })
})

describe('the dev-server recall hint', () => {
  it('prints a --grep pattern that matches an error line and a warn line', () => {
    const hint = buildRecallHint('vite dev', 'id1')
    const pattern = /--grep "([^"]+)"/.exec(hint.split('or ')[1] ?? '')?.[1] ?? ''
    const re = new RegExp(pattern)
    expect(re.test('error: boom')).toBe(true)
    expect(re.test('warn: slow')).toBe(true)
  })
})

describe('an id whose file is gone', () => {
  it('bash-output prints the held text and names what is missing', () => {
    cmdBashOutput(BASH_ID, {})
    expect(stdout).toContain('row 11: compiled ok')
    expect(stdout).not.toContain('npm run build\n')
    expect(stderr).toContain('without the exit code')
    expect(stderr).toContain('colours removed')
  })

  it('bash-output applies the same narrowing flags', () => {
    cmdBashOutput(BASH_ID, { tail: '2' })
    expect(stdout).toContain('row 11: compiled ok')
    expect(stdout).not.toContain('row 3: compiled ok')
  })

  it('mcp-output prints the held text', () => {
    cmdMcpOutput(MCP_ID, {})
    expect(stdout).toContain('row 5: compiled ok')
    expect(stderr).toContain('without the exit code')
  })

  it('an id that never existed is still refused', () => {
    expect(() => cmdBashOutput(`bash_never${NONCE}`, {})).toThrow(/no cached bash output/)
    expect(() => cmdMcpOutput(`mcp_never${NONCE}`, {})).toThrow(/no cached mcp output/)
    expect(stdout).toBe('')
  })

  it('prune-cache with --max-age-hours 0 leaves no row text', () => {
    expect(heldRecallText('bash', BASH_ID)).not.toBeNull()
    // Rows stamped the same millisecond as the cutoff are kept by `<`, so back-date the one under test.
    getDb(globalDbPath()).prepare('UPDATE cache_recall SET stored_at = stored_at - 5000 WHERE entry_id = ?').run(BASH_ID)
    cmdPruneCache({ maxAgeHours: '0', json: true })
    expect(heldRecallText('bash', BASH_ID)).toBeNull()
  })
})
