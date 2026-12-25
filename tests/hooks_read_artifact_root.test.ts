import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { makeHookEvent } from './helpers/hook-event.js'
import { preReadHandler } from '../src/hooks_read.js'

// Fixtures are HAND-DERIVED: a checkout with a `.git` marker under a folder named `build`, so the path below the root decides.

let tmpRoot: string
let projectRoot: string

function readEvent(filePath: string) {
  return makeHookEvent({ toolName: 'Read', toolInput: { file_path: filePath }, sessionId: 'w115-c1' })
}

function writeFile(rel: string): string {
  const abs = path.join(projectRoot, rel)
  fs.mkdirSync(path.dirname(abs), { recursive: true })
  fs.writeFileSync(abs, 'package server\n', 'utf8')
  return abs
}

beforeEach(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'w115-c1-'))
  projectRoot = path.join(tmpRoot, 'build', 'proj')
  fs.mkdirSync(path.join(projectRoot, '.git'), { recursive: true })
})

afterEach(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true })
})

describe('build-folder refusal is decided below the project root', () => {
  it('reads source under pkg/ in a checkout whose absolute path names a build folder', () => {
    const file = writeFile('pkg/server/server.go')
    const result = preReadHandler(readEvent(file))
    expect(result.hookType).not.toBe('deny')
  })

  it('still refuses a dist/ bundle inside that same checkout', () => {
    const file = writeFile('dist/bundle.js')
    const result = preReadHandler(readEvent(file))
    expect(result.hookType).toBe('deny')
    if (result.hookType === 'deny') expect(result.message).toContain('Generated/build artifact')
  })

  it('still refuses Go package archives under pkg/<os>_<arch>/', () => {
    const file = writeFile('pkg/linux_amd64/binary')
    const result = preReadHandler(readEvent(file))
    expect(result.hookType).toBe('deny')
  })

})
