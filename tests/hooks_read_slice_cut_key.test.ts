/** The snapshot diff served by the read hooks never shows a line from inside a private key whose start marker sits in unchanged lines. Provenance: HAND-DERIVED; the marker line is built from parts. loadSnapshotDiff is the one function both the Claude Code and the Copilot CLI read paths call (tests/hooks_read.test.ts drives each host's payload shape into it), so the rows run it directly. */
import * as fs from 'node:fs'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { loadSnapshotDiff } from '../src/hooks_read_slice.js'
import { normalizePath } from '../src/paths.js'
import { store as snapshotStore } from '../src/snapshots.js'

const START = '-----BEGIN RSA PRIVATE ' + 'KEY-----'
const BODY_OLD = 'MIIBOgIBAAJBAKj34GkxFhD90vcNLYLInFEX6Ppy1tPf9Cnzj4p4WGeKLs1Pt8Qu'
const BODY_NEW = 'QQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQ'

let dir = ''
afterEach(() => {
  if (dir !== '') rmSync(dir, { recursive: true, force: true })
  dir = ''
})

function setup(before: string[], after: string[], session: string): string {
  dir = mkdtempSync(join(tmpdir(), 'tg-snapkey-'))
  const p = join(dir, 'notes.md')
  fs.writeFileSync(p, before.join('\n') + '\n')
  snapshotStore(session, p, Buffer.from(before.join('\n') + '\n'))
  fs.writeFileSync(p, after.join('\n') + '\n')
  return p
}

describe('loadSnapshotDiff: a changed line inside a cut key', () => {
  for (const host of ['claude-code', 'copilot-cli']) {
    it(`does not show the changed key body line (${host})`, () => {
      const head = ['# notes', 'intro', START]
      const p = setup([...head, BODY_OLD, 'tail line'], [...head, BODY_NEW, 'tail line'], `sess-snapkey-${host}`)
      const diff = loadSnapshotDiff(`sess-snapkey-${host}`, normalizePath(p), 'notes.md')
      const shown = diff.kind === 'diff' ? diff.diff : ''
      expect(shown).not.toContain(BODY_NEW)
      expect(shown).not.toContain(BODY_OLD)
    })

    it(`still shows an ordinary change as a diff (${host})`, () => {
      const p = setup(['# notes', 'alpha', 'beta'], ['# notes', 'alpha', 'gamma'], `sess-snapplain-${host}`)
      const diff = loadSnapshotDiff(`sess-snapplain-${host}`, normalizePath(p), 'notes.md')
      expect(diff.kind).toBe('diff')
      if (diff.kind === 'diff') {
        expect(diff.diff).toContain('+gamma')
        expect(diff.diff).toContain('-beta')
      }
    })
  }
})
