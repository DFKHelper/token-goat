// Checks that `trace` keeps only the project's own frames of a Java stack, judged by the indexed files and not by the bare file name a frame holds.

// Fixture provenance: HAND-DERIVED from the JDK stack layout `at <class>.<method>(<File>.java:<line>)`, where an inner class is written `Outer$Inner` and the frame names the outer file; the index is built by the real indexer from files written here.

import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { indexFileSync } from '../src/parser.js'
import { normalizePath } from '../src/paths.js'
import { cmdTrace } from '../src/text_trace.js'

import { captureStdout } from './helpers/capture-stdout.js'

let root: string
let origCwd: string

type Parsed = { tracebacks: Array<{ exception: string; frames: Array<{ file: string; func: string }> }> }

beforeEach(() => {
  root = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), 'tg-jvm-frames-')))
  origCwd = process.cwd()
  process.chdir(root)
})

afterEach(() => {
  process.chdir(origCwd)
  rmSync(root, { recursive: true, force: true })
})

function indexJava(rel: string, text: string): void {
  const file = path.join(root, rel)
  mkdirSync(path.dirname(file), { recursive: true })
  writeFileSync(file, text, 'utf-8')
  indexFileSync(normalizePath(file))
}

function funcsKept(lines: string[]): string[] {
  const file = path.join(root, 'trace.txt')
  writeFileSync(file, lines.join('\n') + '\n', 'utf-8')
  const out = captureStdout(() => cmdTrace(file, { json: true }))
  return (JSON.parse(out) as Parsed).tracebacks[0]?.frames.map((f) => f.func) ?? []
}

describe('trace on a Java stack', () => {
  it('drops library frames and keeps the frames of indexed project files, an inner class included', () => {
    indexJava('src/main/java/com/acme/OrderService.java', 'package com.acme;\npublic class OrderService {\n  void place() {}\n}\n')
    const kept = funcsKept([
      'java.lang.IllegalStateException: bad order',
      '    at com.acme.OrderService$Inner.run(OrderService.java:20)',
      '    at org.springframework.web.Handler.handle(Handler.java:10)',
      '    at org.hibernate.Session.get(Session.java:5)',
      '    at com.acme.OrderService.place(OrderService.java:12)',
      '    at org.other.OrderService.place(OrderService.java:3)',
    ])
    expect(kept).toEqual(['com.acme.OrderService$Inner.run', 'com.acme.OrderService.place'])
  })

  it('keeps every frame when none of them is an indexed project file', () => {
    indexJava('src/main/java/com/acme/Other.java', 'package com.acme;\npublic class Other {\n}\n')
    const kept = funcsKept([
      'java.lang.IllegalStateException: bad order',
      '    at org.springframework.web.Handler.handle(Handler.java:10)',
      '    at org.hibernate.Session.get(Session.java:5)',
    ])
    expect(kept).toEqual(['org.springframework.web.Handler.handle', 'org.hibernate.Session.get'])
  })
})
