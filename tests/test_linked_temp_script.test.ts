import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { parseArgs } from '../scripts/test-linked-temp.mjs'

// Provenance: HAND-DERIVED. The expected values follow from the documented usage of scripts/test-linked-temp.mjs, not from its matcher.
const SCRIPT = path.resolve(__dirname, '..', 'scripts', 'test-linked-temp.mjs')

describe('scripts/test-linked-temp.mjs', () => {
  it('--print-env reaches the temp folder through a link and removes everything it made', () => {
    const run = spawnSync(process.execPath, [SCRIPT, '--print-env'], { encoding: 'utf8', timeout: 60000, windowsHide: true })
    expect(run.status).toBe(0)
    const out = Object.fromEntries(run.stdout.trim().split(/\r?\n/).map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]))
    expect(out['linked']).toBe('true')
    expect(out['temp']).not.toBe(out['real'])
    expect(fs.existsSync(path.dirname(out['temp']!))).toBe(false)
  })

  it('reads files, the worker count and the print flag from the arguments', () => {
    expect(parseArgs(['tests/a.test.ts', '--max-workers', '3', 'tests/b.test.ts', '--print-env'])).toEqual({ files: ['tests/a.test.ts', 'tests/b.test.ts'], maxWorkers: 3, printEnv: true })
    expect(parseArgs([])).toEqual({ files: [], maxWorkers: 2, printEnv: false })
    expect(() => parseArgs(['--max-workers', '0'])).toThrow()
  })
})
