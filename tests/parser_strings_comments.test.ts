/** Provenance: HAND-DERIVED. Each fixture is computed from the language rule it cites (CSS has no `//` comment, JS template literals nest `${ }` holes, Scala `'sym` opens no string), not from the matcher under test. */
import { describe, expect, it } from 'vitest'

import {
  findHtmlHeadingMatches,
  scanQuotedStringEnd,
  stripBlockCommentSpan,
  stripCstyleComments,
  stripLineComment,
  stripMultilineStringSpan,
} from '../src/languages/common.js'
import { extractCssSymbols } from '../src/parser_structured.js'

/** A string that counts every property read made on it, so work done by a scanner is measured and never timed. */
function counted(text: string): { line: string; reads: () => number } {
  let reads = 0
  const target = new String(text)
  const proxy = new Proxy(target, {
    get(t, key) {
      reads++
      const v = Reflect.get(t, key, t) as unknown
      return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(t) : v
    },
  })
  return { line: proxy as unknown as string, reads: () => reads }
}

describe('block comment opener after a // in CSS (case 2)', () => {
  it('opens the comment on a CSS line holding a url(http://...) before the opener', () => {
    const css = ['.logo { background: url(http://cdn/x.png) } /* legacy', '.old { color: red }', '*/', '.live { color: blue }'].join('\n')
    const names = extractCssSymbols(css, 'a.css').map((s) => s.name)
    expect(names).toEqual(['.logo', '.live'])
  })

  it('keeps `//` as a comment in SCSS, so an opener after it opens nothing', () => {
    const scss = ['.a { color: red } // note /* not a comment', '.b { color: blue }'].join('\n')
    expect(extractCssSymbols(scss, 'a.scss').map((s) => s.name)).toEqual(['.a', '.b'])
  })

  it('keeps today\'s default for a caller with `//` comments', () => {
    const r = stripBlockCommentSpan('x(); // see /* here', false)
    expect(r).toEqual({ code: 'x(); // see /* here', inComment: false })
  })

  it('a caller that names no line comment form sees the opener after `//`', () => {
    const r = stripBlockCommentSpan('url(http://a) /* c', false, { lineComments: [] })
    expect(r.inComment).toBe(true)
    expect(stripCstyleComments('url(http://a) /* c\nhidden\n*/ x', undefined, { lineComments: [] })).not.toContain('hidden')
  })
})

describe('template literal holes in scanQuotedStringEnd (case 3)', () => {
  it('does not end a template at a backtick inside a hole', () => {
    const src = 'const s = `a ${ `}` } b`; tail'
    const start = src.indexOf('`')
    expect(src.slice(start, scanQuotedStringEnd(src, start))).toBe('`a ${ `}` } b`')
  })

  it('tracks braces, nested quotes and nested templates inside a hole', () => {
    const src = '`x ${ f({ a: "}" }) + `y ${ `z` }` } w` after'
    expect(src.slice(0, scanQuotedStringEnd(src, 0))).toBe('`x ${ f({ a: "}" }) + `y ${ `z` }` } w`')
  })

  it('treats `${` as text in a double-quoted string and keeps escapes in a template', () => {
    const dq = '"a ${ " b'
    expect(scanQuotedStringEnd(dq, 0)).toBe(dq.indexOf('" b') + 1)
    const esc = '`a \\${ ` tail'
    expect(esc.slice(0, scanQuotedStringEnd(esc, 0))).toBe('`a \\${ `')
  })

  it('survives deeply nested holes without recursion', () => {
    const depth = 50_000
    const src = '`' + '${`'.repeat(depth) + '`}'.repeat(depth) + '`'
    expect(scanQuotedStringEnd(src, 0)).toBe(src.length)
  })

  it('returns the length for an unterminated hole', () => {
    const src = '`a ${ b'
    expect(scanQuotedStringEnd(src, 0)).toBe(src.length)
  })
})

describe('findMultilineOpener tries every candidate on a line (case 4)', () => {
  it('Scala: a symbol literal tick does not hide the raw string opener after it', () => {
    const r = stripMultilineStringSpan("val x = 'sym; val s = \"\"\"", null, 'scala')
    expect(r.state).not.toBeNull()
    expect(r.code).toBe("val x = 'sym; val s = " + ' '.repeat(3))
  })

  it('Dart: a quoted triple inside a string is skipped and the real one is found', () => {
    const r = stripMultilineStringSpan(`var a = "it's '''"; var b = '''`, null, 'dart')
    expect(r.state).not.toBeNull()
  })

  it('PHP: a heredoc marker inside a string is skipped and a later one opens', () => {
    const r = stripMultilineStringSpan(`$a = "x <<<EOT"; $b = <<<EOT2`, null, 'php')
    expect(r.state).not.toBeNull()
    expect(r.state?.identifier).toBe('EOT2')
  })
})

describe('linear scans of one long line (case 5)', () => {
  const urls = (n: number): string => `"${'http://a '.repeat(n)}" /* open`

  function ratio(run: (line: string) => unknown): number {
    const small = counted(urls(400))
    run(small.line)
    const large = counted(urls(800))
    run(large.line)
    return large.reads() / small.reads()
  }

  it('lineCommentStartIndex via stripLineComment reads each character a bounded number of times', () => {
    expect(ratio((l) => stripLineComment(l))).toBeLessThan(2.5)
  })

  it('nextBlockCommentOpen via stripBlockCommentSpan does linear work', () => {
    expect(ratio((l) => stripBlockCommentSpan(l, false))).toBeLessThan(2.5)
  })

  it('findMultilineOpener with an opener after many quoted candidates does linear work', () => {
    const line = (n: number): string => `var a = "${"''' ".repeat(n)}"; var b = '''`
    const a = counted(line(300))
    expect(stripMultilineStringSpan(a.line, null, 'dart').state).not.toBeNull()
    const b = counted(line(600))
    stripMultilineStringSpan(b.line, null, 'dart')
    expect(b.reads() / a.reads()).toBeLessThan(2.5)
  })
})

describe('HTML headings (case 5)', () => {
  const find = (html: string): Array<[number, string, number]> => findHtmlHeadingMatches(html).map((m) => [m.level, m.heading, m.offset])

  it('finds closed headings, multi-line headings and nested tags', () => {
    expect(find('<h1>One</h1> <h2 id="a">Two <b>bold</b></h2>\n<H3>\n  Three\n</H3>')).toEqual([
      [1, 'One', 0],
      [2, 'Two bold', 13],
      [3, 'Three', 45],
    ])
  })

  it('skips an unclosed heading and still finds a later closed one, even of the same level', () => {
    expect(find('<h2>never <h1>closed</h1> <h2>x')).toEqual([[1, 'closed', 10]])
  })

  it('pairs a heading with the nearest closer of its own level only', () => {
    expect(find('<h1>a <h2>b</h2> c</h1>')).toEqual([[1, 'a b c', 0]])
  })

  it('resumes after a match, so a heading inside a matched heading is not reported twice', () => {
    expect(find('<h2><h2>in</h2></h2>')).toEqual([[2, 'in', 0]])
  })
})
