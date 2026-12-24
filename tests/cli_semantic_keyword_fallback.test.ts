/** What `semantic` tells the user when embeddings cannot run. A default install embeds on the bundled WebAssembly build of ONNX Runtime, whose binary is fetched once on first use, so "no embeddings" is the state of any install that is offline before that first fetch, behind a proxy that blocks the registry, or whose download failed -- not an exotic one. `semantic` keeps working there: `runSemantic` fuses a dense pass with a BM25 pass and the BM25 pass is unconditional, so results still come back, matched on words instead of meaning. That is a degradation with no error, no exception and no empty result, which is the shape of change nobody notices. So the warning is the whole of the mitigation, and it has to be both present and true. It used to be neither. `searchSemantic` printed "Embeddings not available; semantic search disabled" and returned `[]`. Dogfooding the built binary with the package removed showed that line printing directly above real keyword hits -- the claim was simply false, and it was false structurally rather than by a slip of wording: `searchSemantic` cannot know whether its caller runs a keyword pass, so any claim it makes about the user's final result is a guess. The warning now lives in `runSemantic`, the one place that knows. These tests pin both halves: the results survive, and the sentence describing them is accurate. */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

import { canonicalize } from '../src/project.js'
import { stripUnsafeSuggestions } from '../src/hint_suggestion_guard.js'

import type * as EmbeddingsModule from '../src/embeddings.js'
import type * as SemanticQueryModule from '../src/semantic_query.js'

let modelAvailable = true
/** What `embeddingBackendLoadError` reports while `modelAvailable` is false. */
let loadError: Error | null = null
/** When set, `searchSemantic` throws this instead of returning nothing -- see the second describe. */
let searchFailure: Error | null = null

vi.mock('../src/embeddings.js', async (importOriginal) => {
  const actual = await importOriginal<typeof EmbeddingsModule>()
  return {
    ...actual,
    isAvailable: () => modelAvailable,
    embeddingBackendLoadError: () => (modelAvailable ? null : loadError),
    // What the real function does when the model is absent: returns nothing, says nothing. Mocked rather than called, because the real one would try to load the package that is present in this repository -- the state under test is the one this repository can never be in.
    checkEmbeddingPreflight: async () => {
      if (searchFailure !== null) {
        return {
          status: 'load_error',
          available: false,
          summary: searchFailure.message,
          message: searchFailure.message,
          error: searchFailure.message,
          modelName: 'Xenova/bge-small-en-v1.5',
          runtime: 'onnxruntime-web',
          runtimeVersion: '1.0',
          runtimeAvailable: true,
          runtimeBinaryPresent: true,
          configEnabled: true,
          modelFilesPresent: false,
          modelWarmed: false,
          modelDir: '/tmp/models',
          indexedFiles: 1,
          embeddedFiles: 0,
          coveragePercent: 0,
        }
      }
      return actual.checkEmbeddingPreflight()
    },
  }
})

vi.mock('../src/semantic_query.js', async (importOriginal) => {
  const actual = await importOriginal<typeof SemanticQueryModule>()
  return {
    ...actual,
    searchSemantic: async () => {
      if (searchFailure !== null) throw searchFailure
      return []
    },
  }
})

const { run } = await import('../src/cli.js')
const { indexFileSync } = await import('../src/parser.js')
const { globalDbPath } = await import('../src/constants.js')

// The fixture root has to end up spelled exactly the way runSemantic will spell it, or the project-scoped BM25 query compares two spellings of the same directory as prefixes, matches nothing, and the test fails for a reason unrelated to what it tests. Both CI runners produce a different spelling than a developer machine does, and the two need different repairs:
//
// macOS   os.tmpdir() is /var/folders/..., a symlink to /private/var/folders/.... Only realpathSync resolves that; canonicalize deliberately does not call realpath. Windows GitHub runners hand out 8.3 short names (RUNNER~1). Only canonicalize expands those; realpathSync returns the short form unchanged (verified, not assumed).
//
// So both are applied, in that order, and canonicalize is the same function resolveProjectRoot puts the root through -- which is what makes the two sides agree by construction rather than by coincidence on whichever platform happens to be running. tests/cli_context_stats.test.ts records this repository hitting exactly this on macOS and Windows CI before.
const TMP = canonicalize(fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-semfallback-'))))
// posix.join, not path.join: the project-scoped SQL compares a normalized (forward-slash) root against the stored path as-is, and canonicalizeIndexPath keeps whichever separator its caller used. The production walk indexes with forward slashes, so a backslash path here would store a row no project-scoped query can ever see. TMP is already forward-slash (canonicalize emits posix form), so joining posix-style keeps the whole path in one spelling.
const FIXTURE = path.posix.join(TMP, 'auth.ts')

let prevEmbedEnv: string | undefined

beforeAll(() => {
  // This file's whole point is exercising isAvailable()-gated behavior (the runtime present/absent and model-files-obtainable/not distinction), never the indexing.embeddings_enabled config gate -- isolate-home.ts defaults that flag to false for the suite, which would otherwise block runSemantic from ever reaching searchSemantic here regardless of the modelAvailable/searchFailure mocks below, making every case in this file read as "config disabled" instead of the scenario each describes.
  prevEmbedEnv = process.env['TOKEN_GOAT_EMBEDDINGS_ENABLED']
  process.env['TOKEN_GOAT_EMBEDDINGS_ENABLED'] = 'true'
  fs.writeFileSync(
    FIXTURE,
    'export function refreshCredential(id: string): string {\n' + "  return id + '-refreshed'\n" + '}\n',
  )
  // A real symbol row in the real global index, so the BM25 pass below is the production query against production data rather than a stub standing in for it. Indexed from inside the fixture directory because rows are attributed to the project root resolved at index time: indexing from the repository root files them under the repository, and the project-scoped query below then correctly finds nothing.
  const cwd = process.cwd()
  process.chdir(TMP)
  try {
    indexFileSync(FIXTURE, globalDbPath())
  } finally {
    process.chdir(cwd)
  }
})

afterAll(() => {
  fs.rmSync(TMP, { recursive: true, force: true })
  if (prevEmbedEnv === undefined) delete process.env['TOKEN_GOAT_EMBEDDINGS_ENABLED']
  else process.env['TOKEN_GOAT_EMBEDDINGS_ENABLED'] = prevEmbedEnv
})

afterEach(() => {
  modelAvailable = true
  searchFailure = null
})

async function runSemanticCli(
  query: string,
): Promise<{ stdout: string; stderr: string; warnings: string[]; exitCode: number }> {
  const prev = process.exitCode
  process.exitCode = 0
  const chunks: string[] = []
  const errChunks: string[] = []
  const warnings: string[] = []
  const out = vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
    chunks.push(String(chunk))
    return true
  })
  const err = vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
    errChunks.push(String(chunk))
    return true
  })
  const warn = vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => {
    warnings.push(args.map(String).join(' '))
  })
  // `semantic` has no project flag: runSemantic resolves the root from process.cwd(), so the fixture is only reachable from inside it.
  const cwd = process.cwd()
  process.chdir(TMP)
  try {
    await run(['node', 'token-goat', 'semantic', query])
    // Read before the restore below puts the caller's value back: the exit code is the whole difference between "degraded to keyword search" and "failed", and both print the same warning.
    return { stdout: chunks.join(''), stderr: errChunks.join(''), warnings, exitCode: process.exitCode === undefined ? 0 : Number(process.exitCode) }
  } finally {
    process.chdir(cwd)
    out.mockRestore()
    err.mockRestore()
    warn.mockRestore()
    process.exitCode = prev
  }
}

describe('semantic with no embedding model installed', () => {
  it('still returns keyword results, so the warning must not claim the feature is off', async () => {
    modelAvailable = false
    const { stdout, warnings } = await runSemanticCli('refreshCredential')

    // The half that survives. Without this assertion the wording checks below are vacuous: a message saying "keyword search still ran" is only correct if keyword search still ran.
    expect(stdout, 'BM25 runs unconditionally, so a literal-word query still matches').toContain(
      'refreshCredential',
    )

    const warning = warnings.join('\n')
    expect(warning, 'the user must be told meaning-matching is off').toContain('Matching on meaning is off')
    expect(warning, 'and told where the results did come from').toContain('keyword search alone')
    // The exact sentence that used to print here and was false. Pinned by its literal text rather than by a property, because the failure was a claim about the user's results, and a future rewrite that reintroduces the claim would reintroduce the defect verbatim.
    expect(warning, 'the old claim contradicted the results printed directly beneath it').not.toContain(
      'semantic search disabled',
    )
  })

  it('names the command that restores it, in the form that actually resolves', async () => {
    modelAvailable = false
    const { warnings } = await runSemanticCli('refreshCredential')
    const warning = warnings.join('\n')

    // A globally installed token-goat resolves the model as a sibling in the same global node_modules, so -g is load-bearing; a project install must not have it. A warning that names the package without the command, or the command in the wrong form, sends the reader to an install that succeeds and still does not load.
    expect(warning).toContain('npm install -g onnxruntime-node')
    expect(warning).toContain('drop -g if token-goat is a project dependency')
  })

  it('carries the reason the runtime could not start, and the other way out', async () => {
    modelAvailable = false
    // HAND-DERIVED: the shape of the error embed_runtime.ts raises when the pinned tarball download fails.
    loadError = new Error('download of onnxruntime-web-1.30.0.tgz failed: HTTP 503')
    try {
      const { warnings } = await runSemanticCli('refreshCredential')
      const warning = warnings.join('\n')
      expect(warning).toContain('HTTP 503')
      // A failed fetch is fixed by network access as often as by installing the native runtime, so both are named.
      expect(warning).toContain('registry.npmjs.org')
    } finally {
      loadError = null
    }
  })

  it('says nothing at all when the model is present', async () => {
    modelAvailable = true
    const { stdout, warnings } = await runSemanticCli('refreshCredential')
    // Anchors the absence: a run that produced no output at all would satisfy the negative assertion below while proving nothing, which is exactly how this test first passed against a command that had rejected its own arguments.
    expect(stdout, 'the command must actually have run').toContain('refreshCredential')
    // The warning is only useful if it means something. Printing it on every run, including the fully working one, would train the reader to ignore the line that carries the whole cost of making the package opt-in.
    expect(warnings.join('\n')).not.toContain('Matching on meaning is off')
  })
})

describe('semantic with the runtime installed but its model files unobtainable', () => {
  // A second way to have no embeddings, and a genuinely new one. While the backend was @xenova/transformers the weights were fetched by the package itself, so "package present" and "model usable" were effectively one state and `isAvailable()` covered both. The in-house loader separates them: onnxruntime-node can install and load perfectly while the 34 MB of weights cannot be obtained -- offline mode with a cold cache, a network failure, a digest that does not match the pin. That throws out of embedTexts, past searchSemantic, and it used to escape runSemantic entirely: `semantic` exited 1 with nothing on stdout, at the exact moment three documents promise it degrades to keyword search. Found by dogfooding the built binary offline; the describe above could not have caught it, because it gates on isAvailable().
  const OFFLINE = new Error(
    'Offline mode is on (network.offline): refusing to download tokenizer.json for the embedding model.',
  )

  it('returns keyword results with a zero exit, rather than failing the command', async () => {
    modelAvailable = true
    searchFailure = OFFLINE
    const { stdout, exitCode } = await runSemanticCli('refreshCredential')

    // Both halves, because either alone still reads as a pass: a command that exits 0 having printed nothing is the bug, and so is one that prints hits and then exits 1.
    expect(exitCode, 'a missing model degrades the results; it does not fail the command').toBe(0)
    expect(stdout, 'the BM25 pass is unaffected by the dense half throwing').toContain('refreshCredential')
  })

  it('says what is missing, using the reason rather than a generic one', async () => {
    modelAvailable = true
    searchFailure = OFFLINE
    const { warnings } = await runSemanticCli('refreshCredential')
    const warning = warnings.join('\n')

    expect(warning, 'the user is informed that meaning matching is degraded or off').toMatch(/Matching on meaning is (?:off|degraded)/)
    expect(warning, 'and where the results did come from').toContain('keyword search alone')
    // The reason is the actionable part and it differs every time -- offline, a network failure, a digest mismatch. Swallowing it and printing the install command instead would send a reader who already has the package to reinstall it.
    expect(warning, "the thrown error's own text, not a stand-in for it").toContain('network.offline')
    expect(warning, 'the package is installed here; telling them to install it is wrong advice').not.toContain(
      'npm install',
    )
  })

  it('suggests exact symbol lookup when a single-identifier semantic query misses', async () => {
    modelAvailable = true
    searchFailure = null
    const { stderr, exitCode } = await runSemanticCli('NonExistentFunctionName')
    expect(exitCode).toBe(1)
    expect(stderr).toContain('token-goat: no matches for "NonExistentFunctionName"')
    expect(stderr).toContain('Try: token-goat symbol "NonExistentFunctionName"')
  })

  it('notes indexed symbol when the query matches an existing indexed symbol with no semantic chunks', async () => {
    modelAvailable = true
    searchFailure = null
    const { getDb } = await import('../src/db.js')
    const db = getDb(globalDbPath())
    db.prepare(`
      INSERT INTO symbols (file_path, name, kind, line_start, line_end, body, docstring, parent)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(FIXTURE, 'Resolve-EmailRecipientGroup', 'function', 1, 5, 'body', null, '')
    // Delete from symbols_fts to simulate a semantic miss while the symbol remains in symbols table
    db.prepare(`DELETE FROM symbols_fts WHERE name = 'Resolve-EmailRecipientGroup'`).run()

    const { stderr, exitCode } = await runSemanticCli('Resolve-EmailRecipientGroup')
    expect(exitCode).toBe(1)
    expect(stderr).toContain('token-goat: no matches for "Resolve-EmailRecipientGroup"')
    expect(stderr).toContain("(note: \"Resolve-EmailRecipientGroup\" is an indexed symbol name; use: `token-goat symbol \"Resolve-EmailRecipientGroup\"`)")
    // Regression: unfenced, the suggestion guard read on past the closing `"` to the `)` and replaced the command with its omitted-command placeholder. HAND-DERIVED: the symbol row is constructed by this test.
    expect(stripUnsafeSuggestions(stderr)).toBe(stderr)
  })
})
