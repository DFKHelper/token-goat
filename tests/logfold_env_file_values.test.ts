/** logfold masks the values of a named env file (.env, .envrc, prod.env) the way a read does, leaves an ordinary log as it was, and stdin has no name so it is untouched. Fixture provenance: HAND-DERIVED. The value is an invented one under a key name that carries no secret-shaped pattern, so only the env-file rule can hide it; file names follow isDotenvPath in src/dotenv_redact.ts. */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { cmdLogfold } from '../src/text_logfold.js'

import { captureStdout } from './helpers/capture-stdout.js'

const ENV_VALUE = 'plumtreeforty'
let dir: string

beforeAll(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), 'tg-logfold-env-'))
})

afterAll(() => {
  rmSync(dir, { recursive: true, force: true })
})

function write(name: string, text: string): string {
  const file = path.join(dir, name)
  writeFileSync(file, text)
  return file
}

describe('logfold on a named env file', () => {
  for (const name of ['prod.env', '.envrc', '.env']) {
    it(`masks the values of ${name}, text and --json`, () => {
      const file = write(name, `ALPHA=1\nDATABASE_PASS=${ENV_VALUE}\nOMEGA=2\n`)
      const text = captureStdout(() => { cmdLogfold(file, {}) })
      const json = captureStdout(() => { cmdLogfold(file, { json: true }) })
      expect(text).toContain('DATABASE_PASS')
      expect(text).not.toContain(ENV_VALUE)
      expect(json).not.toContain(ENV_VALUE)
    })
  }

  it('keeps the exact output of an ordinary log that holds the same words', () => {
    const file = write('build.log', `step one\nDATABASE_PASS=${ENV_VALUE}\nstep two\n`)
    const text = captureStdout(() => { cmdLogfold(file, {}) })
    expect(text).toBe(`step one\nDATABASE_PASS=${ENV_VALUE}\nstep two\n`)
  })
})
