// Regression (SKILL-HIT-LOCK-TOCTOU): incrementSkillHit used to do a plain read-modify-write on its <skill>.hits sidecar with no concurrency protection -- two callers hitting the same skill at nearly the same time could both read count:N, both increment to N+1 locally, and whichever wrote last silently dropped the other caller's hit. The fix wraps the read-modify-write in an mkdir-based lock (acquireSkillHitLock in skill_cache.ts).
//
// To prove the race deterministically instead of hoping real scheduling happens to interleave, this guards fs.readFile for one specific hits file with a synchronization barrier: every concurrent read of that path is held open until `expectedConcurrent` reads are simultaneously pending, then all are released together -- forcing every unlocked caller to observe the same pre-increment count before any of them writes. A short escape-hatch timeout releases a solo pending read on its own so the locked (fixed) case -- where a correct lock never lets more than one caller reach this read at a time -- doesn't hang waiting for a concurrency level the fix is specifically designed to prevent. vi.spyOn cannot patch fs/promises exports (non-configurable), so a module mock with hoisted state is the portable way to inject this, matching pack_toctou_race.test.ts, parser_sha_race.test.ts, and worker_draining_rmfail.test.ts.
const mockState = vi.hoisted(() => ({
  delayReadPath: '' as string,
  expectedConcurrent: 0,
  pending: [] as Array<() => void>,
  failMkdirPath: '' as string,
}))
vi.mock('fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof fs>()
  const guardedReadFile = (async (p: unknown, ...rest: unknown[]) => {
    if (mockState.delayReadPath && typeof p === 'string' && p === mockState.delayReadPath) {
      await new Promise<void>((resolve) => {
        mockState.pending.push(resolve)
        if (mockState.pending.length >= mockState.expectedConcurrent) {
          const toRelease = mockState.pending.splice(0, mockState.pending.length)
          toRelease.forEach((r) => r())
        } else {
          setTimeout(() => {
            const idx = mockState.pending.indexOf(resolve)
            if (idx !== -1) {
              mockState.pending.splice(idx, 1)
              resolve()
            }
          }, 15)
        }
      })
    }
    return (actual.readFile as (...args: unknown[]) => Promise<unknown>)(p, ...rest)
  }) as typeof actual.readFile
  // Fails the first mkdir attempt against a specific path with a non-EEXIST error, simulating the transient Windows race where a just-rmdir'd lock directory briefly rejects an immediate re-mkdir with e.g. EPERM/EBUSY instead of ENOENT/success.
  const guardedMkdir = (async (p: unknown, ...rest: unknown[]) => {
    if (mockState.failMkdirPath && typeof p === 'string' && p === mockState.failMkdirPath) {
      mockState.failMkdirPath = ''
      const err = new Error('EPERM: operation not permitted, mkdir') as NodeJS.ErrnoException
      err.code = 'EPERM'
      throw err
    }
    return (actual.mkdir as (...args: unknown[]) => Promise<unknown>)(p, ...rest)
  }) as typeof actual.mkdir
  return { ...actual, default: actual, readFile: guardedReadFile, mkdir: guardedMkdir }
})

// vi.mock is hoisted -- wraps the real redactSecrets in a spy (calls through by default) so tests can both assert it ran and force a one-off throw to exercise storeOutput/storeCompact's fail-safe path, mirroring disk_cache.test.ts's identical setup for storeBlob().
vi.mock('../src/secret_redact.js', async (importOriginal) => {
  const original = await importOriginal<Record<string, unknown>>()
  const real = original['redactSecrets'] as (text: string) => { text: string; count: number }
  return {
    ...original,
    redactSecrets: vi.fn((text: string) => real(text)),
  }
})

// vi.mock is hoisted -- wraps the real recordStat in a spy so tests can assert a 'secret_redacted' stat fired, mirroring disk_cache.test.ts.
vi.mock('../src/stats.js', async (importOriginal) => {
  const original = await importOriginal<Record<string, unknown>>()
  const real = original['recordStat'] as (...args: unknown[]) => void
  return {
    ...original,
    recordStat: vi.fn((...args: unknown[]) => real(...args)),
  }
})

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import {
  contentHash,
  outputIdFor,
  extractCompactFromMarker,
  extractNamedSection,
  extractAllHeadings,
  extractH2Headings,
  extractChecklistSection,
  storeOutput,
  getCompact,
  storeCompact,
  findCrossSessionEntry,
  getAllCachedSkills,
  setSkillOutputsDirForTesting,
  setSkillsSourceDirForTesting,
  setPluginsManifestPathForTesting,
  getSkillFilePath,
  installedSkillPath,
  listSkills,
  incrementSkillHit,
  readSkillHits,
  extractSourceShaFromCompact,
  isCompactStale,
  formatAge,
  hasSessionOutput,
  getCompactAnySessionSync,
  pruneSkillOutputs,
  sessionOutputBodyBytes,
  listOutputs,
} from '../src/skill_cache.js'
import * as fs from 'fs/promises'
import * as path from 'path'
import { fileURLToPath } from 'url'
import { redactSecrets } from '../src/secret_redact.js'
import { recordStat, kindToSource, SOURCE_OTHER } from '../src/stats.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const tempDir = path.resolve(__dirname, '.temp-skill-cache-test')

beforeEach(async () => {
  try {
    await fs.rm(tempDir, { recursive: true, force: true })
  } catch {
    // directory doesn't exist yet
  }
  await fs.mkdir(tempDir, { recursive: true })
  setSkillOutputsDirForTesting(tempDir)
})

afterEach(() => {
  setSkillOutputsDirForTesting(null)
})

describe('contentHash', () => {
  it('returns 16-char hex string', () => {
    const hash = contentHash('hello world')
    expect(hash).toMatch(/^[0-9a-f]{16}$/)
  })

  it('is deterministic', () => {
    const content = 'test content'
    const hash1 = contentHash(content)
    const hash2 = contentHash(content)
    expect(hash1).toBe(hash2)
  })

  it('differs for different content', () => {
    const hash1 = contentHash('content1')
    const hash2 = contentHash('content2')
    expect(hash1).not.toBe(hash2)
  })
})

describe('outputIdFor', () => {
  it('builds filesystem-safe ID', () => {
    // A 16-character id keeps its own characters as the fragment; longer ids are keyed by digest (see the collision row below).
    const id = outputIdFor('sess123456789012', 'myskill', 'abc123')
    expect(id).toMatch(/^sess123456789012-myskill-abc123$/)
  })

  it('truncates session ID to 16 chars', () => {
    const id = outputIdFor('verylongsessionidthatexceedssixteenandshouldbetruncated', 'skill', 'sha')
    expect(id.split('-')[0]).toHaveLength(16)
  })

  it('replaces colons in skill names with tildes', () => {
    const id = outputIdFor('session123456789', 'plugin:improve', 'sha')
    expect(id).toContain('plugin~improve')
  })

  it('does not need a discriminator suffix for namespaced skills (tilde substitution is already injective)', () => {
    const id = outputIdFor('session123456789', 'plugin:improve', 'sha')
    expect(id).toMatch(/plugin~improve-sha$/)
  })

  it('leaves a skill name with no colon unaffected', () => {
    const id = outputIdFor('session123456789', 'improve', 'sha')
    expect(id).not.toMatch(/improven/)
    expect(id).toContain('improve-sha')
  })
})

describe('extractCompactFromMarker', () => {
  it('returns null when marker is absent', () => {
    const body = '# Title\n\nSome content'
    expect(extractCompactFromMarker(body)).toBeNull()
  })

  it('extracts text before marker', () => {
    const body = 'Compact text\n<!-- COMPACT_END -->\nDetailed text'
    const compact = extractCompactFromMarker(body)
    expect(compact).toBe('Compact text')
  })

  it('strips whitespace', () => {
    const body = '  Compact  \n\n<!-- COMPACT_END -->\n\nDetailed'
    const compact = extractCompactFromMarker(body)
    expect(compact).toBe('Compact')
  })

  it('ignores marker inside code blocks', () => {
    const body = '```\n<!-- COMPACT_END -->\n```\nReal content\n<!-- COMPACT_END -->'
    const compact = extractCompactFromMarker(body)
    expect(compact).toContain('Real content')
    expect(compact).toContain('```')
  })

  it('handles tilde fence markers', () => {
    const body = '~~~\n<!-- COMPACT_END -->\n~~~\nReal\n<!-- COMPACT_END -->'
    const compact = extractCompactFromMarker(body)
    expect(compact).toContain('Real')
    expect(compact).toContain('~~~')
  })

  it('returns null when marker is only content before it', () => {
    const body = '<!-- COMPACT_END -->'
    expect(extractCompactFromMarker(body)).toBeNull()
  })

  it('handles empty body', () => {
    expect(extractCompactFromMarker('')).toBeNull()
  })
})

describe('extractH2Headings', () => {
  it('extracts all ## headings', () => {
    const body = '# Title\n## Section1\nText\n## Section2'
    const headings = extractH2Headings(body)
    expect(headings).toEqual(['Section1', 'Section2'])
  })

  it('ignores headings in code blocks', () => {
    const body = '## Real\n```\n## Fake\n```\n## Another'
    const headings = extractH2Headings(body)
    expect(headings).toEqual(['Real', 'Another'])
  })

  it('returns empty array for no headings', () => {
    expect(extractH2Headings('No headings here')).toEqual([])
  })

  it('ignores # and ### headings', () => {
    const body = '# One\n## Two\n### Three'
    const headings = extractH2Headings(body)
    expect(headings).toEqual(['Two'])
  })

  it('strips whitespace from heading text', () => {
    const body = '##   Spaced Heading   '
    const headings = extractH2Headings(body)
    expect(headings).toEqual(['Spaced Heading'])
  })
})

describe('extractAllHeadings', () => {
  it('returns [level, title] tuples', () => {
    const body = '## H2\n### H3'
    const headings = extractAllHeadings(body)
    expect(headings).toEqual([
      [2, 'H2'],
      [3, 'H3'],
    ])
  })

  it('respects maxLevel parameter', () => {
    const body = '## H2\n### H3\n#### H4'
    const headings = extractAllHeadings(body, 3)
    expect(headings).toEqual([
      [2, 'H2'],
      [3, 'H3'],
    ])
  })

  it('ignores headings in code blocks', () => {
    const body = '## Real\n```\n## Fake\n```'
    const headings = extractAllHeadings(body)
    expect(headings).toEqual([[2, 'Real']])
  })

  it('returns empty array for empty body', () => {
    expect(extractAllHeadings('')).toEqual([])
  })

  it('ignores H1 and H5+', () => {
    const body = '# H1\n## H2\n### H3\n#### H4\n##### H5'
    const headings = extractAllHeadings(body, 4)
    expect(headings).toEqual([
      [2, 'H2'],
      [3, 'H3'],
      [4, 'H4'],
    ])
  })
})

describe('extractNamedSection', () => {
  it('extracts content under a named ## heading', () => {
    const body = '## Getting Started\nStep 1\nStep 2\n## Next Section\nOther'
    const section = extractNamedSection(body, 'Getting Started')
    expect(section).toContain('Step 1')
    expect(section).toContain('Step 2')
    expect(section).not.toContain('Next Section')
  })

  it('is case-insensitive exact match (not prefix)', () => {
    const body = '## HELLO WORLD\nContent here'
    const section = extractNamedSection(body, 'hello')
    expect(section).toBeNull()
  })

  it('does exact match on the full heading text (not prefix), regression for Setup vs Setup Guide', () => {
    const body = '## Setup\nSetup content\n## Setup Guide\nGuide content'
    const setupSection = extractNamedSection(body, 'Setup')
    const guideSection = extractNamedSection(body, 'Setup Guide')
    expect(setupSection).toContain('Setup content')
    expect(setupSection).not.toContain('Guide content')
    expect(guideSection).toContain('Guide content')
    expect(guideSection).not.toContain('Setup content')
  })

  it('matches case-insensitive full text', () => {
    const body = '## HELLO WORLD\nContent here'
    const section = extractNamedSection(body, 'hello world')
    expect(section).toContain('Content')
  })

  it('returns null when section not found', () => {
    const body = '## Section1\nContent'
    expect(extractNamedSection(body, 'Nonexistent')).toBeNull()
  })

  it('handles ordinal selection with #2 suffix', () => {
    const body = '## Item\nFirst\n## Item\nSecond'
    const first = extractNamedSection(body, 'Item#1')
    const second = extractNamedSection(body, 'Item#2')
    expect(first).toContain('First')
    expect(second).toContain('Second')
  })

  it('stops at next ## heading', () => {
    const body = '## Section\nLine1\nLine2\n## Next\nLine3'
    const section = extractNamedSection(body, 'Section')
    expect(section).toContain('Line1')
    expect(section).not.toContain('Next')
  })

  it('returns null for empty body or heading', () => {
    expect(extractNamedSection('', 'test')).toBeNull()
    expect(extractNamedSection('## test', '')).toBeNull()
  })

  it('does not truncate at ## inside a code block in body', () => {
    const body =
      '## Section\nSome text\n```\n## Not a heading\ncode\n```\nmore text\n## Real End\nafter'
    const section = extractNamedSection(body, 'Section')
    expect(section).toContain('## Not a heading')
    expect(section).toContain('more text')
    expect(section).not.toContain('after')
  })

  it('treats ordinal #0 as #1 (first occurrence)', () => {
    const body = '## Item\nFirst\n## Item\nSecond'
    const section = extractNamedSection(body, 'Item#0')
    expect(section).toContain('First')
    expect(section).not.toContain('Second')
  })

  // HAND-DERIVED: composed to exercise the H1-H3 heading resolution added for the H3-dead-pointer bug (token-goat skill-section only matched H2 before this fix).
  it('resolves an H1 heading and stops at the next H1', () => {
    const body = '# Intro\nIntro body\n# Next\nNext body'
    const section = extractNamedSection(body, 'Intro')
    expect(section).not.toBe('')
    expect(section).not.toContain('Next body')
    expect(section).toContain('Intro body')
  })

  // HAND-DERIVED: composed for the same fix; an H2 section must still swallow its own H3 children.
  it('resolves an H2 heading and still includes its H3 children', () => {
    const body = '## Parent\nParent body\n### Child\nChild body\n## Sibling\nSibling body'
    const section = extractNamedSection(body, 'Parent')
    expect(section).not.toBe('')
    expect(section).not.toContain('Sibling body')
    expect(section).toContain('Parent body')
    expect(section).toContain('### Child')
    expect(section).toContain('Child body')
  })

  // HAND-DERIVED: composed for the same fix; an H3 section stops at the next H3, not at the parent H2's end.
  it('resolves an H3 heading and stops at the next H3', () => {
    const body = '## Parent\n### First\nFirst body\n### Second\nSecond body'
    const section = extractNamedSection(body, 'First')
    expect(section).not.toBe('')
    expect(section).not.toContain('Second body')
    expect(section).toContain('First body')
  })

  // HAND-DERIVED: composed for the same fix; an H3 section also stops when the next heading is a higher-level H2.
  it('resolves an H3 heading and stops at a following H2', () => {
    const body = '## Parent\n### Child\nChild body\n## Next Parent\nNext body'
    const section = extractNamedSection(body, 'Child')
    expect(section).not.toBe('')
    expect(section).not.toContain('Next body')
    expect(section).toContain('Child body')
  })

  // HAND-DERIVED: composed for the same fix; a fenced code block containing a literal '### ' line must not be treated as a real heading boundary.
  it('does not treat ### inside a code block as a heading boundary', () => {
    const body = '### Real\nSome text\n```\n### Not a heading\ncode\n```\nmore text\n### Real End\nafter'
    const section = extractNamedSection(body, 'Real')
    expect(section).not.toBe('')
    expect(section).not.toContain('after')
    expect(section).toContain('### Not a heading')
    expect(section).toContain('more text')
  })

  // HAND-DERIVED: composed for the same fix; the ordinal/duplicate-heading path must keep working for H3 headings, not just H2.
  it('handles ordinal selection with #2 suffix on an H3 heading', () => {
    const body = '### Item\nFirst\n### Item\nSecond'
    const first = extractNamedSection(body, 'Item#1')
    const second = extractNamedSection(body, 'Item#2')
    expect(first).not.toBe('')
    expect(second).not.toBe('')
    expect(first).not.toContain('Second')
    expect(second).not.toContain('First')
    expect(first).toContain('First')
    expect(second).toContain('Second')
  })

  // HAND-DERIVED: composed for the same fix; H4 stays out of scope and must remain unresolvable.
  it('does not resolve an H4 heading', () => {
    const body = '#### Deep\nDeep body'
    expect(extractNamedSection(body, 'Deep')).toBeNull()
  })
})

describe('extractChecklistSection', () => {
  it('finds Checklist section', () => {
    const body = '## Checklist\n- [ ] Item 1\n- [ ] Item 2'
    const section = extractChecklistSection(body)
    expect(section).toContain('Item 1')
  })

  it('finds Check List variant', () => {
    const body = '## Check List\n- [ ] Task'
    const section = extractChecklistSection(body)
    expect(section).toContain('Task')
  })

  it('finds To-Do variant', () => {
    const body = '## To-Do\n- [ ] Task'
    const section = extractChecklistSection(body)
    expect(section).toContain('Task')
  })

  it('finds TODO variant', () => {
    const body = '## TODO\n- [ ] Task'
    const section = extractChecklistSection(body)
    expect(section).toContain('Task')
  })

  it('returns null when no checklist section', () => {
    const body = '## Other Section\nContent'
    expect(extractChecklistSection(body)).toBeNull()
  })

  it('truncates long content with ellipsis', () => {
    const longTask = 'a'.repeat(2500)
    const body = `## Checklist\n${longTask}`
    const section = extractChecklistSection(body)
    expect(section).toMatch(/…$/)
  })

  it('stops at next ## heading', () => {
    const body = '## Checklist\n- [ ] Item1\n## Next\n- [ ] Item2'
    const section = extractChecklistSection(body)
    expect(section).toContain('Item1')
    expect(section).not.toContain('Item2')
  })

  it('does not truncate at ## inside a code block in body', () => {
    const body = '## Checklist\n- [ ] Task1\n```\n## Inside code\n```\n- [ ] Task2\n## Done\nafter'
    const section = extractChecklistSection(body)
    expect(section).toContain('Task1')
    expect(section).toContain('## Inside code')
    expect(section).toContain('Task2')
    expect(section).not.toContain('after')
  })
})

describe('storeOutput and getCompact round trip', () => {
  it('stores and retrieves skill body', async () => {
    const body = 'This is a skill body\nWith multiple lines'
    const meta = await storeOutput('sess123', 'testskill', body)

    expect(meta).not.toBeNull()
    expect(meta!.skillName).toContain('testskill')
    // Both are deterministic functions of `body` (sha256 hex, first 16 chars; UTF-8 byte length) -- pin the exact values rather than just the format/positivity, which would still pass on a hash truncated to the wrong length or a byte count off by any amount that stays positive.
    expect(meta!.contentSha).toBe('183c50b28c5a8ebd')
    expect(meta!.bodyBytes).toBe(40)
  })

  it('marks truncated when body exceeds 256KB', async () => {
    const largeBody = 'x'.repeat(300 * 1024)
    const meta = await storeOutput('sess123', 'largeskill', largeBody)

    expect(meta).not.toBeNull()
    expect(meta!.truncated).toBe(true)
  })

  it('correctly truncates UTF-8 multi-byte characters when body exceeds 256KB', async () => {
    const emoji = '🎉'
    const largeBody = emoji.repeat(300 * 1024 / 4)
    const meta = await storeOutput('sess123', 'emojiskill', largeBody)

    expect(meta).not.toBeNull()
    expect(meta!.truncated).toBe(true)
    expect(meta!.bodyBytes).toBeGreaterThan(256 * 1024)
  })

  it('does not introduce replacement characters when truncating multi-byte UTF-8 at arbitrary boundaries', async () => {
    // Regression test: truncation must find valid UTF-8 character boundaries. Using a 3-byte character (中) repeated such that the truncation point lands in the middle of a character, not at a boundary.
    const char = '中' // 3 bytes in UTF-8
    // Create body of ~300KB. 300*1024 / 3 = 102400, so we get exactly 307200 bytes
    const largeBody = char.repeat(102400)
    const meta = await storeOutput('sess123', 'utf8skill', largeBody)

    expect(meta).not.toBeNull()
    expect(meta!.truncated).toBe(true)

    // Verify the stored body doesn't contain replacement characters (U+FFFD). If truncation happened at a character boundary, no replacements would appear.
    const storedPath = path.resolve(tempDir, `${meta!.outputId}.txt`)
    const stored = await fs.readFile(storedPath, 'utf-8')
    expect(stored).not.toContain('�')
    // Pin the exact deterministic post-truncation length (in UTF-16 code units) so an off-by-N shift in the boundary-finding logic -- which would still avoid replacement characters and still satisfy a bare ">0" check -- is caught too.
    expect(stored.length).toBe(87381)
  })

  it('cross-session dedup returns existing entry', async () => {
    const body = 'Shared skill body'
    const meta1 = await storeOutput('sess1', 'skill', body)
    const meta2 = await storeOutput('sess2', 'skill', body)

    expect(meta1!.outputId).toBe(meta2!.outputId)
  })

  it('stores and retrieves compact', async () => {
    const compact = 'Compact text\nWith content'
    await storeCompact('sess123', 'skill', compact)
    const retrieved = await getCompact('sess123', 'skill')

    expect(retrieved).toBe(compact)
  })

  it('stores compact with source SHA header', async () => {
    const compact = 'Compact text'
    const sha = 'abc123def456'
    await storeCompact('sess123', 'skill', compact, sha)
    const retrieved = await getCompact('sess123', 'skill')

    expect(retrieved).toContain('source_sha')
    expect(retrieved).toContain('abc123')
  })
})

describe('storeOutput / storeCompact redaction (CLAUDE.arch.md Security Boundaries funnel)', () => {
  const fakeSkillSecret = 'sk-ant-' + 'a1B2c3D4e5F6g7H8i9J0k1L2'

  beforeEach(() => {
    vi.mocked(redactSecrets).mockClear()
    vi.mocked(recordStat).mockClear()
  })

  it('does not write a skill body secret verbatim to disk', async () => {
    const body = `Some skill instructions.\nAPI key: ${fakeSkillSecret}\nMore text.`
    const meta = await storeOutput('sess123', 'secretskill', body)

    expect(meta).not.toBeNull()
    const storedPath = path.resolve(tempDir, `${meta!.outputId}.txt`)
    const stored = await fs.readFile(storedPath, 'utf-8')
    expect(stored).not.toContain(fakeSkillSecret)
    expect(stored).toContain('[REDACTED:anthropic_api_key]')
  })

  it('records a secret_redacted stat, registered under SOURCE_OTHER, when a skill body secret is found', async () => {
    await storeOutput('sess123', 'secretskill2', `leaked: ${fakeSkillSecret}`)

    const call = vi.mocked(recordStat).mock.calls.find((c) => c[0] === 'secret_redacted')
    expect(call).toBeDefined()
    expect(kindToSource('secret_redacted')).toBe(SOURCE_OTHER)
  })

  it('does not record a secret_redacted stat when the body has no secrets', async () => {
    await storeOutput('sess123', 'cleanskill', 'nothing sensitive here')

    const call = vi.mocked(recordStat).mock.calls.find((c) => c[0] === 'secret_redacted')
    expect(call).toBeUndefined()
  })

  it('does not persist bodyBytes at the redacted length -- it stays the raw pre-redaction size', async () => {
    const body = `x: ${fakeSkillSecret}`
    const meta = await storeOutput('sess123', 'sizedskill', body)

    expect(meta!.bodyBytes).toBe(Buffer.byteLength(body, 'utf-8'))
  })

  it('fails safe: skips writing the skill body entirely when the redaction pass itself throws', async () => {
    vi.mocked(redactSecrets).mockImplementationOnce(() => {
      throw new Error('boom')
    })

    const meta = await storeOutput('sess123', 'failsafeskill', `leak: ${fakeSkillSecret}`)

    expect(meta).toBeNull()
    const files = await fs.readdir(tempDir)
    expect(files.filter((f) => f.includes('failsafeskill'))).toHaveLength(0)
  })

  it('recovers on the next call after a one-off redaction failure', async () => {
    vi.mocked(redactSecrets).mockImplementationOnce(() => {
      throw new Error('boom')
    })
    expect(await storeOutput('sess123', 'recoverskill', `leak: ${fakeSkillSecret}`)).toBeNull()

    const meta = await storeOutput('sess123', 'recoverskill', `leak: ${fakeSkillSecret}`)
    expect(meta).not.toBeNull()
    const stored = await fs.readFile(path.resolve(tempDir, `${meta!.outputId}.txt`), 'utf-8')
    expect(stored).not.toContain(fakeSkillSecret)
  })

  it('does not write a compact-slice secret verbatim to disk, and getCompact returns the redacted text', async () => {
    const compact = `Compact summary.\nToken: ${fakeSkillSecret}\nDone.`
    await storeCompact('sess123', 'secretcompactskill', compact, 'deadbeefcafe')

    const compactPath = path.resolve(tempDir, 'sess123@secretcompactskill@compact')
    const stored = await fs.readFile(compactPath, 'utf-8')
    expect(stored).not.toContain(fakeSkillSecret)
    expect(stored).toContain('[REDACTED:anthropic_api_key]')
    // The source_sha marker itself must survive untouched -- it is a content hash, not a secret.
    expect(stored).toContain('deadbeefcafe')

    const retrieved = await getCompact('sess123', 'secretcompactskill')
    expect(retrieved).not.toContain(fakeSkillSecret)
  })

  it('fails safe: skips writing the compact slice when the redaction pass itself throws', async () => {
    vi.mocked(redactSecrets).mockImplementationOnce(() => {
      throw new Error('boom')
    })

    await storeCompact('sess123', 'failsafecompact', `leak: ${fakeSkillSecret}`)

    const retrieved = await getCompact('sess123', 'failsafecompact')
    expect(retrieved).toBeNull()
  })
})

describe('findCrossSessionEntry', () => {
  it('returns null when no entry exists', async () => {
    const result = await findCrossSessionEntry('nonexistent', 'abc123')
    expect(result).toBeNull()
  })

  it('returns null for invalid skill name', async () => {
    const result = await findCrossSessionEntry('!!!invalid!!!', 'sha')
    expect(result).toBeNull()
  })
})

describe('getAllCachedSkills', () => {
  it('returns empty array when no skills cached', async () => {
    const skills = await getAllCachedSkills()
    expect(skills).toEqual([])
  })

  it('returns cached skills without duplication', async () => {
    await storeOutput('sess1', 'skill1', 'Body 1')
    await storeOutput('sess1', 'skill2', 'Body 2')
    await storeOutput('sess2', 'skill1', 'Body 1 again')

    const skills = await getAllCachedSkills()
    const names = skills.map((s) => s.name)
    expect(new Set(names).size).toBe(names.length)
  })
})

describe('suite-named skill compact round-trip (colon in name)', () => {
  it('storeCompact and getCompact agree on path for a suite-named skill', async () => {
    // 'commit-commands:commit' has a colon. Pre-fix: storeCompact wrote '<session>-commit-commands:commit-compact' (invalid on Windows, colon in filename) while listSkills looked for '<session>-commit-commands_commit-compact'. They disagreed, so listSkills always showed compactLen=0.
    const sessionId = 'sess123456789012'
    const skillName = 'commit-commands:commit'
    const compactText = 'Compact body for suite skill'

    await storeCompact(sessionId, skillName, compactText)
    const retrieved = await getCompact(sessionId, skillName)

    // store -> get must round-trip successfully.
    expect(retrieved).not.toBeNull()
    expect(retrieved).toContain('Compact body for suite skill')
  })

  it('listSkills shows non-zero compactLen after storeCompact for a suite-named skill', async () => {
    const sessionId = 'sess123456789012'
    const skillName = 'commit-commands:commit'
    const body = 'Body for commit-commands:commit skill'
    const compactText = 'Compact for suite skill'

    await storeOutput(sessionId, skillName, body)
    await storeCompact(sessionId, skillName, compactText)

    const skills = await getAllCachedSkills(sessionId)
    const entry = skills.find((s) => s.name === 'commit-commands:commit')

    // Pre-fix: listSkills used .replace(':', '_') (no /g, only first colon) while storeCompact kept colons, so compactLen was always 0.
    expect(entry).toBeDefined()
    // compactLen is the on-disk byte size of compactText -- pin the exact deterministic value (fixed ASCII fixture, no sourceSha prefix here) instead of just ">0", which the pre-fix regression's zero value would also technically satisfy for any non-zero-length text.
    expect(entry!.compactLen).toBe(Buffer.byteLength(compactText, 'utf-8'))
  })

  it('compact filename written by storeCompact contains no colon', async () => {
    const sessionId = 'sess123456789012'
    const skillName = 'org:plugin:skill'
    const compactText = 'Some compact'

    await storeCompact(sessionId, skillName, compactText)

    // Read the skills dir and confirm no file with a colon was created.
    const files = await import('fs/promises').then((m) => m.readdir(tempDir))
    const compactFiles = files.filter((f) => f.endsWith('-compact'))
    for (const f of compactFiles) {
      expect(f).not.toContain(':')
    }
  })
})

describe('sanitizeSkillId collision regression', () => {
  it('does not let a colon-containing skill id collide with a literal-underscore skill id in the compact cache (fail-on-buggy: both sanitize to the same filename)', async () => {
    const sessionId = 'session123456789'
    await storeCompact(sessionId, 'foo:bar', 'Content for foo:bar')
    await storeCompact(sessionId, 'foo_bar', 'Content for foo_bar')

    const compactColon = await getCompact(sessionId, 'foo:bar')
    const compactUnderscore = await getCompact(sessionId, 'foo_bar')

    expect(compactColon).toContain('Content for foo:bar')
    expect(compactUnderscore).toContain('Content for foo_bar')
  })

  it('does not let "test:a" and "test_an" collide (fail-on-buggy: the prior colon-to-underscore-plus-discriminator scheme mapped both to "test_an")', async () => {
    const sessionId = 'session123456789'
    await storeCompact(sessionId, 'test:a', 'Content for test:a')
    await storeCompact(sessionId, 'test_an', 'Content for test_an')

    const compactColon = await getCompact(sessionId, 'test:a')
    const compactLiteral = await getCompact(sessionId, 'test_an')

    expect(compactColon).toContain('Content for test:a')
    expect(compactLiteral).toContain('Content for test_an')
  })

  it('storing in the opposite order still keeps both skills distinct', async () => {
    const sessionId = 'session987654321'
    await storeCompact(sessionId, 'foo_bar', 'Content for foo_bar')
    await storeCompact(sessionId, 'foo:bar', 'Content for foo:bar')

    const compactUnderscore = await getCompact(sessionId, 'foo_bar')
    const compactColon = await getCompact(sessionId, 'foo:bar')

    expect(compactUnderscore).toContain('Content for foo_bar')
    expect(compactColon).toContain('Content for foo:bar')
  })
})

describe('listSkills regression - hyphenated session id', () => {
  it('resolves compactLen correctly when the session id contains embedded hyphens (fail-on-buggy: splitting the outputId on the first hyphen truncated a UUID-shaped session fragment)', async () => {
    // A realistic UUID session id: safeSessionFragment keeps all 16 leading chars, several of which are hyphens, since UUIDs are alphanumeric-and-hyphen throughout.
    const sessionId = '550e8400-e29b-41d4-a716-446655440000'
    const skillName = 'myskill'
    await storeOutput(sessionId, skillName, 'Body content')
    await storeCompact(sessionId, skillName, 'Compact content')

    const skills = await listSkills(sessionId)
    const skill = skills.find((s) => s.name === skillName)
    expect(skill).toBeDefined()
    // Pin the exact deterministic byte size instead of just ">0" -- the hyphen-splitting bug this test targets resolves to the WRONG skill entry (or none), not merely a zero length, but an exact-value pin also catches any regression in compactLen's own byte-count logic.
    expect(skill!.compactLen).toBe(Buffer.byteLength('Compact content', 'utf-8'))
  })

  it('picks the newest cached version of a skill, not whichever meta file readdir happens to return first (fail-on-buggy: dedup-by-first-seen without a ts sort surfaces an arbitrary older version)', async () => {
    // <=16 chars so it matches production's outputIdFor (which truncates the session fragment to 16 chars via safeSessionFragment) -- a longer raw id here would desync this fixture's hand-built outputIds from what storeOutput/listSkills actually produce.
    const sessionId = 'sessionrepro1234'
    const skillName = 'myskill'
    // Deliberately give the OLDER entry an outputId that sorts alphabetically BEFORE the NEWER entry's (fs.readdir's order is filesystem-dependent, commonly filename order, not chronological -- the sha suffix is unrelated to recency).
    await fs.writeFile(
      path.resolve(tempDir, `${sessionId}-${skillName}-aaaaaaaa.meta`),
      JSON.stringify({ outputId: `${sessionId}-${skillName}-aaaaaaaa`, skillName, contentSha: 'aaaaaaaa', bodyBytes: 5, ts: 1000, truncated: false }),
    )
    await fs.writeFile(path.resolve(tempDir, `${sessionId}-${skillName}-aaaaaaaa.txt`), 'old')
    await fs.writeFile(
      path.resolve(tempDir, `${sessionId}-${skillName}-zzzzzzzz.meta`),
      JSON.stringify({ outputId: `${sessionId}-${skillName}-zzzzzzzz`, skillName, contentSha: 'zzzzzzzz', bodyBytes: 500, ts: Date.now(), truncated: false }),
    )
    await fs.writeFile(path.resolve(tempDir, `${sessionId}-${skillName}-zzzzzzzz.txt`), 'new'.repeat(200))

    const skills = await listSkills(sessionId)
    const skill = skills.find((s) => s.name === skillName)
    expect(skill).toBeDefined()
    expect(skill!.bodyLen).toBe(500)
  })

  it('does not leak another session skill whose session fragment is a superstring of the queried session id (fail-on-buggy: listSkills\' prefix check omits the trailing "-" boundary hasSessionOutput uses)', async () => {
    // 'sess-a' is a strict string-prefix of 'sess-ab', so an unbounded .startsWith check conflates the two sessions even though they are distinct.
    await storeOutput('sess-a', 'skillone', 'Body for session sess-a')
    await storeOutput('sess-ab', 'skilltwo', 'Body for session sess-ab')

    const skills = await listSkills('sess-a')
    const names = skills.map((s) => s.name)
    expect(names).toContain('skillone')
    expect(names).not.toContain('skilltwo')
  })
})

describe('hasSessionOutput', () => {
  it('returns true for a skill actually cached in this session', async () => {
    const sessionId = 'session123456789'
    await storeOutput(sessionId, 'myskill', 'Body content')
    expect(await hasSessionOutput(sessionId, 'myskill')).toBe(true)
  })

  it('returns false for a skill never cached in this session', async () => {
    const sessionId = 'session123456789'
    expect(await hasSessionOutput(sessionId, 'nonexistent')).toBe(false)
  })

  it('does not false-positive on a differently-named skill sharing a hyphen-delimited prefix (fail-on-buggy: raw outputId.startsWith(prefix) let "ralph-loop" match a stored "ralph-loop-extended" entry)', async () => {
    const sessionId = 'session123456789'
    await storeOutput(sessionId, 'ralph-loop-extended', 'Body for the extended skill')

    expect(await hasSessionOutput(sessionId, 'ralph-loop')).toBe(false)
    expect(await hasSessionOutput(sessionId, 'ralph-loop-extended')).toBe(true)
  })

  // HAND-DERIVED: session ids and body chosen for this test. The body is stored once (the dedup is kept), and each later session that stores the same body still records its own load.
  it('records a load for every session that stores a deduped body, and only for those sessions', async () => {
    const first = await storeOutput('sess-first', 'shared', 'Identical body')
    const second = await storeOutput('sess-second', 'shared', 'Identical body')
    expect(second!.outputId).toBe(first!.outputId)
    expect((await fs.readdir(tempDir)).filter((f) => f.endsWith('.txt'))).toHaveLength(1)

    expect(await hasSessionOutput('sess-first', 'shared')).toBe(true)
    expect(await hasSessionOutput('sess-second', 'shared')).toBe(true)
    expect(await hasSessionOutput('sess-third', 'shared')).toBe(false)
    expect(await sessionOutputBodyBytes('sess-second', 'shared')).toBe(Buffer.byteLength('Identical body', 'utf-8'))
    // The load record is not a stored output: listing and the per-session skill list stay one entry.
    expect(await listOutputs()).toHaveLength(1)
  })

  // HAND-DERIVED: session ids chosen so one is a hyphen-delimited prefix of the other; the old check was outputId.startsWith('<session>-'), which gave session `dev` the entries of `dev-one`.
  it('does not give session dev the stored outputs or load records of session dev-one', async () => {
    await storeOutput('other', 'shared', 'Identical body')
    await storeOutput('dev-one', 'shared', 'Identical body')
    await storeOutput('dev-one', 'own', 'Only dev-one has this')
    expect((await fs.readdir(tempDir)).filter((f) => f.endsWith('.load'))).toHaveLength(1)

    expect(await hasSessionOutput('dev', 'shared')).toBe(false)
    expect(await hasSessionOutput('dev', 'own')).toBe(false)
    expect(await sessionOutputBodyBytes('dev', 'shared')).toBeNull()
    expect(await sessionOutputBodyBytes('dev', 'own')).toBeNull()
    expect(await listSkills('dev')).toEqual([])
    expect((await listSkills('dev-one')).map((s) => s.name).sort()).toEqual(['own', 'shared'])
    expect(await hasSessionOutput('dev-one', 'shared')).toBe(true)
  })

  // HAND-DERIVED: the shared body's files are removed by hand, as clean-cache or a second process's prune would, while the load record stays. A load with no body left to recall must not count, or the deny would point at a cached body that is gone.
  it('does not count a load record whose shared body has been removed', async () => {
    const first = await storeOutput('sess-first', 'shared', 'Identical body')
    await storeOutput('sess-second', 'shared', 'Identical body')
    await fs.rm(path.join(tempDir, `${first!.outputId}.meta`))
    await fs.rm(path.join(tempDir, `${first!.outputId}.txt`))
    expect((await fs.readdir(tempDir)).filter((f) => f.endsWith('.load'))).toHaveLength(1)

    expect(await hasSessionOutput('sess-second', 'shared')).toBe(false)
    expect(await sessionOutputBodyBytes('sess-second', 'shared')).toBeNull()
  })
})

describe('extractChecklistSection cuts on a character boundary', () => {
  it('does not leave a lone high surrogate when the 2000-character cap falls inside an emoji', () => {
    // The emoji is two UTF-16 code units at indexes 1998-1999; the cap cuts at index 1999, between them.
    const body = `## Checklist\n${'x'.repeat(1998)}\u{1F600}${'y'.repeat(10)}\n`
    const section = extractChecklistSection(body)
    expect(section).not.toBeNull()
    expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(section!)).toBe(false)
    expect(section!.endsWith('…')).toBe(true)
  })
})

describe('session fragment keeps sessions with a shared 16-character beginning apart', () => {
  it('does not report a skill loaded by one long session as loaded by another that shares its first 16 characters', async () => {
    await storeOutput('session-analysis-alpha', 'shared', 'Body A')
    expect(await hasSessionOutput('session-analysis-alpha', 'shared')).toBe(true)
    expect(await hasSessionOutput('session-analysis-beta', 'shared')).toBe(false)
    const alphaSkills = await listSkills('session-analysis-alpha')
    expect(alphaSkills.map((s) => s.name)).toEqual(['shared'])
    expect(await listSkills('session-analysis-beta')).toEqual([])
  })
})

describe('getCompactAnySessionSync', () => {
  it('finds a compact stored by a different session', async () => {
    await storeCompact('otherSession1234', 'myskill', 'Cross-session compact')
    expect(getCompactAnySessionSync('myskill')).toContain('Cross-session compact')
  })

  it('does not substring-match a differently-named skill whose sanitized name is a hyphen-bounded suffix of this one (fail-on-buggy: filename.includes(name) let "loop" match a stored "ralph-loop" compact)', async () => {
    await storeCompact('sessionABC12345', 'ralph-loop', 'Compact for ralph-loop')

    expect(getCompactAnySessionSync('loop')).toBeNull()
    // sanity: the actual name still resolves
    expect(getCompactAnySessionSync('ralph-loop')).toContain('Compact for ralph-loop')
  })
})

describe('incrementSkillHit / readSkillHits - safeSkillName routing', () => {
  it('rejects a skill name that safeSkillName would reject, consistent with every other cache-writing path (fail-on-buggy: bypassing safeSkillName let an invalid name write its own hits file anyway)', async () => {
    const skillName = 'my skill' // a space is outside safeSkillName's allowed charset
    await incrementSkillHit(skillName)
    const hits = await readSkillHits(skillName)
    expect(hits.count).toBe(0)

    const files = await fs.readdir(tempDir)
    expect(files.some((f) => f.includes('my skill'))).toBe(false)
  })

  it('still tracks hits normally for a plain skill name', async () => {
    await incrementSkillHit('plainskill')
    const hits = await readSkillHits('plainskill')
    expect(hits.count).toBe(1)
  })
})

describe('pruneSkillOutputs', () => {
  async function setMetaTs(outputId: string, ts: number): Promise<void> {
    const metaPath = path.join(tempDir, `${outputId}.meta`)
    const raw = await fs.readFile(metaPath, 'utf-8')
    const parsed = JSON.parse(raw) as { ts: number }
    parsed.ts = ts
    await fs.writeFile(metaPath, JSON.stringify(parsed, null, 2))
  }

  it('evicts entries beyond maxCount, keeping the newest', async () => {
    const now = Date.now()
    const metaA = await storeOutput('sess1', 'skillA', 'Body A')
    const metaB = await storeOutput('sess1', 'skillB', 'Body B')
    const metaC = await storeOutput('sess1', 'skillC', 'Body C')
    await setMetaTs(metaA!.outputId, now - 3000)
    await setMetaTs(metaB!.outputId, now - 2000)
    await setMetaTs(metaC!.outputId, now - 1000)

    const removed = pruneSkillOutputs(2, 365 * 24 * 3600 * 1000)
    expect(removed).toBe(1)

    const remaining = await getAllCachedSkills()
    const names = remaining.map((s) => s.name).sort()
    expect(names).toEqual(['skillB', 'skillC'])
  })

  it('evicts entries older than maxAgeMs', async () => {
    const meta = await storeOutput('sess1', 'oldskill', 'Old body')
    await setMetaTs(meta!.outputId, Date.now() - 48 * 3600 * 1000)

    const removed = pruneSkillOutputs(200, 24 * 3600 * 1000)
    expect(removed).toBe(1)

    const remaining = await getAllCachedSkills()
    expect(remaining.find((s) => s.name === 'oldskill')).toBeUndefined()
  })

  it('removes the paired .txt body along with .meta', async () => {
    const meta = await storeOutput('sess1', 'skill', 'Body content')

    pruneSkillOutputs(0, 365 * 24 * 3600 * 1000)

    const files = await fs.readdir(tempDir)
    expect(files.some((f) => f.startsWith(meta!.outputId))).toBe(false)
  })

  // HAND-DERIVED: session ids and body chosen for this test. A second session's load of a deduped body is recorded as a small load record pointing at the shared body; once that body is evicted, the record must go with it, or hasSessionOutput would report a load whose cached body no longer exists.
  it('removes a session load record whose shared body was evicted', async () => {
    const meta = await storeOutput('sess-owner', 'skill', 'Shared body')
    await storeOutput('sess-other', 'skill', 'Shared body')
    expect(await hasSessionOutput('sess-other', 'skill')).toBe(true)
    expect((await fs.readdir(tempDir)).filter((f) => f.endsWith('.load'))).toHaveLength(1)

    pruneSkillOutputs(0, 365 * 24 * 3600 * 1000)

    const files = await fs.readdir(tempDir)
    expect(files.some((f) => f.startsWith(meta!.outputId))).toBe(false)
    expect(files.filter((f) => f.endsWith('.load'))).toEqual([])
    expect(await hasSessionOutput('sess-other', 'skill')).toBe(false)
  })

  it('returns 0 when the skills dir does not exist', () => {
    setSkillOutputsDirForTesting(path.resolve(__dirname, '.temp-skill-cache-test-missing'))
    expect(pruneSkillOutputs()).toBe(0)
  })
})

describe('outputIdFor regression - colon handling', () => {
  it('substitutes colons with tildes, with no discriminator suffix needed', () => {
    const id1 = outputIdFor('session123456789', 'plugin:improve', 'sha')
    const id2 = outputIdFor('session123456789', 'improve', 'sha')
    expect(id1).toContain('plugin~improve-sha')
    expect(id2).toContain('improve-sha')
  })

  it('handles multiple colons correctly', () => {
    const id = outputIdFor('session123456789', 'org:plugin:skill', 'sha')
    expect(id).toContain('org~plugin~skill')
  })

  it('leaves a skill name with no colon unchanged', () => {
    const id = outputIdFor('session123456789', 'myskill', 'sha')
    expect(id).toContain('myskill-sha')
  })
})

describe('getSkillFilePath / installedSkillPath disk fallback', () => {
  const sourceDir = path.resolve(__dirname, '.temp-skill-source')

  beforeEach(async () => {
    try {
      await fs.rm(sourceDir, { recursive: true, force: true })
    } catch {
      // not present yet
    }
    await fs.mkdir(path.join(sourceDir, 'ollama'), { recursive: true })
    await fs.writeFile(
      path.join(sourceDir, 'ollama', 'SKILL.md'),
      'Ollama skill body\n<!-- COMPACT_END -->\nrules'
    )
    setSkillsSourceDirForTesting(sourceDir)
  })

  afterEach(() => {
    setSkillsSourceDirForTesting(null)
  })

  // Regression: getSkillFilePath used to resolve ONLY from cached metas, so a skill installed on disk but never loaded via the Skill hook this session returned null -> `skill 'ollama' not found`. The empty (isolated) cache here forces the disk fallback. Pre-fix: returns null and this expectation fails.
  it('resolves an installed skill from disk when the cache is empty', async () => {
    const resolved = await getSkillFilePath('ollama')
    expect(resolved).not.toBeNull()
    expect(resolved).toBe(path.join(sourceDir, 'ollama', 'SKILL.md'))
  })

  it('returns null for a skill that is neither cached nor installed', async () => {
    expect(await getSkillFilePath('does-not-exist')).toBeNull()
  })

  it('installedSkillPath returns the SKILL.md path when present, null otherwise', async () => {
    expect(await installedSkillPath('ollama')).toBe(
      path.join(sourceDir, 'ollama', 'SKILL.md')
    )
    expect(await installedSkillPath('absent')).toBeNull()
  })

  it('installedSkillPath rejects an unsafe (traversal) name', async () => {
    expect(await installedSkillPath('../etc')).toBeNull()
  })

  it('getSkillFilePath falls back to copilotSkillPath when Claude Code paths miss', async () => {
    const copilotSkillDir = path.resolve(__dirname, '.temp-copilot-skill-dir')
    try {
      await fs.rm(copilotSkillDir, { recursive: true, force: true })
    } catch {
      // ignore
    }
    await fs.mkdir(path.join(copilotSkillDir, '.github', 'skills', 'copilot-custom'), { recursive: true })
    const skillPath = path.join(copilotSkillDir, '.github', 'skills', 'copilot-custom', 'SKILL.md')
    await fs.writeFile(skillPath, '# Copilot Custom Skill')

    const prevCwd = process.cwd()
    try {
      process.chdir(copilotSkillDir)
      const resolved = await getSkillFilePath('copilot-custom')
      expect(resolved).not.toBeNull()
      expect(resolved).toBe(skillPath)
    } finally {
      process.chdir(prevCwd)
      await fs.rm(copilotSkillDir, { recursive: true, force: true })
    }
  })
})

describe('installedSkillPath — plugin-scoped `plugin:skill` resolution (regression)', () => {
  // Regression: installedSkillPath treated a plugin-scoped name (e.g. `chrome-devtools-mcp:a11y-debugging`) as one literal directory segment under ~/.claude/skills/<name>/SKILL.md, which never matches how plugin skills are actually laid out on disk (~/.claude/plugins/cache/<marketplace>/<plugin>/<version>/skills/<skill>/SKILL.md, discoverable only via installed_plugins.json). Every plugin skill silently resolved to null.
  const sourceDir = path.resolve(__dirname, '.temp-skill-source-plugin')
  const pluginInstallDir = path.resolve(__dirname, '.temp-plugin-install', 'my-plugin', '1.0.0')
  const manifestPath = path.resolve(__dirname, '.temp-plugin-manifest.json')

  beforeEach(async () => {
    for (const dir of [sourceDir, path.dirname(pluginInstallDir)]) {
      try {
        await fs.rm(dir, { recursive: true, force: true })
      } catch {
        // not present yet
      }
    }
    await fs.mkdir(sourceDir, { recursive: true })
    await fs.mkdir(path.join(pluginInstallDir, 'skills', 'my-skill'), { recursive: true })
    await fs.writeFile(path.join(pluginInstallDir, 'skills', 'my-skill', 'SKILL.md'), 'Plugin skill body')
    await fs.writeFile(
      manifestPath,
      JSON.stringify({
        version: 2,
        plugins: {
          'my-plugin@some-marketplace': [{ scope: 'user', installPath: pluginInstallDir }],
        },
      })
    )
    setSkillsSourceDirForTesting(sourceDir)
    setPluginsManifestPathForTesting(manifestPath)
  })

  afterEach(async () => {
    setSkillsSourceDirForTesting(null)
    setPluginsManifestPathForTesting(null)
    for (const dir of [sourceDir, path.dirname(pluginInstallDir)]) {
      try {
        await fs.rm(dir, { recursive: true, force: true })
      } catch {
        // ignore
      }
    }
    try {
      await fs.rm(manifestPath, { force: true })
    } catch {
      // ignore
    }
  })

  it('resolves a plugin-scoped skill via installed_plugins.json when it is not under the flat skills source dir', async () => {
    const resolved = await installedSkillPath('my-plugin:my-skill')
    expect(resolved).toBe(path.join(pluginInstallDir, 'skills', 'my-skill', 'SKILL.md'))
  })

  it('getSkillFilePath falls back to the plugin manifest for an uncached plugin-scoped skill', async () => {
    const resolved = await getSkillFilePath('my-plugin:my-skill')
    expect(resolved).toBe(path.join(pluginInstallDir, 'skills', 'my-skill', 'SKILL.md'))
  })

  it('returns null for a plugin name not present in the manifest', async () => {
    expect(await installedSkillPath('unknown-plugin:my-skill')).toBeNull()
  })

  it('returns null for a skill slug not present under the matched plugin install path', async () => {
    expect(await installedSkillPath('my-plugin:no-such-skill')).toBeNull()
  })

  it('fails soft (null) when installed_plugins.json is missing entirely', async () => {
    setPluginsManifestPathForTesting(path.resolve(__dirname, '.does-not-exist-manifest.json'))
    expect(await installedSkillPath('my-plugin:my-skill')).toBeNull()
  })

  it('fails soft (null) when installed_plugins.json is malformed JSON', async () => {
    await fs.writeFile(manifestPath, 'not valid json{')
    expect(await installedSkillPath('my-plugin:my-skill')).toBeNull()
  })

  it('fails soft (null) when installed_plugins.json has a malformed plugins shape (bare string instead of a map)', async () => {
    await fs.writeFile(manifestPath, JSON.stringify({ version: 2, plugins: 'not-an-object' }))
    expect(await installedSkillPath('my-plugin:my-skill')).toBeNull()
  })
})

describe('Hit count tracking', () => {
  const hitDir = path.resolve(__dirname, '.temp-skill-hits-test')

  beforeEach(async () => {
    try {
      await fs.rm(hitDir, { recursive: true, force: true })
    } catch {
      // not present yet
    }
    setSkillOutputsDirForTesting(hitDir)
  })

  afterEach(() => {
    setSkillOutputsDirForTesting(null)
  })

  it('incrementSkillHit creates or updates hit count', async () => {
    await incrementSkillHit('myskill')
    const hits1 = await readSkillHits('myskill')
    expect(hits1.count).toBe(1)

    await incrementSkillHit('myskill')
    const hits2 = await readSkillHits('myskill')
    expect(hits2.count).toBe(2)
  })

  it('readSkillHits returns zero for nonexistent skills', async () => {
    const hits = await readSkillHits('nonexistent')
    expect(hits.count).toBe(0)
  })

  it('listSkills includes hit count', async () => {
    const sessionId = 'test-session'
    const body = 'Test skill body'
    await storeOutput(sessionId, 'myskill', body)
    await incrementSkillHit('myskill')
    await incrementSkillHit('myskill')

    const skills = await listSkills(sessionId)
    const skill = skills.find((s) => s.name === 'myskill')
    expect(skill).toBeDefined()
    expect(skill!.hitCount).toBe(2)
  })
})

describe('incrementSkillHit concurrency (regression: unlocked read-modify-write lost updates)', () => {
  const raceDir = path.resolve(__dirname, '.temp-skill-hits-race-test')

  beforeEach(async () => {
    try {
      await fs.rm(raceDir, { recursive: true, force: true })
    } catch {
      // not present yet
    }
    setSkillOutputsDirForTesting(raceDir)
  })

  afterEach(() => {
    setSkillOutputsDirForTesting(null)
    mockState.delayReadPath = ''
    mockState.expectedConcurrent = 0
    mockState.pending = []
    mockState.failMkdirPath = ''
  })

  it(
    'does not lose updates when many callers increment the same skill concurrently',
    async () => {
      const SKILL = 'race-skill'
      const CONCURRENCY = 5
      const hitsPath = path.join(raceDir, `${SKILL}.hits`)

      // Force every concurrent read of this skill's hits file to pause until CONCURRENCY reads are simultaneously pending, then release them all together -- guaranteeing every unlocked caller observes the same pre-increment count instead of relying on real scheduling luck. A correct lock never lets more than one caller reach this read at a time, so under the fix each read hits the barrier's escape-hatch timeout and proceeds solo instead of ever reaching the CONCURRENCY threshold.
      mockState.delayReadPath = hitsPath
      mockState.expectedConcurrent = CONCURRENCY

      await Promise.all(Array.from({ length: CONCURRENCY }, () => incrementSkillHit(SKILL)))

      const hits = await readSkillHits(SKILL)
      expect(hits.count).toBe(CONCURRENCY)
    },
    15000,
  )

  it(
    'does not perform an unlocked read-modify-write when lock acquisition fails (regression: acquireSkillHitLock returning false was ignored, so a caller that failed to acquire the lock still read-modified-wrote the hits file unprotected)',
    async () => {
      const SKILL = 'lock-exhausted-skill'
      const hitsPath = path.join(raceDir, `${SKILL}.hits`)
      const lockPath = `${hitsPath}.lock`

      // Simulate the transient Windows race this bug actually surfaces from: mkdir on the lock path fails with a non-EEXIST error (e.g. EPERM/EBUSY right after a prior holder's rmdir), which acquireSkillHitLock treats as "give up immediately" rather than retrying. Seed the hits file with a known value first so an unprotected write is directly observable.
      await fs.mkdir(raceDir, { recursive: true })
      await fs.writeFile(hitsPath, JSON.stringify({ count: 1, lastTs: 0 }), 'utf-8')
      mockState.failMkdirPath = lockPath

      await incrementSkillHit(SKILL)

      const raw = await fs.readFile(hitsPath, 'utf-8')
      expect(JSON.parse(raw).count).toBe(1)
    },
    15000,
  )
})

describe('Compact staleness tracking', () => {
  const staleDir = path.resolve(__dirname, '.temp-skill-stale-test')

  beforeEach(async () => {
    try {
      await fs.rm(staleDir, { recursive: true, force: true })
    } catch {
      // not present yet
    }
    setSkillOutputsDirForTesting(staleDir)
  })

  afterEach(() => {
    setSkillOutputsDirForTesting(null)
  })

  it('extractSourceShaFromCompact parses the source SHA comment', () => {
    const compact = '<!-- source_sha: abc123def456 -->\nCompact content'
    const sha = extractSourceShaFromCompact(compact)
    expect(sha).toBe('abc123def456')
  })

  it('extractSourceShaFromCompact returns null when no SHA present', () => {
    const compact = 'Compact content without SHA'
    const sha = extractSourceShaFromCompact(compact)
    expect(sha).toBeNull()
  })

  it('storeCompact with sourceSha embeds the SHA', async () => {
    const sessionId = 'test-session'
    const sourceSha = contentHash('test body').slice(0, 12)
    await storeCompact(sessionId, 'myskill', 'Compact content', sourceSha)
    const compact = await getCompact(sessionId, 'myskill')
    expect(compact).toBeDefined()
    expect(compact).toContain(`<!-- source_sha: ${sourceSha} -->`)
  })

  it('isCompactStale detects when compact is stale', async () => {
    const oldSha = 'abc123def456'
    const newSha = 'xyz789uvw012'
    const compact = `<!-- source_sha: ${oldSha} -->\nOld content`
    const stale = await isCompactStale(compact, 'myskill', newSha)
    expect(stale).toBe(true)
  })

  it('isCompactStale returns false when compact is fresh', async () => {
    const sha = 'abc123def456'
    const compact = `<!-- source_sha: ${sha} -->\nCurrent content`
    const stale = await isCompactStale(compact, 'myskill', sha)
    expect(stale).toBe(false)
  })

  it('isCompactStale returns null when no embedded SHA', async () => {
    const compact = 'Content without SHA'
    const stale = await isCompactStale(compact, 'myskill', 'abc123def456')
    expect(stale).toBeNull()
  })

  it('listSkills includes compactStale field', async () => {
    const sessionId = 'test-session'
    const body = 'Test skill body with content'
    const bodySha = contentHash(body)
    await storeOutput(sessionId, 'myskill', body)
    await storeCompact(sessionId, 'myskill', 'Old compact', bodySha.slice(0, 12))
    // Now modify body to make compact stale.
    await storeOutput(sessionId, 'myskill', body + ' more content')

    const skills = await listSkills(sessionId)
    const skill = skills.find((s) => s.name === 'myskill')
    expect(skill).toBeDefined()
    // compactStale is computed against the CURRENT body's contentSha, and the second storeOutput call above changed the body after the compact was stored against the original SHA, so it must be true here -- pin the real value instead of just "defined", which the old (inverted) inline comment's claimed "should be false" would also have silently passed under.
    expect(skill!.compactStale).toBe(true)
  })

  it('keeps the newer body when two versions of a skill are stored in one millisecond', async () => {
    // Provenance: HAND-DERIVED. A Linux pre-push run stored both bodies of the test above inside one millisecond, and listSkills reported the older one as current.
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_800_000_000_000)
    try {
      const first = await storeOutput('tie-session', 'tieskill', 'first body')
      await storeCompact('tie-session', 'tieskill', 'compact', contentHash('first body').slice(0, 12))
      const second = await storeOutput('tie-session', 'tieskill', 'second body')
      expect(second!.ts).toBeGreaterThan(first!.ts)
      const skill = (await listSkills('tie-session')).find((s) => s.name === 'tieskill')
      expect(skill!.bodyLen).toBe(Buffer.byteLength('second body'))
      expect(skill!.compactStale).toBe(true)
    } finally {
      now.mockRestore()
    }
  })
})

describe('Age formatting', () => {
  it('formatAge formats seconds', () => {
    expect(formatAge(30 * 1000)).toBe('30s')
  })

  it('formatAge formats minutes', () => {
    expect(formatAge(5 * 60 * 1000)).toBe('5m')
  })

  it('formatAge formats hours', () => {
    expect(formatAge(3 * 60 * 60 * 1000)).toBe('3h')
  })

  it('formatAge formats days', () => {
    expect(formatAge(2 * 24 * 60 * 60 * 1000)).toBe('2d')
  })
})
