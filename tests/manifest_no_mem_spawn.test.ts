import { beforeEach, describe, expect, it, vi } from 'vitest'

import { buildManifest, buildRecoveryManifest } from '../src/manifest.js'
import { clearModuleCaches } from '../src/reset.js'

const spawnMock = vi.hoisted(() => vi.fn())
vi.mock('../src/process_util.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  resolveOnPath: (label: string) => label,
  spawnResolvedSync: (...args: unknown[]) => spawnMock(...args),
}))

describe('the compaction manifest starts no process of its own', () => {
  beforeEach(() => {
    clearModuleCaches()
    spawnMock.mockReset()
    // HAND-DERIVED: a `mem` that answers `epoch` with a number, the case that used to add a section.
    spawnMock.mockReturnValue({ status: 0, stdout: '42\n' })
  })

  it('never launches mem and prints no mem epoch line', () => {
    const text = buildManifest('no-mem-spawn-session')
    expect(spawnMock).not.toHaveBeenCalled()
    expect(text).not.toContain('mem epoch')
  })

  it('the recovery manifest launches nothing either', () => {
    const text = buildRecoveryManifest('no-mem-spawn-session')
    expect(spawnMock).not.toHaveBeenCalled()
    expect(text).not.toContain('mem epoch')
  })
})
