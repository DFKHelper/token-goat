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
