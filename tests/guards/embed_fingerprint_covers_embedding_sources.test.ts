/** A hand-curated list is the same failure mode PARSER_FINGERPRINT (and now EMBED_FINGERPRINT) was built to kill: the constant you have to remember to bump is exactly the thing that was already missing, and a list you have to remember to extend is that constant wearing a different hat. This test computes the transitive local-import closure of the embedding entry points -- src/embeddings.ts (the chunker and search/rerank driver), src/embedding_boundaries.ts (the module that turns already-written symbol/heading rows into chunk boundaries, split out of parser.ts precisely so this fingerprint can hash it without dragging in parse-only code), and src/parser.ts (indexFileEmbeddings, the real production driver that dispatches document extraction, dotenv redaction, and ipynb transformation before either of the other two ever runs) -- and demands every member land in exactly one of three places: embedFingerprintSources() (hashed directly, so an edit there moves EMBED_FINGERPRINT and forces a re-embed), transitively covered by PARSER_FINGERPRINT (a parse-side edit reaches embedding only through the symbol rows a file's chunks are cut on, and writeParseResult compares that boundary set across every reparse and drops the carried embed_sha when it moved -- see the comment on that bucket below, and note this is NOT the old "embedUnchanged requires parseUnchanged" coupling, which was removed for cause), or NOT_EMBEDDING below (exempted, with a one-line reason this file's own author has to defend that does not merely restate "already covered" without saying by what mechanism). A closure member in none of the three is a silent gap: exactly the shape that let a chunker or document-extractor change go unnoticed for years, because files.embed_sha only ever compared content, never the code that turned that content into chunks. */
import { describe, it, expect } from 'vitest'
import * as fs from 'node:fs'
import * as path from 'node:path'

import { embedFingerprintSources, extractionSources } from '../../scripts/parser-fingerprint.mjs'
import { ROOT } from '../helpers/bundle.js'


interface ClosureResult {
  closure: Set<string>
  // Every relative specifier that resolved to a path with no file on disk, keyed by the resolved repo-relative path it named, with the importer that named it. A silently-dropped unresolved edge shrinks the closure without failing anything, so a renamed or typoed import could quietly stop this guard from ever reaching the file it used to cover -- the size floor below could still pass on a smaller, wrong closure. Recording (never silently skipping) it is what makes that loud.
  unresolved: Map<string, string>
}

/** Every file under src/ transitively reachable from the given entry points by following relative `from './x.js'` / `from '../x.js'` specifiers or dynamic `import('...')` calls, with `.js` mapped back to the `.ts` source it was compiled from. Computed fresh every run, independent of embedFingerprintSources()'s own file list, or this guard would just be checking the list against itself. Every relative import in this repo's source resolves to a `.ts` file (verified: no relative import here names a `.json`/`.css`/`.wasm`/other non-TS asset), so treating every unresolved specifier as a real failure rather than a legitimately-non-TS import is safe today; if that ever changes, handle the new extension explicitly here rather than reopening the silent-skip this guard exists to close. */
function importClosureOf(entries: string[]): ClosureResult {
  const seen = new Set<string>()
  const unresolved = new Map<string, string>()
  const queue: Array<{ file: string; from: string }> = entries.map((e) => ({ file: e, from: '(entry point)' }))
  const importRe = /(?:from\s+|import\s*\(\s*)['"](\.[^'"]+)['"]/g
  while (queue.length > 0) {
    const { file, from } = queue.pop() as { file: string; from: string }
    const rel = path.relative(ROOT, file).split(path.sep).join('/')
    if (seen.has(rel)) continue
    if (!fs.existsSync(file)) {
      if (!unresolved.has(rel)) unresolved.set(rel, from)
      continue
    }
    seen.add(rel)
    const text = fs.readFileSync(file, 'utf8')
    let match: RegExpExecArray | null
    importRe.lastIndex = 0
    while ((match = importRe.exec(text)) !== null) {
      let resolved = path.resolve(path.dirname(file), match[1])
      resolved = resolved.endsWith('.js') ? `${resolved.slice(0, -3)}.ts` : `${resolved}.ts`
      queue.push({ file: resolved, from: rel })
    }
  }
  return { closure: seen, unresolved }
}

const ENTRY_POINTS = [
  path.join(ROOT, 'src', 'embeddings.ts'),
  path.join(ROOT, 'src', 'embedding_boundaries.ts'),
  path.join(ROOT, 'src', 'parser.ts'),
]

/** Every closure member that is neither hashed directly by embedFingerprintSources() nor transitively covered by PARSER_FINGERPRINT (see PARSER_HASHED below), each with a one-line reason a source edit there cannot change the chunk text or chunk boundaries a file's embedding produces. Every reason has to survive on its own: "not directly imported by embeddings.ts" is not a reason, since the whole point of a transitive closure is that indirect reach still counts, and "already covered by PARSER_FINGERPRINT" is not a reason either -- that mechanism is checked in code below (PARSER_HASHED), not asserted in prose, so a file needs an entry here only when NEITHER fingerprint's hashed set actually reaches it. */
const NOT_EMBEDDING: Record<string, string> = {
  // The only entry here exempted by a mechanism rather than by irrelevance, so it is spelled out. An edit to this file CAN change what gets embedded -- that is what it is for -- but it carries its own invalidation instead of borrowing this digest's, on two fronts that together cover both directions a change can go. Removing an extension: every file skipped by it was stamped `asset:<NON_TEXT_ASSET_SET_ID>:<sha>`, isEmbedFresh compares that set id, so editing the set invalidates every asset stamp on the machine and each of those files is re-examined on its next touch. Adding an extension: the files concerned carry a real embed_sha and no stamp can speak for them, so pruneUnembeddableChunks (src/embed_backfill.ts) sweeps the whole index for chunk rows the current gates would now reject, keyed on tg_version so it reruns exactly once per release, and restamps each pruned file with that gate's own marker so the removal direction above covers those files too rather than leaving them on a bare sha no condition can ever re-open. Hashing this file into EMBED_FINGERPRINT would also work and was rejected on measurement: it re-embeds every file on the machine (~45 minutes of inference on one real 243,603-chunk index) to reach the few hundred that changed verdict, where the two mechanisms above reach exactly those files and no others. Covered by tests/embed_asset_and_chunk_gates.test.ts and tests/embed_backfill.test.ts.
  'src/own_lookup.ts': 'an own-property accessor over a plain-object map, reached via config.ts; it decides whether a lookup answers at all, never how content is chunked or embedded',
  'src/chunk_vectors.ts': 'probes whether the vec0 table is usable and deletes the chunk and vector rows of one file; it removes stored rows and never changes how content is chunked, embedded or parsed',
  'src/asset_extensions.ts': 'carries its own invalidation instead of this digest\'s: the stamped set id re-examines every file the list stops covering, and the tg_version-keyed backfill sweep reaches every file it newly covers -- see the note above this entry',
  'src/bridges/created_configs.ts': 'installer config-ledger bookkeeping (which config files token-goat created), reached only via util.ts, never by the chunker or a document extractor',
  'src/bridges/project_scope_guard.ts': 'write-scope confinement for installers, reached only via util.ts, never by the chunker or a document extractor',
  'src/bridges/registry.ts': 'detects which AI harness is running for hook wiring, reached only via config.ts; irrelevant to chunking',
  'src/bridges/types.ts': 'type-only declarations for harness names/bridge config, erased at compile time',
  'src/config.ts': 'runtime config values (e.g. chunk-size tunables); a digest cannot represent per-machine config values, since a user\'s own config already varies outside any digest -- these are runtime inputs this fingerprint does not and cannot model, and a maintainer changing a default is a deliberate, visible act, unlike the silent staleness this digest exists to catch',
  'src/config_defaults.ts': 'default runtime config values, same reasoning as src/config.ts',
  'src/config_project.ts': 'project-level config file resolution, same reasoning as src/config.ts',
  'src/config_types.ts': 'runtime config shape and compression-profile validation metadata; it does not choose document chunk text or boundaries',
  'src/csv_query.ts': 'queryCsv (its only export xlsx_extract.ts uses) is called only by querySheet, a CLI-only xlsx-query surface; the embedding extraction function xlsx_extract.ts actually feeds into indexFileEmbeddings, allSheetsHeadText, never calls into this file -- hashing it would be over-broad, not under-broad, so it is exempted rather than hashed',
  'src/filter_notice.ts': 'words the filtered-to-empty notices of listing commands, reached only through formatCsvTable in csv_query.ts, which the xlsx-query CLI calls and allSheetsHeadText, the embedding extraction, never does',
  'src/db.ts': 'database connection/schema infrastructure; excluded per this fingerprint\'s own design, same as src/paths.ts and src/version.ts',
  'src/db_write_marks.ts': 'writes a pid marker file around global.db write transactions and appends a lock-holder line when a stats write is refused, reached via db.ts and stats.ts; it handles no file text and no chunk, so an edit there cannot change what gets embedded',
  'src/embed_fingerprint.ts': 'the generated digest constant itself; hashing it into its own digest is self-referential',
  'src/embed_runtime.ts': 'chooses and loads the ONNX Runtime build that runs the model; the build\'s name and major.minor version reach the stamp through backendId() as the vector-space half, the only runtime fact that can change a vector, so hashing the loader would re-embed every user over an edit that moves no number -- tests/guards/embed_runtime_is_unhashed.test.ts holds it out',
  'src/pinned_file.ts': 'downloads and copies files pinned by digest and length (the model weights, the runtime binary); a wrong file is refused by its pin rather than embedded, so nothing here shapes chunk text, chunk boundaries or a vector',
  'src/embed_runtime_web.ts': 'places, downloads and starts the WebAssembly build of the runtime embed_runtime.ts chose; every byte it hands the runtime matched a pinned digest, and which build and version ran reaches the stamp through backendId(), so nothing here shapes chunk text, chunk boundaries or a vector',
  'src/pinned_fetch.ts': 'hashes, copies and downloads files pinned by digest and length for pinned_file.ts; a wrong file is refused by its pin rather than embedded, so nothing here shapes chunk text, chunk boundaries or a vector',
  'src/model_download_gate.ts': 'records a failed model download and holds the next try, for pinned_fetch.ts; it decides only whether a download is attempted now, never chunk text, chunk boundaries or a vector',
  'src/stamp_authority.ts': 'decides which build owns the shared index stamps and so whether a foreign stamp counts as current, a files.parser_sha and embed_sha bookkeeping concern; it produces no chunk text, no boundary and no vector, and it is deliberately unhashed so a stamp-ownership edit does not re-embed every file on the machine',
  'src/embed_stamp.ts': 'resolves which extraction kind a path belongs to (embedKindForPath; the digest each kind carries lives in embed_fingerprint.ts) -- a files.embed_sha bookkeeping concern, read only by resetEmbeddingsForKinds in embeddings.ts (reached from ensureEmbeddingProvenance) to scope a re-embed; it produces no chunk text and no boundary, and it lives outside embeddings.ts precisely so a stamp-lookup edit does not re-embed every file on the machine',
  'src/native_process_query.ts': 'process-table queries (tg-hook, then PowerShell) whose only importers are process_tree.ts, resident_process.ts and native_hook.ts, which run processes and wire hooks; it reads no file content and never chooses chunk text, chunk boundaries or a vector',
  'src/env.ts': 'generic env-var parsing helpers that feed runtime config values, same reasoning as src/config.ts',
  'src/hint_suggestion_guard.ts': 'formats the token-goat command text in an embedding-status suggestion, reached only via embed_model.ts; it never touches chunk text, chunk boundaries or a vector',
  'src/fingerprint.ts': 'computes files.sha (content identity) via a generic SHA-256 utility, orthogonal to what gets chunked from that content',
  'src/hook_budget.ts': 'sets only how long a hook waits on git or a registry query; it never chooses chunk text or chunk boundaries, so an edit there cannot change what gets embedded',
  'src/injection_scan.ts': 'untrusted-content fencing for CLI/hook output display, reached via paths.ts, never applied to chunk text before embedding',
  'src/redact_or_withhold.ts': 'display-only redaction via injection_scan.ts, never applied to chunk text',
  'src/nested_worktrees.ts': 'narrows which already-embedded rows a rootDir-scoped semantic query returns, by leaving out git worktrees nested under the root; the embedding write path looks rows up by file path and never takes a rootDir scope, so nothing here shapes chunk text, chunk boundaries or a vector',
  'src/ocr_languages.ts':'OCR language selection, reached only via config.ts\'s loadConfig; none of the document extractors on this path (pdf/docx/pptx/xlsx) perform OCR',
  'src/parser_stamp.ts': 'resolves which PARSER_FINGERPRINT digest an already-indexed row should carry -- a files.parser_sha concern that decides nothing about chunk text or chunk boundaries, and it lives outside parser_types.ts precisely so a stamp-lookup edit cannot move EMBED_FINGERPRINT',
  'src/parser_ts_types.ts': 'type-only tree-sitter node/parser interface declarations, erased at compile time',
  'src/path_containment.ts': 'path canonicalization/case-folding for containment security checks and path identity; decides path identity, not chunk text or boundary shape',
  'src/parser_fingerprint.ts': 'the generated PARSER_FINGERPRINT digest constant, imported by parser.ts to gate reparse -- a files.parser_sha concern, not files.embed_sha, and hashing a fingerprint constant into a different fingerprint would be circular',
  'src/paths.ts': 'cross-platform path normalization and display-time content fencing; affects path identity/display, not chunk text or boundaries -- excluded per explicit design, same as PARSER_FINGERPRINT',
  'src/process_util.ts': 'process/shell-quoting utilities for installers, reached only via util.ts, unrelated to chunking',
  'src/process_tree.ts': 'starts a child process and ends its whole tree, re-exported by util.ts for git_async.ts runGitAsync, unrelated to chunking',
  'src/process_gone.ts': 'probes whether a pid is still alive after a kill and returns the survivors; reads no chunk input and writes no chunk text or boundaries',
  'src/resident_process.ts': 'resident process identity, the install-id file and the owner-token variable, reached via process_tree.ts; reads no chunk input and writes no chunk text or boundaries',
  'src/kill_verdict.ts':'pure outcome decision for the pid kill paths, reached via process_tree.ts; reads no chunk input and writes no chunk text or boundaries',
  'src/windows_powershell.ts': 'PowerShell launcher for the process listing, unrelated to chunking',
  'src/windows_system32.ts': 'locates a Windows system exe for that launcher, unrelated to chunking',
  'src/shell.ts': 'shell resolution and PowerShell quoting for that launcher, unrelated to chunking',
  'src/git_async.ts': 'runs git without blocking and ends its process tree, loaded by util.ts runGitAsyncLazy; it runs git commands for hooks and never reads or splits file content',
  'src/skip_scope.ts': 'decides which directory segments of an indexed path count against skip_dirs, i.e. whether a file is embedded at all, never its chunk content',
  'src/project.ts': 'project-root detection and hashing for scoping the index database, not chunk content',
  'src/query_notices.ts': 'formats the trailing --head/traversal-limit notices on structured-query CLI output (reached through csv_query.ts, which the embedding path never calls); no chunk text or boundary passes through it',
  'src/reset.ts': 'test/dev module-cache clearing utility, never runs in a production embed',
  'src/sqlite_driver.ts': 'sqlite driver initialization, infrastructure like src/db.ts',
  'src/regex_guard.ts': 'ReDoS-safety guard for the CLI grep-pattern surfaces in pdf_extract.ts/pptx_extract.ts (pdfTextGrep/pptxTextGrep); the embedding extraction functions (extractPdfText, docxText, pptxAllSlidesText, allSheetsHeadText) never call it',
  'src/types.ts': 'type-only shared declarations (GitResult, HookEventName, etc.), erased at compile time',
  'src/util_config.ts': 'shared string-stripping helpers for uninstalling hooks from harness config files, reached only via util.ts, not chunking',
  'src/version.ts': 'the published package version string, excluded per this fingerprint\'s own design, same as PARSER_FINGERPRINT',
}

describe('the embed fingerprint covers every source that decides embedding chunk text and boundaries', () => {
  it('computes a non-trivial import closure, so this guard cannot pass vacuously', () => {
    const { closure } = importClosureOf(ENTRY_POINTS)
    expect(closure.size, 'the transitive import closure of the embedding entry points silently emptied or shrank far below its known size -- fix the closure walk before trusting anything else this test asserts').toBeGreaterThan(100)
  })

  it('resolves every relative import it follows, so a renamed or typoed edge cannot silently shrink the closure', () => {
    const { unresolved } = importClosureOf(ENTRY_POINTS)
    const detail = Array.from(unresolved.entries()).map(([target, from]) => `  ${target}  (imported by ${from})`).join('\n')
    expect(
      unresolved.size,
      `these relative imports could not be resolved to a file on disk while walking the embedding closure -- a broken import edge silently shrinks the closure instead of failing loudly, so fix the import or the walker:\n${detail}`,
    ).toBe(0)
  })

  it('classifies every closure member as hashed by embedFingerprintSources(), transitively covered by PARSER_FINGERPRINT, or explicitly exempted with a reason', () => {
    const { closure } = importClosureOf(ENTRY_POINTS)
    const hashed = new Set(embedFingerprintSources().map((f: string) => path.relative(ROOT, f).split(path.sep).join('/')))
    // A file PARSER_FINGERPRINT already hashes forces a reparse of the affected files on any change, and the only route by which a parse-side edit can change what gets embedded is the symbol rows buildEmbeddingBoundaries cuts a file's chunks on. writeParseResult compares that boundary set across every reparse (embeddingBoundariesMoved in src/parser.ts) and drops the file's carried embed_sha when it moved, so the file is re-embedded per-file and exactly when its own cuts changed -- no separate entry in embedFingerprintSources() needed, and no global digest bump, which would re-embed every already-embedded file on the machine. Deliberately NOT the old reason given here, that embedUnchanged requires parseUnchanged: the two gates were decoupled for cause (conjoining them re-embedded the whole index on every parser-stamp bump -- see the comment on embedUnchanged in src/cli.ts), which left this bucket resting on a mechanism that no longer existed.
    const parserHashed = new Set(extractionSources().map((f: string) => path.relative(ROOT, f).split(path.sep).join('/')))

    const unclassified: string[] = []
    for (const file of closure) {
      if (hashed.has(file)) continue
      if (parserHashed.has(file)) continue
      if (Object.prototype.hasOwnProperty.call(NOT_EMBEDDING, file)) continue
      unclassified.push(file)
    }
    expect(
      unclassified,
      `these files are reachable from the embedding entry points but are neither hashed by embedFingerprintSources(), transitively covered by PARSER_FINGERPRINT, nor exempted in NOT_EMBEDDING: ${unclassified.join(', ')}. Add each to embedFingerprintSources() in scripts/parser-fingerprint.mjs if it decides chunk text or chunk boundaries, or add it to NOT_EMBEDDING in this test with a one-line reason why an edit there cannot change what gets embedded.`,
    ).toEqual([])
  })

  it('never exempts a file that has actually been hashed by either fingerprint, or the exemption list is lying about coverage', () => {
    const hashed = new Set(embedFingerprintSources().map((f: string) => path.relative(ROOT, f).split(path.sep).join('/')))
    const parserHashed = new Set(extractionSources().map((f: string) => path.relative(ROOT, f).split(path.sep).join('/')))
    const overlap = Object.keys(NOT_EMBEDDING).filter((f) => hashed.has(f) || parserHashed.has(f))
    expect(overlap, `these files are both hashed (by embedFingerprintSources() or extractionSources()) and exempted in NOT_EMBEDDING, which cannot both be true: ${overlap.join(', ')}`).toEqual([])
  })

  it('keeps every NOT_EMBEDDING entry pointed at a file that still exists', () => {
    const missing = Object.keys(NOT_EMBEDDING).filter((f) => !fs.existsSync(path.join(ROOT, f)))
    expect(
      missing,
      `these NOT_EMBEDDING entries no longer exist on disk and must be removed, or a future rename could silently widen the exemption to cover an unrelated new file at the same path: ${missing.join(', ')}`,
    ).toEqual([])
  })
})
