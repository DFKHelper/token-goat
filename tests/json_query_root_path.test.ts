import { rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { runCliExitCode } from './helpers/run-cli.js'
import { spyOnWrite, type WriteSpy } from './setup/spy-stdio.js'

const fixture = join(process.cwd(), `.tg-json-root-${process.pid}.json`)
let stdout: string[] = []
let stderr: string[] = []
let stdoutSpy: WriteSpy | undefined
let stderrSpy: WriteSpy | undefined

afterEach(() => {
  stdoutSpy?.mockRestore()
  stderrSpy?.mockRestore()
  stdoutSpy = undefined
  stderrSpy = undefined
  rmSync(fixture, { force: true })
})

async function query(path: string, json = false): Promise<{ code: number | string | undefined; output: string; error: string }> {
  stdout = []
  stderr = []
  stdoutSpy = spyOnWrite(process.stdout, stdout)
  stderrSpy = spyOnWrite(process.stderr, stderr)
  try {
    const args = ['json-query', fixture, path, ...(json ? ['--json'] : [])]
    const code = await runCliExitCode(args)
    return { code, output: stdout.join(''), error: stderr.join('') }
  } finally {
    stdoutSpy.mockRestore()
    stderrSpy.mockRestore()
    stdoutSpy = undefined
    stderrSpy = undefined
  }
}

describe('json-query root path', () => {
  it.each(['$', '.'])('returns the root JSON value for %s', async (path) => {
    const data = { nested: { value: 'kept' }, values: [1, 2, 3] }
    writeFileSync(fixture, JSON.stringify(data))

    const result = await query(path, true)

    expect(result.code).toBe(0)
    expect(result.error).toBe('')
    expect(JSON.parse(result.output)).toEqual(data)
  })

  it('uses a compact JSON outline instead of printing a huge root value', async () => {
    writeFileSync(fixture, JSON.stringify(Array.from({ length: 3000 }, (_, i) => `bulk-value-${i}`)))

    const result = await query('$')

    expect(result.code).toBe(0)
    expect(result.error).toBe('')
    expect(result.output).toContain('array of 3000 elements (string)')
    expect(result.output.length).toBeLessThan(1000)
    expect(result.output).not.toContain('bulk-value-0')
  })
})
