/** Regression: `stats --hooks --json` printed the text table and ignored --json; the two options are now honoured together. */
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { runStats } from '../src/cli_stats.js'
import { spyOnWrite, type WriteSpy } from './setup/spy-stdio.js'

let home: string
let stdout: string[]
let spy: WriteSpy

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-stats-hooks-json-'))
  stdout = []
  spy = spyOnWrite(process.stdout, stdout)
})

afterEach(() => {
  spy.mockRestore()
  fs.rmSync(home, { recursive: true, force: true })
})

describe('stats --hooks --json', () => {
  it('prints the latency rows as one JSON document', () => {
    runStats({ hooks: true, json: true, homeDir: home })
    const text = stdout.join('')
    // HAND-DERIVED: a fresh home has no hook rows, so the list is empty and the document still parses.
    const parsed = JSON.parse(text) as { hook_latency: unknown[]; lock_holder_marks: unknown }
    expect(parsed.hook_latency).toEqual([])
    expect(parsed.lock_holder_marks).toBeDefined()
  })

  it('without --json still prints the text view', () => {
    runStats({ hooks: true, homeDir: home })
    expect(() => JSON.parse(stdout.join(''))).toThrow()
  })
})
