import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import * as fs from 'node:fs'
import * as path from 'node:path'
import * as os from 'node:os'

import {
  parseIndex,
  pruneIndex,
  findContentDuplicates,
  auditClaudeMd,
} from '../src/memory_prune.js'
import { estimateTokens } from '../src/compact.js'
import { isAvailable, setPipelineFnForTesting } from '../src/embeddings.js'
import { clearModuleCaches } from '../src/reset.js'

describe('parseIndex', () => {
  it('parses valid index entries', () => {
    const text = '- [Title One](file_one.md)\n- [Title Two](file_two.md)\n'
    const [, entries] = parseIndex(text)

    expect(entries).toHaveLength(2)
    expect(entries[0]).toMatchObject({
      title: 'Title One',
      target: 'file_one.md',
      lineno: 0,
    })
    expect(entries[1]).toMatchObject({
      title: 'Title Two',
      target: 'file_two.md',
      lineno: 1,
    })
  })

  it('preserves passthrough lines (headers, blanks)', () => {
    const text = '# MEMORY\n\n- [Entry](target.md)\n\nSome notes\n'
    const [passthrough, entries] = parseIndex(text)

    expect(entries).toHaveLength(1)
    expect(passthrough).toHaveLength(4)
    expect(passthrough.map((p) => p[0])).toEqual([0, 1, 3, 4])
  })

  it('handles entries with special characters in title', () => {
    const text = '- [Title with "quotes" and `code`](target.md)\n'
    const [, entries] = parseIndex(text)

    expect(entries[0]?.title).toBe('Title with "quotes" and `code`')
  })

  it('ignores non-entry lines', () => {
    const text = 'plain text\n- just dashes\n- [Title](target.txt)\n'
    const [passthrough, entries] = parseIndex(text)

    expect(entries).toHaveLength(0)
    expect(passthrough).toHaveLength(3)
  })

  it('handles entries with leading whitespace', () => {
    const text = '  - [Title](target.md)\n'
    const [, entries] = parseIndex(text)

    expect(entries).toHaveLength(1)
    expect(entries[0]?.title).toBe('Title')
  })

  it('preserves raw line content exactly', () => {
    const text = '- [T1](f1.md)\n- [T2](f2.md)'
    const [, entries] = parseIndex(text)

    expect(entries[0]?.raw).toBe('- [T1](f1.md)\n')
    expect(entries[1]?.raw).toBe('- [T2](f2.md)')
  })

  it('handles empty input', () => {
    const [passthrough, entries] = parseIndex('')
    expect(passthrough).toHaveLength(0)
    expect(entries).toHaveLength(0)
  })

  it('rejects .txt targets (only .md)', () => {
    const text = '- [Title](target.txt)\n'
    const [, entries] = parseIndex(text)
    expect(entries).toHaveLength(0)
  })
})

describe('pruneIndex', () => {
  let tempDir: string

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memory-test-'))
  })

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true })
  })

  it('detects dead links (missing target files)', () => {
    const memoryMd = `- [Entry 1](exists.md)
- [Entry 2](missing.md)
`
    fs.writeFileSync(path.join(tempDir, 'MEMORY.md'), memoryMd)
    fs.writeFileSync(path.join(tempDir, 'exists.md'), 'content')

    const result = pruneIndex(tempDir)

    expect(result.removedDead).toHaveLength(1)
    expect(result.removedDead[0]?.target).toBe('missing.md')
    expect(result.kept).toBe(1)
    expect(result.changed).toBe(true)
  })

  it('detects duplicate targets (keeps first)', () => {
    const memoryMd = `- [First](target.md)
- [Duplicate](target.md)
`
    fs.writeFileSync(path.join(tempDir, 'MEMORY.md'), memoryMd)
    fs.writeFileSync(path.join(tempDir, 'target.md'), 'content')

    const result = pruneIndex(tempDir)

    expect(result.removedDup).toHaveLength(1)
    expect(result.removedDup[0]?.title).toBe('Duplicate')
    expect(result.kept).toBe(1)
  })

  // Regression: a percent-encoded target (`my%20note.md`) was checked as a literal name and deleted as dead.
  it('does not flag a percent-encoded link target as dead when the decoded file exists', () => {
    // Provenance: FORMAT-DERIVED (a link target is a URL-encoded path, per CommonMark link destinations).
    fs.writeFileSync(path.join(tempDir, 'MEMORY.md'), '- [Spaced](my%20note.md)\n')
    fs.writeFileSync(path.join(tempDir, 'my note.md'), 'content')

    const result = pruneIndex(tempDir)

    expect(result.removedDead).toHaveLength(0)
    expect(result.kept).toBe(1)
    expect(result.changed).toBe(false)
  })

  // decodeURI keeps %23 and %2F encoded, so a file named with # or / was reported dead.
  it('does not flag a link target whose # or / is percent-encoded when the decoded file exists', () => {
    fs.writeFileSync(path.join(tempDir, 'MEMORY.md'), '- [Hash](a%23b.md)\n- [Slash](sub%2Fnote.md)\n')
    fs.writeFileSync(path.join(tempDir, 'a#b.md'), 'content')
    fs.mkdirSync(path.join(tempDir, 'sub'))
    fs.writeFileSync(path.join(tempDir, 'sub', 'note.md'), 'content')

    const result = pruneIndex(tempDir)

    expect(result.removedDead).toHaveLength(0)
    expect(result.kept).toBe(2)
    expect(result.changed).toBe(false)
  })

  // Regression (bug #243): path.join(memoryDir, target) mangles both a URL target and an absolute-path target into a bogus path that always reports as missing, so genuinely-valid entries were silently classified as dead and deleted with no confirmation. A URL is never resolvable locally (and is not "dead" by that measure); an absolute path must be existsSync-checked directly rather than joined onto memoryDir.
  it('does not flag a URL-target entry as dead', () => {
    const memoryMd = `- [Spec](https://github.com/example/repo/blob/main/SPEC.md)
`
    fs.writeFileSync(path.join(tempDir, 'MEMORY.md'), memoryMd)

    const result = pruneIndex(tempDir)

    expect(result.removedDead).toHaveLength(0)
    expect(result.kept).toBe(1)
    expect(result.changed).toBe(false)
  })

  it('does not flag an absolute-path-target entry as dead when the real file exists', () => {
    const absDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memory-abs-'))
    const absTarget = path.join(absDir, 'abs-note.md')
    fs.writeFileSync(absTarget, 'content')
    try {
      const posixAbsTarget = absTarget.split(path.sep).join('/')
      const memoryMd = `- [Abs Note](${posixAbsTarget})
`
      fs.writeFileSync(path.join(tempDir, 'MEMORY.md'), memoryMd)

      const result = pruneIndex(tempDir)

      expect(result.removedDead).toHaveLength(0)
      expect(result.kept).toBe(1)
      expect(result.changed).toBe(false)
    } finally {
      fs.rmSync(absDir, { recursive: true, force: true })
    }
  })

  it('still flags a genuinely broken relative-path entry as dead', () => {
    const memoryMd = `- [Missing](does-not-exist.md)
`
    fs.writeFileSync(path.join(tempDir, 'MEMORY.md'), memoryMd)

    const result = pruneIndex(tempDir)

    expect(result.removedDead).toHaveLength(1)
    expect(result.removedDead[0]?.target).toBe('does-not-exist.md')
    expect(result.changed).toBe(true)
  })

  it('rewrites MEMORY.md when dry_run is false', () => {
    const memoryMd = `- [Entry 1](exists.md)
- [Entry 2](missing.md)
`
    fs.writeFileSync(path.join(tempDir, 'MEMORY.md'), memoryMd)
    fs.writeFileSync(path.join(tempDir, 'exists.md'), 'content')

    const result = pruneIndex(tempDir, { dryRun: false })

    expect(result.changed).toBe(true)
    const rewritten = fs.readFileSync(path.join(tempDir, 'MEMORY.md'), 'utf-8')
    expect(rewritten).not.toContain('missing.md')
    expect(rewritten).toContain('Entry 1')
  })

  it('does not rewrite when dry_run is true', () => {
    const memoryMd = `- [Entry 1](exists.md)
- [Entry 2](missing.md)
`
    fs.writeFileSync(path.join(tempDir, 'MEMORY.md'), memoryMd)
    fs.writeFileSync(path.join(tempDir, 'exists.md'), 'content')

    const result = pruneIndex(tempDir, { dryRun: true })

    expect(result.changed).toBe(true)
    const onDisk = fs.readFileSync(path.join(tempDir, 'MEMORY.md'), 'utf-8')
    expect(onDisk).toBe(memoryMd)
  })

  it('returns no change when MEMORY.md is absent', () => {
    const result = pruneIndex(tempDir)

    expect(result.changed).toBe(false)
    expect(result.removedDead).toHaveLength(0)
    expect(result.removedDup).toHaveLength(0)
  })

  it('returns no change when all entries are valid', () => {
    const memoryMd = `- [Entry 1](f1.md)
- [Entry 2](f2.md)
`
    fs.writeFileSync(path.join(tempDir, 'MEMORY.md'), memoryMd)
    fs.writeFileSync(path.join(tempDir, 'f1.md'), 'content1')
    fs.writeFileSync(path.join(tempDir, 'f2.md'), 'content2')

    const result = pruneIndex(tempDir)

    expect(result.changed).toBe(false)
  })

  it('preserves non-entry lines (headers, notes)', () => {
    const memoryMd = `# MEMORY

- [Entry 1](exists.md)

Some notes here
- [Entry 2](missing.md)
`
    fs.writeFileSync(path.join(tempDir, 'MEMORY.md'), memoryMd)
    fs.writeFileSync(path.join(tempDir, 'exists.md'), 'content')

    pruneIndex(tempDir, { dryRun: false })

    const rewritten = fs.readFileSync(path.join(tempDir, 'MEMORY.md'), 'utf-8')
    expect(rewritten).toContain('# MEMORY')
    expect(rewritten).toContain('Some notes here')
  })

  it('calculates tokens saved from removed lines', () => {
    const memoryMd = `- [Entry 1](exists.md)
- [Entry 2](missing.md)
`
    fs.writeFileSync(path.join(tempDir, 'MEMORY.md'), memoryMd)
    fs.writeFileSync(path.join(tempDir, 'exists.md'), 'content')

    const result = pruneIndex(tempDir)

    // Exactly one dead entry line ("- [Entry 2](missing.md)\n", 24 chars) is removed -- pin the real estimateTokens() value instead of just ">0", so a regression that dropped the wrong line's contribution (still non-zero) is caught too.
    expect(result.tokensSaved).toBe(9)
  })

  it('tokensSaved is sum of per-entry estimates, not estimate of concatenated string', () => {
    // Use entries whose length is a multiple of 3 so that floor arithmetic guarantees sum-of-individual > estimate-of-concatenation (difference = N-1 = 2 for N=3). "- [D](x.md)\n" is 12 chars (divisible by 3).
    const line1 = '- [D](x.md)\n'
    const line2 = '- [E](y.md)\n'
    const line3 = '- [F](z.md)\n'
    const memoryMd = line1 + line2 + line3
    fs.writeFileSync(path.join(tempDir, 'MEMORY.md'), memoryMd)

    const result = pruneIndex(tempDir)

    expect(result.removedDead).toHaveLength(3)
    const expectedSum = estimateTokens(line1) + estimateTokens(line2) + estimateTokens(line3)
    expect(result.tokensSaved).toBe(expectedSum)
    // Verify per-entry sum > combined estimate, proving the old single-call code undercounted
    const combinedEstimate = estimateTokens(line1 + line2 + line3)
    expect(expectedSum).toBeGreaterThan(combinedEstimate)
  })

  it('handles combined dead and duplicate entries', () => {
    const memoryMd = `- [First](target.md)
- [Dup](target.md)
- [Dead](missing.md)
- [Second](f2.md)
`
    fs.writeFileSync(path.join(tempDir, 'MEMORY.md'), memoryMd)
    fs.writeFileSync(path.join(tempDir, 'target.md'), 'content')
    fs.writeFileSync(path.join(tempDir, 'f2.md'), 'content')

    const result = pruneIndex(tempDir)

    expect(result.removedDead).toHaveLength(1)
    expect(result.removedDup).toHaveLength(1)
    expect(result.kept).toBe(2)
  })

  it('ensures trailing newline in rewritten file', () => {
    // Include a dead link so the file will be rewritten
    const memoryMd = '- [Entry](exists.md)\n- [Dead](missing.md)' // no trailing newline
    fs.writeFileSync(path.join(tempDir, 'MEMORY.md'), memoryMd)
    fs.writeFileSync(path.join(tempDir, 'exists.md'), 'content')

    pruneIndex(tempDir, { dryRun: false })

    const rewritten = fs.readFileSync(path.join(tempDir, 'MEMORY.md'), 'utf-8')
    expect(rewritten.endsWith('\n')).toBe(true)
  })
})

describe('findContentDuplicates', () => {
  let tempDir: string

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dups-test-'))
  })

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true })
  })

  it('returns empty list for < 2 files', async () => {
    fs.writeFileSync(path.join(tempDir, 'single.md'), 'content')
    const result = await findContentDuplicates(tempDir)
    expect(result).toHaveLength(0)
  })

  it('detects similar content using jaccard', async () => {
    const content1 = 'the quick brown fox jumps over the lazy dog'
    const content2 = 'the quick brown fox jumps over the lazy cat'
    fs.writeFileSync(path.join(tempDir, 'file1.md'), content1)
    fs.writeFileSync(path.join(tempDir, 'file2.md'), content2)

    const result = await findContentDuplicates(tempDir, { threshold: 0.5 })

    // Exactly one cluster of the two files -- pin the exact deterministic Jaccard similarity (7 shared words / 9 union words, rounded to 3dp) instead of just ">0"/">0", so a regression in the similarity math (still non-zero) is caught too.
    expect(result.length).toBe(1)
    expect(result[0]?.similarity).toBe(0.778)
    expect(result[0]?.method).toBe('jaccard')
  })

  it('returns empty when similarity below threshold', async () => {
    const content1 = 'completely different content one'
    const content2 = 'xyz abc def ghi jkl mno pqr stu vwx'
    fs.writeFileSync(path.join(tempDir, 'file1.md'), content1)
    fs.writeFileSync(path.join(tempDir, 'file2.md'), content2)

    const result = await findContentDuplicates(tempDir, { threshold: 0.9 })

    expect(result).toHaveLength(0)
  })

  it('ignores MEMORY.md file', async () => {
    fs.writeFileSync(path.join(tempDir, 'MEMORY.md'), 'memory content')
    fs.writeFileSync(path.join(tempDir, 'other.md'), 'memory content')

    const result = await findContentDuplicates(tempDir, { threshold: 0.5 })

    expect(result.length).toBe(0)
  })

  it('includes tokens in cluster', async () => {
    fs.writeFileSync(path.join(tempDir, 'file1.md'), 'some content here')
    fs.writeFileSync(path.join(tempDir, 'file2.md'), 'some content here')

    const result = await findContentDuplicates(tempDir, { threshold: 0.5 })

    // Both files are the identical 17-char 'some content here' snippet -- pin the exact sum of both members' estimateTokens() (6 each) instead of just ">0".
    expect(result[0]?.tokens).toBe(12)
  })

  it('handles YAML frontmatter correctly', async () => {
    const withFrontmatter = `---
description: test file
---
the quick brown fox`
    const similar = `---
description: test file
---
the quick brown fox`

    fs.writeFileSync(path.join(tempDir, 'file1.md'), withFrontmatter)
    fs.writeFileSync(path.join(tempDir, 'file2.md'), similar)

    const result = await findContentDuplicates(tempDir, { threshold: 0.5 })

    // Both files reduce to the identical post-frontmatter body -- pin the exact single-cluster count instead of just ">0".
    expect(result.length).toBe(1)
  })
})

// Regression: `_opts.threshold` was dead text accidentally merged into a `//` comment on the same physical line, so no caller-supplied threshold ever reached any comparison -- the Jaccard fallback used its own hardcoded constant (correct, matches pre-port Python), but the embedding/cosine path that threshold is actually meant to govern was never ported at all ("not implemented in this port; skip gracefully"), even though this repo already ships a working embeddings module used elsewhere for semantic search. These tests exercise the now-wired embedding path directly (bypassing the real embedding pipeline via setPipelineFnForTesting) and prove `threshold` actually changes clustering output -- the pre-fix hardcoded-Jaccard-only behavior would fail both assertions below.
describe('findContentDuplicates embedding path (regression)', () => {
  let tempDir: string
  let prevEmbeddingsEnv: string | undefined

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dups-embed-test-'))
    prevEmbeddingsEnv = process.env['TOKEN_GOAT_EMBEDDINGS_ENABLED']
    process.env['TOKEN_GOAT_EMBEDDINGS_ENABLED'] = 'true'
  })

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true })
    clearModuleCaches()
    if (prevEmbeddingsEnv === undefined) {
      delete process.env['TOKEN_GOAT_EMBEDDINGS_ENABLED']
    } else {
      process.env['TOKEN_GOAT_EMBEDDINGS_ENABLED'] = prevEmbeddingsEnv
    }
  })

  // file1/file2 embed to near-identical vectors (cosine ~0.999); file3 embeds orthogonal.
  function fakeVecFor(text: string): Float32Array {
    const near = text.includes('file1') || text.includes('file2')
    const vec = new Float32Array(384).fill(0)
    if (near) {
      vec[0] = 1
      vec[1] = text.includes('file2') ? 0.02 : 0
    } else {
      vec[1] = 1
    }
    return vec
  }

  it.skipIf(!isAvailable())('uses the embedding path and clusters above threshold', async () => {
    setPipelineFnForTesting(async () => async (text: string) => ({ data: fakeVecFor(text) }))
    fs.writeFileSync(path.join(tempDir, 'file1.md'), 'file1 content')
    fs.writeFileSync(path.join(tempDir, 'file2.md'), 'file2 content')
    fs.writeFileSync(path.join(tempDir, 'file3.md'), 'file3 content')

    const result = await findContentDuplicates(tempDir, { threshold: 0.9 })

    expect(result).toHaveLength(1)
    expect(result[0]?.method).toBe('embedding')
    expect(result[0]?.members.sort()).toEqual(
      [path.join(tempDir, 'file1.md'), path.join(tempDir, 'file2.md')].sort(),
    )
  })

  it.skipIf(!isAvailable())('respects a stricter threshold that excludes the same near-duplicate pair', async () => {
    setPipelineFnForTesting(async () => async (text: string) => ({ data: fakeVecFor(text) }))
    fs.writeFileSync(path.join(tempDir, 'file1.md'), 'file1 content')
    fs.writeFileSync(path.join(tempDir, 'file2.md'), 'file2 content')

    const result = await findContentDuplicates(tempDir, { threshold: 0.9999 })

    expect(result).toHaveLength(0)
  })
})

describe('auditClaudeMd', () => {
  let tempDir: string

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'audit-test-'))
  })

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true })
  })

  it('detects exact duplicate lines', () => {
    const file = path.join(tempDir, 'CLAUDE.md')
    const content = `# Header
Some line
Some line
Different line
`
    fs.writeFileSync(file, content)

    const reports = auditClaudeMd([file])

    expect(reports).toHaveLength(1)
    expect(reports[0]?.exactDupLines).toHaveLength(1)
    expect(reports[0]?.exactDupLines[0]?.[2]).toBe('Some line')
  })

  it('detects duplicate section headings', () => {
    const file = path.join(tempDir, 'CLAUDE.md')
    const content = `## Section One
content
## Section One
content
`
    fs.writeFileSync(file, content)

    const reports = auditClaudeMd([file])

    expect(reports[0]?.dupSections).toHaveLength(1)
    expect(reports[0]?.dupSections[0]?.[0]).toBe('## Section One')
    expect(reports[0]?.dupSections[0]?.[1]).toHaveLength(2)
  })

  // Regression: a repeated fence or table rule was reported as a duplicate, and `memory --fix` deleted it.
  it('does not report a repeated fence, table rule, rule or code line as a duplicate', () => {
    const file = path.join(tempDir, 'CLAUDE.md')
    // Provenance: HAND-DERIVED (a hand-shaped CLAUDE.md with a code block, a table and horizontal rules).
    const content = [
      '# Header',
      '```ts',
      'return 1',
      '}',
      '```',
      '```ts',
      'return 2',
      '}',
      '```',
      '| a | b |',
      '|---|---|',
      '| c | d |',
      '|---|---|',
      '---',
      '---',
      'Prose line',
      'Prose line',
      '',
    ].join('\n')
    fs.writeFileSync(file, content)

    const reports = auditClaudeMd([file])

    expect(reports[0]?.exactDupLines.map(([, , line]) => line)).toEqual(['Prose line'])
  })

  // Provenance: FORMAT-DERIVED (CommonMark 4.5: a fence closes only on the same character with a run at least as long as the opener; a shorter run inside is content).
  it('keeps the command inside a four-backtick block that holds two three-backtick blocks', () => {
    const file = path.join(tempDir, 'CLAUDE.md')
    const content = ['# Header', '````md', '```sh', 'npm run build', '```', 'text between', '```sh', 'npm run build', '```', '````', 'Prose line', 'Prose line', ''].join('\n')
    fs.writeFileSync(file, content)

    const reports = auditClaudeMd([file])

    expect(reports[0]?.exactDupLines.map(([, , line]) => line)).toEqual(['Prose line'])
  })

  it('still ends a block on a fence of its own character and length, and a tilde block is not closed by backticks', () => {
    const file = path.join(tempDir, 'CLAUDE.md')
    const content = ['~~~', '```', 'same line', '~~~', 'same line', 'same line', '```', 'x', '```', ''].join('\n')
    fs.writeFileSync(file, content)

    const reports = auditClaudeMd([file])

    expect(reports[0]?.exactDupLines.map(([first, second]) => [first, second])).toEqual([[4, 5]])
  })

  it('counts tokens correctly', () => {
    const file = path.join(tempDir, 'CLAUDE.md')
    const content = 'Short content'
    fs.writeFileSync(file, content)

    const reports = auditClaudeMd([file])

    // Pin the exact estimateTokens() value for the 13-char file content instead of just ">0".
    expect(reports[0]?.tokens).toBe(5)
  })

  it('ignores blank lines', () => {
    const file = path.join(tempDir, 'CLAUDE.md')
    const content = `line 1

line 1
`
    fs.writeFileSync(file, content)

    const reports = auditClaudeMd([file])

    // blank line is not counted as duplicate
    expect(reports[0]?.exactDupLines).toHaveLength(1)
  })

  it('handles cross-file overlaps', () => {
    const file1 = path.join(tempDir, 'CLAUDE1.md')
    const file2 = path.join(tempDir, 'CLAUDE2.md')
    const sharedLine = 'This line appears in both files'

    fs.writeFileSync(file1, `${sharedLine}\nOther content1`)
    fs.writeFileSync(file2, `${sharedLine}\nOther content2`)

    const reports = auditClaudeMd([file1, file2])

    const file1Report = reports.find((r) => r.path === file1)
    const file2Report = reports.find((r) => r.path === file2)

    // Only the shared line overlaps (each file's "Other content" line is unique to it) -- pin the exact single-entry overlap text (including which sibling file it's shared with) instead of just ">0", so a regression that mis-attributed the overlap or dropped/doubled the "Other content" lines into the overlap set (still non-empty) is caught too.
    expect(file1Report?.crossFileOverlaps).toEqual(['"This line appears in both files" also in CLAUDE2.md'])
    expect(file2Report?.crossFileOverlaps).toEqual(['"This line appears in both files" also in CLAUDE1.md'])
  })

  it('caps cross-file overlaps to 10', () => {
    const file1 = path.join(tempDir, 'CLAUDE1.md')
    const file2 = path.join(tempDir, 'CLAUDE2.md')

    // Create 20 shared lines
    const lines1 = Array.from({ length: 20 }, (_, i) => `Shared line ${i}`)
    const lines2 = Array.from({ length: 20 }, (_, i) => `Shared line ${i}`)

    fs.writeFileSync(file1, lines1.join('\n'))
    fs.writeFileSync(file2, lines2.join('\n'))

    const reports = auditClaudeMd([file1, file2])

    const file1Report = reports.find((r) => r.path === file1)
    expect(file1Report?.crossFileOverlaps.length).toBeLessThanOrEqual(10)
  })

  it('skips missing files gracefully', () => {
    const file1 = path.join(tempDir, 'exists.md')
    const file2 = path.join(tempDir, 'missing.md')

    fs.writeFileSync(file1, 'content')

    const reports = auditClaudeMd([file1, file2])

    expect(reports).toHaveLength(1)
    expect(reports[0]?.path).toBe(file1)
  })

  it('handles files with no issues', () => {
    const file = path.join(tempDir, 'CLAUDE.md')
    const content = `# Header 1
Content 1

# Header 2
Content 2
`
    fs.writeFileSync(file, content)

    const reports = auditClaudeMd([file])

    expect(reports[0]?.exactDupLines).toHaveLength(0)
    expect(reports[0]?.dupSections).toHaveLength(0)
  })

  it('preserves line numbers in findings', () => {
    const file = path.join(tempDir, 'CLAUDE.md')
    const content = `line 0
line 1
line 2
line 0
`
    fs.writeFileSync(file, content)

    const reports = auditClaudeMd([file])

    const dup = reports[0]?.exactDupLines[0]
    expect(dup?.[0]).toBe(0) // first occurrence at line 0
    expect(dup?.[1]).toBe(3) // duplicate at line 3
  })

  it('handles long lines in cross-file overlaps (truncate with ellipsis)', () => {
    const file1 = path.join(tempDir, 'CLAUDE1.md')
    const file2 = path.join(tempDir, 'CLAUDE2.md')

    const longLine = 'x'.repeat(100)
    fs.writeFileSync(file1, longLine)
    fs.writeFileSync(file2, longLine)

    const reports = auditClaudeMd([file1, file2])

    const file1Report = reports.find((r) => r.path === file1)
    // Floor first: the assertion below used to sit behind `if (file1Report?.crossFileOverlaps.length ?? 0 > 0)`, which binds as `length ?? (0 > 0)` and, more to the point, let a report with no cross-file overlap at all report passed while checking no truncation.
    expect(file1Report).toBeDefined()
    expect(file1Report!.crossFileOverlaps.length).toBeGreaterThan(0)
    expect(file1Report!.crossFileOverlaps[0]).toContain('…')
  })
})
