/** callers, call-chain and impact index the file a file::name spec names before looking the symbol up, so a function added after the file was indexed is found instead of reported as not in its file. Driven through the real commands against a real index. */
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { runCallChain, runCallers, runImpact } from '../src/graph_commands.js'
import { indexFileSync } from '../src/parser.js'
import { normalizePath } from '../src/paths.js'

interface Run { code: number; stdout: string; stderr: string }

function capture(fn: () => number): Run {
  let stdout = ''
  let stderr = ''
  const outSpy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => {
    stdout += String(chunk)
    return true
  })
  const errSpy = vi.spyOn(process.stderr, 'write').mockImplementation((chunk: unknown) => {
    stderr += String(chunk)
    return true
  })
  try {
    return { code: fn(), stdout, stderr }
  } finally {
    outSpy.mockRestore()
    errSpy.mockRestore()
  }
}

describe('graph commands index the named file before answering', () => {
  let root: string
  let file: string
  let cwdSpy: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'tg-graph-heal-'))
    cwdSpy = vi.spyOn(process, 'cwd').mockReturnValue(root)
    file = normalizePath(join(root, 'mod.js'))
    // HAND-DERIVED: the file is indexed with one function, then rewritten on disk with a second function and a caller of it, so the index is behind the file the way an edit between index runs leaves it.
    writeFileSync(file, 'function wbOld478() { return 1 }\n')
    indexFileSync(file)
    writeFileSync(file, 'function wbOld478() { return 1 }\nfunction wbNew478() { return 2 }\nfunction wbUse478() { return wbNew478() }\n')
  })

  afterEach(() => {
    cwdSpy.mockRestore()
    rmSync(root, { recursive: true, force: true })
  })

  it('callers finds a function added after the file was indexed', () => {
    const run = capture(() => runCallers({ symbol: `${file}::wbNew478`, json: true }))
    expect(run.stderr).not.toMatch(/not found/)
    expect(run.code).toBe(0)
    expect(run.stdout).toContain('wbUse478')
  })

  it('call-chain finds a function added after the file was indexed', () => {
    const run = capture(() => runCallChain({ symbol: `${file}::wbUse478`, json: true }))
    expect(run.stderr).not.toMatch(/not found/)
    expect(run.code).toBe(0)
  })

  it('impact finds a function added after the file was indexed', () => {
    const run = capture(() => runImpact({ symbol: `${file}::wbNew478`, json: true }))
    expect(run.stderr).not.toMatch(/not found/)
    expect(run.code).toBe(0)
    expect(run.stdout).toContain('wbUse478')
  })
})
