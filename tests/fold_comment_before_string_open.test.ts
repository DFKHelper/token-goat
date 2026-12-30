import { describe, expect, it } from 'vitest'
import { commentSyntaxFor, planCommentFolds } from '../src/code_fold.js'

// Provenance: HAND-DERIVED. Row numbers and Python triple-quote semantics are computed from the input text, independent of the matcher.
function rowsOf(lines: string[]): Array<{ no: number; text: string }> {
  return lines.map((text, k) => ({ no: k + 1, text }))
}

describe('planCommentFolds scans each row once', () => {
  it('does not fold rows inside a string that follows a comment row, and folds the real block after it', () => {
    const lines = ['# heading', 'x = """']
    for (let k = 0; k < 12; k++) lines.push(`# not a comment ${k}`)
    lines.push('"""')
    lines.push('y = 1')
    const realStart = lines.length + 1
    for (let k = 0; k < 12; k++) lines.push(`# real comment ${k}`)
    lines.push('z = 2')
    const syntax = commentSyntaxFor('a.py')
    const folds = planCommentFolds(rowsOf(lines), syntax, 1, 4, new Set())
    // Every fold must lie in the real block after the string.
    expect(folds.length).toBe(1)
    expect(folds[0]?.firstLine).toBeGreaterThanOrEqual(realStart)
    expect(folds[0]?.lastLine).toBe(realStart + 11)
  })

  it('still folds a plain comment block with no string around it', () => {
    const lines = ['def f():', ...Array.from({ length: 12 }, (_, k) => `# c ${k}`), 'x = 1']
    const folds = planCommentFolds(rowsOf(lines), commentSyntaxFor('a.py'), 1, 4, new Set())
    expect(folds.map(f => [f.firstLine, f.lastLine])).toEqual([[3, 13]])
  })
})
