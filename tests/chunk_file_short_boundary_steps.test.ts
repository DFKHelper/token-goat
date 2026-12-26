// HAND-DERIVED: the file and its boundaries are built here from line numbers, not read back from the parser, so the step count does not depend on the code under test.
import { describe, expect, it, vi } from 'vitest'

import { chunkFile, type ChunkBoundary } from '../src/embeddings.js'

/** One long function of `bigLines` body lines, then `shortCount` one-line constants, each its own symbol boundary and each too short to stand alone. */
function buildFile(bigLines: number, shortCount: number): { content: string; boundaries: ChunkBoundary[]; totalLines: number } {
  const lines = ['export function big(): number {', '  let total = 0']
  for (let i = 0; i < bigLines; i++) lines.push(`  total += ${i} // padding padding padding`)
  lines.push('  return total', '}')
  const boundaries: ChunkBoundary[] = [{ start: 1, end: lines.length, kind: 'symbol' }]
  for (let j = 0; j < shortCount; j++) {
    lines.push(`const c${j} = ${j}`)
    boundaries.push({ start: lines.length, end: lines.length, kind: 'symbol' })
  }
  return { content: lines.join('\n') + '\n', boundaries, totalLines: lines.length }
}

/** Characters handed to String.prototype.trim while `run` executes: the work the chunker's own text scans do, counted instead of timed. */
function trimmedChars(run: () => void): number {
  const original = String.prototype.trim
  let chars = 0
  const spy = vi.spyOn(String.prototype, 'trim').mockImplementation(function (this: string): string {
    chars += this.length
    return original.call(this)
  })
  try {
    run()
  } finally {
    spy.mockRestore()
  }
  return chars
}

describe('chunkFile folds short boundaries into their neighbour in linear steps', () => {
  it('keeps every line of a file whose short symbols all fold into one long neighbour', () => {
    const { content, boundaries, totalLines } = buildFile(40, 30)
    const chunks = chunkFile('src/many.ts', content, undefined, undefined, boundaries)
    expect(chunks.length, 'the long function and its short neighbours are one chunk').toBe(1)
    expect(chunks[0]!.startLine).toBe(1)
    expect(chunks[0]!.endLine, 'the last short symbol stays in the chunk').toBe(totalLines)
    expect(chunks[0]!.text).toContain('const c29 = 29')
  })

  it('does work that grows linearly with the file when many short symbols follow one long one', () => {
    const small = buildFile(200, 400)
    const large = buildFile(400, 800)
    const smallSteps = trimmedChars(() => chunkFile('src/small.ts', small.content, undefined, undefined, small.boundaries))
    const largeSteps = trimmedChars(() => chunkFile('src/large.ts', large.content, undefined, undefined, large.boundaries))
    // Doubling both the long range and the number of short symbols doubles a linear pass (ratio ~2) but quadruples a pass that re-measures the absorbing range once per merge (ratio ~4).
    expect(largeSteps / smallSteps, 'a merge must not re-measure the whole absorbing range').toBeLessThan(3)
  })
})
