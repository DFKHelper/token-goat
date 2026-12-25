// Provenance: HAND-DERIVED (the chain is typed from the case: each anchor aliases the one below it twice; the bound is the 16 KB the large-output rule already uses).
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { runYamlQuery } from '../src/read_structured_data.js'

const LEAF = 'x'.repeat(300)
const PRINT_LIMIT_BYTES = 16 * 1024

// Seven anchors deep: l7 expands to 2^7 copies of the 300-byte leaf, about 38 KB as written out.
function aliasChain(depth: number): string {
  const lines = ['l0: &l0', `  k: ${LEAF}`]
  for (let i = 1; i <= depth; i++) {
    lines.push(`l${i}: &l${i}`, `  a: *l${i - 1}`, `  b: *l${i - 1}`)
  }
  return `${lines.join('\n')}\n`
}

function capture(fn: () => void): { stdout: string; stderr: string } {
  let stdout = ''
  let stderr = ''
  const origOut = process.stdout.write.bind(process.stdout)
  const origErr = process.stderr.write.bind(process.stderr)
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  ;(process.stdout as any).write = (s: string) => {
    stdout += s
    return true
  }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  ;(process.stderr as any).write = (s: string) => {
    stderr += s
    return true
  }
  try {
    fn()
  } finally {
    process.stdout.write = origOut
    process.stderr.write = origErr
  }
  return { stdout, stderr }
}

describe('yaml-query bounds a print of a shared anchor the way it bounds a large document', () => {
  let tempDir: string
  let file: string
  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-yaml-alias-print-'))
    file = path.join(tempDir, 'chain.yaml')
    fs.writeFileSync(file, aliasChain(7))
  })
  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true })
  })

  it('cuts a sub-path print that expands an alias past the limit, and names how to query a key', () => {
    const { stdout } = capture(() => {
      runYamlQuery({ file, path: 'l7' })
    })
    expect(Buffer.byteLength(stdout, 'utf8')).toBeLessThanOrEqual(PRINT_LIMIT_BYTES)
    expect(stdout).toContain('a: object')
    expect(stdout).toContain('yaml-query')
    expect(stdout).toContain('l7.<key>')
  })

  it('cuts the whole-document print at seven levels as well, by output size', () => {
    const { stdout } = capture(() => {
      runYamlQuery({ file, path: '$' })
    })
    expect(Buffer.byteLength(stdout, 'utf8')).toBeLessThanOrEqual(PRINT_LIMIT_BYTES + 512)
    expect(stdout).toContain('l0: object (1)')
    expect(stdout).toContain('yaml-query')
  })

  it('still prints a sub-path whose expansion fits the limit in full', () => {
    const { stdout } = capture(() => {
      runYamlQuery({ file, path: 'l1' })
    })
    expect(stdout).toContain(LEAF)
    expect(stdout).not.toContain('l7.<key>')
  })
})
