// Regression: replace's not-found error printed the closest file region raw, so a secret line a read masks was shown.
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { CliError } from '../src/cli.js'
import { cmdReplace } from '../src/cli_file_ops.js'
import { spyOnWrite, type WriteSpy } from './setup/spy-stdio.js'

// Provenance: FORMAT-DERIVED (the GitHub token shape ghp_ plus 36 characters, as tests/edit_failure_fenced_context.test.ts uses).
const SECRET = 'ghp_abcdefghijklmnopqrstuvwxyz0123456789'
let dir: string
let spy: WriteSpy

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-replace-mask-'))
  spy = spyOnWrite(process.stdout, [])
})

afterEach(() => {
  spy.mockRestore()
  fs.rmSync(dir, { recursive: true, force: true })
})

function b64(text: string): string {
  return Buffer.from(text).toString('base64')
}

function messageOf(fn: () => void): string {
  try {
    fn()
  } catch (e) {
    if (e instanceof CliError) return e.message
    throw e
  }
  throw new Error('replace did not fail')
}

describe('replace not-found error masks file text', () => {
  it('the closest-match diff never prints a secret line from the file', () => {
    const file = path.join(dir, 'notes.txt')
    fs.writeFileSync(file, `alpha\ntoken = "${SECRET}"\nomega\n`)
    const message = messageOf(() => cmdReplace(file, { oldB64: b64('alpha\ntoken = "other"\nomega\nextra'), newB64: b64('x') }))
    expect(message).toContain('closest match')
    expect(message).not.toContain(SECRET)
  })
})

// Provenance: HAND-DERIVED (an invented password in a name that carries no secret-shaped key, so only the dotenv rule can hide it; file names from isDotenvPath in src/dotenv_redact.ts).
const ENV_VALUE = 'plumtreeforty'

describe('replace not-found error hides the values of an env file', () => {
  for (const name of ['.env', '.envrc', 'prod.env']) {
    it(`never prints a value of ${name} in the closest-match text`, () => {
      const file = path.join(dir, name)
      fs.writeFileSync(file, `ALPHA=1\nDATABASE_PASS=${ENV_VALUE}\nOMEGA=2\n`)
      const message = messageOf(() => cmdReplace(file, { oldB64: b64('ALPHA=1\nDATABASE_PASS=other\nOMEGA=2\nextra'), newB64: b64('x') }))
      expect(message).toContain('closest match')
      expect(message).toContain('DATABASE_PASS')
      expect(message).not.toContain(ENV_VALUE)
    })
  }

  it('hides a value continued from an earlier line when the shown window starts on the continuation', () => {
    const file = path.join(dir, 'prod.env')
    fs.writeFileSync(file, `DATABASE_PASS="first\n${ENV_VALUE}"\nOMEGA=2\nZ=1\n`)
    const message = messageOf(() => cmdReplace(file, { oldB64: b64('nope"\nOMEGA=2'), newB64: b64('x') }))
    expect(message).toContain('closest match at line 2')
    expect(message).not.toContain(ENV_VALUE)
  })

  it('keeps the exact closest-match text of an ordinary source file', () => {
    const file = path.join(dir, 'environment.ts')
    fs.writeFileSync(file, `const a = 1\nconst label = '${ENV_VALUE}'\nconst z = 2\n`)
    const message = messageOf(() => cmdReplace(file, { oldB64: b64('const a = 1\nconst b = 3\nconst z = 2\nextra'), newB64: b64('x') }))
    expect(message).toContain(ENV_VALUE)
  })
})
