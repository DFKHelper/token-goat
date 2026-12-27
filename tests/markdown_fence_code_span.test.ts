import { describe, it, expect, vi } from 'vitest'

const mockPerformHttpFetch = vi.hoisted(() => vi.fn())
vi.mock('../src/webfetch.js', () => ({ performHttpFetch: mockPerformHttpFetch }))
vi.mock('../src/web_cache.js', () => ({
  storeWebOutput: vi.fn().mockResolvedValue(undefined),
  getWebOutputByUrlFromDisk: vi.fn().mockReturnValue(null),
}))

import { eachUnfencedLine, matchFenceLine } from '../src/markdown_lines.js'
import { buildExtractiveCompact } from '../src/doc_compact.js'
import { collapseFencedBlocks } from '../src/hooks_agent_spawn.js'
import * as gdrive from '../src/gdrive.js'

// HAND-DERIVED from CommonMark 0.31 section 4.5: an info string of a backtick fence may not contain a backtick, so a run with another backtick later on its line is a code span, not a fence.
const SPAN = '```npm install foo```'

function visible(lines: string[]): string[] {
  return Array.from(eachUnfencedLine(lines), ([, line]) => line)
}

describe('a one-line code span opens no fence', () => {
  it('eachUnfencedLine keeps the headings after a lone code-span line', () => {
    expect(visible(['# A', SPAN, '## B', 'text'])).toEqual(['# A', SPAN, '## B', 'text'])
  })

  it('buildExtractiveCompact keeps the headings after a lone code-span line', () => {
    const filler = Array.from({ length: 12 }, (_, n) => `Filler ${n}.`)
    const out = buildExtractiveCompact(['# A', 'First sentence here.', SPAN, ...filler, '## B', 'Second sentence here.'].join('\n'))
    expect(out).toContain('## B')
    expect(out).toContain('Second sentence here.')
  })

  it('getDocSections keeps the sections after a lone code-span line', async () => {
    const body = ['# **A** {#a}', 'one', SPAN, '## **B** {#b}', 'two', ''].join('\n')
    mockPerformHttpFetch.mockResolvedValueOnce({ status: 200, statusText: 'OK', headers: {}, body: Buffer.from(body, 'utf-8') })
    const sections = await gdrive.getDocSections('code-span-doc-id')
    expect(sections.map((s) => s.heading)).toEqual(['A', 'B'])
  })

  it('collapseFencedBlocks still finds the real block after a lone code-span line', () => {
    const body = Array.from({ length: 30 }, (_, n) => `line ${n}`)
    const text = [SPAN, 'prose', '```', ...body, '```', 'tail'].join('\n')
    const out = collapseFencedBlocks(text, 'recall', 10, 3)
    expect(out).toContain('lines elided')
    expect(out.split('\n')[0]).toBe(SPAN)
  })
})

describe('real fences stay fences', () => {
  it.each([
    ['an info word', ['```js', '# hidden', '```', '# shown']],
    ['a tilde fence whose info text holds backticks', ['~~~ a`b', '# hidden', '~~~', '# shown']],
    ['an indented fence in a list', ['- item', '    ```', '    # hidden', '    ```', '# shown']],
    ['a longer closing fence', ['```', '# hidden', '`````', '# shown']],
    ['a bare fence', ['```', '# hidden', '```', '# shown']],
  ])('%s', (_name, lines) => {
    expect(visible(lines).filter((l) => l.startsWith('#'))).toEqual(['# shown'])
  })

  it('matchFenceLine reports the run, its length and its info text', () => {
    expect(matchFenceLine('```js')).toEqual({ ch: '`', len: 3, info: 'js' })
    expect(matchFenceLine('~~~ a`b')).toEqual({ ch: '~', len: 3, info: ' a`b' })
    expect(matchFenceLine(SPAN)).toBeNull()
    expect(matchFenceLine('    ```', 'up-to-3')).toBeNull()
    expect(matchFenceLine('   ```', 'up-to-3')).not.toBeNull()
  })
})
