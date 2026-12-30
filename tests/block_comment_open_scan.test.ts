import { afterEach, describe, expect, it } from 'vitest'
import { isInsideStringLiteral, stripBlockCommentSpan, stripNestedBlockCommentSpan, type StripStringOpts } from '../src/languages/common.js'

// Provenance: HAND-DERIVED. The reference below restates the opener search as it stood before the single-pass rewrite (one string probe per candidate, line comment looked up from the start index each time); the expected strings are counted by hand.
const DEFAULT_MARKERS = ['//']

function refLineComment(line: string, markers: readonly string[], from: number, opts: StripStringOpts): number {
  let cut = -1
  for (const marker of markers) {
    let idx = line.indexOf(marker, from)
    while (idx !== -1 && isInsideStringLiteral(line, idx, from, opts)) idx = line.indexOf(marker, idx + 1)
    if (idx !== -1 && (cut === -1 || idx < cut)) cut = idx
  }
  return cut
}

function refOpen(line: string, from: number, opts: StripStringOpts): number {
  const markers = opts.lineComments ?? DEFAULT_MARKERS
  const lc = markers.length === 0 ? -1 : refLineComment(line, markers, from, opts)
  for (let open = line.indexOf('/*', from); open !== -1; open = line.indexOf('/*', open + 1)) {
    if (lc !== -1 && open >= lc) return -1
    if (!isInsideStringLiteral(line, open, from, opts)) return open
  }
  return -1
}

function refStrip(line: string, inComment: boolean, opts: StripStringOpts): { code: string; inComment: boolean } {
  let code = ''
  let j = 0
  let comment = inComment
  while (j < line.length) {
    if (!comment) {
      const open = refOpen(line, j, opts)
      if (open === -1) {
        code += line.slice(j)
        break
      }
      code += line.slice(j, open)
      const close = line.indexOf('*/', open + 2)
      if (close === -1) {
        code += ' '.repeat(line.length - open)
        comment = true
        break
      }
      code += ' '.repeat(close + 2 - open)
      j = close + 2
    } else {
      const close = line.indexOf('*/', j)
      if (close === -1) {
        code += ' '.repeat(line.length - j)
        break
      }
      code += ' '.repeat(close + 2 - j)
      j = close + 2
      comment = false
    }
  }
  return { code, inComment: comment }
}

function refStripNested(line: string, depth: number, opts: StripStringOpts): { code: string; depth: number } {
  let code = ''
  let j = 0
  let d = depth
  while (j < line.length) {
    if (d === 0) {
      const opener = refOpen(line, j, opts)
      if (opener === -1) {
        code += line.slice(j)
        break
      }
      code += line.slice(j, opener)
      code += '  '
      j = opener + 2
      d = 1
    } else {
      const open = line.indexOf('/*', j)
      const close = line.indexOf('*/', j)
      if (close === -1 && open === -1) {
        code += ' '.repeat(line.length - j)
        break
      }
      const next = close === -1 ? open : open === -1 ? close : Math.min(open, close)
      code += ' '.repeat(next + 2 - j)
      d = Math.max(0, d + (next === open ? 1 : -1))
      j = next + 2
    }
  }
  return { code, depth: d }
}

function makeRandom(seed: number): () => number {
  let s = seed
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0
    return s / 4294967296
  }
}

const PIECES = ['/*', '*/', '"', "'", '//', '#', 'x', ' ', '\\', '/', '*', '/* */', '"//"', "'/*'", '"""', "'''"]

function generate(count: number, seed: number): string[] {
  const rnd = makeRandom(seed)
  const lines: string[] = []
  for (let i = 0; i < count; i++) {
    let line = ''
    const n = 1 + Math.floor(rnd() * 14)
    for (let k = 0; k < n; k++) line += PIECES[Math.floor(rnd() * PIECES.length)]!
    lines.push(line)
  }
  return lines
}

const OPTS: StripStringOpts[] = [{}, { lineComments: ['//', '#'] }, { lineComments: [] }, { tripleQuotes: true }, { lineComments: ['#'], tripleQuotes: true }]

describe('block comment openers on one line', () => {
  it('gives the answers the per-opener search gave on generated lines holding quotes, line comments, openers and closers', () => {
    const lines = generate(4000, 7)
    for (const opts of OPTS) {
      for (const line of lines) {
        for (const inComment of [false, true]) expect(stripBlockCommentSpan(line, inComment, opts), `${JSON.stringify(opts)} ${line}`).toEqual(refStrip(line, inComment, opts))
        for (const depth of [0, 1, 2]) expect(stripNestedBlockCommentSpan(line, depth, opts), `${JSON.stringify(opts)} ${line}`).toEqual(refStripNested(line, depth, opts))
      }
    }
  })

  it('keeps an opener inside a string and one after a line comment as code, and a real one as a comment', () => {
    expect(stripBlockCommentSpan('a "/*" b /* c */ d', false)).toEqual({ code: `a "/*" b${' '.repeat(9)}d`, inComment: false })
    expect(stripBlockCommentSpan('a // /* c', false)).toEqual({ code: 'a // /* c', inComment: false })
    expect(stripBlockCommentSpan('a /* c', false)).toEqual({ code: 'a     ', inComment: true })
    expect(stripNestedBlockCommentSpan('a /* b /* c */ d */ e', 0)).toEqual({ code: `a${' '.repeat(19)}e`, depth: 0 })
  })

  // Characters the search methods walk on a long line, counted from the arguments and results of each call on that line: no clock, so a slow machine cannot change it.
  const realIndexOf = String.prototype.indexOf
  afterEach(() => {
    String.prototype.indexOf = realIndexOf
  })

  function visited(line: string, run: () => void): number {
    let total = 0
    String.prototype.indexOf = function (this: string, search: string, from?: number): number {
      const at = realIndexOf.call(this, search, from)
      if (this.length === line.length) total += (at === -1 ? this.length : at) - (from ?? 0) + search.length
      return at
    }
    try {
      run()
    } finally {
      String.prototype.indexOf = realIndexOf
    }
    return total
  }

  it('walks a line of fifty thousand comments a bounded number of times, not once per opener', () => {
    const line = '/* */ '.repeat(50000)
    const plain = visited(line, () => stripBlockCommentSpan(line, false))
    const nested = visited(line, () => stripNestedBlockCommentSpan(line, 0))
    const bound = 6 * line.length
    expect(plain, 'characters visited by stripBlockCommentSpan').toBeLessThan(bound)
    expect(nested, 'characters visited by stripNestedBlockCommentSpan').toBeLessThan(bound)
  })

  it('still reports a line comment after the last comment without rescanning for it', () => {
    const line = '/* */ '.repeat(20000) + '// tail /* x'
    expect(stripBlockCommentSpan(line, false)).toEqual({ code: ' '.repeat(120000) + '// tail /* x', inComment: false })
    expect(visited(line, () => stripBlockCommentSpan(line, false))).toBeLessThan(6 * line.length)
  })
})
