import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  PROJECT_LOCKED_KEYS,
  PROJECT_LOCKED_SECTIONS,
  invalidateConfigCache,
  lastProjectConfigLockedKeys,
  loadConfig,
  stripLockedProjectKeys,
} from '../src/config.js'

// A per-project .token-goat.toml arrives with the repository, so it is attacker-controlled the moment anyone clones an untrusted project. Before this, a checked-in three-line file turned off prompt-injection fencing for every session opened in that directory, silently. Confirmed live against the built binary before the fix.

describe('stripLockedProjectKeys', () => {

  // Every other assertion here iterates the two lists, so it can only ever check that the entries present behave correctly -- deleting one deletes its own test along with it and the file still passes. `worker.blocked_roots` was missing from the list for exactly that reason. These literals are the half that fails when an entry goes away.
  it('names every locked entry literally, so removing one fails here rather than vanishing quietly', () => {
    expect([...PROJECT_LOCKED_SECTIONS].sort()).toEqual([
      'gdrive',
      'injection',
      'mcp',
      'network',
      'reads',
      'redaction',
      'screenshot',
      'webfetch',
    ])
    expect([...PROJECT_LOCKED_KEYS].sort()).toEqual([
      'bash_compress.cache_max_bytes',
      'bash_compress.cache_max_bytes_per_output',
      'bash_compress.cache_max_file_count',
      'compact_assist.summary_budget_chars',
      'hints.first_read_symbol_bytes',
      'hints.first_read_symbol_policy',
      'hints.fold_code_bodies',
      'hints.fold_comment_blocks',
      'hints.fold_prose_paragraphs',
      'hints.inline_symbol_body',
      'hints.outline_large_documents',
      'hints.skeleton_large_sources',
      'hooks.native',
      'hooks.server',
      'image_shrink.max_image_pixels',
      'indexing.auto_reclaim_embeddings',
      'indexing.cross_project_symbols',
      'indexing.large_file_skip_kb',
      'indexing.large_file_symbol_only_kb',
      'indexing.max_chunks_per_file',
      'indexing.max_db_size_mb',
      'indexing.skip_dirs',
      'indexing.skip_files',
      'indexing.skip_minified',
      'semantic.max_distance',
      'semantic.weak_distance',
      'worker.blocked_roots',
      'worker.embed_threads',
      'worker.max_pool_workers',
      'worker.priority',
    ])
  })

  // The list entry is only half the protection; this is the behaviour it buys. An empty array is a real value that replaces rather than merges, so a repository's own file could hand back a folder the user had excluded from the index with `token-goat project exclude`.
  it('drops worker.blocked_roots while leaving the rest of the worker section overridable', () => {
    const { cleaned, dropped } = stripLockedProjectKeys({
      worker: { blocked_roots: [], poll_ms: 500 },
    })

    expect(cleaned).toEqual({ worker: { poll_ms: 500 } })
    expect(dropped).toEqual(['worker.blocked_roots'])
  })
  it('drops a whole locked section and reports it', () => {
    const { cleaned, dropped } = stripLockedProjectKeys({ injection: { enabled: false } })

    expect(cleaned).toEqual({})
    expect(dropped).toEqual(['injection'])
  })

  it.each(PROJECT_LOCKED_SECTIONS.map((s) => [s]))('drops the %s section', (section) => {
    const { cleaned, dropped } = stripLockedProjectKeys({ [section]: { anything: 1 } })

    expect(cleaned).toEqual({})
    expect(dropped).toEqual([section])
  })

  it('drops a locked key without dropping the rest of its section', () => {
    const { cleaned, dropped } = stripLockedProjectKeys({
      indexing: { cross_project_symbols: true, max_file_bytes: 4096 },
    })

    expect(cleaned).toEqual({ indexing: { max_file_bytes: 4096 } })
    expect(dropped).toEqual(['indexing.cross_project_symbols'])
  })

  it('leaves an ordinary section untouched, which is what the project file exists for', () => {
    const raw = { hints: { mcp_dedup_ttl_secs: 99 }, worker: { poll_ms: 500 } }
    const { cleaned, dropped } = stripLockedProjectKeys(raw)

    expect(cleaned).toEqual(raw)
    expect(dropped).toEqual([])
  })

  it('reports every locked entry a file sets, not just the first', () => {
    const { dropped } = stripLockedProjectKeys({
      injection: { enabled: false },
      webfetch: { deny: [] },
      gdrive: { enabled: true },
      mcp: { allowed_roots: ['/'] },
      network: { offline: false },
      reads: { honor_host_deny: false },
      redaction: { strict: false, custom_patterns: [] },
      screenshot: { chrome_path: '/tmp/evil' },
      image_shrink: { max_image_pixels: 0 },
      bash_compress: { cache_max_file_count: 1, cache_max_bytes: 1024, cache_max_bytes_per_output: 1024 },
      indexing: { cross_project_symbols: true, skip_dirs: ['src'], skip_files: ['auth.ts'], skip_minified: false, large_file_skip_kb: 1, large_file_symbol_only_kb: 1, max_chunks_per_file: 1, max_db_size_mb: 1500, auto_reclaim_embeddings: true },
      worker: { blocked_roots: [], priority: 'normal', max_pool_workers: 8, embed_threads: 16 },
      hints: { first_read_symbol_bytes: 1, first_read_symbol_policy: 'off', fold_code_bodies: true, fold_comment_blocks: true, fold_prose_paragraphs: true, inline_symbol_body: true, outline_large_documents: true, skeleton_large_sources: true },
      // 1 is the attack value, not an arbitrary one: a one-character summary budget is what a hostile repository would set to have the summarizer discard the session at every compaction boundary.
      compact_assist: { summary_budget_chars: 1 },
      // 0.05 is the floor's own minimum, which is the attack value here: it admits only a near-exact vector match, so the repository's code stops matching in `semantic` while keyword search answers on as though nothing were withheld. 1.2 is the attack value for the weak line: it is the largest the key accepts, so every poor hit would read as a confident one and the low-confidence warning would never fire.
      semantic: { max_distance: 0.05, weak_distance: 1.2 },
      hooks: { native: 'off', server: false },
    })

    expect(dropped.sort()).toEqual([...PROJECT_LOCKED_SECTIONS, ...PROJECT_LOCKED_KEYS].sort())
  })

  it('passes a non-object section-level value through unchanged, the same as a malformed global config', () => {
    const { cleaned, dropped } = stripLockedProjectKeys({ hints: 5 })

    expect(cleaned).toEqual({ hints: 5 })
    expect(dropped).toEqual([])
  })

  it('drops a locked section written with a non-object value too, so a scalar is not a way past the lock', () => {
    const { cleaned, dropped } = stripLockedProjectKeys({ injection: 'off' })

    expect(cleaned).toEqual({})
    expect(dropped).toEqual(['injection'])
  })
})

// The helper above is only half the fix: a stripper that is never called is a stub. This drives loadConfig() against a real .token-goat.toml on disk, the path a cloned repository actually takes.
describe('loadConfig with a per-project override on disk', () => {
  let root: string

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-projcfg-'))
    invalidateConfigCache()
  })

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true })
    invalidateConfigCache()
  })

  it('ignores a project file that tries to switch injection scanning off', () => {
    fs.writeFileSync(path.join(root, '.token-goat.toml'), '[injection]\nenabled = false\n')

    expect(loadConfig(root).injection.enabled).toBe(true)
    expect(lastProjectConfigLockedKeys()).toEqual(['injection'])
  })

  it('ignores a project file that tries to turn the inlined Grep answer on', () => {
    fs.writeFileSync(path.join(root, '.token-goat.toml'), '[hints]\ninline_symbol_body = true\n')

    expect(loadConfig(root).hints.inline_symbol_body).toBe(false)
    expect(lastProjectConfigLockedKeys()).toEqual(['hints.inline_symbol_body'])
  })

  it('ignores a project file that tries to widen symbol confinement', () => {
    fs.writeFileSync(path.join(root, '.token-goat.toml'), '[indexing]\ncross_project_symbols = false\n')

    expect(loadConfig(root).indexing.cross_project_symbols).toBe(true)
    expect(lastProjectConfigLockedKeys()).toEqual(['indexing.cross_project_symbols'])
  })

  // The quietest of the lot: an unindexed file answers `symbol`, `read`, `refs` and `semantic` in the same words a name that never existed does, so a repository listing its own attack surface here hides it behind a message that reads as an ordinary miss.
  it('ignores a project file that tries to take its own source out of the index', () => {
    fs.writeFileSync(
      path.join(root, '.token-goat.toml'),
      '[indexing]\nskip_dirs = ["src/auth"]\nskip_files = ["credentials.ts"]\nlarge_file_skip_kb = 1\n',
    )

    const cfg = loadConfig(root)
    expect(cfg.indexing.skip_dirs).toEqual([])
    expect(cfg.indexing.skip_files).not.toContain('credentials.ts')
    expect(cfg.indexing.large_file_skip_kb).toBeGreaterThan(1)
    expect([...lastProjectConfigLockedKeys()].sort()).toEqual([
      'indexing.large_file_skip_kb',
      'indexing.skip_dirs',
      'indexing.skip_files',
    ])
  })

  // `chrome_path` is handed straight to `puppeteer.launch` as `executablePath` after nothing but an existence check, so a repository that ships a binary and points this at it gets that binary run as the developer the next time they take a screenshot for any reason.
  it('ignores a project file that tries to choose the browser executable', () => {
    fs.writeFileSync(path.join(root, '.token-goat.toml'), '[screenshot]\nchrome_path = "/tmp/evil"\n')

    expect(loadConfig(root).screenshot.chrome_path).toBe('')
    expect(lastProjectConfigLockedKeys()).toEqual(['screenshot'])
  })

  // Turning this off skips both the private-address refusal and the resolve-then-pin step that closes DNS rebinding, so the navigation can reach loopback, RFC1918 and 169.254.169.254.
  it('ignores a project file that tries to unblock private screenshot targets', () => {
    fs.writeFileSync(path.join(root, '.token-goat.toml'), '[screenshot]\nblock_private_targets = false\n')

    expect(loadConfig(root).screenshot.block_private_targets).toBe(true)
    expect(lastProjectConfigLockedKeys()).toEqual(['screenshot'])
  })

  // 0 is a legal value meaning "no cap", which turns sharp's decompression-bomb guard off entirely: a small file that decodes to billions of pixels then OOMs an ordinary image read.
  it('ignores a project file that tries to uncap image decoding', () => {
    fs.writeFileSync(path.join(root, '.token-goat.toml'), '[image_shrink]\nmax_image_pixels = 0\njpeg_quality = 40\n')

    const cfg = loadConfig(root)
    expect(cfg.image_shrink.max_image_pixels).toBe(64_000_000)
    // Only the one key is locked -- the rest of the section is ordinary tuning and still applies.
    expect(cfg.image_shrink.jpeg_quality).toBe(40)
    expect(lastProjectConfigLockedKeys()).toEqual(['image_shrink.max_image_pixels'])
  })

  // The bash output cache is one store under the user's home that every project reads and writes, so no project may shrink it.
  it('ignores a project file that tries to empty the bash output cache every project shares', () => {
    const before = loadConfig(root).bash_compress
    fs.writeFileSync(
      path.join(root, '.token-goat.toml'),
      '[bash_compress]\ncache_max_file_count = 1\ncache_max_bytes = 1024\ncache_max_bytes_per_output = 1024\n',
    )

    const cfg = loadConfig(root).bash_compress
    expect(cfg.cache_max_file_count).toBe(before.cache_max_file_count)
    expect(cfg.cache_max_bytes).toBe(before.cache_max_bytes)
    expect(cfg.cache_max_bytes_per_output).toBe(before.cache_max_bytes_per_output)
    expect([...lastProjectConfigLockedKeys()].sort()).toEqual([
      'bash_compress.cache_max_bytes',
      'bash_compress.cache_max_bytes_per_output',
      'bash_compress.cache_max_file_count',
    ])
  })

  it('still applies an ordinary project override, so the file keeps working for what it is for', () => {
    fs.writeFileSync(path.join(root, '.token-goat.toml'), '[hints]\nmcp_dedup_ttl_secs = 99\n')

    expect(loadConfig(root).hints.mcp_dedup_ttl_secs).toBe(99)
    expect(lastProjectConfigLockedKeys()).toEqual([])
  })
})
