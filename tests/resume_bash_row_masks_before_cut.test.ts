// PROVENANCE: HAND-DERIVED. The cache masks a command when it stores it, so a raw command cannot reach resume through the real store; getBashOutput is replaced here by an entry holding the raw command, to test the packet's own masking. AKIAIOSFODNN7EXAMPLE is AWS's documented example access key id.
import { describe, expect, it, vi } from 'vitest'
import { storeBlob } from '../src/disk_cache.js'
import { SESSIONS_SUBDIR } from '../src/session_store.js'

const AWS_KEY = 'AKIAIOSFODNN7EXAMPLE'
const COMMAND = `echo ${'y'.repeat(288)} ${AWS_KEY} tail`

vi.mock('../src/bash_output_cache.js', async (importOriginal) => ({
  ...((await importOriginal()) as Record<string, unknown>),
  getBashOutput: (id: string) => ({ id, command: COMMAND, output: '', exitCode: 0, storedAt: 1, sizeBytes: 0 }),
}))

describe('the resume packet masks a bash command before it cuts it', () => {
  it('a credential that spans character 300 leaves no readable prefix in the row', async () => {
    expect(COMMAND.indexOf(AWS_KEY)).toBeLessThan(300)
    expect(COMMAND.indexOf(AWS_KEY) + AWS_KEY.length).toBeGreaterThan(300)
    const sessionId = 'sid-raw-command-cut'
    expect(storeBlob(SESSIONS_SUBDIR, sessionId, { files: [], bashOutputs: [[COMMAND, 'abcdef0123456789']] })).toBe(true)
    const { buildResumePacket } = await import('../src/resume.js')
    const packet = (await buildResumePacket(sessionId)) as string
    expect(packet).toContain('## Recent bash commands')
    expect(packet).toContain('y'.repeat(200))
    expect(packet).not.toContain('AKIA')
    expect(packet).not.toContain(AWS_KEY)
  })
})
