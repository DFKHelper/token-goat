import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { cmdLogfold } from '../src/text_commands.js'
import { captureStdout } from './helpers/capture-stdout.js'

// Provenance: FORMAT-DERIVED. The progress rows follow pip's "Collecting"/"Downloading" lines and cargo's "Compiling"/"Downloading"/"Updating" status lines (pip docs, The Cargo Book); the failure rows are made-up lines of the same leading-word shape that name a failure.
let dir = ''
let log = ''
const LINES = ['  Collecting requests', '  Downloading requests-2.0.whl (1 MB)', '  Downloading urllib3-9.9.whl failed: connection reset by peer', '   Compiling foo v0.1.0', '    Updating crates.io index', '    Updating git repository: error: unable to resolve host', 'ERROR: Could not find a version', 'done']

beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-logfold-keep-'))
  log = path.join(dir, 'build.log')
  fs.writeFileSync(log, LINES.join('\n') + '\n')
})

afterAll(() => {
  fs.rmSync(dir, { recursive: true, force: true })
})

function run(opts: Parameters<typeof cmdLogfold>[1]): { out: string; err: string } {
  let err = ''
  const origErr = process.stderr.write.bind(process.stderr)
  process.stderr.write = ((chunk: string | Uint8Array): boolean => {
    if (typeof chunk === 'string') err += chunk
    return true
  }) as typeof process.stderr.write
  try {
    const out = captureStdout(() => {
      cmdLogfold(log, opts)
    })
    return { out, err }
  } finally {
    process.stderr.write = origErr
  }
}

describe('logfold progress filters', () => {
  it('keeps a progress-shaped line that names a failure and says how many lines it dropped', () => {
    const { out, err } = run({})
    expect(out).toContain('urllib3-9.9.whl failed: connection reset by peer')
    expect(out).toContain('unable to resolve host')
    expect(out).toContain('ERROR: Could not find a version')
    expect(out).not.toContain('Collecting requests')
    expect(out).not.toContain('Compiling foo')
    expect(err).toContain('Dropped 4 progress lines')
  })

  it('reports the dropped count in --json', () => {
    const { out } = run({ json: true })
    expect(JSON.parse(out).droppedLines).toBe(4)
  })
})
