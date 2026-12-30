/** Guard: a `/** ... *\/` comment in src/ is followed by code, never by another doc comment or the end of the file. More than once a new function was placed between a doc comment and the function it described, which leaves the comment describing the wrong thing; a doc comment directly above another one is the shape that leaves behind. The file header (the first comment of a file) may sit directly above the first doc comment. Comments are read with the TypeScript parser, so comment-like text inside a string or a template is no comment. */
import * as fs from 'node:fs'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'

import ts from 'typescript'
import { describe, expect, it } from 'vitest'

import { pinnedPopulation } from './population.js'

const srcDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'src')

/** Doc comments that already describe nothing when this guard landed, measured by the sweep below. The number may only fall: fix a comment, lower it. A new one fails the guard. */
const KNOWN_EMPTY_DOC_COMMENTS = 61

/** Lines (1-based) of doc comments that describe nothing: the next code token is another doc comment, or the file ends. */
function emptyDocComments(name: string, text: string): number[] {
  const file = ts.createSourceFile(name, text, ts.ScriptTarget.Latest, true)
  const bad: number[] = []
  const seen = new Set<number>()
  const isDoc = (r: ts.CommentRange): boolean => r.kind === ts.SyntaxKind.MultiLineCommentTrivia && text.startsWith('/**', r.pos) && !text.startsWith('/**/', r.pos)
  const visitToken = (node: ts.Node): void => {
    const start = node.getFullStart()
    if (!seen.has(start)) {
      seen.add(start)
      const ranges = ts.getLeadingCommentRanges(text, start) ?? []
      const atEnd = node.kind === ts.SyntaxKind.EndOfFileToken
      ranges.forEach((r, i) => {
        if (!isDoc(r)) return
        const isHeader = start === 0 && i === 0
        const laterDoc = ranges.slice(i + 1).some(isDoc)
        if ((laterDoc && !isHeader) || (atEnd && !isHeader)) bad.push(file.getLineAndCharacterOfPosition(r.pos).line + 1)
      })
    }
    for (const child of node.getChildren(file)) visitToken(child)
  }
  visitToken(file)
  return bad.sort((a, b) => a - b)
}

function sources(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name)
    return e.isDirectory() ? sources(p) : e.name.endsWith('.ts') ? [p] : []
  })
}

describe('a doc comment describes something', () => {
  // Fixtures are HAND-DERIVED: each is a small source text written for the row, with the expected line worked out by hand.
  it('refuses a doc comment directly above another doc comment', () => {
    expect(emptyDocComments('a.ts', 'export const a = 1\n\n/** one */\n/** two */\nexport function f(): void {}\n')).toEqual([3])
  })

  it('refuses a doc comment at the end of a file', () => {
    expect(emptyDocComments('a.ts', 'export const a = 1\n\n/** nothing follows */\n')).toEqual([3])
  })

  it('refuses a doc comment above another when a line comment sits between them', () => {
    expect(emptyDocComments('a.ts', 'export const a = 1\n/** one */\n// note\n/** two */\nexport const b = 2\n')).toEqual([2])
  })

  it('allows the file header above the first doc comment', () => {
    expect(emptyDocComments('a.ts', '/** header */\n/** first */\nexport function f(): void {}\n')).toEqual([])
  })

  it('refuses a third comment in a row after header and doc comment', () => {
    expect(emptyDocComments('a.ts', '/** header */\n/** first */\n/** second */\nexport function f(): void {}\n')).toEqual([2])
  })

  it('allows a doc comment above code, and above a closing brace member', () => {
    expect(emptyDocComments('a.ts', '/** c */\nexport class C {\n  /** m */\n  m(): void {}\n}\n')).toEqual([])
  })

  it('reads comment-like text inside a template string and a string as no comment', () => {
    expect(emptyDocComments('a.ts', 'export const t = `/** a */\n/** b */`\nexport const s = "/** c */ /** d */"\n')).toEqual([])
  })

  it('has no such comment in src/', () => {
    const files = pinnedPopulation({
      what: 'src/**/*.ts files',
      items: sources(srcDir).map((f) => path.relative(srcDir, f).split(path.sep).join('/')),
      floor: 500,
      mustInclude: ['parser.ts', 'worker.ts', 'hooks_edit.ts'],
    })
    const hits = files.flatMap((rel) => emptyDocComments(rel, fs.readFileSync(path.join(srcDir, rel), 'utf8')).map((line) => `src/${rel}:${line}`))
    expect(
      hits.length,
      `${hits.length} doc comments are followed by another doc comment or the end of the file, above the ceiling of ${KNOWN_EMPTY_DOC_COMMENTS}; move each new one to the thing it describes (git log -S names it) or delete it: ${hits.join(', ')}`,
    ).toBeLessThanOrEqual(KNOWN_EMPTY_DOC_COMMENTS)
  })
})
