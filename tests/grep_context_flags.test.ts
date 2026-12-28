import { rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { runCliExitCode } from './helpers/run-cli.js'
import { spyOnWrite, type WriteSpy } from './setup/spy-stdio.js'

const fixture = join(process.cwd(), `.tg-grep-context-${process.pid}.txt`)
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

describe('grep context flags', () => {
  it('accepts -n and independently forwards -A and -B', async () => {
    writeFileSync(fixture, 'first\nbefore1\nbefore2\nneedle\nafter1\nafter2\nlast\n')
    stdout = []
    stderr = []
    stdoutSpy = spyOnWrite(process.stdout, stdout)
    stderrSpy = spyOnWrite(process.stderr, stderr)

    const code = await runCliExitCode(['grep', 'needle', fixture, '-n', '-A', '1', '-B', '2'])
    const output = stdout.join('')

    expect(code).toBe(0)
    expect(stderr.join('')).toBe('')
    expect(output).toContain('before1')
    expect(output).toContain('before2')
    expect(output).toContain('needle')
    expect(output).toContain('after1')
    expect(output).not.toContain('first')
    expect(output).not.toContain('after2')
    expect(output).not.toContain('last')
    expect(output).toMatch(/(?:^|[\r\n])(?:[^\r\n]*[:-])?4[:-] needle/)
  })
})
