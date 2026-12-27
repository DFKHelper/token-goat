import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import * as path from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  extractSection,
  listSections,
  normalizeHeading,
  readSection,
  findContainingSection,
  containingSectionLocator,
} from '../src/section_reader.js'
import { detectLanguageOfFile } from '../src/parser_types.js'

const tmpDirs: string[] = []

function tmpFile(name: string, content: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'tg-sec-'))
  tmpDirs.push(dir)
  const file = path.join(dir, name)
  writeFileSync(file, content, 'utf-8')
  return file
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()
    if (dir === undefined) continue
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      // best-effort cleanup
    }
  }
})


const MD = [
  '# Title',
  'intro line',
  '',
  '## Install',
  'run the installer',
  'second install line',
  '',
  '## Usage',
  'how to use it',
  '',
  '## Install',
  'second install section body',
  '',
].join('\n')

describe('extractSection', () => {
  it('finds a markdown ## heading and returns its content', () => {
    const result = extractSection(MD, 'Usage')
    expect(result).not.toBeNull()
    expect(result?.heading).toBe('Usage')
    expect(result?.content).toBe('## Usage\nhow to use it')
  })

  it('returns null for a missing section', () => {
    expect(extractSection(MD, 'Nonexistent')).toBeNull()
  })

  it('matches case-insensitively', () => {
    const result = extractSection(MD, 'usage')
    expect(result?.heading).toBe('Usage')
  })

  it('returns the first occurrence by default for duplicate headings', () => {
    const result = extractSection(MD, 'Install')
    expect(result?.content).toContain('run the installer')
    expect(result?.content).not.toContain('second install section body')
  })

  it('disambiguates duplicate headings with a #N suffix', () => {
    const result = extractSection(MD, 'Install#2')
    expect(result).not.toBeNull()
    expect(result?.content).toContain('second install section body')
    expect(result?.content).not.toContain('run the installer')
  })

  it('returns null when the ordinal exceeds the match count', () => {
    expect(extractSection(MD, 'Install#5')).toBeNull()
  })

  it('reaches a heading whose literal text ends in #<digits> (e.g. "Issue #42")', () => {
    const md = ['# Title', '## Issue #42', 'bug details here', '## Other', 'x'].join('\n')
    const result = extractSection(md, 'Issue #42')
    expect(result).not.toBeNull()
    expect(result?.heading).toBe('Issue #42')
    expect(result?.content).toBe('## Issue #42\nbug details here')
  })

  it('preserves a trailing # in heading text (C#) instead of stripping it as a closing sequence', () => {
    const md = ['# Lang notes', '## C#', 'dotnet content', '## Other', 'x'].join('\n')
    const result = extractSection(md, 'C#')
    expect(result).not.toBeNull()
    expect(result?.heading).toBe('C#')
    expect(result?.content).toBe('## C#\ndotnet content')
  })

  it('does not treat a #-comment inside a fenced code block as a header', () => {
    const md = [
      '# Title',
      '',
      '## Install',
      '',
      'Run the installer:',
      '',
      '```bash',
      '# install dependencies',
      'npm install -g token-goat',
      '```',
      '',
      'More install notes here.',
      '',
      '## Usage',
      '',
      'Usage text.',
    ].join('\n')

    const result = extractSection(md, 'Install')
    expect(result).not.toBeNull()
    // The whole Install section must be returned, not truncated at the fenced `# install dependencies` comment line.
    expect(result?.content).toContain('npm install -g token-goat')
    expect(result?.content).toContain('More install notes here.')
    // The fenced comment must not become a selectable section of its own.
    expect(extractSection(md, 'install dependencies')).toBeNull()
  })

  // A CRLF markdown file is the norm on a Windows checkout. findHeaders splits on '\n', so every line arrives with a trailing '\r'; the fence tracker's info-string tail used `.*`, which a JS regex refuses to match against `\r`, so no fence line matched, the `# install dependencies` comment became a real header, and the Install section was truncated at it. Both line endings are built explicitly so the assertion is identical on ubuntu, windows and macOS.
  it('does not treat a #-comment inside a fenced code block as a header on a CRLF document', () => {
    const doc = [
      '# Title',
      '',
      '## Install',
      '',
      'Run the installer:',
      '',
      '```bash',
      '# install dependencies',
      'npm install -g token-goat',
      '```',
      '',
      'More install notes here.',
      '',
      '## Usage',
      '',
      'Usage text.',
    ]
    const crlf = doc.join('\r\n')
    const lf = doc.join('\n')

    const result = extractSection(crlf, 'Install')
    expect(result).not.toBeNull()
    expect(result?.lineStart).toBe(3)
    expect(result?.lineEnd).toBe(12)
    expect(result?.content.replace(/\r/g, '')).toBe(extractSection(lf, 'Install')?.content)
    // The fenced comment must not become a selectable section of its own on either line ending.
    expect(listSections(tmpFile('crlf.md', crlf))).toEqual(['Title', 'Install', 'Usage'])
    expect(listSections(tmpFile('lf.md', lf))).toEqual(['Title', 'Install', 'Usage'])
  })

  it('extracts a TOML [section] table', () => {
    const toml = [
      '[project]',
      'name = "demo"',
      'version = "1.0"',
      '',
      '[tool.ruff]',
      'line-length = 100',
      '',
    ].join('\n')
    const result = extractSection(toml, 'project')
    expect(result).not.toBeNull()
    expect(result?.content).toContain('name = "demo"')
    expect(result?.content).not.toContain('line-length')
  })

  it('includes nested TOML subtables but stops at a sibling table', () => {
    const toml = [
      '[tool.ruff]',
      'line-length = 100',
      '',
      '[tool.ruff.lint]',
      'select = ["E"]',
      '',
      '[tool.mypy]',
      'strict = true',
      '',
    ].join('\n')
    const result = extractSection(toml, 'tool.ruff')
    expect(result).not.toBeNull()
    // The nested [tool.ruff.lint] subtable is part of the tool.ruff section...
    expect(result?.content).toContain('[tool.ruff.lint]')
    expect(result?.content).toContain('select = ["E"]')
    // ...but the sibling [tool.mypy] table is not.
    expect(result?.content).not.toContain('[tool.mypy]')
    expect(result?.content).not.toContain('strict = true')
  })

  it('does not absorb a later TOML table into an earlier one just because its name starts with the same characters (regression: tableSectionEndIndex compared the next heading against the current heading with no trailing "." separator, so a sibling table whose name is a plain string-prefix of another - e.g. [tool] followed by [toolbox], with no dotted relationship - was misread as a nested descendant and silently absorbed instead of ending the section)', () => {
    const toml = ['[tool]', 'name = "a"', '', '[toolbox]', 'name = "b"', ''].join('\n')
    const result = extractSection(toml, 'tool')
    expect(result).not.toBeNull()
    expect(result?.content).not.toContain('[toolbox]')
    expect(result?.content).not.toContain('name = "b"')
  })
})

describe('extractSection — CRLF line endings', () => {
  const CRLF = '## A\r\n\r\ncontent A\r\n\r\n## B\r\n\r\ncontent B\r\n'
  const LF = '## A\n\ncontent A\n\n## B\n\ncontent B\n'

  it('trims the trailing blank line on a CRLF file the same as on the LF-equivalent', () => {
    const crlfResult = extractSection(CRLF, 'A')
    const lfResult = extractSection(LF, 'A')

    expect(crlfResult).not.toBeNull()
    expect(lfResult).not.toBeNull()

    // The last line of the returned content must not be a blank/`\r`-only separator line.
    const lastCrlfLine = crlfResult?.content.split('\n').at(-1)
    expect(lastCrlfLine).not.toBe('')
    expect(lastCrlfLine).not.toBe('\r')

    // lineEnd must match what the LF-only equivalent produces, not one line larger.
    expect(crlfResult?.lineEnd).toBe(lfResult?.lineEnd)
  })
})

describe('extractSection — key-value fallback does not mistake a bare URL for a heading', () => {
  it('does not treat a bare URL line as a false "https"/"http" key-value heading', () => {
    // Regression: KEYVALUE_HEADER_RE matched any "identifier followed by = or :" at column zero, so a line that's just a URL (e.g. a link on its own line in a plain-text/log file with no markdown/table headings) was mistaken for a key-value heading named "https" -- the URL's scheme-separating ":" looks identical to a key/value ":" split.
    const text = ['See docs at:', 'https://example.com/path', '', 'more text below'].join('\n')

    expect(extractSection(text, 'https')).toBeNull()
    expect(extractSection(text, 'http')).toBeNull()
  })

  it('still recognizes a real key-value heading that happens to precede a URL value', () => {
    const text = ['docs_url = https://example.com/path', 'more text below'].join('\n')

    const result = extractSection(text, 'docs_url')
    expect(result).not.toBeNull()
    expect(result?.content).toBe('docs_url = https://example.com/path\nmore text below')
  })
})

describe('Visual Basic #Region sections', () => {
  // HAND-DERIVED: `#Region "name"` ... `#End Region`, nestable, keywords case-insensitive, per https://learn.microsoft.com/en-us/dotnet/visual-basic/language-reference/directives/region-directive ; expected line ranges are read off this text.
  const VB = [
    'Public Class Widget',
    '#Region "Fields"',
    '    Private _count As Integer',
    '    #region "Nested ""Quoted"""',
    '    Private _inner As String',
    '    #end region',
    '#End Region',
    '',
    '    Public Sub Run()',
    '        Dim total = 5',
    '    End Sub',
    '#End Region',
    '#Region "Unclosed"',
    '    Private _tail As Integer',
  ].join('\n')

  it('lists every region at every depth, unquoting the name', () => {
    expect(listSections(tmpFile('Widget.vb', VB))).toEqual(['Fields', 'Nested "Quoted"', 'Unclosed'])
  })

  it('ends a region at its own #End Region, not at the next region, and runs an unclosed one to end of file', () => {
    const file = tmpFile('Widget.vb', VB)
    const fields = readSection(file, 'Fields')
    expect([fields?.lineStart, fields?.lineEnd]).toEqual([2, 7])
    expect(fields?.content).not.toContain('Public Sub Run')
    const nested = readSection(file, 'Nested "Quoted"')
    expect([nested?.lineStart, nested?.lineEnd]).toEqual([4, 6])
    const unclosed = readSection(file, 'Unclosed')
    expect([unclosed?.lineStart, unclosed?.lineEnd]).toEqual([13, 14])
  })

  it('reads and parses the file once however many line ranges the locator answers', () => {
    const doc = '# Top\n## A\nline a\n## B\nline b\n'
    const readFn = vi.fn(() => doc)
    const locate = containingSectionLocator('doc.md', readFn)
    expect(locate(3, 3)?.heading).toBe('A')
    expect(locate(5, 5)?.heading).toBe('B')
    expect(locate(3, 3)?.heading).toBe('A')
    expect(readFn).toHaveBeenCalledTimes(1)
  })

  it('findContainingSection picks the innermost region and nothing outside every region', () => {
    const file = tmpFile('Widget.vb', VB)
    expect(findContainingSection(file, 3, 3)?.heading).toBe('Fields')
    expect(findContainingSection(file, 5, 5)?.heading).toBe('Nested "Quoted"')
    expect(findContainingSection(file, 9, 11)).toBeNull()
  })

  it('a VB file with no regions has no sections, rather than code lines sniffed as headings', () => {
    expect(listSections(tmpFile('Plain.vb', 'Module M\n    Dim total = 5\n    Const Limit = 10\nEnd Module\n'))).toEqual([])
  })

  it('a VB6 .cls is read as Visual Basic from its content, so its header lines are not sniffed as sections', () => {
    // HAND-DERIVED: an invented class module carrying the header the VB6 IDE writes above every .cls (VERSION 1.0 CLASS, the BEGIN/MultiUse/END block, then the Attribute lines).
    const cls = 'VERSION 1.0 CLASS\nBEGIN\n  MultiUse = -1  \'True\nEND\nAttribute VB_Name = "CAssetInfo"\nOption Explicit\n'
    const file = tmpFile('CAssetInfo.cls', cls)
    expect(listSections(file)).toEqual([])
    expect(detectLanguageOfFile(file)).toBe('vb')
    expect(detectLanguageOfFile(tmpFile('Svc.cls', 'public with sharing class Svc {\n}\n'))).toBe('apex')
    expect(detectLanguageOfFile(path.join(tmpdir(), 'tg-no-such-dir', 'Gone.cls'))).toBe('apex')
  })
})

describe('C# #region sections', () => {
  const CSHARP = [
    'namespace Demo;',
    'public sealed class CacheService(CancellationToken token)',
    '{',
    '#region Members',
    '  #region Properties',
    '  public required string Name { get; init; }',
    '  #endregion',
    '  #region Async methods',
    '  public async Task<int> LoadAsync()',
    '  {',
    '    await Task.Yield();',
    '    return 1;',
    '  }',
    '  #endregion',
    '  #region Nested types',
    '  public sealed class Entry { public string Id { get; init; } = ""; }',
    '  #endregion',
    '  #region Comment and string examples',
    '  /*',
    '  #region Commented out',
    '  */',
    '  private const string raw = """',
    '#region Raw string content',
    '""";',
    '  #endregion',
    '}',
    '#endregion',
    '#endregion',
    '#region Unclosed',
    'public class Tail { }',
  ].join('\n')

  it('lists regions at every nesting depth without reading directive-like text in comments or raw strings', () => {
    const file = tmpFile('Widget.cs', CSHARP)
    expect(listSections(file)).toEqual([
      'Members',
      'Properties',
      'Async methods',
      'Nested types',
      'Comment and string examples',
      'Unclosed',
    ])
  })

  it('ends each section at its matching #endregion and extends unclosed sections to EOF', () => {
    const file = tmpFile('Widget.cs', CSHARP)
    const members = readSection(file, 'Members')
    expect([members?.lineStart, members?.lineEnd]).toEqual([4, 27])
    expect(members?.content).toContain('public required string Name { get; init; }')
    expect(members?.content).not.toContain('public class Tail')

    const asyncMethods = readSection(file, 'Async methods')
    expect([asyncMethods?.lineStart, asyncMethods?.lineEnd]).toEqual([8, 14])
    expect(asyncMethods?.content).toContain('await Task.Yield();')

    const unclosed = readSection(file, 'Unclosed')
    expect([unclosed?.lineStart, unclosed?.lineEnd]).toEqual([29, 30])
  })

  it('does not sniff C# code lines as sections when the file has no regions', () => {
    const file = tmpFile('Plain.cs', 'namespace Demo;\nclass CacheService { string Name { get; init; } }\n')
    expect(listSections(file)).toEqual([])
  })

  it('continues masking a raw string opened after a multiline block comment closes', () => {
    const source = [
      '/* comment starts',
      '   closes */ private const string raw = """',
      '#region Hidden',
      '""";',
      '#region Visible',
      'class Visible { }',
      '#endregion',
    ].join('\n')
    const file = tmpFile('Edges.cs', source)
    expect(listSections(file)).toEqual(['Visible'])
  })
})

describe('listSections', () => {
  it('returns all headings at all nesting levels from a file', () => {
    const file = tmpFile('doc.md', MD)
    const sections = listSections(file)
    // listSections now returns all headings at every level, not just top-level
    expect(sections).toEqual(['Title', 'Install', 'Usage', 'Install'])
  })

  it('lists ## sections when there is no # heading', () => {
    const noTitle = ['## Alpha', 'a', '', '## Beta', 'b'].join('\n')
    const file = tmpFile('flat.md', noTitle)
    expect(listSections(file)).toEqual(['Alpha', 'Beta'])
  })

  it('returns an empty array for an unreadable file', () => {
    expect(listSections('/no/such/path/nope.md')).toEqual([])
  })

  it('still finds TOML tables that follow a `#` comment holding an unbalanced `[` (regression: the shared array-depth tracker was not comment-aware, so the comment opened a phantom array and every later table header became unreachable)', () => {
    const toml = ['[package]', 'name = "demo"', '', '# TODO: support [ nested extras', '[dependencies]', 'serde = "1"', ''].join('\n')
    const file = tmpFile('commented.toml', toml)
    expect(listSections(file)).toEqual(['package', 'dependencies'])
    expect(readSection(file, 'dependencies')?.content).toContain('serde = "1"')
  })

  it('does not treat a `#` inside a string value as a comment (control against over-stripping at the first `#`, which would leave a single-line \'\'\' value looking like an unterminated multi-line string)', () => {
    const toml = ['[project]', "note = '''hash # inside a literal string'''", '', '[deps]', 'value = 1', ''].join('\n')
    const file = tmpFile('hash_in_string.toml', toml)
    expect(listSections(file)).toEqual(['project', 'deps'])
  })

  it('returns all headings at all nesting levels, deeper document', () => {
    const content = ['# Title', '## Sub A', '### Deep A1', '## Sub B'].join('\n')
    const file = tmpFile('nested.md', content)
    const sections = listSections(file)
    expect(sections).toEqual(['Title', 'Sub A', 'Deep A1', 'Sub B'])
  })
})

describe('normalizeHeading', () => {
  it('replaces em-dash with hyphen (replacement mode)', () => {
    expect(normalizeHeading('Section Index — load on demand')).toBe('Section Index - load on demand')
  })

  it('replaces en-dash with hyphen (replacement mode)', () => {
    expect(normalizeHeading('Section Index – load on demand')).toBe('Section Index - load on demand')
  })

  it('strips trailing parenthetical', () => {
    expect(normalizeHeading('Priority Matrix (June 2026)')).toBe('Priority Matrix')
  })

  it('strips leading numeric prefix', () => {
    expect(normalizeHeading('5. Chain Recipes')).toBe('Chain Recipes')
  })

  it('collapses multiple spaces', () => {
    expect(normalizeHeading('  Foo   Bar  ')).toBe('Foo Bar')
  })

  it('leaves normal headings unchanged', () => {
    expect(normalizeHeading('Installation')).toBe('Installation')
  })
})

describe('extractSection — normalized heading matching', () => {
  const MD_DASHES = [
    '# Doc',
    '',
    '## Section Index — load on demand',
    'content here',
    '',
    '## Priority Matrix (June 2026)',
    'matrix content',
    '',
    '## 5. Chain Recipes',
    'recipe content',
    '',
  ].join('\n')

  it('matches heading with em-dash when queried without it', () => {
    const result = extractSection(MD_DASHES, 'Section Index')
    expect(result).not.toBeNull()
    expect(result?.content).toContain('content here')
  })

  it('matches heading with em-dash when queried with a hyphen', () => {
    const result = extractSection(MD_DASHES, 'Section Index - load on demand')
    expect(result).not.toBeNull()
    expect(result?.content).toContain('content here')
    expect(result?.content).not.toContain('matrix content')
  })

  it('matches heading with trailing parenthetical when queried without it', () => {
    const result = extractSection(MD_DASHES, 'Priority Matrix')
    expect(result).not.toBeNull()
    expect(result?.content).toContain('matrix content')
  })

  it('matches heading with numeric prefix when queried without it', () => {
    const result = extractSection(MD_DASHES, 'Chain Recipes')
    expect(result).not.toBeNull()
    expect(result?.content).toContain('recipe content')
  })
})

describe('extractSection — exact match wins over normalized/stripped tier (#231)', () => {
  it('resolves the exact-text sibling heading, not an earlier heading that only normalizes to the same text', () => {
    const md = [
      '# Setup (Windows)',
      'windows install steps',
      '',
      '# Setup (Linux)',
      'linux install steps',
      '',
    ].join('\n')
    const result = extractSection(md, 'Setup (Linux)')
    expect(result).not.toBeNull()
    expect(result?.heading).toBe('Setup (Linux)')
    expect(result?.content).toContain('linux install steps')
    expect(result?.content).not.toContain('windows install steps')
  })

  it('resolves the exact-text sibling heading across an em-dash subtitle that strips to the same text', () => {
    const md = [
      '# Overview — legacy',
      'legacy overview body',
      '',
      '# Overview — current',
      'current overview body',
      '',
    ].join('\n')
    const result = extractSection(md, 'Overview — current')
    expect(result).not.toBeNull()
    expect(result?.heading).toBe('Overview — current')
    expect(result?.content).toContain('current overview body')
    expect(result?.content).not.toContain('legacy overview body')
  })
})

describe('extractSection — unambiguous prefix redirect (#92)', () => {
  const MD_PREFIX = [
    '# Business / logic',
    'body a',
    '',
    '# postMessage abuse & Service Worker persistence',
    'body b',
    '',
    '# Setup',
    'body c',
    '',
  ].join('\n')

  it('redirects a unique normalized-prefix query to the lone matching heading', () => {
    const result = extractSection(MD_PREFIX, 'Business')
    expect(result).not.toBeNull()
    expect(result?.heading).toBe('Business / logic')
    expect(result?.redirectedFrom).toBe('Business')
    expect(result?.content).toContain('body a')
  })

  it('redirects across an ampersand subtitle the strip-normalizer does not cover', () => {
    const result = extractSection(MD_PREFIX, 'postMessage')
    expect(result?.heading).toBe('postMessage abuse & Service Worker persistence')
    expect(result?.redirectedFrom).toBe('postMessage')
  })

  it('does not set redirectedFrom on an exact match', () => {
    const result = extractSection(MD_PREFIX, 'Setup')
    expect(result).not.toBeNull()
    expect(result?.heading).toBe('Setup')
    expect(result?.redirectedFrom).toBeUndefined()
  })

  it('does NOT redirect when a prefix is ambiguous across distinct headings', () => {
    const md = ['# Business / logic', 'a', '', '# Business rules engine', 'b', ''].join('\n')
    expect(extractSection(md, 'Business')).toBeNull()
  })

  it('does NOT use the prefix fallback when an ordinal is given', () => {
    // An ordinal implies the caller knows the exact heading text, so a prefix-only query with `#N` must miss rather than silently redirect.
    expect(extractSection(MD_PREFIX, 'Business#1')).toBeNull()
  })
})

describe('extractSection — widened suffix/word-subset match (#defect-2)', () => {
  const MD_WIDEN = [
    '# Getting Started',
    'body start',
    '',
    '# Installation and Setup',
    'body setup',
    '',
    '# Configuration Options',
    'body config',
    '',
    '# Advanced Tuning',
    'body tuning',
    '',
  ].join('\n')

  it('resolves a distinctive suffix query to the lone heading containing it', () => {
    const result = extractSection(MD_WIDEN, 'Setup')
    expect(result).not.toBeNull()
    expect(result?.heading).toBe('Installation and Setup')
    expect(result?.redirectedFrom).toBe('Setup')
    expect(result?.content).toContain('body setup')
  })

  it('resolves a word-subset query to the lone heading containing every word', () => {
    const result = extractSection(MD_WIDEN, 'Config Options')
    expect(result).not.toBeNull()
    expect(result?.heading).toBe('Configuration Options')
    expect(result?.redirectedFrom).toBe('Config Options')
  })

  it('does NOT widen-match when the query is an exact heading (precedence: exact wins)', () => {
    const md = ['# Setup', 'exact body', '', '# Installation and Setup', 'other body', ''].join('\n')
    const result = extractSection(md, 'Setup')
    expect(result?.heading).toBe('Setup')
    expect(result?.redirectedFrom).toBeUndefined()
  })

  it('names the query when the matched heading differs only by a subtitle the query carries', () => {
    const md = ['# 3. Compact manifest — preserve what mattered', 'manifest body', ''].join('\n')
    const result = extractSection(md, 'Compact manifest — Copilot CLI limits')
    expect(result?.heading).toBe('3. Compact manifest — preserve what mattered')
    expect(result?.redirectedFrom).toBe('Compact manifest — Copilot CLI limits')
  })

  it('does NOT guess when the widened rule matches 2+ headings — reports a miss instead', () => {
    const md = ['# Database Setup', 'a', '', '# Cache Setup', 'b', ''].join('\n')
    expect(extractSection(md, 'Setup')).toBeNull()
  })
})

describe('readSection', () => {
  it('reads a section from a real temp file', () => {
    const file = tmpFile('readme.md', MD)
    const result = readSection(file, 'Usage')
    expect(result).not.toBeNull()
    expect(result?.heading).toBe('Usage')
    expect(result?.content).toContain('how to use it')
  })

  it('reads a Python function body by name', () => {
    const py = [
      'import os',
      '',
      'def alpha():',
      '    return 1',
      '',
      'def beta():',
      '    return 2',
      '',
    ].join('\n')
    const file = tmpFile('mod.py', py)
    const result = readSection(file, 'alpha')
    expect(result).not.toBeNull()
    expect(result?.content).toContain('def alpha():')
    expect(result?.content).toContain('return 1')
    expect(result?.content).not.toContain('def beta')
  })

  it('spans a whole 2-space-indented class body, not just its header line (regression: level was computed as `floor(indent / 4) + 1`, so a 2-space or 3-space method indent floor-divided to the SAME level as its enclosing class, and the section resolver truncated the class at its very first method)', () => {
    const py = ['class Foo:', '  def method_a(self):', '    return 1', '  def method_b(self):', '    return 2', ''].join(
      '\n',
    )
    const file = tmpFile('two_space.py', py)
    const result = readSection(file, 'Foo')
    expect(result?.lineStart).toBe(1)
    expect(result?.lineEnd).toBe(5)
    expect(result?.content).toContain('method_b')
  })

  it('nests a class inside a class one level below its enclosing class regardless of indent width', () => {
    const py = ['class Foo:', '  class Inner:', '    def m(self):', '      return 1', '  def method_a(self):', '    return 2', ''].join(
      '\n',
    )
    const file = tmpFile('nested_class.py', py)
    const foo = readSection(file, 'Foo')
    expect(foo?.lineStart).toBe(1)
    expect(foo?.lineEnd).toBe(6)
    const inner = readSection(file, 'Inner')
    expect(inner?.lineStart).toBe(2)
    expect(inner?.lineEnd).toBe(4)
  })

  it('normalises a tab-indented method to the same nesting level as a 4-space-indented sibling (regression: indent was measured as raw character count, so a 1-tab method compared as shallower than its 4-space sibling and the section resolver nested the sibling one level deeper instead of ending the first method there)', () => {
    const py = ['class Foo:', '\tdef method_a(self):', '\t\treturn 1', '    def method_b(self):', '        return 2', ''].join('\n')
    const file = tmpFile('mixed_tabs.py', py)
    const methodA = readSection(file, 'method_a')
    expect(methodA?.lineStart).toBe(2)
    expect(methodA?.lineEnd).toBe(3)
    expect(methodA?.content).not.toContain('method_b')
  })

  it('does not treat a def/class line inside a triple-quoted Python string as a phantom header (regression: findPythonHeaders had no open-delimiter tracking, unlike the tree-sitter indexer which never emits symbols from inside a string node, so text quoted inside a `"""..."""` template was misread as real headers and truncated the enclosing function at the string literal)', () => {
    const py = [
      'TEMPLATE = """',
      'def generated_handler():',
      '    return 42',
      '',
      'class GeneratedThing:',
      '    pass',
      '"""',
      '',
      '',
      'def real_function():',
      '    return TEMPLATE',
      '',
    ].join('\n')
    const file = tmpFile('templates.py', py)
    expect(listSections(file)).toEqual(['real_function'])
    const real = readSection(file, 'real_function')
    expect(real?.lineStart).toBe(10)

    const py2 = [
      'def build_module():',
      '    return """',
      'def generated():',
      '    return 1',
      '"""',
      '',
      '',
      'def after():',
      '    return 2',
      '',
    ].join('\n')
    const file2 = tmpFile('gen.py', py2)
    expect(listSections(file2)).toEqual(['build_module', 'after'])
    const buildModule = readSection(file2, 'build_module')
    expect(buildModule?.lineStart).toBe(1)
    expect(buildModule?.lineEnd).toBe(5)
    expect(buildModule?.content).toContain('def generated():')
  })

  it('returns null for an unreadable file', () => {
    expect(readSection('/no/such/path/nope.md', 'X')).toBeNull()
  })

  it('finds a real YAML key when comment lines precede it (comments are not headers)', () => {
    const yaml = [
      '# Application configuration',
      '# do not edit by hand',
      'database:',
      '  host: localhost',
      '  port: 5432',
      'logging:',
      '  level: info',
      '',
    ].join('\n')
    const file = tmpFile('config.yaml', yaml)
    const result = readSection(file, 'database')
    expect(result).not.toBeNull()
    expect(result?.heading).toBe('database')
    expect(result?.content).toContain('host: localhost')
    // A comment line must never be exposed as a section.
    expect(readSection(file, 'do not edit by hand')).toBeNull()
  })

  it('does not split a multi-line quoted YAML value into a phantom section (regression: the key-value header finder had no open-quote tracking across lines, unlike the yaml indexer, so a continuation line that itself looked like a key surfaced as a false header and truncated the real one)', () => {
    const yaml = [
      'title: "This is a long',
      'subtitle: not a real key',
      'still part of the title value"',
      'realkey: hello',
      '',
    ].join('\n')
    const file = tmpFile('config.yaml', yaml)
    expect(listSections(file)).toEqual(['title', 'realkey'])
    const title = readSection(file, 'title')
    expect(title?.lineStart).toBe(1)
    expect(title?.lineEnd).toBe(3)
    expect(title?.content).toContain('still part of the title value')
    expect(readSection(file, 'subtitle')).toBeNull()
  })

  it('does not split a multi-line quoted .env value into a phantom section (same bug family as the YAML case above, but through the .env quote-tracking path)', () => {
    const env = [
      'CERT="-----BEGIN CERT-----',
      'PRIVATE_KEY=not a real key',
      '-----END CERT-----"',
      'REALKEY=hello',
      '',
    ].join('\n')
    const file = tmpFile('.env', env)
    expect(listSections(file)).toEqual(['CERT', 'REALKEY'])
    const cert = readSection(file, 'CERT')
    expect(cert?.lineStart).toBe(1)
    expect(cert?.lineEnd).toBe(3)
    expect(readSection(file, 'PRIVATE_KEY')).toBeNull()
  })

  it('recognizes an `export `-prefixed .env key (regression: the live key-value header finder had no export-prefix handling, unlike the .env indexer\'s ENV_KEY_RE, so a shell-sourced `export FOO=bar` line was silently invisible to section listing/reading)', () => {
    const env = ['export FOO=bar', 'export TOKEN="abc123"', 'PLAIN=value', ''].join('\n')
    const file = tmpFile('.env', env)
    expect(listSections(file)).toEqual(['FOO', 'TOKEN', 'PLAIN'])
    const foo = readSection(file, 'FOO')
    expect(foo?.heading).toBe('FOO')
    // The key is what this test is about: an `export `-prefixed line must still be found and named. Its value is no longer printed, because a dotenv value is secret by the file's nature and is redacted at every read seam -- see src/dotenv_redact.ts and the guard test beside it.
    expect(foo?.content).toBe('export FOO=[REDACTED:dotenv_value]')
  })

  it('does not treat a `[section]`-looking line inside a triple-quoted TOML string as a phantom table header (regression: the live table header finder had no multi-line-string tracking, unlike the toml indexer, so text quoted inside a `"""..."""` description was misread as a real table and truncated the enclosing one)', () => {
    const toml = [
      '[project]',
      'name = "demo"',
      'description = """',
      'Example config you might paste:',
      '[server]',
      'host = "localhost"',
      '"""',
      'license = "MIT"',
      '',
      '[deploy]',
      'target = "prod"',
      '',
    ].join('\n')
    const file = tmpFile('repro.toml', toml)
    expect(listSections(file)).toEqual(['project', 'deploy'])
    const project = readSection(file, 'project')
    expect(project?.lineStart).toBe(1)
    expect(project?.lineEnd).toBe(8)
    expect(project?.content).toContain('license = "MIT"')
    expect(readSection(file, 'server')).toBeNull()
  })

  it('finds an INI [section] when a # comment precedes it', () => {
    const ini = ['# global config', '[database]', 'host=localhost', '[logging]', 'level=info', ''].join('\n')
    const file = tmpFile('settings.ini', ini)
    const result = readSection(file, 'database')
    expect(result).not.toBeNull()
    expect(result?.heading).toBe('database')
  })

  it('does not let a stray, net-unbalanced `[` in an INI value suppress a later real section header (regression: findTableHeaders applied the TOML multi-line-array bracket-depth tracker unconditionally, but INI has no multi-line array construct - an ordinary value like `format = [%(asctime)s %(message)s` was misread as opening a TOML array, and every following line, including a genuine `[section]` header, was silently swallowed as still inside it)', () => {
    const ini = ['[logging]', 'format = [%(asctime)s %(message)s', '[database]', 'host = localhost', ''].join('\n')
    const file = tmpFile('config.ini', ini)
    expect(listSections(file)).toEqual(['logging', 'database'])
    expect(readSection(file, 'database')).not.toBeNull()
  })

  it('does not let a stray, unmatched `"""` in an INI value suppress a later real section header (regression: findTableHeaders ran the TOML triple-quote span tracker unconditionally, but INI has no multi-line string construct - an ordinary value containing an unmatched triple-quote-length run was misread as opening a TOML multi-line string, and every following line, including a genuine `[section]` header, was silently swallowed as still inside it)', () => {
    const ini = ['[a]', 'note = """this is a stray triple quote, not a multiline string in INI', 'key = 1', '[b]', 'key = 2', ''].join('\n')
    const file = tmpFile('quotes.ini', ini)
    expect(listSections(file)).toEqual(['a', 'b'])
    expect(readSection(file, 'b')).not.toBeNull()
  })

  it('finds a TOML/INI table header that has a trailing inline comment on the same line (regression: TABLE_HEADER_RE was anchored to end-of-line with nothing allowed after the closing bracket, so a table declared as `[section] # comment` or `[section] ; comment` - both legal, common syntax - was silently dropped by the live reader even though the real indexer correctly captures it)', () => {
    const toml = ['[server]', 'host = "a"', '', '[database] # production settings', 'host = "b"', ''].join('\n')
    const tomlFile = tmpFile('x.toml', toml)
    expect(listSections(tomlFile)).toEqual(['server', 'database'])
    const database = readSection(tomlFile, 'database')
    expect(database?.heading).toBe('database')
    expect(database?.content).toContain('host = "b"')

    const ini2 = ['[database] ; prod', 'host=localhost', ''].join('\n')
    const iniFile = tmpFile('settings2.ini', ini2)
    expect(readSection(iniFile, 'database')?.heading).toBe('database')
  })

  it('does not absorb a later INI section into an earlier one just because its name starts with "<earlier>." (regression: findHeaders tagged every table-style header - TOML and INI alike - with the same kind, so INI sections were dispatched through tableSectionEndIndex, which applies TOML\'s dotted-name nesting rule; a `.` in an INI section name is just a name, never a nesting operator, so [server.pool] was silently swallowed into [server]\'s body instead of ending it)', () => {
    const ini = ['[server]', 'host = localhost', 'port = 8080', '', '[server.pool]', 'size = 10', '', '[client]', 'timeout = 30', ''].join('\n')
    const file = tmpFile('nested.ini', ini)
    const server = readSection(file, 'server')
    expect(server).not.toBeNull()
    expect(server?.lineEnd).toBe(3)
    expect(server?.content).not.toContain('[server.pool]')
    expect(listSections(file)).toEqual(['server', 'server.pool', 'client'])
  })

  it('finds an <h2> heading in an HTML file', () => {
    // Regression: html/liquid fell through findHeaders' unknown-language sniff, which never recognizes <hN> tags, so every html/liquid file routed to the key-value finder and `token-goat section` could never resolve a real heading.
    const html = ['<h1>Title</h1>', '<p>intro</p>', '<h2>Install</h2>', '<p>run the installer</p>'].join('\n')
    const file = tmpFile('page.html', html)
    const result = readSection(file, 'Install')
    expect(result).not.toBeNull()
    expect(result?.heading).toBe('Install')
    expect(result?.content).toContain('run the installer')
  })

  it('finds a heading whose text spans multiple lines (matching the indexer\'s dotall, whole-text scan)', () => {
    // Regression: findHtmlHeaders used a non-dotall regex and scanned line-by-line, so a heading formatted across multiple lines (as extractHtml/extractLiquid already handled via a `gis`-flagged whole-text scan) was indexed as a symbol but unreachable via the live `section` command -- the two implementations had drifted out of sync.
    const html = ['<h1>', '  Multi-line Title', '</h1>', '<p>body text</p>'].join('\n')
    const file = tmpFile('multiline.html', html)
    const result = readSection(file, 'Multi-line Title')
    expect(result).not.toBeNull()
    expect(result?.heading).toBe('Multi-line Title')
    expect(result?.content).toContain('body text')
  })

  it('does not find a heading commented out with <!-- --> (matching the indexer, which masks HTML comments before scanning)', () => {
    // Regression: findHtmlHeaders never called maskHtmlNoise, so a commented-out heading was reachable via the live `section` command even though the indexer correctly excludes it from symbols/sections -- the reverse of the multi-line-heading drift above.
    const html = ['<!-- <h1>Old Title</h1> -->', '<h2>Real Title</h2>', '<p>real body</p>'].join('\n')
    const file = tmpFile('commented.html', html)
    expect(readSection(file, 'Old Title')).toBeNull()
    const result = readSection(file, 'Real Title')
    expect(result).not.toBeNull()
    expect(result?.content).toContain('real body')
  })
})

describe('listSections regression: nested headings visibility', () => {
  it('lists all heading levels when section --list is called on a nested document', () => {
    const content = ['# Main Title', '## Section A', '### Subsection A1', '## Section B', '### Subsection B1'].join('\n')
    const file = tmpFile('nested.md', content)
    // This test verifies that when using section --list on a document with nested headings, the user sees the complete hierarchy, not just the top-level headings. Before the fix, listSections would only return ['Main Title'] (the shallowest level). After the fix (to findHeaders' underlying nesting-level logic), it returns all levels.
    const sections = listSections(file)
    expect(sections).toContain('Section A')
    expect(sections).toContain('Subsection A1')
    expect(sections).toContain('Section B')
    expect(sections).toContain('Subsection B1')
  })
})

describe('adjacent close+open fence markers regression', () => {
  it('does not promote a fenced comment to a heading and still finds a heading after the fence', () => {
    const content = [
      '# Guide',
      '## Usage',
      '```',
      '```js',
      '# this comment line is fenced content',
      '```',
      '',
      '## Install',
      'npm i foo',
      '',
    ].join('\n')
    const file = tmpFile('adjacent-fences.md', content)
    const sections = listSections(file)
    expect(sections).toEqual(['Guide', 'Usage', 'Install'])
    expect(sections).not.toContain('this comment line is fenced content')

    const result = readSection(file, 'Install')
    expect(result).not.toBeNull()
    expect(result?.heading).toBe('Install')
    expect(result?.content).toBe('## Install\nnpm i foo')
  })
})

describe('BOM stripping regression', () => {
  it('finds markdown heading in file with UTF-8 BOM', () => {
    const BOM = '﻿'
    const md = BOM + '# Section Title\nContent here'
    const file = tmpFile('bom.md', md)
    const result = readSection(file, 'Section Title')
    expect(result).not.toBeNull()
    expect(result?.heading).toBe('Section Title')
  })

  it('lists all sections in file with UTF-8 BOM', () => {
    const BOM = '﻿'
    const md = BOM + '# First\n## Second\n### Third'
    const file = tmpFile('nested-bom.md', md)
    const sections = listSections(file)
    expect(sections).toEqual(['First', 'Second', 'Third'])
  })
})

describe('findContainingSection', () => {
  it('finds the enclosing markdown heading for a symbol inside it', () => {
    const md = ['# Title', '', '## Install', 'line one', 'line two', 'line three', '', '## Usage', 'usage line'].join(
      '\n',
    )
    const file = tmpFile('containing.md', md)
    // "line two" is line 5 (1-based) -- inside the "## Install" section (lines 4-6).
    const result = findContainingSection(file, 5, 5)
    expect(result).not.toBeNull()
    expect(result?.heading).toBe('Install')
  })

  it('returns the innermost heading when sections nest', () => {
    const md = ['# Outer', 'outer body', '', '## Inner', 'inner body line'].join('\n')
    const file = tmpFile('nested-containing.md', md)
    // "inner body line" is line 5, inside both "# Outer" (1-5) and "## Inner" (4-5) -- the innermost (deepest/last) enclosing heading, "Inner", must win.
    const result = findContainingSection(file, 5, 5)
    expect(result).not.toBeNull()
    expect(result?.heading).toBe('Inner')
  })

  it('treats a symbol starting on its own header line as contained by that header, not just an ancestor (regression: the header-start bound used a strict `<`, so a symbol span beginning exactly at a header line - the common case when the header IS the symbol declaration - failed that header\'s own containment check and fell back to a shallower ancestor)', () => {
    const md = ['# Outer', 'outer body', '', '## Inner', 'inner body line'].join('\n')
    const file = tmpFile('self-containing.md', md)
    // "## Inner" is line 4 (1-based); a symbol spanning exactly that line must resolve to "Inner", not "Outer".
    const result = findContainingSection(file, 4, 4)
    expect(result).not.toBeNull()
    expect(result?.heading).toBe('Inner')
  })

  it('returns null when the file has no heading structure enclosing the symbol', () => {
    const text = ['line one', 'line two', 'line three'].join('\n')
    const file = tmpFile('plain.txt', text)
    expect(findContainingSection(file, 2, 2)).toBeNull()
  })

  it('returns null for an unreadable file', () => {
    expect(findContainingSection('/no/such/path/nope.md', 1, 1)).toBeNull()
  })
})

describe('fuzzy heading matching for minor phrasing differences', () => {
  const md = [
    '# Documentation',
    '',
    '## Installation Guide',
    'Run npm install.',
    '',
    '## Configuration Options',
    'Configure via token-goat.json.',
    '',
    '## Quick-Start & Usage Guide',
    'Follow these quick steps.',
  ].join('\n')

  it('resolves headings with minor typos (1-2 edit distance)', () => {
    const file = tmpFile('fuzzy1.md', md)
    const result = readSection(file, 'Instalation Guide')
    expect(result).not.toBeNull()
    expect(result?.heading).toBe('Installation Guide')
    expect(result?.redirectedFrom).toBe('Instalation Guide')
  })

  it('resolves singular query to plural heading', () => {
    const file = tmpFile('fuzzy2.md', md)
    const result = readSection(file, 'Configuration Option')
    expect(result).not.toBeNull()
    expect(result?.heading).toBe('Configuration Options')
  })

  it('resolves phrasing variation across punctuation and stop words', () => {
    const file = tmpFile('fuzzy3.md', md)
    const result = readSection(file, 'Quick Start Guide')
    expect(result).not.toBeNull()
    expect(result?.heading).toBe('Quick-Start & Usage Guide')
  })

  it('does not falsely match unrelated headings', () => {
    const file = tmpFile('fuzzy4.md', md)
    expect(readSection(file, 'Troubleshooting Guide')).toBeNull()
  })

  it.each(['.md', '.txt'])('resolves fuzzy and prefix headings in a long %s document', (extension) => {
    const sections = Array.from({ length: 300 }, (_, index) => `## Section ${index}\nbody ${index}`)
    sections.push('## Runtime Configuration Section\nmatch body')
    const file = tmpFile(`long-section${extension}`, sections.join('\n'))

    expect(readSection(file, 'Runtime')?.heading).toBe('Runtime Configuration Section')
    const result = readSection(file, 'Runtime Configuraton Section')
    expect(result?.heading).toBe('Runtime Configuration Section')
    expect(result?.content).toContain('match body')
  })
})
