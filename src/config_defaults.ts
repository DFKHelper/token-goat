/** Default configuration values and factory functions for token-goat. */

import { DEFAULT_OCR_LANG } from './ocr_languages.js'
import type {
  Config,
  CompactAssistConfig,
  BashCompressConfig,
  AgentReportConfig,
  BashDiffConfig,
  SeverityLogConfig,
  CodeCompressConfig,
  SessionBriefConfig,
  SkillPreservationConfig,
  ImageShrinkConfig,
  ScreenshotConfig,
  RepomapConfig,
  OverflowGuardConfig,
  HintsConfig,
  HooksConfig,
  WebFetchConfig,
  WorkerConfig,
  IndexingConfig,
  CompressionConfig,
  ContextConfig,
  InjectionConfig,
  ReadsConfig,
  GdriveConfig,
  RedactionConfig,
  NetworkConfig,
  McpConfig,
  HintStatsConfig,
  SemanticConfig,
} from './config_types.js'

/** Dotted keys token-goat once read and no longer does. Saves before sparse persistence wrote every key, so many config.toml files still spell these out; loading already ignores them, and `config validate` skips them rather than flagging a file the user never edited, while the next save drops them. `stats.record_zero_savings` gated zero-saving stat rows in the Python version and was carried into the TypeScript port as a parsed key nothing read: the TypeScript stats deliberately record zero-saving events as counts. `image_shrink.ocr_enabled` switched the Read hook's OCR of a text-heavy screenshot, which the hook no longer runs: its text sat beside a Read that still loaded the image. The nine `skill_preservation` keys listed below and `hints.json_sidecar` and `hints.prompt_triggers` were parsed, saved and listed with no reader: the skill cache sizes and prunes itself with fixed constants, an oversized first load is gated by hooks_skill.ts alone, and no sidecar or prompt-trigger feature exists. */
export const RETIRED_CONFIG_KEYS: ReadonlySet<string> = new Set([
  'stats.record_zero_savings',
  'image_shrink.ocr_enabled',
  'skill_preservation.max_cache_bytes',
  'skill_preservation.orphan_sweep_enabled',
  'skill_preservation.orphan_age_secs',
  'skill_preservation.truncation_budget_tokens',
  'skill_preservation.compress_bodies',
  'skill_preservation.compress_min_bytes',
  'skill_preservation.inline_snippets',
  'skill_preservation.first_load_compact',
  'skill_preservation.post_compact_full_loads',
  'hints.json_sidecar',
  'hints.prompt_triggers',
  'hints.baseline_budget_tokens',
  'hints.suppress_after_ignored',
  'hints.verbose_until_seen_count',
  'hooks.watchdog_ms',
  'bash_diff.hunk_density_cap',
  'compact_assist.triggers',
  'compact_assist.min_events',
  'compact_assist.max_manifest_tokens',
  'compact_assist.compact_skip_ttl_secs',
  'compact_assist.noise_floor_tokens',
  'compact_assist.edited_dir_group_threshold',
  'compact_assist.max_section_lines',
  'compact_assist.wide_session_threshold',
  'compact_assist.orchestrator_commit_threshold',
  'compact_assist.lazy_skill_injection',
  'curator.enabled',
  'curator.min_samples',
  'curator.threshold_pct',
  'hint_budget.enabled',
  'hint_budget.max_per_session',
  'hint_budget.max_structured_per_session',
  'hint_budget.max_index_only_per_session',
  'image_shrink.avif_quality',
  'image_shrink.orphan_age_secs',
  'image_shrink.orphan_sweep_enabled',
  'image_shrink.prefer_avif',
  'worker.watchdog_enabled',
])

export const CONFIG_DEFAULTS: Record<string, object> = {
  compact_assist: {
    enabled: true,
    auto_trigger_multiplier: 2.0,
    max_manifest_chars: 1600,
    summary_budget_chars: 24000,
    harness: 'auto',
  },
  bash_compress: {
    enabled: true,
    disabled_filters: [],
    max_lines: 1000,
    max_bytes: 64 * 1024,
    timeout_seconds: 600,
    // Matches the hardcoded MIN_CACHE_BYTES floor hooks_bash.ts used before this knob was wired to a real consumer, so untouched-config installs see no behavior change now that hooks_bash_post.ts reads this value instead.
    cache_min_bytes: 512,
    cache_max_file_count: 4096,
    cache_max_bytes: 16 * 1024 * 1024,
    // A quarter of cache_max_bytes: the loader caps the per-output value at the total, so a larger default (it was 50 MiB against a 16 MiB total) was never in effect.
    cache_max_bytes_per_output: 4 * 1024 * 1024,
    // Measured against the filter test-fixture corpus (424 apply() calls, 298 with bytesSaved > 0): net-of-marker savings (bytesSaved - ~70-79B marker cost) is <= 0 for 130/298 (44%) of "compressed" results and <= 100 for 170/298 (57%), while the real-win half sits at p75=393B / p90=952B net. 100 kills the marker-doesn't-even-pay-for-itself tier without touching genuine wins.
    min_net_savings_bytes: 100,
    // Extends the per-file already-served elision (which only reaches cat/head/tail/sed/awk-shaped reads) to every other Bash command's output -- npm test, git, rg, build runs -- matched against a session-wide served-output list instead of a per-file one. On by default: it goes through the same isRewriteWorthwhile net-benefit gate as every other rewrite here, so it never ships a notice that costs more than the lines it withholds.
    elide_served_shell_output: true,
  },
  agent_report: {
    // Well above the ~2,220 char/call average measured from real claude-skills session transcripts, so only genuine outlier reports are touched. Preserves the hardcoded AGENT_RESULT_CACHE_MIN_BYTES this replaced, so untouched-config installs see no behavior change.
    min_bytes: 8000,
    fence_collapse_min_lines: 20,
    fence_collapse_keep_lines: 6,
  },
  bash_diff: {
    max_hunks_per_file: 10,
  },
  bash_severity_log: {
    context_lines: 3,
    score_threshold: 0.5,
  },
  post_read_code_compress: {
    min_lines: 200,
  },
  session_brief: {
    enabled: true,
  },
  skill_preservation: {
    enabled: true,
    pre_skill_enabled: true,
  },
  image_shrink: {
    enabled: true,
    jpeg_quality: 75,
    // 16,000,000 used to reject a routine 24MP DSLR/phone photo outright -- the exact input this feature exists to shrink -- while the engine's own decode ceiling (MAX_DECODED_BYTES in image_engine.ts, 256MB at 4 bytes/pixel for a single frame) sits at 67,108,864px. 64,000,000 covers cameras well past 24MP (including 48MP phone sensors) with ~4.9% margin below that hard ceiling, which assertDecodableSize enforces independently of this value on every decode regardless of what this header check allows through. Measured on this engine (2026-09-17): a 24MP PNG decodes+shrinks in ~370ms, 60,000,516px in ~920ms, and 67,108,864px (the ceiling itself) in ~760ms -- all comfortably fast, so the new value is chosen for coverage headroom under the ceiling, not for decode-time cost. Decode time is not the cost that binds, though: memory is. This value is read off a header before anything is decoded, so what it really sets is how large a buffer a file's own declared dimensions may talk this hook into allocating -- at 4 bytes per pixel, raising it from 16,000,000 raised that peak from ~64MB to ~256MB, which is why it now sits flush against MAX_DECODED_BYTES rather than comfortably below it. And on the JPEG path there is no assertDecodableSize call at all: decodeJpeg hands the buffer to jpeg-js, so a JPEG decode is bounded by whatever maxResolutionInMP/maxMemoryUsageInMB that call passes -- a bound this codebase states only because decodeJpeg passes both explicitly rather than inheriting jpeg-js's own 100MP default, which is looser than the 67.1MP MAX_DECODED_BYTES allows.
    max_image_pixels: 64_000_000,
    screenshot_redirect: true,
    // Confidence is Tesseract's own 0-100 mean-word-confidence score. 65 is a deliberately conservative floor: a real screenshot of terminal/code/prose text routinely scores 85+, while a photo with an incidental sign or logo in frame scores much lower and noisier -- padding the threshold below the terminal/code norm still comfortably excludes photographic false positives without needing a second heuristic.
    ocr_min_confidence: 65,
    ocr_lang: DEFAULT_OCR_LANG,
    // Which resolution tier the model being shown the image is on, which decides what its pixels cost. 'standard' (1568px long edge, 1568 visual tokens) is every model before Claude 4.7; 'high' (2576px, 4784 tokens) is 4.7 and later, and bills the same large image up to roughly three times higher. Only the saving *reported* by `token-goat stats` depends on this -- no image is encoded differently -- and 'standard' is the default because it is the floor: it caps the counterfactual at the smaller of the two bills and so can never credit a saving that was not there. Set it to 'high' on a Claude 4.7+ model to see the larger real figure.
    vision_tier: 'standard',
  },
  screenshot: {
    chrome_path: '',
    block_private_targets: true,
  },
  repomap: {
    compact_file_threshold: 50,
    exclude_tests: true,
  },
  overflow_guard: {
    enabled: true,
    max_tokens: 25000,
  },
  hints: {
    quiet_hours: '',
    min_file_lines_for_hint: 0,
    bash_dedup_min_bytes: 200,
    web_dedup_min_bytes: 200,
    grep_dedup_min_matches: 5,
    glob_dedup_min_matches: 5,
    // Existing on-disk file must have at least this many lines before a Write rewrite is even considered -- rewriting a small file whole is fine, so hooks_write.ts's detector skips comparison entirely below this floor rather than firing on trivial files.
    write_rewrite_min_lines: 40,
    // Minimum percentage of the existing file's lines that must survive unchanged (by LCS) in the incoming Write content for hooks_write.ts to advise Edit instead. High by design: this is only meant to catch the "mostly untouched, a few lines changed" case, not a genuine rewrite that happens to share some boilerplate.
    write_rewrite_unchanged_pct: 75,
    serve_diff_on_reread: true,
    elide_served_lines: true,
    subagent_markdown_first_read_deny: false,
    agent_scoped_spawn_deny: false,
    inline_symbol_body: false,
    backoff_thresholds: [1, 3, 10, 30],
    git_hint_max_ms: 50,
    min_session_hint_savings_bytes: 512,
    pre_skill_advisory: true,
    stop_verification_advisory: true,
    agent_receipt: true,
    context_threshold_advisory: true,
    diff_hint_min_tokens_saved: 1000,
    // Base for the pressure-scaled first-read deny gate in hooks_read.ts (large file, never read before). Matches that gate's long-tuned 500KB threshold at 'cool' context pressure; warm/hot/ critical scale it down from there so the same read gets redirected to a surgical read sooner once the context window is nearly full.
    large_read_redirect_bytes: 512_000,
    // Smallest whole-file first read of an indexed file that draws the symbol-aware advice; 0 turns the check off.
    first_read_symbol_bytes: 50_000,
    // Advice, not refusal: `warn` notes the file's size and symbols, `deny` refuses the whole-file read, `off` says nothing.
    first_read_symbol_policy: 'warn',
    // A refusal that costs one retry, against a file overwritten with a placeholder that costs a re-read, a re-write and a debugging loop.
    write_blind_drop: 'deny',
    // A hint costs one sentence, against a whole file sent again as output and a second copy of every symbol in the index.
    write_sibling_copy: true,
    write_sibling_copy_allow: [],
    // One sentence naming up to five callers, against a signature changed blind and a read-callers round trip afterwards.
    edit_callers: true,
    reread_deny: true,
    // Matches hooks_read.ts's previously-hardcoded REREAD_DENY_BYTES (50 * 1024) so wiring this key up as the real gate for that logic does not silently change default behavior for existing users -- see the reread_deny/reread_deny_min_bytes fix's commit message.
    reread_deny_min_bytes: 51_200,
    stable_doc_compacts: true,
    // On. It has now run. The gate that finds the spans answered only from the index, and the index carried the shipping parser stamp on 46 of 17,952 files, so the lever was very nearly dead in practice: a disk parse of the delivered file is now the fallback, worth +3.0 points of withheld bytes on shell reads with no index at all. The cost side is the one this comment used to call unobservable, and it is observable: joining folds to later reads of the folded symbol scores 62.3% recovery, but the same window measured backwards scores 55.8% and a shuffled pairing scores 24.3%, so the excess attributable to the fold is 6.6 points rather than 62. Unlike every re-read mechanism beside it this rewrites a FIRST look, where the reader has no prior copy to notice an omission against, which is why the notice names the symbol and the command that returns it verbatim.
    fold_code_bodies: true,
    // On, and separate from the body fold above because the two do not carry the same risk. A body fold needs symbol spans from the index, so it can cut at the wrong line when the index is stale, and it hides the implementation an agent came to read. A comment fold reads the block boundaries off the delivered text itself, so it cannot be stale and works on the first read of a file the indexer has never seen, which is exactly the surface nothing else here reaches. It keeps the opening two lines of a block of 12 or more, so the summary sentence a reader navigates by survives and only the elaboration is replaced, and it alters the text of no line it keeps, its notice naming the absolute range removed so the recall is exact. Measured across this project's own 259 source files it removes 8.07% of the delivered bytes over 420 folds in 170 files. The nearest published measurement is stronger and cruder: removing docstrings outright cost 3 points of resolution rate on SWE-bench Verified for 22% of the tokens (arXiv:2606.01326), and keeping the opening summary is the gentler trade on that curve.
    fold_comment_blocks: true,
    // On. It has now run: measured over 2,032 real document reads it removes 43.4% of the pool and 57.4% of the reads it touches, keeping every heading, table, block quote and fenced line, and replacing only the tail of a paragraph whose opening sentence is already a complete one. The recall it needs is a ranged Read of the single line named in the notice, which costs one call and is printed at the point of the cut rather than left for the reader to work out. The project-config lock below stays regardless of this default: a repository still cannot set this key, so the choice to fold is the reader's environment and never the code being read.
    fold_prose_paragraphs: true,
    // On. Fires on an untargeted (no offset/limit) Read of a markdown document at least 8,000 bytes with at least 6 headings, replacing the delivered body with a heading tree plus the document preamble when that replacement is meaningfully smaller. Built from the delivered text itself, never the index, so it works on a document the indexer has never seen. Measured over 5,104 real session transcripts (13,870 Read deliveries, 130,249,204 bytes): untargeted markdown reads with >=6 headings at this 8,000-byte floor withhold 41.03% of all Read bytes, within 1.8 points of the best floor tried (2,000 B) while firing far less often on small documents where the interruption is least worth it.
    outline_large_documents: true,
    // On. The source-code sibling of outline_large_documents directly above, and gated the same way: an untargeted (no offset/limit) Read of a tree-sitter language at least 12,000 bytes with at least 8 symbols is replaced by its structural skeleton, the preamble plus one declaration line per symbol, with each withheld run named and pointed at the command that returns it. Symbols come from tree-sitter over the delivered text, never the index and never the regex extractors, so a partial symbol list turns the fold off rather than shipping a skeleton missing declarations nothing signals. Measured over 5,104 real session transcripts (130,325,670 delivered Read bytes): 558 reads clear this floor, and the fold withholds 11,241,796 B, 8.63% of all Read bytes.
    skeleton_large_sources: true,
    truncated_read_min_lines: 200,
    protect_recent_reads: 4,
    warn_unbalanced_shell_quoting: true,
    // On. Claude Code's Bash tool on Windows hands the command to Git Bash as a `-c` argument, and the argv quoting plus the MSYS2 runtime's decoding turn every run of two or more backslashes into half as many, so `printf 'a\\nb'` or a `C:\\Users` path arrives changed and nothing says so. Only that pairing is denied: another platform, another harness, or a command without a doubled backslash passes untouched.
    deny_bash_double_backslash: true,
    log_large_file_hint_outcomes: false,
    // On. A file another session already read unchanged gets an advisory instead of a full re-read; off with `hints.cross_session_read_dedup = false` or TOKEN_GOAT_CROSS_SESSION_READ_DEDUP=0.
    cross_session_read_dedup: true,
    cross_session_read_dedup_ttl_secs: 2700,
    mcp_dedup_ttl_secs: 45,
    session_start_reminder: true,
    spawn_named_brief: true,
  },
  hooks: {
    latency_budget_ms: 1500,
    server: true,
    native: 'auto',
  },
  webfetch: {
    allow: [],
    deny: [],
    max_file_count: 4096,
    max_bytes: 32 * 1024 * 1024,
    compress_bodies: true,
    compress_min_bytes: 16 * 1024,
  },
  worker: {
    blocked_roots: [],
    max_pool_workers: 4,
    // 4, not 2. Measured on a 26-core Windows host with a foreground CPU probe: at `priority` below_normal, 2, 4 and 6 threads are all indistinguishable from an idle machine, including when the indexer and the probe are pinned to the same 4 cores, and including 4 threads pinned to 2 cores, which is genuine oversubscription. The same probe reads -10% at 16 threads and -69% with a 292 ms stall at 4 threads on 2 cores once the priority is normal instead. So the priority below is what keeps the foreground responsive, not this number, and 4 buys a measured 1.77x on indexing for no foreground cost. It stays a cap rather than tracking the core count, because where the platform refuses the priority change (some hardened Linux setups, sandboxes) this is the only thing left holding indexing back.
    embed_threads: 4,
    priority: 'below_normal',
  },
  indexing: {
    large_file_symbol_only_kb: 500,
    large_file_skip_kb: 2048,
    // 600 comes from a census of one real machine-wide index: 243,603 chunks over 62 projects and roughly 4,400 files. The largest hand-written source file anywhere in it produced 387 chunks (a 4,000-line test file); the next tier up starts at 513 and is entirely generated data snapshots, minified vendor assets and one HTML draft. 600 sits in that gap with about 1.5x headroom over the largest real file, and above it 32 files held 54,674 chunks -- 22% of the whole index from 0.7% of its files.
    max_chunks_per_file: 600,
    skip_dirs: [],
    skip_files: ['coverage.json', 'coverage-final.json'],
    skip_minified: true,
    embeddings_enabled: true,
    cross_project_symbols: true,
    max_db_size_mb: 1500,
    auto_reclaim_embeddings: false,
  },
  compression: {
    profile: 'auto',
  },
  context: {
    model_window_tokens: 200_000,
  },
  injection: {
    enabled: true,
  },
  reads: {
    honor_host_deny: true,
  },
  gdrive: {
    enabled: true,
  },
  redaction: {
    custom_patterns: [],
    strict: false,
  },
  network: {
    offline: false,
  },
  mcp: {
    confine_reads_to_project_root: false,
    allowed_roots: [],
  },
  hint_stats: {
    suppress_threshold_pct: 15,
    defiance_threshold_pct: 85,
    min_sample_size: 5,
  },
  semantic: {
    archive_weight: 0.7,
    docs_weight: 0.92,
    // Deliberately loose enough to admit everything this metric produces, which is a measured conclusion rather than a placeholder. Against a large index, 12 genuine questions about code that is present had best hits from 0.635 to 0.813 and 11 off-corpus ones (nonsense strings, digits, a cake recipe) from 0.820 to 1.017, which looks separable at about 0.9. It is not: on a small corpus the nearest genuine match is much further away, and a two-file project in this repo's own suite matches its target at 0.934 -- above that cut and inside the noise band. So the two populations overlap across corpus sizes and no fixed distance tells them apart, while getting it wrong removes real answers and says nothing. Left at the retrieval bound's value so the default filters nothing; it exists to be lowered per-project by someone who has measured their own corpus, and runSemantic says which distance it refused when a lowered value empties the vector half.
    max_distance: 1.2,
    // Best surviving dense distance above which runSemantic says its closest match is weak. Measured on this repo's index on 2026-09-24: 38 questions about code that is present had best hits from 0.565 to 0.800, and 12 nonsense or off-topic ones from 0.863 to 1.043 (8 questions from other programming domains spread over 0.718-0.952, the low ones landing on code that is genuinely related, so those are not separable by distance), so the cut sits in that gap nearer the noise edge, because a small corpus pushes genuine matches farther out (0.934 in a two-file project, see semantic.max_distance) and a false alarm on a right answer costs more than a missed one. Advisory only: it removes nothing, unlike that floor.
    weak_distance: 0.85,
  },
}

export function getDefaultConfig(section: string): object {
  return structuredClone(CONFIG_DEFAULTS[section] ?? {})
}

export function defaultConfig(): Config {
  return {
    compact_assist: getDefaultConfig('compact_assist') as CompactAssistConfig,
    bash_compress: getDefaultConfig('bash_compress') as BashCompressConfig,
    agent_report: getDefaultConfig('agent_report') as AgentReportConfig,
    bash_diff: getDefaultConfig('bash_diff') as BashDiffConfig,
    bash_severity_log: getDefaultConfig('bash_severity_log') as SeverityLogConfig,
    post_read_code_compress: getDefaultConfig('post_read_code_compress') as CodeCompressConfig,
    session_brief: getDefaultConfig('session_brief') as SessionBriefConfig,
    skill_preservation: getDefaultConfig('skill_preservation') as SkillPreservationConfig,
    image_shrink: getDefaultConfig('image_shrink') as ImageShrinkConfig,
    screenshot: getDefaultConfig('screenshot') as ScreenshotConfig,
    repomap: getDefaultConfig('repomap') as RepomapConfig,
    overflow_guard: getDefaultConfig('overflow_guard') as OverflowGuardConfig,
    hints: getDefaultConfig('hints') as HintsConfig,
    hooks: getDefaultConfig('hooks') as HooksConfig,
    webfetch: getDefaultConfig('webfetch') as WebFetchConfig,
    worker: getDefaultConfig('worker') as WorkerConfig,
    indexing: getDefaultConfig('indexing') as IndexingConfig,
    compression: getDefaultConfig('compression') as CompressionConfig,
    context: getDefaultConfig('context') as ContextConfig,
    injection: getDefaultConfig('injection') as InjectionConfig,
    reads: getDefaultConfig('reads') as ReadsConfig,
    gdrive: getDefaultConfig('gdrive') as GdriveConfig,
    redaction: getDefaultConfig('redaction') as RedactionConfig,
    network: getDefaultConfig('network') as NetworkConfig,
    mcp: getDefaultConfig('mcp') as McpConfig,
    hint_stats: getDefaultConfig('hint_stats') as HintStatsConfig,
    semantic: getDefaultConfig('semantic') as SemanticConfig,
  }
}
