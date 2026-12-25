/** Structural guard on the parser's per-language adapter layer: every registered {@link Language} must actually produce at least one symbol on a real file of its own language, through the real default indexing path (indexFileSync -> writeParseResult -> symbols table), not a mock callback or an isolated unit test of the extractor function alone. This is the specific shape recorded elsewhere in this repo ("a stale name in a matcher list hides behind its siblings"): a list of N adapters where one entry silently stopped producing anything is invisible to a check that only asserts the UNION across all N is non-empty, because the other N-1 keep the union non-zero forever. Each language below is asserted individually. Every fixture is provenance-tagged in its own file: CAPTURE fixtures are real files already tracked in this repo (cited by path below); HAND-DERIVED fixtures under tests/fixtures/language_adapter_symbols/ carry a HAND-DERIVED comment naming that they were written from the language's own syntax, not from this repo's extractor regexes. Grammar availability: nine languages use a tree-sitter grammar that ships as an optional dependency (see package.json optionalDependencies). A guard that silently skips an adapter whose grammar failed to load would pass vacuously in exactly the environment where the feature is broken -- so a missing tree-sitter grammar is NOT a skip here: it fails the run with an explicit message naming which grammar did not load, on the premise that this repo's own dev/CI environment always has them installed (they are also devDependency-equivalent here; see node_modules/tree-sitter-*). If a future environment genuinely cannot carry native grammars, that decision belongs in this file's exemption list, made explicitly and reviewably -- not as a silent fallthrough. */
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'

import { afterEach, describe, expect, it } from 'vitest'

import { closeAllDbs } from '../../src/db.js'
import { querySymbols } from '../../src/index_reader.js'
import { LANGUAGE_SPECS } from '../../src/language_specs.js'
import { detectLanguage, refineLanguageByContent, type Language } from '../../src/parser_types.js'
import { indexFileSync, isTreeSitterAvailable } from '../../src/parser.js'
import { trackedFiles } from '../helpers/tracked-files.js'
import { pinnedPopulation } from './population.js'

/** Self-exclusion token so this guard's own source never satisfies a scan of itself. Never appears in real code: /NOSUCH[X]TOKEN/. */
const SELF_EXCLUDE_MARKER = 'NOSUCH[X]TOKEN'
void SELF_EXCLUDE_MARKER

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.join(HERE, '..', '..')
const HAND_FIXTURES = path.join(REPO_ROOT, 'tests', 'fixtures', 'language_adapter_symbols')

interface AdapterCase {
  readonly language: Language
  readonly kind: 'tree-sitter' | 'regex' | 'special'
  /** Absolute source path this fixture is read from. */
  readonly source: string
  /** The basename the fixture is copied to before indexing, so detectLanguage sees the real extension/filename it routes on. */
  readonly targetBasename: string
  /** Symbol names this fixture must resolve, asserted one by one. A bare "produced at least one symbol" floor is satisfied by whichever construct still works, so a construct that stopped resolving hides behind its siblings. Both adapters listed below shipped exactly that way: nginx emitted its `upstream` and `location` symbols while `http`, `events` and every `server` block were absent, and caddy emitted its site headers while the blocks nested inside them were dropped. Populate this for any adapter whose fixture covers more than one construct. */
  readonly mustResolve?: readonly string[]
  /** Hand-written (name, first line, last line) of every symbol the fixture defines, sorted by first line, 1-based. Absent: not pinned. A body-less VHDL prototype gets no row; a body-less Java interface or Rust trait method does. */
  readonly spans?: readonly (readonly [string, number, number])[]
}

const CASES: readonly AdapterCase[] = [
  // --- tree-sitter (grammar ships as an optional dependency) ---
  { language: 'typescript', kind: 'tree-sitter', source: path.join(REPO_ROOT, 'src', 'paths.ts'), targetBasename: 'paths.ts' },
  { language: 'javascript', kind: 'tree-sitter', source: path.join(REPO_ROOT, 'demo', 'demo.js'), targetBasename: 'demo.js' },
  { language: 'python', kind: 'tree-sitter', source: path.join(REPO_ROOT, 'tests', 'fixtures', 'token_savings', 'report.py'), targetBasename: 'report.py' },
  { language: 'go', kind: 'tree-sitter', source: path.join(REPO_ROOT, 'tests', 'fixtures', 'token_savings', 'inventory.go'), targetBasename: 'inventory.go' },
  { language: 'rust', kind: 'tree-sitter', source: path.join(HAND_FIXTURES, 'sample.rs'), targetBasename: 'sample.rs', spans: [['Inventory', 4, 6], ['Inventory', 8, 16], ['new', 9, 11], ['add_item', 13, 15], ['Status', 18, 21], ['Describable', 23, 25], ['describe', 24, 24]] },
  { language: 'ruby', kind: 'tree-sitter', source: path.join(HAND_FIXTURES, 'sample.rb'), targetBasename: 'sample.rb', spans: [['Inventory', 2, 15], ['Item', 3, 10], ['initialize', 6, 9], ['total', 12, 14], ['WarehouseError', 17, 18]] },
  { language: 'java', kind: 'tree-sitter', source: path.join(HAND_FIXTURES, 'Sample.java'), targetBasename: 'Sample.java', spans: [['Sample', 7, 17], ['addItem', 10, 12], ['totalItems', 14, 16], ['Describable', 19, 21], ['describe', 20, 20]] },
  { language: 'c', kind: 'tree-sitter', source: path.join(HAND_FIXTURES, 'sample.c'), targetBasename: 'sample.c', spans: [['Item', 4, 7], ['add_quantity', 9, 11], ['print_item', 13, 15]] },
  { language: 'cpp', kind: 'tree-sitter', source: path.join(HAND_FIXTURES, 'sample.cpp'), targetBasename: 'sample.cpp', spans: [['inventory', 4, 21], ['Item', 6, 15], ['Item', 8, 8], ['quantity', 10, 10], ['add_quantity', 17, 19]] },

  // --- regex-based extractors --- README.md and not CLAUDE.md: CLAUDE.md is gitignored, so it exists on a developer box and on no CI checkout anywhere. `caseIsLive` then dropped markdown from the population, and the pinned membership check caught it -- on the first CI run the file ever saw. See the tracked-source assertion below, which now refuses any fixture that can go missing the same way.
  { language: 'markdown', kind: 'regex', source: path.join(REPO_ROOT, 'README.md'), targetBasename: 'README.md' },
  { language: 'json', kind: 'regex', source: path.join(REPO_ROOT, 'package.json'), targetBasename: 'package.json' },
  { language: 'yaml', kind: 'regex', source: path.join(REPO_ROOT, '.github', 'workflows', 'ci.yml'), targetBasename: 'ci.yml' },
  { language: 'toml', kind: 'regex', source: path.join(REPO_ROOT, '.gitleaks.toml'), targetBasename: 'gitleaks.toml' },
  { language: 'css', kind: 'regex', source: path.join(REPO_ROOT, 'assets', 'css', 'style.css'), targetBasename: 'style.css' },
  { language: 'dockerfile', kind: 'regex', source: path.join(HAND_FIXTURES, 'Dockerfile.sample'), targetBasename: 'Dockerfile', spans: [['FROM node:22-slim', 2, 2], ['ARG BUILD_ENV=production', 3, 3], ['LABEL maintainer="ops@example.com"', 4, 4], ['WORKDIR /app', 5, 5], ['COPY package.json package-lock.json ./', 6, 6], ['RUN npm ci --omit=dev', 7, 7], ['ENV NODE_ENV=$BUILD_ENV', 8, 8], ['EXPOSE 3000', 9, 9], ['USER node', 10, 10], ['ENTRYPOINT ["node", "server.js"]', 11, 11]] },
  { language: 'csharp', kind: 'regex', source: path.join(HAND_FIXTURES, 'Sample.cs'), targetBasename: 'Sample.cs', spans: [['Inventory', 4, 21], ['Item', 6, 15], ['Name', 8, 8], ['Quantity', 9, 9], ['Print', 11, 14], ['IDescribable', 17, 20], ['Describe', 19, 19]] },
  { language: 'php', kind: 'regex', source: path.join(HAND_FIXTURES, 'sample.php'), targetBasename: 'sample.php', spans: [['Inventory', 4, 4], ['Item', 6, 19], ['name', 8, 8], ['__construct', 10, 13], ['getName', 15, 18], ['addQuantity', 21, 24]] },
  { language: 'html', kind: 'regex', source: path.join(REPO_ROOT, 'demo', 'index.html'), targetBasename: 'index.html' },
  { language: 'liquid', kind: 'regex', source: path.join(HAND_FIXTURES, 'sample.liquid'), targetBasename: 'sample.liquid' },
  { language: 'kotlin', kind: 'regex', source: path.join(HAND_FIXTURES, 'Sample.kt'), targetBasename: 'Sample.kt', spans: [['Item', 4, 4], ['Warehouse', 6, 14], ['addItem', 9, 11], ['totalQuantity', 13, 13], ['Describable', 16, 18], ['describe', 17, 17]] },
  { language: 'swift', kind: 'regex', source: path.join(HAND_FIXTURES, 'Sample.swift'), targetBasename: 'Sample.swift', spans: [['Item', 4, 7], ['name', 5, 5], ['quantity', 6, 6], ['Warehouse', 9, 15], ['items', 10, 10], ['addItem', 12, 14], ['Describable', 17, 19], ['describe', 18, 18]] },
  { language: 'scala', kind: 'regex', source: path.join(HAND_FIXTURES, 'Sample.scala'), targetBasename: 'Sample.scala', spans: [['Item', 4, 4], ['Warehouse', 6, 12], ['items', 7, 7], ['addItem', 9, 11], ['Describable', 14, 16], ['describe', 15, 15]] },
  { language: 'lua', kind: 'regex', source: path.join(HAND_FIXTURES, 'sample.lua'), targetBasename: 'sample.lua', spans: [['Warehouse', 2, 2], ['new', 5, 9], ['addItem', 11, 13]] },
  { language: 'elixir', kind: 'regex', source: path.join(HAND_FIXTURES, 'sample.ex'), targetBasename: 'sample.ex', spans: [['Inventory.Warehouse', 2, 12], ['__struct__', 3, 3], ['add_item', 5, 7], ['total_quantity', 9, 11]] },
  { language: 'dart', kind: 'regex', source: path.join(HAND_FIXTURES, 'sample.dart'), targetBasename: 'sample.dart' },
  { language: 'zig', kind: 'regex', source: path.join(HAND_FIXTURES, 'sample.zig'), targetBasename: 'sample.zig' },
  { language: 'r', kind: 'regex', source: path.join(HAND_FIXTURES, 'sample.r'), targetBasename: 'sample.r' },
  { language: 'graphql', kind: 'regex', source: path.join(HAND_FIXTURES, 'sample.graphql'), targetBasename: 'sample.graphql' },
  { language: 'sql', kind: 'regex', source: path.join(HAND_FIXTURES, 'sample.sql'), targetBasename: 'sample.sql' },
  { language: 'ini', kind: 'regex', source: path.join(HAND_FIXTURES, 'sample.ini'), targetBasename: 'sample.ini' },
  { language: 'nginx', kind: 'regex', source: path.join(HAND_FIXTURES, 'sample.nginx'), targetBasename: 'sample.nginx', mustResolve: ['events', 'http', 'server (example.com)', 'upstream backend_api', 'location /', 'location /api/'] },
  { language: 'caddy', kind: 'regex', source: path.join(HAND_FIXTURES, 'sample.caddy'), targetBasename: 'sample.caddy', mustResolve: ['global', '(secure_headers)', 'example.com', 'handle /api/*'] },
  { language: 'apache', kind: 'regex', source: path.join(HAND_FIXTURES, 'sample.apache'), targetBasename: 'sample.apache' },
  { language: 'makefile', kind: 'regex', source: path.join(HAND_FIXTURES, 'Makefile.sample'), targetBasename: 'Makefile' },
  { language: 'proto', kind: 'regex', source: path.join(HAND_FIXTURES, 'sample.proto'), targetBasename: 'sample.proto' },
  { language: 'terraform', kind: 'regex', source: path.join(HAND_FIXTURES, 'sample.tf'), targetBasename: 'sample.tf' },
  { language: 'powershell', kind: 'regex', source: path.join(HAND_FIXTURES, 'sample.ps1'), targetBasename: 'sample.ps1' },
  { language: 'vb', kind: 'regex', source: path.join(HAND_FIXTURES, 'Sample.vb'), targetBasename: 'Sample.vb' },
  { language: 'cobol', kind: 'special', source: path.join(HAND_FIXTURES, 'Sample.cbl'), targetBasename: 'Sample.cbl' },
  { language: 'natural', kind: 'special', source: path.join(HAND_FIXTURES, 'Sample.nsp'), targetBasename: 'Sample.nsp' },
  { language: 'abap', kind: 'regex', source: path.join(HAND_FIXTURES, 'Sample.abap'), targetBasename: 'Sample.abap' },
  { language: 'sas', kind: 'regex', source: path.join(HAND_FIXTURES, 'Sample.sas'), targetBasename: 'Sample.sas' },
  { language: 'pli', kind: 'regex', source: path.join(HAND_FIXTURES, 'Sample.pli'), targetBasename: 'Sample.pli' },
  { language: 'rpg', kind: 'regex', source: path.join(HAND_FIXTURES, 'Sample.rpgle'), targetBasename: 'Sample.rpgle' },
  { language: 'jcl', kind: 'regex', source: path.join(HAND_FIXTURES, 'Sample.jcl'), targetBasename: 'Sample.jcl' },
  { language: 'objc', kind: 'regex', source: path.join(HAND_FIXTURES, 'Sample.m'), targetBasename: 'Sample.m' },
  { language: 'groovy', kind: 'regex', source: path.join(HAND_FIXTURES, 'Sample.groovy'), targetBasename: 'Sample.groovy' },
  { language: 'perl', kind: 'regex', source: path.join(HAND_FIXTURES, 'Sample.pm'), targetBasename: 'Sample.pm' },
  { language: 'solidity', kind: 'regex', source: path.join(HAND_FIXTURES, 'Sample.sol'), targetBasename: 'Sample.sol' },
  { language: 'thrift', kind: 'regex', source: path.join(HAND_FIXTURES, 'Sample.thrift'), targetBasename: 'Sample.thrift' },
  { language: 'glsl', kind: 'regex', source: path.join(HAND_FIXTURES, 'Sample.frag'), targetBasename: 'Sample.frag' },
  { language: 'hlsl', kind: 'regex', source: path.join(HAND_FIXTURES, 'Sample.hlsl'), targetBasename: 'Sample.hlsl' },
  { language: 'wgsl', kind: 'regex', source: path.join(HAND_FIXTURES, 'Sample.wgsl'), targetBasename: 'Sample.wgsl' },
  { language: 'metal', kind: 'regex', source: path.join(HAND_FIXTURES, 'Sample.metal'), targetBasename: 'Sample.metal' },
  { language: 'fortran', kind: 'regex', source: path.join(HAND_FIXTURES, 'Sample.f90'), targetBasename: 'Sample.f90' },
  { language: 'pascal', kind: 'regex', source: path.join(HAND_FIXTURES, 'Sample.pas'), targetBasename: 'Sample.pas' },
  // A `.m` is MATLAB only by content, so this case is live only while the fixture has a `function` header line and no Objective-C marker.
  { language: 'matlab', kind: 'regex', source: path.join(HAND_FIXTURES, 'matlab_isolate_axes.m'), targetBasename: 'isolate_axes.m' },
  // CMake is found by the CMakeLists.txt basename here, not the `.cmake` extension.
  { language: 'cmake', kind: 'regex', source: path.join(HAND_FIXTURES, 'Sample.cmake'), targetBasename: 'CMakeLists.txt' },
  // One `asm` adapter covers three dialects; the HLASM fixture is routed by content, not by a separate extension.
  { language: 'asm', kind: 'regex', source: path.join(HAND_FIXTURES, 'Sample.s'), targetBasename: 'Sample.s' },
  { language: 'batch', kind: 'regex', source: path.join(HAND_FIXTURES, 'Sample.bat'), targetBasename: 'Sample.bat' },
  { language: 'erlang', kind: 'regex', source: path.join(HAND_FIXTURES, 'Sample.erl'), targetBasename: 'Sample.erl' },
  { language: 'vhdl', kind: 'regex', source: path.join(HAND_FIXTURES, 'Sample.vhd'), targetBasename: 'Sample.vhd', spans: [['counter', 10, 19], ['rtl', 21, 34], ['math_pkg', 36, 39], ['math_pkg', 41, 57], ['saturate', 42, 49], ['clamp', 51, 56]] },
  { language: 'jinja2', kind: 'regex', source: path.join(HAND_FIXTURES, 'Sample.j2'), targetBasename: 'Sample.j2' },
  { language: 'handlebars', kind: 'regex', source: path.join(HAND_FIXTURES, 'Sample.hbs'), targetBasename: 'Sample.hbs' },
  { language: 'erb', kind: 'regex', source: path.join(HAND_FIXTURES, 'Sample.erb'), targetBasename: 'Sample.erb' },
  { language: 'ejs', kind: 'regex', source: path.join(HAND_FIXTURES, 'Sample.ejs'), targetBasename: 'Sample.ejs' },
  { language: 'nunjucks', kind: 'regex', source: path.join(HAND_FIXTURES, 'Sample.njk'), targetBasename: 'Sample.njk' },
  { language: 'twig', kind: 'regex', source: path.join(HAND_FIXTURES, 'Sample.twig'), targetBasename: 'Sample.twig' },
  // A `.p` is ABL only by content, so this case is live only while the fixture's head still carries an ABL marker.
  { language: 'abl', kind: 'regex', source: path.join(HAND_FIXTURES, 'Sample.p'), targetBasename: 'Sample.p' },
  { language: 'common_lisp', kind: 'regex', source: path.join(HAND_FIXTURES, 'sample.lisp'), targetBasename: 'sample.lisp' },
  { language: 'scheme', kind: 'regex', source: path.join(HAND_FIXTURES, 'sample.scm'), targetBasename: 'sample.scm' },
  { language: 'racket', kind: 'regex', source: path.join(HAND_FIXTURES, 'sample.rkt'), targetBasename: 'sample.rkt' },
  { language: 'clojure', kind: 'regex', source: path.join(HAND_FIXTURES, 'sample.clj'), targetBasename: 'sample.clj' },
  { language: 'emacs_lisp', kind: 'regex', source: path.join(HAND_FIXTURES, 'sample.el'), targetBasename: 'sample.el' },
  { language: 'haskell', kind: 'regex', source: path.join(HAND_FIXTURES, 'sample.hs'), targetBasename: 'sample.hs' },
  { language: 'ocaml', kind: 'regex', source: path.join(HAND_FIXTURES, 'sample.ml'), targetBasename: 'sample.ml' },
  { language: 'fsharp', kind: 'regex', source: path.join(HAND_FIXTURES, 'sample.fs'), targetBasename: 'sample.fs' },
  { language: 'nix', kind: 'regex', source: path.join(HAND_FIXTURES, 'sample.nix'), targetBasename: 'sample.nix' },
  {
    language: 'apex',
    kind: 'regex',
    source: path.join(REPO_ROOT, 'tests', 'fixtures', 'salesforce-dx', 'force-app', 'main', 'default', 'classes', 'SafeNavigationService.cls'),
    targetBasename: 'SafeNavigationService.cls',
  },
  {
    language: 'salesforce_metadata',
    kind: 'regex',
    source: path.join(
      REPO_ROOT,
      'tests',
      'fixtures',
      'salesforce-dx',
      'force-app',
      'main',
      'default',
      'classes',
      'SafeNavigationService.cls-meta.xml',
    ),
    targetBasename: 'SafeNavigationService.cls-meta.xml',
  },
  { language: 'env_file', kind: 'regex', source: path.join(HAND_FIXTURES, 'sample.env.sample'), targetBasename: '.env' },
  { language: 'bash', kind: 'regex', source: path.join(REPO_ROOT, '.lefthook-scripts', 'run-all-checks.sh'), targetBasename: 'run-all-checks.sh' },

  // --- special-cased dispatch (own ParseContentResult shape, symbols + refs) ---
  { language: 'salesforce_markup', kind: 'special', source: path.join(HAND_FIXTURES, 'sample.cmp'), targetBasename: 'sample.cmp' },
  { language: 'vue', kind: 'special', source: path.join(HAND_FIXTURES, 'Sample.vue'), targetBasename: 'Sample.vue' },
  { language: 'svelte', kind: 'special', source: path.join(HAND_FIXTURES, 'Sample.svelte'), targetBasename: 'Sample.svelte' },
  { language: 'astro', kind: 'special', source: path.join(HAND_FIXTURES, 'Sample.astro'), targetBasename: 'Sample.astro' },
  { language: 'ipynb', kind: 'special', source: path.join(HAND_FIXTURES, 'sample.ipynb'), targetBasename: 'sample.ipynb' },
]

/** True when `c.source` exists on disk and `detectLanguage(c.targetBasename)` still resolves to `c.language` -- the symmetric stale-key check: a case naming a language the dispatcher no longer routes to that extension/filename, or a fixture that vanished, cannot silently keep passing. */
function caseIsLive(c: AdapterCase): boolean {
  if (!fs.existsSync(c.source)) return false
  // Refined by content exactly as indexFileSync does, so an extension shared by two languages (`.cls`, `.p`) routes as it will in the index.
  return refineLanguageByContent(c.targetBasename, detectLanguage(c.targetBasename), fs.readFileSync(c.source, 'utf8')) === c.language
}

describe('every registered language adapter produces symbols on a real file, through the real indexFileSync path', () => {
  let tmpDirs: string[] = []

  afterEach(() => {
    closeAllDbs()
    for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true })
    tmpDirs = []
  })

  it('has a real, present population of adapter cases, not an empty or stale list', () => {
    const live = CASES.filter(caseIsLive).map((c) => c.language)
    pinnedPopulation({
      what: 'registered language adapters with a real-file fixture exercised through indexFileSync',
      items: live,
      floor: 40,
      mustInclude: ['typescript', 'javascript', 'python', 'markdown', 'json'],
    })

    // Every fixture source must be a TRACKED file. An untracked one is present on the machine that wrote the case and absent everywhere else, which silently shrinks the population rather than failing: markdown pointed at the gitignored CLAUDE.md and was live locally, dead on every CI runner. `git ls-files` is asked once for the whole set, and its answer is checked to be non-empty so a git failure cannot read as "all tracked".
    const tracked = new Set(
      trackedFiles({ repo: REPO_ROOT, pathspec: CASES.map((c) => path.relative(REPO_ROOT, c.source)) }).map((s) => path.resolve(REPO_ROOT, s)),
    )
    expect(tracked.size, 'git ls-files returned nothing, so this check would certify every source as untracked-but-unnoticed').toBeGreaterThan(0)
    expect(
      CASES.filter((c) => !tracked.has(path.resolve(c.source))).map((c) => `${c.language} -> ${path.relative(REPO_ROOT, c.source)}`),
      'fixture sources that are not tracked by git: they exist on the machine that added them and on no fresh checkout',
    ).toEqual([])

    // Every row of the language table needs a case here, of the matching extraction kind.
    const kindOf = { 'tree-sitter': 'tree-sitter', regex: 'regex', 'own-result': 'special' } as const
    const missing = LANGUAGE_SPECS.filter((s) => !CASES.some((c) => c.language === s.id && c.kind === kindOf[s.extraction])).map((s) => `${s.id} (${s.extraction})`)
    expect(missing, 'language table rows with no CASES entry of the matching kind').toEqual([])

    const stale = CASES.filter((c) => !caseIsLive(c)).map((c) => c.language)
    expect(
      stale,
      `a CASES entry names a fixture that vanished, or a targetBasename detectLanguage no longer routes to the declared language:\n  ${stale.join('\n  ')}`,
    ).toEqual([])
  })

  it.each(CASES)('$language ($kind) produces at least one symbol on a real file of its language', (c) => {
    if (!caseIsLive(c)) return // reported as stale by the sibling test above

    if (c.kind === 'tree-sitter') {
      const available = isTreeSitterAvailable(c.language)
      expect(
        available,
        `tree-sitter grammar for '${c.language}' did not load in this environment (see package.json optionalDependencies) -- ` +
          'this guard treats that as a failure rather than a silent skip, since a skip here would pass vacuously in exactly ' +
          'the broken-grammar environment this check exists to catch.',
      ).toBe(true)
    }

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `tg-lang-adapter-${c.language}-`))
    tmpDirs.push(tmpDir)
    const dbPath = path.join(tmpDir, 'index.db')
    const file = path.join(tmpDir, c.targetBasename)
    fs.writeFileSync(file, fs.readFileSync(c.source))

    indexFileSync(file, dbPath)
    const hits = querySymbols({ filePath: file }, dbPath)

    expect(
      hits.length,
      `'${c.language}' adapter produced 0 symbols on a real file (${path.relative(REPO_ROOT, c.source)}) through the real indexFileSync path.`,
    ).toBeGreaterThan(0)

    for (const name of c.mustResolve ?? []) {
      expect(
        hits.map((h) => h.name),
        `'${c.language}' resolved no symbol named '${name}' in ${path.relative(REPO_ROOT, c.source)}, though the fixture defines one.`,
      ).toContain(name)
    }

    if (c.spans) {
      const got = hits.map((h) => [h.name, h.lineStart, h.lineEnd]).sort((a, b) => Number(a[1]) - Number(b[1]))
      expect(
        got,
        `'${c.language}' symbol name/first-line/last-line in ${path.relative(REPO_ROOT, c.source)} differs from the hand-written table`,
      ).toEqual(c.spans)
    }
  })

  it('a VHDL pure or impure function with a body opens a span, and a body-less prototype opens none', () => {
    // HAND-DERIVED from IEEE 1076-2008 subprogram_body and subprogram_declaration: the prototype on line 2 has no `is`.
    const src = [
      'package p is',
      '  function pf(x : integer) return integer;',
      'end package p;',
      '',
      'package body p is',
      '  pure function pf(x : integer) return integer is',
      '  begin',
      '    return x;',
      '  end function pf;',
      '  impure function ig return integer is',
      '  begin',
      '    return 1;',
      '  end function ig;',
      'end package body p;',
      '',
    ].join('\n')
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-lang-adapter-vhdl-pure-'))
    tmpDirs.push(tmpDir)
    const file = path.join(tmpDir, 'pure.vhd')
    fs.writeFileSync(file, src)
    const dbPath = path.join(tmpDir, 'index.db')
    indexFileSync(file, dbPath)
    const got = querySymbols({ filePath: file }, dbPath).map((h) => [h.name, h.lineStart, h.lineEnd]).sort((a, b) => Number(a[1]) - Number(b[1]))
    expect(got).toEqual([
      ['p', 1, 3],
      ['p', 5, 14],
      ['pf', 6, 9],
      ['ig', 10, 13],
    ])
  })
})
