/** `answer "tests for <name>"` must not silently pick the first file by path when a bare name is defined in several non-test files: it refuses as ambiguous and lists one runnable command per file, while a name defined once in source and again in a test file still answers for the source file. Provenance: HAND-DERIVED. The fixtures are one-line TypeScript files whose definitions follow from the source text alone; they are driven through real indexing and the real router. */
import { rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

import { describe, expect, it } from 'vitest'

import { runAnswer } from '../src/answer_router.js'
import { indexFileSync } from '../src/parser.js'
import { normalizePath } from '../src/paths.js'
import { captureStdout } from './helpers/capture-stdout.js'

function ask(question: string): { out: string; err: string; code: number } {
  let err = ''
  const origErr = process.stderr.write.bind(process.stderr)
  process.stderr.write = ((chunk: string | Uint8Array): boolean => {
    if (typeof chunk === 'string') err += chunk
    return true
  }) as typeof process.stderr.write
  let code = -1
  const out = captureStdout(() => {
    try {
      code = runAnswer({ question })
    } finally {
      process.stderr.write = origErr
    }
  })
  return { out, err, code }
}

describe('answer tests-for on a name defined in several files', () => {
  it('refuses with one command per non-test file, and answers for the sole source file when the other copy is a test', () => {
    const a = join(resolve('.'), '.tg-w288-shared-a.ts')
    const b = join(resolve('.'), '.tg-w288-shared-b.ts')
    const c = join(resolve('.'), '.tg-w288-shared-c.ts')
    const t = join(resolve('tests'), '.tg-w288-shared.test.ts')
    const solo = join(resolve('.'), '.tg-w288-solo.ts')
    const soloTest = join(resolve('tests'), '.tg-w288-solo.test.ts')
    try {
      writeFileSync(a, 'export function zzW288Shared(): number {\n  return 1\n}\n')
      writeFileSync(b, 'export function zzW288Shared(): number {\n  return 2\n}\n')
      writeFileSync(c, 'export function zzW288Shared(): number {\n  return 4\n}\n')
      writeFileSync(t, 'export function zzW288Shared(): number {\n  return 3\n}\n')
      writeFileSync(solo, 'export function zzW288Solo(): number {\n  return 1\n}\n')
      writeFileSync(soloTest, 'export function zzW288Solo(): number {\n  return 2\n}\n')
      for (const f of [a, b, c, t, solo, soloTest]) indexFileSync(normalizePath(f))

      const shared = ask('tests for zzW288Shared')
      expect(shared.code).toBe(1)
      expect(shared.out).toBe('')
      expect(shared.err.trim()).toBe(
        'token-goat: cannot answer deterministically: "zzW288Shared" has 3 definitions in this project (.tg-w288-shared-a.ts, .tg-w288-shared-b.ts, .tg-w288-shared-c.ts); try: token-goat answer "tests for .tg-w288-shared-a.ts"; or: token-goat answer "tests for .tg-w288-shared-b.ts"; or: token-goat answer "tests for .tg-w288-shared-c.ts"; or: token-goat search "zzW288Shared" -p',
      )

      const one = ask('tests for zzW288Solo')
      expect(one.err).not.toContain('definitions')
      expect(one.out.split('\n')[0]).toBe('via: token-goat test-for .tg-w288-solo.ts')
    } finally {
      for (const f of [a, b, c, t, solo, soloTest]) rmSync(f, { force: true })
    }
  })
})
