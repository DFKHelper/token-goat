/** The session state file name: one table of ids and names that the native client's test (native/tg-hook/src/session_begun.rs) reads too, so the two sides cannot drift. Provenance of the table: HAND-DERIVED, see native/tg-hook/session_stems.json. */
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { cmdResume } from '../src/cache_session_commands.js'
import { buildResumePacket } from '../src/resume.js'
import { sessionFileStem, sessionSidecarPath } from '../src/session_store.js'
import { ROOT } from './helpers/bundle.js'

interface StemRow {
  id: string
  stem: string
  note: string
}

const rows = (JSON.parse(fs.readFileSync(path.join(ROOT, 'native', 'tg-hook', 'session_stems.json'), 'utf8')) as { rows: StemRow[] }).rows

describe('sessionFileStem against the shared table', () => {
  for (const row of rows) {
    it(`${row.note}`, () => {
      expect(sessionFileStem(row.id)).toBe(row.stem)
    })
  }

  it('keeps every id that fits in 64 units under its present name, and no stem is longer than 64', () => {
    for (const row of rows) {
      expect(sessionFileStem(row.id).length).toBeLessThanOrEqual(64)
      if (row.id.length <= 64) expect(sessionFileStem(row.id)).toBe(row.id.replace(/[^A-Za-z0-9_-]/g, '_'))
    }
  })
})

describe('two long plain ids with an equal beginning', () => {
  it('get two state files, not one', () => {
    const first = 'q'.repeat(80) + '-one'
    const second = 'q'.repeat(80) + '-two'
    const a = sessionSidecarPath(first, '.json')
    const b = sessionSidecarPath(second, '.json')
    expect(a).not.toBeNull()
    expect(b).not.toBeNull()
    expect(a).not.toBe(b)
  })
})

describe('the subagent form keeps its name', () => {
  it('spells <session>_agent_<digest of the agent id> exactly as before', () => {
    const digest = createHash('sha256').update('agent-7').digest('hex').slice(0, 12)
    expect(sessionFileStem('sess-1:agent:agent-7')).toBe(`sess-1_agent_${digest}`)
    const long = 'z'.repeat(100)
    expect(sessionFileStem(`${long}:agent:agent-7`)).toBe(`${'z'.repeat(45)}_agent_${digest}`)
  })
})

describe('readers that find a session file by its id agree with the writer for a long id', () => {
  let home: string
  const saved = process.env['TOKEN_GOAT_HOME']
  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-stem-readers-'))
    process.env['TOKEN_GOAT_HOME'] = home
  })
  afterEach(() => {
    if (saved === undefined) delete process.env['TOKEN_GOAT_HOME']
    else process.env['TOKEN_GOAT_HOME'] = saved
    fs.rmSync(home, { recursive: true, force: true })
  })

  it('resume builds its packet from the file the writer named', async () => {
    const id = 'r'.repeat(90)
    const file = sessionSidecarPath(id, '.json')
    expect(file).not.toBeNull()
    fs.mkdirSync(path.dirname(file as string), { recursive: true })
    fs.writeFileSync(file as string, JSON.stringify({ files: [] }), 'utf8')
    expect(await buildResumePacket(id)).not.toBeNull()
  })

  it('the resume command names a broken file under the name the writer gave it', async () => {
    const id = 's'.repeat(90)
    const file = sessionSidecarPath(id, '.json')
    fs.mkdirSync(path.dirname(file as string), { recursive: true })
    fs.writeFileSync(file as string, '{not json', 'utf8')
    await expect(cmdResume({ sessionId: id })).rejects.toThrow(/cannot be parsed/)
  })
})
