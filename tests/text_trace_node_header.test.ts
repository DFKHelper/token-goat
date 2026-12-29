// Checks that `trace` names the real error, not the location line Node prints above an uncaught one.

// Fixture provenance: the first two stacks are CAPTURE, the stderr of `node a.mjs` and `node a.cjs` (Node v26.13.1, Windows) running `function f(){ throw new TypeError('boom') }` then `f()`, with the folder shortened to C:/app. The others are HAND-DERIVED from the Node layout (a `node:internal` location line, a log line above an error, a JVM stack above a Node stack).

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { cmdTrace } from '../src/text_trace.js'

import { captureStdout } from './helpers/capture-stdout.js'

let dir: string

type Parsed = { tracebacks: Array<{ exception: string; frames: Array<{ file: string; lineNo: number }> }> }

function run(name: string, text: string[]): Parsed['tracebacks'] {
  const file = path.join(dir, name)
  writeFileSync(file, text.join('\n') + '\n', 'utf-8')
  const out = captureStdout(() => cmdTrace(file, { json: true }))
  return out.trim() === '' ? [] : (JSON.parse(out) as Parsed).tracebacks
}

beforeAll(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), 'tg-node-header-'))
})

afterAll(() => {
  rmSync(dir, { recursive: true, force: true })
})

describe('trace keeps the real Node error above a location line', () => {
  it('ESM: a file:/// location line above the error does not become the exception', () => {
    const t = run('esm.txt', [
      'file:///C:/app/a.mjs:1',
      "function f(){ throw new TypeError('boom') }",
      '                    ^',
      '',
      'TypeError: boom',
      '    at f (file:///C:/app/a.mjs:1:21)',
      '    at file:///C:/app/a.mjs:2:1',
      '    at ModuleJob.run (node:internal/modules/esm/module_job:569:25)',
      '    at async node:internal/modules/esm/loader:650:26',
      '',
      'Node.js v26.13.1',
    ])
    expect(t).toHaveLength(1)
    expect(t[0]?.exception).toBe('TypeError: boom')
  })

  it('CJS: a drive-path location line above the error does not become the exception', () => {
    const t = run('cjs.txt', [
      'C:\\app\\a.cjs:1',
      "function f(){ throw new TypeError('boom') }",
      '              ^',
      '',
      'TypeError: boom',
      '    at f (C:\\app\\a.cjs:1:21)',
      '    at Object.<anonymous> (C:\\app\\a.cjs:2:1)',
      '    at Module._compile (node:internal/modules/cjs/loader:1968:14)',
      '',
      'Node.js v26.13.1',
    ])
    expect(t).toHaveLength(1)
    expect(t[0]?.exception).toBe('TypeError: boom')
  })

  it('a node:internal location line above the error does not become the exception', () => {
    const t = run('internal.txt', [
      'node:internal/modules/cjs/loader:1210',
      '  throw err;',
      '  ^',
      '',
      "Error: Cannot find module '/app/x.js'",
      '    at Module._resolveFilename (node:internal/modules/cjs/loader:1207:15)',
      '    at Module._load (node:internal/modules/cjs/loader:1038:27)',
    ])
    expect(t).toHaveLength(1)
    expect(t[0]?.exception).toBe("Error: Cannot find module '/app/x.js'")
  })

  it('a log line above the stack does not become the exception', () => {
    const t = run('log.txt', [
      'INFO: starting',
      'Error: connect ECONNREFUSED 127.0.0.1:5432',
      '    at TCPConnectWrap.afterConnect [as oncomplete] (node:net:1555:16)',
      '    at connect (src/db.js:10:3)',
    ])
    expect(t).toHaveLength(1)
    expect(t[0]?.exception).toBe('Error: connect ECONNREFUSED 127.0.0.1:5432')
  })

  it('an error whose message ends in host:port stays the header', () => {
    const t = run('port.txt', [
      'Error: connect ECONNREFUSED 127.0.0.1:5432',
      '    at connect (src/db.js:10:3)',
    ])
    expect(t[0]?.exception).toBe('Error: connect ECONNREFUSED 127.0.0.1:5432')
  })

  it('a Java stack just above a Node stack keeps its frames and its own block', () => {
    const t = run('mixed.txt', [
      'java.lang.IllegalStateException: bad',
      '    at com.acme.A.run(A.java:3)',
      '    at com.acme.A.main(A.java:9)',
      'TypeError: boom',
      '    at f (src/a.js:1:21)',
    ])
    expect(t).toHaveLength(2)
    expect(t[0]?.exception).toBe('java.lang.IllegalStateException: bad')
    expect(t[0]?.frames.map((f) => f.file)).toEqual(['A.java', 'A.java'])
    expect(t[1]?.exception).toBe('TypeError: boom')
    expect(t[1]?.frames[0]?.file).toBe('src/a.js')
  })
})
