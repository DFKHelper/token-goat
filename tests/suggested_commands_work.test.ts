/** Suggested commands that failed when run: pandoc for spreadsheet and slide files, `Name #N` headings the section reader opened elsewhere, and monitoring rows that sat behind a broader row. Provenance: FORMAT-DERIVED for pandoc's input list (https://pandoc.org/MANUAL.html, fetched this run, names odt and no ods, odp or ott); HAND-DERIVED for the markdown and the command examples. */
import { describe, expect, it } from 'vitest'

import { handleOfficeBinary } from '../src/hints/file_type_handler.js'
import { getMonitoringRecallHint, MONITORING_COMMAND_PATTERNS } from '../src/hints/lang_patterns.js'
import { headingTreeParts } from '../src/hint_target.js'
import { extractMarkdownHeadings } from '../src/hints/markdown_hints.js'
import { extractSection } from '../src/section_reader.js'

describe('handleOfficeBinary suggests a command that reads the file', () => {
  it.each(['ods', 'odp'])('converts .%s with soffice, not pandoc', (ext) => {
    const message = handleOfficeBinary(`/p/data.${ext}`).message ?? ''
    expect(message).toContain('soffice --headless --convert-to')
    expect(message).not.toContain('pandoc "')
  })

  it('names the odt reader for an .ott template', () => {
    expect(handleOfficeBinary('/p/t.ott').message).toContain('pandoc -f odt "/p/t.ott" -t plain')
  })

  it('keeps plain pandoc for .odt', () => {
    const message = handleOfficeBinary('/p/d.odt').message ?? ''
    expect(message).toContain('pandoc "/p/d.odt" -t plain')
    expect(message).not.toContain('-f odt')
  })
})

describe('heading numbers in the hint are the ones section resolves', () => {
  // HAND-DERIVED: Example repeats across levels and in another case, and an H4 sits between the shown ones.
  const md = ['# Guide', '## Example', 'a', '#### Example', 'b', '## example', 'c', '## Other', 'd', '### EXAMPLE', 'e', ''].join('\n')

  it('every numbered name the hint lists opens the line the hint named', () => {
    const shown = extractMarkdownHeadings(md)
    const { sectionsList } = headingTreeParts(shown, '/p/g.md', md)
    const listed = sectionsList.split('\n').map((l) => l.replace(/^\s*#+ /, '').trim()).filter((l) => l !== '')
    expect(listed.length).toBe(shown.length)
    const all = extractMarkdownHeadings(md, Infinity)
    listed.forEach((name, i) => {
      const section = extractSection(md, name)
      expect(section?.lineStart, name).toBeDefined()
      expect(section?.heading.toLowerCase()).toBe(shown[i]!.text.toLowerCase())
      expect(section?.lineStart).toBe(shown[i]!.lineNumber)
    })
    expect(all.length).toBeGreaterThan(shown.length)
  })
})

describe('MONITORING_COMMAND_PATTERNS order', () => {
  // HAND-DERIVED: one command each specific row must win, with the hint of that row.
  it.each([
    ['gh run view 123 --log', '--tail 100 --grep "Error|FAIL|error"', 'gh run view'],
    ['git diff --cached', '--grep "@@|\\+\\+\\+|---|diff --git"', '--cached'],
    ['cargo watch -x check', '--tail 20 --grep "error\\[|warning\\["', '^cargo watch'],
  ])('%s is answered by its own row', (cmd, hint, rowSource) => {
    expect(getMonitoringRecallHint(cmd)).toBe(hint)
    const first = MONITORING_COMMAND_PATTERNS.find(({ pattern }) => pattern.test(cmd))
    expect(first?.recallHint).toBe(hint)
    // The git diff rows share one hint, so the winning row is named by its source.
    expect(first?.pattern.source).toContain(rowSource)
  })

  // HAND-DERIVED: one sample command per row, in the row order of MONITORING_COMMAND_PATTERNS; the first matching row must be the row at the same position, so a row an earlier one shadows fails here.
  const ROW_SAMPLES = [
    'gh run view 123 --log',
    'gh run watch 123',
    'gh pr checks 5',
    'gh pr view 5',
    'gh pr list',
    'gh issue view 7',
    'gh workflow run ci.yml',
    'next dev',
    'next build',
    'vite --port 3000',
    'nuxt dev',
    'remix dev',
    'astro dev',
    'vitest run tests/a.test.ts',
    'jest --watch',
    'pytest -x',
    'cargo watch -x check',
    'cargo test --lib',
    'go test ./...',
    'docker logs web',
    'docker-compose logs web',
    'nodemon server.js',
    'air -c .air.toml',
    'watchexec -e rs make',
    'eslint src',
    'prettier --check .',
    'npx tsc --noEmit',
    'ruff check .',
    'cargo clippy',
    'git diff --cached',
    'git diff HEAD',
    'git push origin main',
    'npm run test',
    'npm run build',
    'npm run lint',
    'node scripts/migrate.mjs',
    'codex exec review',
    'glm.sh review',
    'cat src/index.ts',
    'powershell -Command Get-Process node',
    'token-goat section "a.md::Heading"',
    'token-goat outline src/a.ts',
    'token-goat symbol foo',
  ]

  it('the sample table has one command for every row', () => {
    expect(ROW_SAMPLES).toHaveLength(MONITORING_COMMAND_PATTERNS.length)
  })

  it.each(ROW_SAMPLES.map((cmd, index) => [index, cmd] as const))('row %i: %s reaches its own row, not an earlier one', (index, cmd) => {
    const first = MONITORING_COMMAND_PATTERNS.findIndex(({ pattern }) => pattern.test(cmd))
    expect(first).toBe(index)
  })

  it('the broader rows still answer their own commands', () => {
    expect(getMonitoringRecallHint('gh run view 123')).toBe('--grep "fail|error|pass|✓|✗|conclusion"')
    expect(getMonitoringRecallHint('git diff HEAD')).toBe('--grep "@@|\\+\\+\\+|---|diff --git"')
    expect(getMonitoringRecallHint('cargo test')).toBe('--grep "FAILED|ok|error\\["')
  })
})
