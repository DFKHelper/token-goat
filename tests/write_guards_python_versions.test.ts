// Fixture provenance: FORMAT-DERIVED -- the checker script's own JSON line (line, column, token, message, version) as printed by PYTHON_AST_SCRIPT in src/write_guards.ts; the interpreter spawn is stubbed, so no Python runs. The source line is HAND-DERIVED: a match statement is a syntax error before Python 3.10 (https://docs.python.org/3/whatsnew/3.10.html, PEP 634).
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { findSyntaxError } from '../src/write_guards.js'

interface Answer {
  status?: number
  stdout?: string
  error?: { code: string }
}

const spawned = vi.hoisted(() => [] as Array<{ command: string; timeout: number | undefined }>)
const answers = vi.hoisted(() => [] as Array<{ status?: number; stdout?: string; error?: { code: string } }>)

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>()
  return {
    ...actual,
    spawnSync: (command: string, _args: readonly string[], options: { timeout?: number }) => {
      spawned.push({ command, timeout: options.timeout })
      const next = answers.shift() ?? { status: 0, stdout: '' }
      return { status: next.status ?? 0, stdout: next.stdout ?? '', stderr: '', error: next.error }
    },
  }
})

const SOURCE = 'match command:\n    case "go":\n        run()\n'

function reports(version: string): Answer {
  return { status: 1, stdout: JSON.stringify({ line: 1, column: 7, token: 'c', message: 'invalid syntax', version }) }
}
const ACCEPTS: Answer = { status: 0, stdout: '' }
const MISSING: Answer = { error: { code: 'ENOENT' } }

describe('a Python syntax error is refused only when every interpreter tried reports it', () => {
  beforeEach(() => {
    spawned.length = 0
    answers.length = 0
  })

  it('lets the write pass when the first interpreter is older than the syntax and the next accepts it', () => {
    answers.push(reports('3.9.18'), ACCEPTS)
    expect(findSyntaxError('/proj/a.py', SOURCE)).toBeNull()
    expect(spawned).toHaveLength(2)
  })

  it('refuses when both interpreters report the error, and names each version and what to do', () => {
    answers.push(reports('3.9.18'), reports('3.8.10'))
    const issue = findSyntaxError('/proj/a.py', SOURCE)
    expect(issue).not.toBeNull()
    expect(issue?.message).toContain('invalid syntax')
    expect(issue?.message).toContain('Python 3.9.18')
    expect(issue?.message).toContain('Python 3.8.10')
    expect(issue?.message).toMatch(/check the file with the Python it targets/)
  })

  it('refuses on the one interpreter there is, naming its version', () => {
    answers.push(reports('3.9.18'), MISSING, MISSING)
    const issue = findSyntaxError('/proj/a.py', SOURCE)
    expect(issue?.message).toContain('Python 3.9.18')
  })

  it('starts one interpreter, not two, when the first accepts the file', () => {
    answers.push(ACCEPTS)
    expect(findSyntaxError('/proj/a.py', 'x = 1\n')).toBeNull()
    expect(spawned).toHaveLength(1)
  })

  it('does not count an interpreter that fails to start as an error report', () => {
    answers.push(MISSING, ACCEPTS)
    expect(findSyntaxError('/proj/a.py', SOURCE)).toBeNull()
    answers.push(MISSING, reports('3.12.1'), MISSING)
    expect(findSyntaxError('/proj/a.py', SOURCE)?.message).toContain('Python 3.12.1')
  })

  it('reads at most two interpreters that report, and keeps the one time limit for the whole check', () => {
    answers.push(reports('3.9.18'), reports('3.8.10'), reports('3.7.9'))
    expect(findSyntaxError('/proj/a.py', SOURCE)).not.toBeNull()
    expect(spawned).toHaveLength(2)
    for (const start of spawned) {
      expect(start.timeout).toBeGreaterThan(0)
      expect(start.timeout).toBeLessThanOrEqual(5000)
    }
  })

  // Provenance: FORMAT-DERIVED -- ETIMEDOUT is the spawnSync error code for a child that outlived its timeout (src/cli_doctor.ts tests the same code); the answer is stubbed, no Python runs.
  it('gives null and asks no further interpreter when the first one ends at the time limit', () => {
    answers.push({ error: { code: 'ETIMEDOUT' } }, reports('3.9.18'))
    expect(findSyntaxError('/proj/a.py', SOURCE)).toBeNull()
    expect(spawned).toHaveLength(1)
  })

  // Provenance: FORMAT-DERIVED -- the same ETIMEDOUT code as above, reached after a first interpreter that reported the syntax error.
  it('gives null when the first interpreter reports the error and the next ends at the time limit', () => {
    answers.push(reports('3.9.18'), { error: { code: 'ETIMEDOUT' } })
    expect(findSyntaxError('/proj/a.py', SOURCE)).toBeNull()
    expect(spawned).toHaveLength(2)
  })
})
