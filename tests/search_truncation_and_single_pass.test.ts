/** `search` says when more results may match, and its text channel checks each file's path once before it scans. Fixture provenance: HAND-DERIVED. Every project is a few files written by hand holding one made-up word, and the counts in the assertions are the number of files written. */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { globalDbPath } from '../src/constants.js'
import { getDb } from '../src/db.js'
import { normalizePath } from '../src/paths.js'
import type * as ScopeGuard from '../src/bridges/project_scope_guard.js'
import type * as ReadDeny from '../src/read_deny.js'

const checks = vi.hoisted(() => ({ consultable: [] as string[], denial: [] as string[], denyAfter: null as { file: string; calls: number } | null }))

vi.mock('../src/bridges/project_scope_guard.js', async (importOriginal) => {
  const actual: typeof ScopeGuard = await importOriginal()
  return {
    ...actual,
    projectPathIsConsultable: (...args: Parameters<typeof actual.projectPathIsConsultable>) => {
      checks.consultable.push(args[0])
      return actual.projectPathIsConsultable(...args)
    },
  }
})

vi.mock('../src/read_deny.js', async (importOriginal) => {
  const actual: typeof ReadDeny = await importOriginal()
  const judged = (target: string, real: () => string | null): string | null => {
    checks.denial.push(target)
    const rule = checks.denyAfter
    if (rule !== null && target === rule.file && checks.denial.filter((f) => f === rule.file).length > rule.calls) return 'denied between the passes'
    return real()
  }
  return {
    ...actual,
    readDenial: (...args: Parameters<typeof actual.readDenial>) => judged(args[0], () => actual.readDenial(...args)),
    // The search asks one judge per sweep, so each of its checks is counted here too.
    readDenialJudge: (...args: Parameters<typeof actual.readDenialJudge>) => {
      const judge = actual.readDenialJudge(...args)
      return (target: string) => judged(target, () => judge(target))
    },
  }
})

const { executeParallelSearch } = await import('../src/search/parallel_search.js')
const { formatSearchText } = await import('../src/search/search_cli.js')

let dir: string

beforeEach(() => {
  dir = normalizePath(mkdtempSync(path.join(os.tmpdir(), 'tg-search-trunc-')))
  checks.consultable = []
  checks.denial = []
  checks.denyAfter = null
})

afterEach(() => {
  checks.denyAfter = null
  rmSync(dir, { recursive: true, force: true })
})

function addFiles(count: number): string[] {
  const files: string[] = []
  for (let i = 0; i < count; i++) {
    const file = normalizePath(path.join(dir, `note${i}.txt`))
    writeFileSync(file, `first line\nthe zarkwhistle word sits here ${i}\n`, 'utf-8')
    getDb(globalDbPath()).prepare('INSERT INTO files (path, sha, mtime) VALUES (?,?,?)').run(file, 'x', 0)
    files.push(file)
  }
  return files
}

describe('search says when more results may match', () => {
  it('flags the page and says so in the text when the limit cut matching hits', async () => {
    addFiles(4)
    const summary = await executeParallelSearch({ query: 'zarkwhistle', channels: ['text'], limit: 2, projectRoot: dir })
    expect(summary.results).toHaveLength(2)
    expect(summary.truncated).toBe(true)
    const text = formatSearchText(summary, true)
    expect(text).toContain('more results may match')
    expect(text).toContain('--limit')
    // Merged copies can leave fewer rows than the limit, so the line must not give the row count as the limit.
    const merged = formatSearchText({ ...summary, results: summary.results.slice(0, 1) }, true)
    expect(merged).toContain('more results may match')
    expect(merged).not.toContain('limit of 1')
  })

  it('flags a channel that returned as many hits as the limit, even when the page holds no more', async () => {
    addFiles(2)
    const summary = await executeParallelSearch({ query: 'zarkwhistle', channels: ['text'], limit: 2, projectRoot: dir })
    expect(summary.results).toHaveLength(2)
    expect(summary.truncated).toBe(true)
  })

  it('says nothing when fewer hits than the limit matched', async () => {
    addFiles(2)
    const summary = await executeParallelSearch({ query: 'zarkwhistle', channels: ['text'], limit: 5, projectRoot: dir })
    expect(summary.results).toHaveLength(2)
    expect(summary.truncated).not.toBe(true)
    expect(formatSearchText(summary, true)).not.toContain('more results may match')
  })
})

describe('the text channel checks a file once before it scans', () => {
  it('asks the path rule once per file', async () => {
    const files = addFiles(3)
    await executeParallelSearch({ query: 'zarkwhistle', channels: ['text'], limit: 5, projectRoot: dir })
    for (const file of files) expect(checks.consultable.filter((f) => f === file)).toHaveLength(1)
  })

  it('still refuses to read a file the Read rules deny between the two passes', async () => {
    const files = addFiles(3)
    checks.denyAfter = { file: files[1]!, calls: 1 }
    const summary = await executeParallelSearch({ query: 'zarkwhistle', channels: ['text'], limit: 5, projectRoot: dir })
    const shown = summary.results.map((r) => r.filePath)
    expect(shown).toContain(files[0])
    expect(shown).toContain(files[2])
    expect(shown).not.toContain(files[1])
  })
})
