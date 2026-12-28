// Fixture provenance: HAND-DERIVED. The hex id and the test names are invented to the shapes git (40, 64 hex) and Go/Rust/JUnit style test names take; no real key.
import fs from 'node:fs'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { redactReadText } from '../src/fence_cap.js'
import { maskSignature } from '../src/failures.js'
import { loadEntries, memoryPath, setEntry } from '../src/project_memory.js'
import { UNTRUSTED_FILE_TAG } from '../src/injection_scan.js'
import { fenceFieldIfMatched } from '../src/untrusted_fence.js'

const COMMIT = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678'
const SHA256 = 'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90'
const TEST_NAME = 'TestParseConfigHandlesEmptyInputAndReturnsDefaultsOK'
const BENCH_NAME = 'BenchmarkEncodeLargePayloadWithCompressionEnabled'
const MIXED_WITH_SLASH = 'aB3dE5fG7hI9jK1lM3nO5pQ7rS9tU1vW3xY5z+/A'
const MIXED_LETTERS = 'QmKyTrLpXzWvNsCfHjGaDuEbYtRiOeMkQmKyTrLp'

let hash = ''

beforeEach(() => {
  hash = `wv${Math.random().toString(16).slice(2, 12)}`
})

afterEach(() => {
  fs.rmSync(memoryPath(hash), { force: true })
})

describe('a whole value that is an identifier stays readable', () => {
  it('fixtures have the lengths the rule names', () => {
    expect(COMMIT).toHaveLength(40)
    expect(SHA256).toHaveLength(64)
    expect(MIXED_WITH_SLASH).toHaveLength(40)
    expect(MIXED_LETTERS).toHaveLength(40)
  })

  it('a failure signature keeps a commit id and a test name', () => {
    expect(maskSignature(COMMIT)).toBe(COMMIT)
    expect(maskSignature(SHA256)).toBe(SHA256)
    expect(maskSignature(TEST_NAME)).toBe(TEST_NAME)
    expect(maskSignature(BENCH_NAME)).toBe(BENCH_NAME)
  })

  it('a json field keeps a commit id and a test name', () => {
    expect(fenceFieldIfMatched(COMMIT, UNTRUSTED_FILE_TAG)).toBe(COMMIT)
    expect(fenceFieldIfMatched(TEST_NAME, UNTRUSTED_FILE_TAG)).toBe(TEST_NAME)
  })

  it('a note stores and lists a commit id and a test name', () => {
    setEntry(hash, 'fixed_in', COMMIT)
    setEntry(hash, 'flaky', TEST_NAME)
    const entries = loadEntries(hash)
    expect(entries.fixed_in).toBe(COMMIT)
    expect(entries.flaky).toBe(TEST_NAME)
  })
})

describe('what still hides', () => {
  it('a whole value that is a bare mixed-case key body is still hidden', () => {
    expect(maskSignature(MIXED_WITH_SLASH)).not.toContain(MIXED_WITH_SLASH)
    expect(maskSignature(MIXED_LETTERS)).not.toContain(MIXED_LETTERS)
    setEntry(hash, 'k', MIXED_WITH_SLASH)
    expect(loadEntries(hash).k).not.toContain(MIXED_WITH_SLASH)
  })

  it('a file window that is only a hex id is still hidden', () => {
    expect(redactReadText(COMMIT)).not.toContain(COMMIT)
    expect(redactReadText(TEST_NAME)).not.toContain(TEST_NAME)
  })
})

describe('note set reports the value it replaced masked', () => {
  it('an older note stored before masking existed is not echoed back', () => {
    const file = memoryPath(hash)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, 'old = "password=hunter2plainvalue"\n')
    const { previous } = setEntry(hash, 'old', 'fresh value')
    expect(previous).toBeDefined()
    expect(previous).not.toContain('hunter2plainvalue')
  })

  it('an ordinary replaced value is reported as it was', () => {
    setEntry(hash, 'plain', 'the first note')
    expect(setEntry(hash, 'plain', 'the second note').previous).toBe('the first note')
  })
})
