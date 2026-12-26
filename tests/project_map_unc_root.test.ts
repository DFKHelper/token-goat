/** A project map never opens a network share: a UNC root is refused before its folder is opened, since every entry read would cross the wire. Provenance: HAND-DERIVED. The root spelling is the Windows UNC form written by hand, and the expected open count follows from the refusal rule alone, not from the implementation. */
import type * as nodeFs from 'node:fs'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { describe, expect, it, vi } from 'vitest'

import { isProjectMapRoot } from '../src/project_map_briefing.js'

/** Every folder the root check tries to open. A UNC open is recorded and then fails at once, so a red run never waits on a host lookup. */
const opened = vi.hoisted(() => ({ paths: [] as string[] }))
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof nodeFs>()
  const opendirSync = (...args: Parameters<typeof actual.opendirSync>): ReturnType<typeof actual.opendirSync> => {
    const target = String(args[0])
    opened.paths.push(target)
    if (target.startsWith('\\\\')) throw new Error('network share not reachable in tests')
    return actual.opendirSync(...args)
  }
  return { ...actual, default: { ...actual, opendirSync }, opendirSync }
})

describe('project map root check', () => {
  it.runIf(process.platform === 'win32')('a UNC share root is refused before its folder is opened', () => {
    opened.paths = []
    expect(isProjectMapRoot('\\\\tg-host\\tg-share\\app')).toBe(false)
    expect(opened.paths).toEqual([])
  })

  it('a local folder is accepted and its folder is opened once', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-maproot-'))
    try {
      opened.paths = []
      expect(isProjectMapRoot(root)).toBe(true)
      expect(opened.paths).toHaveLength(1)
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })
})
