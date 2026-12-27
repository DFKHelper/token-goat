// Checks that `trace` keeps the frame that threw for a Node assertion, a Python syntax error and a .NET parse error.

// Fixture provenance: FORMAT-DERIVED, the Node AssertionError layout (message, blank line, stack), the Python SyntaxError frame without `, in`, and the .NET frame without a source location, read off the parsers in src/text_trace.ts.

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { cmdTrace } from '../src/text_trace.js'

import { captureStdout } from './helpers/capture-stdout.js'

let dir: string

type Parsed = { tracebacks: Array<{ exception: string; frames: Array<{ file: string; lineNo: number }> }> }

function run(name: string, text: string): Parsed {
  const file = path.join(dir, name)
  writeFileSync(file, text, 'utf-8')
  const out = captureStdout(() => cmdTrace(file, { json: true }))
  return out.trim() === '' ? { tracebacks: [] } : (JSON.parse(out) as Parsed)
}

beforeAll(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), 'tg-text-frames-'))
})

afterAll(() => {
  rmSync(dir, { recursive: true, force: true })
})

describe('trace keeps the frame that threw', () => {
  it('Node: a blank line between the message and the stack keeps the first frame and the error name', () => {
    const text = [
      'AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:',
      '',
      '1 !== 2',
      '',
      '    at Object.<anonymous> (src/a.js:3:8)',
      '    at Module._compile (node:internal/modules/cjs/loader:1:1)',
      '',
    ].join('\n')
    const t = run('node.txt', text).tracebacks
    expect(t).toHaveLength(1)
    expect(t[0]?.exception).toContain('AssertionError')
    expect(t[0]?.frames[0]?.file).toBe('src/a.js')
  })

  it('Python: a SyntaxError frame with no `, in <name>` is kept', () => {
    const text = [
      'Traceback (most recent call last):',
      '  File "a.py", line 1, in <module>',
      '    import b',
      '  File "b.py", line 3',
      '    x = = 1',
      '        ^',
      'SyntaxError: invalid syntax',
      '',
    ].join('\n')
    const t = run('py.txt', text).tracebacks
    expect(t[0]?.frames.map((f) => f.file)).toEqual(['a.py', 'b.py'])
  })

  it('.NET: a first frame without a line number still yields the block', () => {
    const text = [
      'System.FormatException: Input string was not in a correct format.',
      '   at System.Number.ThrowFormatException(ReadOnlySpan`1 value)',
      '   at System.Int32.Parse(String s)',
      '   at Program.Main() in src/Program.cs:line 3',
      '',
    ].join('\n')
    const t = run('net.txt', text).tracebacks
    expect(t).toHaveLength(1)
    expect(t[0]?.exception).toContain('FormatException')
    expect(t[0]?.frames.map((f) => f.file)).toContain('src/Program.cs')
  })

  it('.NET: a header followed by frames that all lack a location is still not a trace', () => {
    const text = ['Foo.Bar: something', '   at x', '   at y', ''].join('\n')
    expect(run('net2.txt', text).tracebacks).toHaveLength(0)
  })
})
