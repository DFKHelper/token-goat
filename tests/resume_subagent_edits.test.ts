// The resume packet of a session lists the files its subagents edited too. Provenance: HAND-DERIVED. Every state is written through importSessionState and saveSessionState with explicit edit stamps (no clock), and the sibling files are named by sessionFileStem, the writer's own spelling; the Edited files heading text is the one src/resume.ts prints.
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import path from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { tokenGoatHome } from '../src/disk_cache.js'
import { buildResumePacket } from '../src/resume.js'
import { importSessionState, type SerializedSession } from '../src/session.js'
import { saveSessionState, sessionFileStem, SESSIONS_SUBDIR } from '../src/session_store.js'

const SID = 'resume-w484-parent'
const keys: string[] = []

function entry(file: string, editedAt: number | undefined, readCount = 1) {
  return { path: file, readCount, lastReadAt: 1000, sizeBytes: 10, wasEdited: editedAt !== undefined, ...(editedAt !== undefined ? { lastEditedAt: editedAt } : {}) }
}

function save(key: string, files: SerializedSession['files']): void {
  importSessionState({ files, hintsShown: [], webFetches: [], bashOutputs: [], curlDownloads: [] })
  saveSessionState(key)
  importSessionState({ files: [], hintsShown: [], webFetches: [], bashOutputs: [], curlDownloads: [] })
  keys.push(key)
}

function editedSection(packet: string): string[] {
  const lines = packet.split('\n')
  const at = lines.findIndex((l) => l.startsWith('## Edited files'))
  if (at < 0) return []
  const rows: string[] = []
  for (const l of lines.slice(at + 1)) {
    if (!l.startsWith('- ')) break
    rows.push(l.slice(2))
  }
  return rows
}

afterEach(() => {
  for (const k of keys.splice(0)) fs.rmSync(path.join(tokenGoatHome(), SESSIONS_SUBDIR, sessionFileStem(k) + '.json'), { force: true })
  vi.restoreAllMocks()
  syncBuiltinESMExports()
})

describe('buildResumePacket edited files across subagents', () => {
  it('lists the parent and two subagents, newest first, one row per file', async () => {
    save(SID, [entry('/proj/parent.ts', 300), entry('/proj/shared.ts', 100)])
    save(`${SID}:agent:a1`, [entry('/proj/sub-a.ts', 500), entry('/proj/shared.ts', 400)])
    save(`${SID}:agent:a2`, [entry('/proj/sub-b.ts', 200)])
    const packet = await buildResumePacket(SID)
    expect(editedSection(packet ?? '')).toEqual(['/proj/sub-a.ts', '/proj/shared.ts', '/proj/parent.ts', '/proj/sub-b.ts'])
  })

  it('lists a subagent edit when the parent edited nothing', async () => {
    save(SID, [entry('/proj/read-only.ts', undefined)])
    save(`${SID}:agent:a1`, [entry('/proj/sub-a.ts', 500)])
    const packet = await buildResumePacket(SID)
    expect(editedSection(packet ?? '')).toEqual(['/proj/sub-a.ts'])
  })

  it('keeps the cap of ten rows, the newest', async () => {
    save(SID, Array.from({ length: 8 }, (_, i) => entry(`/proj/p${i}.ts`, 100 + i)))
    save(`${SID}:agent:a1`, Array.from({ length: 8 }, (_, i) => entry(`/proj/s${i}.ts`, 200 + i)))
    const rows = editedSection((await buildResumePacket(SID)) ?? '')
    expect(rows).toHaveLength(10)
    expect(rows[0]).toBe('/proj/s7.ts')
    expect(rows).not.toContain('/proj/p0.ts')
  })

  it("a subagent's own packet lists only its own edits", async () => {
    save(SID, [entry('/proj/parent.ts', 300)])
    save(`${SID}:agent:a1`, [entry('/proj/sub-a.ts', 500)])
    save(`${SID}:agent:a2`, [entry('/proj/sub-b.ts', 200)])
    const packet = await buildResumePacket(`${SID}:agent:a1`)
    expect(editedSection(packet ?? '')).toEqual(['/proj/sub-a.ts'])
  })

  it('reads each sibling state file once', async () => {
    save(SID, [entry('/proj/parent.ts', 300)])
    for (let i = 0; i < 5; i++) save(`${SID}:agent:b${i}`, [entry(`/proj/sub${i}.ts`, 400 + i)])
    const reads = vi.spyOn(fs, 'readFileSync')
    syncBuiltinESMExports()
    await buildResumePacket(SID)
    const siblingReads = reads.mock.calls.filter((c) => String(c[0]).includes('_agent_') && String(c[0]).endsWith('.json'))
    expect(siblingReads).toHaveLength(5)
  })
})
