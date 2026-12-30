/** Regression: the functions of an inline `<script>` block in an HTML page were not indexed (docs/architecture-qa.html has 7, among them switchTab, and none was among its 1,551 rows), so `read page.html::switchTab` said the function does not exist. Provenance: the page texts are HAND-DERIVED from the shape the P52 probe measured in docs/architecture-qa.html (report_401_P52.md, improvement 3); the line numbers in each expectation are counted by hand from the text, and the script types that stay out (application/json, application/ld+json, importmap, text/template, text/x-handlebars-template) are the values the HTML Standard lists for data blocks and the common template libraries use. */
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { closeAllDbs } from '../src/db.js'
import { parseFile } from '../src/parser.js'

let TMP: string

beforeEach(() => {
  TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-html-script-'))
})
afterEach(() => {
  closeAllDbs()
  fs.rmSync(TMP, { recursive: true, force: true })
})

async function scriptRows(source: string): Promise<Array<{ name: string; kind: string; lineStart: number }>> {
  const file = path.join(TMP, 'page.html')
  fs.writeFileSync(file, source)
  return (await parseFile(file)).symbols
    .filter((s) => !s.kind.startsWith('html_'))
    .map((s) => ({ name: s.name, kind: s.kind, lineStart: s.lineStart }))
}

const page = (lines: readonly string[], eol = '\n'): string => lines.join(eol) + eol

describe('an inline script block in a page', () => {
  const lines = [
    '<!DOCTYPE html>',
    '<html>',
    '<body>',
    '<div id="tabs">tabs</div>',
    '<script>',
    'function switchTab(name) {',
    '  return name',
    '}',
    'const helper = () => 1',
    '</script>',
    '<p>text</p>',
    '<script type="text/javascript">',
    'function second() {}',
    '</script>',
    '</body>',
    '</html>',
  ]

  it('lists the functions of every block with the page line numbers', async () => {
    const found = await scriptRows(page(lines))
    expect(found).toEqual([
      { name: 'switchTab', kind: 'sfc_script_function', lineStart: 6 },
      { name: 'helper', kind: 'sfc_script_const', lineStart: 9 },
      { name: 'second', kind: 'sfc_script_function', lineStart: 13 },
    ])
  })

  it('counts lines the same way in a file with CRLF line ends', async () => {
    const found = await scriptRows(page(lines, '\r\n'))
    expect(found.map((s) => [s.name, s.lineStart])).toEqual([['switchTab', 6], ['helper', 9], ['second', 13]])
  })

  it('reads a module script', async () => {
    const found = await scriptRows(page(['<script type="module">', 'export function boot() {}', '</script>']))
    expect(found.map((s) => [s.name, s.lineStart])).toEqual([['boot', 2]])
  })
})

describe('a script block that holds no code of the page', () => {
  it.each([
    ['one with a source attribute', '<script src="app.js">function inSrc() {}</script>'],
    ['a JSON block', '<script type="application/json">function inJson() {}</script>'],
    ['a JSON-LD block', '<script type="application/ld+json">function inLd() {}</script>'],
    ['an import map', '<script type="importmap">function inMap() {}</script>'],
    ['a template block', '<script type="text/template">function inTemplate() {}</script>'],
    ['a handlebars template', "<script type='text/x-handlebars-template'>function inHbs() {}</script>"],
    ['one inside a comment', '<!--\n<script>\nfunction inComment() {}\n</script>\n-->'],
  ])('makes no row for %s', async (_label, block) => {
    expect(await scriptRows(page([block]))).toEqual([])
  })

  it('makes no row for an unclosed script tag, however many there are', async () => {
    const hostile = Array.from({ length: 3000 }, () => '<script>function never() {}').join('\n')
    expect(await scriptRows(hostile)).toEqual([])
  })

  it('scans a number of characters that grows in step with the page, not with its square, for unclosed tags', async () => {
    // Work is the distance each global regular-expression search covers: to its match, or to the end of the text when it finds none.
    const steps = async (n: number): Promise<number> => {
      const hostile = Array.from({ length: n }, () => '<script>function never() {}').join('\n')
      const file = path.join(TMP, `hostile-${n}.html`)
      fs.writeFileSync(file, hostile)
      const real = RegExp.prototype.exec
      let count = 0
      RegExp.prototype.exec = function (this: RegExp, s: string): RegExpExecArray | null {
        const from = this.global || this.sticky ? this.lastIndex : 0
        const m = real.call(this, s)
        count += (m === null ? s.length : m.index + m[0].length) - from
        return m
      }
      try {
        await parseFile(file)
      } finally {
        RegExp.prototype.exec = real
      }
      return count
    }
    const small = await steps(1000)
    const large = await steps(4000)
    expect(small).toBeGreaterThan(0)
    expect(large).toBeLessThan(small * 6)
  })

  it('still reads a closed block that comes before an unclosed one', async () => {
    const found = await scriptRows(page(['<script>', 'function first() {}', '</script>', '<script>', 'function lost() {}']))
    expect(found.map((s) => [s.name, s.lineStart])).toEqual([['first', 2]])
  })
})
