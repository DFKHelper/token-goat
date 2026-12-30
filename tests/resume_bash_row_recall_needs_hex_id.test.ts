// PROVENANCE: HAND-DERIVED. The row's recall command is built from the stored id, so the cache lookup is replaced here by an entry for each id; the hex id spelling (8 to 64 hex digits) is the one bashRow in resume.ts accepts, and the other id is chosen to fall outside it.
import { describe, expect, it, vi } from 'vitest'
import { storeBlob } from '../src/disk_cache.js'
import { SESSIONS_SUBDIR } from '../src/session_store.js'

vi.mock('../src/bash_output_cache.js', async (importOriginal) => ({
  ...((await importOriginal()) as Record<string, unknown>),
  getBashOutput: (id: string) => ({ id, command: `echo row-for-${id.length}`, output: '', exitCode: 0, storedAt: 1, sizeBytes: 0 }),
}))

describe('the resume packet names a recall command only for a hexadecimal bash id', () => {
  it('prints the command for a hex id and none for an id with other characters', async () => {
    const sessionId = 'sid-recall-needs-hex'
    const hexId = 'abcdef0123456789'
    const otherId = 'not-a-hex-id-xyz'
    expect(storeBlob(SESSIONS_SUBDIR, sessionId, { files: [], bashOutputs: [['echo a', hexId], ['echo b', otherId]] })).toBe(true)
    const { buildResumePacket } = await import('../src/resume.js')
    const packet = (await buildResumePacket(sessionId)) as string

    expect(packet).toContain(`token-goat bash-output ${hexId}`)
    expect(packet).toContain(`echo row-for-${otherId.length}`)
    expect(packet).not.toContain(otherId)
    expect(packet).not.toContain('bash-output not')
  })
})
