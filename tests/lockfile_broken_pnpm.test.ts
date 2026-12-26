/** Case 4: a pnpm-lock.yaml that does not parse was read as a lock with zero packages, so `lockdeps` on a broken lock reported an empty dependency list instead of a failure. Fixture provenance: HAND-DERIVED. The broken document is an unterminated flow mapping written here, not captured from pnpm; the assertion is that a broken lock is not reported as a clean empty one. */
import { describe, expect, it, beforeEach, afterEach } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { parseLockFile } from '../src/text_commands.js'

describe('parseLockFile on a broken pnpm lock (Case 4)', () => {
  let dir: string

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-broken-pnpm-'))
  })

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true })
  })

  it('refuses a pnpm-lock.yaml that does not parse instead of returning zero packages', () => {
    const lock = path.join(dir, 'pnpm-lock.yaml')
    fs.writeFileSync(lock, 'lockfileVersion: 9.0\npackages:\n  foo@1.0.0: { resolution: {integrity: sha512-x\n', 'utf8')
    expect(() => parseLockFile(lock)).toThrow(/pnpm-lock\.yaml/)
  })
})
