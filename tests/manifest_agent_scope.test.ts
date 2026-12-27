import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { preCompactHandler } from '../src/hooks_compact.js'
import { buildRecoveryManifest, manifestPrintedPaths } from '../src/manifest.js'
import { buildEvent } from '../src/relay.js'
import { clearModuleCaches } from '../src/reset.js'
import { recordFileEdit, recordFileRead } from '../src/session.js'
import { loadSessionState, saveSessionState } from '../src/session_store.js'
import { normalizePath } from '../src/paths.js'

// A project-shaped path outside the OS temp root, which the manifest treats as noise. Payload shapes: relay.ts::buildEvent (FORMAT-DERIVED).
const ROOT = `${path.parse(os.tmpdir()).root.split(path.sep).join('/')}tg-fixture-project/src`
const SID = 'manifest-scope-session'
const mainFile = `${ROOT}/main-only.ts`
const aFile = `${ROOT}/agent-a-only.ts`
const bFile = `${ROOT}/agent-b-only.ts`

/** Saves one edit and one read under `key`, as a separate hook process would. */
function seed(key: string, edited: string, read: string): void {
  clearModuleCaches()
  loadSessionState(key)
  recordFileEdit(edited)
  recordFileRead(read)
  saveSessionState(key)
}

function contextOf(payload: Record<string, unknown>): string {
  clearModuleCaches()
  loadSessionState(payload['agent_id'] === undefined ? SID : `${SID}:agent:${String(payload['agent_id'])}`)
  const out = preCompactHandler(buildEvent('pre_compact', payload))
  return out.hookType === 'context' ? out.context : ''
}

describe('a compaction manifest holds only the compacting agent\'s own work', () => {
  beforeEach(() => {
    seed(SID, mainFile, `${ROOT}/main-read.ts`)
    seed(`${SID}:agent:agent-a`, aFile, `${ROOT}/a-read.ts`)
    seed(`${SID}:agent:agent-b`, bFile, `${ROOT}/b-read.ts`)
  })
  afterEach(() => clearModuleCaches())

  it('a subagent manifest lists its own edits and reads and none of the main thread\'s or a sibling\'s', () => {
    const text = contextOf({ session_id: SID, agent_id: 'agent-a' })
    expect(text).toContain(normalizePath(aFile))
    expect(text).toContain(normalizePath(`${ROOT}/a-read.ts`))
    expect(text).not.toContain('main-only.ts')
    expect(text).not.toContain('main-read.ts')
    expect(text).not.toContain('agent-b-only.ts')
    expect(text).not.toContain('b-read.ts')
  })

  it('the main-thread manifest still merges every agent', () => {
    const text = contextOf({ session_id: SID })
    for (const name of ['main-only.ts', 'agent-a-only.ts', 'agent-b-only.ts', 'a-read.ts', 'b-read.ts']) expect(text).toContain(name)
  })

  it('the recovery manifest and the survival sample follow the same scope', () => {
    clearModuleCaches()
    loadSessionState(`${SID}:agent:agent-a`)
    const recovery = buildRecoveryManifest(SID, undefined, undefined, { ownOnly: true })
    expect(recovery).toContain('agent-a-only.ts')
    expect(recovery).not.toContain('main-only.ts')
    expect(recovery).not.toContain('agent-b-only.ts')
    const sample = manifestPrintedPaths(SID, 64, undefined, undefined, { ownOnly: true })
    expect(sample.some((p) => p.endsWith('agent-a-only.ts'))).toBe(true)
    expect(sample.some((p) => p.endsWith('main-only.ts') || p.endsWith('agent-b-only.ts'))).toBe(false)
  })
})
