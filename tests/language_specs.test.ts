/** The language table (src/language_specs.ts) replaced six hand-kept per-site lists. This pins each derived list against the list it replaced, so the refactor is proven identical everywhere except the differences named below, each one on purpose. Provenance: HAND-DERIVED. Every OLD_* literal is copied from the pre-refactor source at commit 896e55f1: src/parser_types.ts EXTENSION_LANGUAGE and FILENAME_LANGUAGE, src/hooks_read.ts DIFFABLE_SOURCE_RE and SOURCE_EXT_RE (plus isSourceExtension's apex/salesforce fallback), src/hooks_grep.ts SOURCE_EXT_RE, src/hooks_bash.ts SYMBOL_BEARING_LANGUAGES, src/pack.ts LANG_MAP, src/ref_blindness.ts LANGUAGE_LABELS. None of it is read from the table under test. */
import * as fs from 'node:fs'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

import {
  EXACT_FILENAME_LANGUAGE,
  EXTENSION_LANGUAGE,
  FILENAME_LANGUAGE,
  LANGUAGE_SPECS,
  fenceFor,
  languageHasFlag,
  languageLabel,
  type Language,
  type LanguageFlag,
} from '../src/language_specs.js'
import { detectLanguage, nonTreeSitterLanguageCount } from '../src/parser_types.js'

const REPO_ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')

const OLD_EXTENSION_LANGUAGE: Record<string, string> = {
  '.py': 'python', '.pyi': 'python', '.ts': 'typescript', '.tsx': 'typescript', '.mts': 'typescript', '.cts': 'typescript',
  '.js': 'javascript', '.jsx': 'javascript', '.mjs': 'javascript', '.cjs': 'javascript', '.rs': 'rust', '.go': 'go',
  '.c': 'c', '.h': 'c', '.cpp': 'cpp', '.cc': 'cpp', '.cxx': 'cpp', '.hpp': 'cpp', '.hxx': 'cpp', '.rb': 'ruby', '.ruby': 'ruby',
  '.rake': 'ruby', '.java': 'java', '.sh': 'bash', '.bash': 'bash', '.md': 'markdown', '.markdown': 'markdown', '.mdx': 'markdown',
  '.toml': 'toml', '.json': 'json', '.yaml': 'yaml', '.yml': 'yaml', '.css': 'css', '.scss': 'css', '.sass': 'css', '.less': 'css',
  '.cs': 'csharp', '.php': 'php', '.html': 'html', '.htm': 'html', '.liquid': 'liquid', '.kt': 'kotlin', '.kts': 'kotlin',
  '.swift': 'swift', '.scala': 'scala', '.sc': 'scala', '.lua': 'lua', '.ex': 'elixir', '.exs': 'elixir', '.dart': 'dart', '.zig': 'zig',
  '.r': 'r', '.graphql': 'graphql', '.gql': 'graphql', '.sql': 'sql', '.ini': 'ini', '.cfg': 'ini', '.conf': 'ini', '.proto': 'proto',
  '.mk': 'makefile', '.tf': 'terraform', '.tfvars': 'terraform', '.hcl': 'terraform', '.ps1': 'powershell', '.psm1': 'powershell',
  '.env': 'env_file', '.vb': 'vb', '.bas': 'vb', '.vbs': 'vb', '.frm': 'vb', '.cbl': 'cobol', '.cob': 'cobol', '.cobol': 'cobol',
  '.cpy': 'cobol', '.nsp': 'natural', '.nsn': 'natural', '.nss': 'natural', '.nsa': 'natural', '.nsl': 'natural', '.nsg': 'natural',
  '.nsc': 'natural', '.nsh': 'natural', '.cls': 'apex', '.trigger': 'apex', '.cmp': 'salesforce_markup', '.app': 'salesforce_markup',
  '.evt': 'salesforce_markup', '.intf': 'salesforce_markup', '.design': 'salesforce_markup', '.auradoc': 'salesforce_markup',
  '.tokens': 'salesforce_markup', '.page': 'salesforce_markup', '.component': 'salesforce_markup', '.email': 'salesforce_markup',
  '.vue': 'vue', '.svelte': 'svelte', '.astro': 'astro', '.ipynb': 'ipynb',
}

const OLD_FILENAME_LANGUAGE: Record<string, string> = {
  dockerfile: 'dockerfile', makefile: 'makefile', gnumakefile: 'makefile', bsdmakefile: 'makefile', 'cargo.toml': 'toml',
  'pyproject.toml': 'toml', 'package.json': 'json', 'tsconfig.json': 'json', '.envrc': 'env_file', gemfile: 'ruby', rakefile: 'ruby',
  vagrantfile: 'ruby', guardfile: 'ruby', podfile: 'ruby', capfile: 'ruby', fastfile: 'ruby', brewfile: 'ruby',
}

const OLD_DIFFABLE_SOURCE_RE = /\.(ts|tsx|js|jsx|mjs|cjs|css|scss|sass|less|json|jsonc|py|go|rs|java|rb|php|kt|c|h|cpp|cc|cxx|hpp|cs|sql|yaml|yml|toml|ps1|psm1|cls|trigger|swift|scala|sc|lua|ex|exs|dart|zig|r|R|vb|bas|vbs|frm|cbl|cob|cpy|cobol|nsp|nsn|nss|nsa|nsl|nsg|nsc|nsh)$/i
const OLD_READ_SOURCE_EXT_RE = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs|py|pyi|go|rs|java|rb|php|kt|kts|cpp|cc|cxx|hpp|hxx|c|h|cs|ps1|psm1|cls|trigger|swift|scala|sc|lua|ex|exs|dart|zig|r|R|vb|bas|vbs|frm|cbl|cob|cpy|cobol|nsp|nsn|nss|nsa|nsl|nsg|nsc|nsh)$/i
const OLD_GREP_SOURCE_EXT_RE = /\.(?:java|py|ts|tsx|js|jsx|go|rb|rs|cpp|cc|cxx|c|h|hpp|kt|swift|cs|php|scala|clj|css|scss|sass|less|vb|bas|vbs|frm|cbl|cob|cpy|cobol|nsp|nsn|nss|nsa|nsl|nsg|nsc|nsh)$/i
// Old isSourceExtension: the regex, or a path-detected apex/salesforce language.
function oldReadSource(ext: string): boolean {
  const lang = OLD_EXTENSION_LANGUAGE[ext]
  return OLD_READ_SOURCE_EXT_RE.test(`x${ext}`) || lang === 'apex' || lang === 'salesforce_metadata' || lang === 'salesforce_markup'
}

const OLD_SYMBOL_BEARING = [
  'python', 'typescript', 'javascript', 'rust', 'go', 'c', 'cpp', 'ruby', 'java', 'csharp', 'php', 'kotlin', 'swift', 'scala', 'lua', 'elixir', 'dart', 'zig', 'r', 'sql', 'graphql', 'proto', 'terraform', 'bash', 'powershell', 'vb', 'cobol', 'natural', 'apex', 'salesforce_metadata', 'salesforce_markup',
]

const OLD_LANG_MAP: Record<string, string> = {
  '.py': 'python', '.ts': 'typescript', '.tsx': 'tsx', '.js': 'javascript', '.jsx': 'jsx', '.rs': 'rust', '.go': 'go', '.java': 'java',
  '.c': 'c', '.cpp': 'cpp', '.h': 'c', '.hpp': 'cpp', '.cs': 'csharp', '.rb': 'ruby', '.sh': 'bash', '.bash': 'bash', '.zsh': 'bash',
  '.fish': 'fish', '.sql': 'sql', '.yaml': 'yaml', '.yml': 'yaml', '.toml': 'toml', '.json': 'json', '.md': 'markdown', '.html': 'html',
  '.css': 'css', '.scss': 'scss', '.tf': 'hcl', '.kt': 'kotlin', '.swift': 'swift', '.lua': 'lua', '.vb': 'vbnet', '.bas': 'vb', '.frm': 'vb',
  '.cbl': 'cobol', '.cob': 'cobol', '.cpy': 'cobol', '.cobol': 'cobol', '.nsp': 'natural', '.nsn': 'natural', '.nss': 'natural',
  '.nsa': 'natural', '.nsl': 'natural', '.nsg': 'natural', '.nsc': 'natural', '.nsh': 'natural', '.vbs': 'vbscript', '.r': 'r',
  '.dart': 'dart', '.ex': 'elixir', '.exs': 'elixir',
}

const OLD_LABELS: Record<string, string> = {
  csharp: 'C#', cpp: 'C++', c: 'C', php: 'PHP', powershell: 'PowerShell', vb: 'Visual Basic', cobol: 'COBOL', natural: 'Natural',
  sql: 'SQL', graphql: 'GraphQL', proto: 'Protocol Buffers', html: 'HTML', css: 'CSS', toml: 'TOML', json: 'JSON', yaml: 'YAML',
  ini: 'INI', env_file: 'env file', ipynb: 'Jupyter notebook', salesforce_metadata: 'Salesforce metadata',
  salesforce_markup: 'Salesforce markup', unknown: 'this file type',
}

const PLSQL = ['.pks', '.pkb', '.pls', '.plsql', '.pck', '.prc', '.fnc', '.trg', '.tps', '.tpb']
const COBOL_COPYBOOK_EXTS = ['.cop', '.cpb']
// The enterprise batch: ABAP, SAS, PL/I, RPG and JCL by extension; OpenEdge ABL has none of its own and is found by content.
const BATCH_C = ['.abap', '.sas', '.pli', '.pl1', '.rpgle', '.sqlrpgle', '.jcl']
const BATCH_C_IDS = ['abap', 'sas', 'pli', 'rpg', 'jcl', 'abl']
// The brace batch: Objective-C (`.m` and `.h` only by content), Groovy, Perl, Solidity, Thrift and four shader languages.
const BATCH_A_CODE = ['.mm', '.groovy', '.gvy', '.gradle', '.pl', '.pm', '.sol', '.glsl', '.vert', '.frag', '.comp', '.geom', '.tesc', '.tese', '.hlsl', '.hlsli', '.wgsl', '.metal']
const BATCH_A = [...BATCH_A_CODE, '.thrift']
const BATCH_A_IDS = ['objc', 'groovy', 'perl', 'solidity', 'thrift', 'glsl', 'hlsl', 'wgsl', 'metal']
// The keyword-end batch: Fortran, Pascal (with Delphi forms), CMake by extension and CMakeLists.txt by name; MATLAB has no extension of its own and is found by content.
const BATCH_B1 = ['.f', '.for', '.f77', '.f90', '.f95', '.f03', '.f08', '.pas', '.dpr', '.dpk', '.lpr', '.dfm', '.cmake']
const BATCH_B1_IDS = ['fortran', 'pascal', 'matlab', 'cmake']
// The label batch: Assembly (GAS, NASM and IBM HLASM share one adapter), Windows batch files and Erlang.
const BATCH_D = ['.s', '.asm', '.nasm', '.bat', '.cmd', '.erl', '.hrl']
const BATCH_D_IDS = ['asm', 'batch', 'erlang']
// VHDL, added on its own: entity/architecture/package/function/procedure.
const BATCH_VHDL = ['.vhd', '.vhdl']
const BATCH_VHDL_IDS = ['vhdl']
// Six template dialects that mask their own delimiters then hand off to the HTML extractor; markup like html/liquid, so they carry no symbol-bearing/source-hint/grep/diffable flags.
const BATCH_TEMPLATES = ['.j2', '.jinja', '.jinja2', '.hbs', '.handlebars', '.erb', '.ejs', '.njk', '.twig']
const BATCH_TEMPLATES_IDS = ['jinja2', 'handlebars', 'erb', 'ejs', 'nunjucks', 'twig']
const SF_MARKUP = ['.cmp', '.app', '.evt', '.intf', '.design', '.auradoc', '.tokens', '.page', '.component', '.email']
// Five Lisp-family dialects, each its own extractor (see src/languages/common_lisp.ts's module doc).
const BATCH_LISP = ['.lisp', '.lsp', '.cl', '.scm', '.ss', '.rkt', '.rktl', '.clj', '.cljs', '.cljc', '.el']
const BATCH_LISP_IDS = ['common_lisp', 'scheme', 'racket', 'clojure', 'emacs_lisp']
// The old hand-kept grep-hook regex already matched `.clj` (no adapter existed yet); every other Lisp extension is brand new to the grep set.
const BATCH_LISP_GREP_ADDED = BATCH_LISP.filter((e) => e !== '.clj')
// Haskell, added on its own: module/data/newtype/type/class/instance/function (see haskell.ts).
const BATCH_HASKELL = ['.hs']
const BATCH_HASKELL_IDS = ['haskell']
// OCaml, added on its own: module/module type/type/exception/class/let (see ocaml.ts). `.mli` interface files share `.ml`'s lexical rules and extractor.
const BATCH_OCAML = ['.ml', '.mli']
const BATCH_OCAML_IDS = ['ocaml']
// F#, added on its own: namespace/module/type/exception/let (see fsharp.ts). `.fsi` signature files and `.fsx` scripts share `.fs`'s lexical rules and extractor.
const BATCH_FSHARP = ['.fs', '.fsi', '.fsx']
const BATCH_FSHARP_IDS = ['fsharp']
// Nix, added on its own: let-bound names and attribute-set keys (see nix.ts).
const BATCH_NIX = ['.nix']
const BATCH_NIX_IDS = ['nix']
// The server-config batch: Nginx, Caddy and Apache, each its own extractor over the named blocks its syntax nests (server/location/upstream, site addresses, VirtualHost/Directory). All three are read by basename far more often than by extension, so each carries the config filenames it ships under.
const BATCH_SERVERCONF = ['.nginx', '.caddy', '.apache', '.apache2']
const BATCH_SERVERCONF_IDS = ['nginx', 'caddy', 'apache']
const BATCH_SERVERCONF_NAMES = ['nginx.conf', 'caddyfile', 'caddy.conf', 'httpd.conf', 'apache2.conf', '.htaccess']
// .inc added for PHP in c98c2d81f (rules.inc and routes.inc are PHP).
const PHP_INC = ['.inc']

// Every extension either side knows about, so a dropped extension shows up as a removal.
const ALL_EXTS = [...new Set([
  ...Object.keys(OLD_EXTENSION_LANGUAGE), ...EXTENSION_LANGUAGE.keys(), ...Object.keys(OLD_LANG_MAP), '.jsonc', '.clj', '.fish',
])].sort()

function diff(oldPred: (ext: string) => boolean, flag: LanguageFlag): { added: string[]; removed: string[] } {
  const now = (ext: string): boolean => languageHasFlag(detectLanguage(`x${ext}`), flag)
  return {
    added: ALL_EXTS.filter((e) => now(e) && !oldPred(e)),
    removed: ALL_EXTS.filter((e) => !now(e) && oldPred(e)),
  }
}

const sorted = (xs: readonly string[]): string[] => [...xs].sort()

const FLAGS: readonly LanguageFlag[] = ['symbolBearing', 'sourceHints', 'grepSource', 'diffable']

// LANGUAGE_SPECS is a const-asserted tuple, so a row that declares no basename has no such property to narrow rather than an optional one; this widens the rows to the shape the basename checks below read them at.
const NAMED_ROWS: ReadonlyArray<{ id: Language; basenames?: readonly string[]; exactBasenames?: readonly string[] }> = LANGUAGE_SPECS

describe('language table: derived lists match the pre-refactor lists except the named differences', () => {
  it('extension map: only the new mappings were added, nothing moved or dropped', () => {
    for (const [ext, lang] of Object.entries(OLD_EXTENSION_LANGUAGE)) expect(EXTENSION_LANGUAGE.get(ext), ext).toBe(lang)
    const added = [...EXTENSION_LANGUAGE.keys()].filter((e) => !(e in OLD_EXTENSION_LANGUAGE))
    expect(sorted(added)).toEqual(sorted(['.zsh', '.ksh', '.bats', '.bzl', '.star', '.psd1', ...PLSQL, '.jsonc', '.avsc', ...PHP_INC, ...COBOL_COPYBOOK_EXTS, ...BATCH_C, ...BATCH_A, ...BATCH_B1, ...BATCH_D, ...BATCH_VHDL, ...BATCH_TEMPLATES, ...BATCH_LISP, ...BATCH_HASKELL, ...BATCH_OCAML, ...BATCH_FSHARP, ...BATCH_NIX, ...BATCH_SERVERCONF]))
    for (const e of ['.zsh', '.ksh', '.bats']) expect(detectLanguage(`a${e}`), e).toBe('bash')
    for (const e of ['.bzl', '.star']) expect(detectLanguage(`a${e}`), e).toBe('python')
    for (const e of PLSQL) expect(detectLanguage(`a${e.toUpperCase()}`), e).toBe('sql')
    for (const e of ['.jsonc', '.avsc']) expect(detectLanguage(`a${e}`), e).toBe('json')
    for (const e of COBOL_COPYBOOK_EXTS) expect(detectLanguage(`a${e.toUpperCase()}`), e).toBe('cobol')
  })

  it('basename maps: only the Bazel files, Jenkinsfile, CMakeLists.txt and the server configs were added; BUILD and WORKSPACE match exact case only', () => {
    for (const [base, lang] of Object.entries(OLD_FILENAME_LANGUAGE)) expect(FILENAME_LANGUAGE.get(base), base).toBe(lang)
    expect(sorted([...FILENAME_LANGUAGE.keys()].filter((b) => !(b in OLD_FILENAME_LANGUAGE)))).toEqual(sorted(['build.bazel', 'cmakelists.txt', 'jenkinsfile', 'module.bazel', 'workspace.bazel', ...BATCH_SERVERCONF_NAMES]))
    for (const b of ['Caddyfile', 'CADDYFILE', 'etc/caddy/Caddyfile']) expect(detectLanguage(b), b).toBe('caddy')
    for (const b of ['nginx.conf', 'etc/nginx/nginx.conf']) expect(detectLanguage(b), b).toBe('nginx')
    for (const b of ['.htaccess', 'httpd.conf', 'public/.htaccess']) expect(detectLanguage(b), b).toBe('apache')
    for (const b of ['Jenkinsfile', 'ci/jenkinsfile']) expect(detectLanguage(b), b).toBe('groovy')
    for (const b of ['CMakeLists.txt', 'src/cmakelists.txt']) expect(detectLanguage(b), b).toBe('cmake')
    expect(sorted([...EXACT_FILENAME_LANGUAGE.keys()])).toEqual(['BUILD', 'WORKSPACE'])
    for (const b of ['BUILD', 'pkg/BUILD', 'WORKSPACE', 'BUILD.bazel', 'WORKSPACE.bazel', 'MODULE.bazel', 'Build.Bazel']) expect(detectLanguage(b), b).toBe('python')
    // A lowercase `build` or `workspace` is usually a shell script or a folder, not Bazel.
    for (const b of ['build', 'scripts/build', 'workspace', 'Build']) expect(detectLanguage(b), b).toBe('unknown')
  })

  it('bash hook symbol-bearing set is unchanged', () => {
    const now = LANGUAGE_SPECS.filter((s) => s.symbolBearing).map((s) => s.id)
    expect(sorted(now)).toEqual(sorted([...OLD_SYMBOL_BEARING, ...BATCH_C_IDS, ...BATCH_A_IDS, ...BATCH_B1_IDS, ...BATCH_D_IDS, ...BATCH_VHDL_IDS, ...BATCH_LISP_IDS, ...BATCH_HASKELL_IDS, ...BATCH_OCAML_IDS, ...BATCH_FSHARP_IDS, ...BATCH_NIX_IDS, ...BATCH_SERVERCONF_IDS]))
  })

  it('read hook source-hint set includes the added PowerShell and COBOL extensions', () => {
    expect(diff(oldReadSource, 'sourceHints')).toEqual({ added: sorted(['.bzl', '.rake', '.ruby', '.star', '.psd1', ...PHP_INC, ...COBOL_COPYBOOK_EXTS, ...BATCH_C, ...BATCH_A_CODE, ...BATCH_B1, ...BATCH_D, ...BATCH_VHDL, ...BATCH_LISP, ...BATCH_HASKELL, ...BATCH_OCAML, ...BATCH_FSHARP, ...BATCH_NIX]), removed: [] })
  })

  it('diff-on-reread set: adds extensions of languages already covered, and the new mappings', () => {
    expect(diff((e) => OLD_DIFFABLE_SOURCE_RE.test(`x${e}`), 'diffable')).toEqual({
      added: sorted(['.avsc', '.bzl', '.cts', '.hxx', '.kts', '.mts', '.psd1', '.pyi', '.rake', '.ruby', '.star', ...PHP_INC, ...PLSQL, ...COBOL_COPYBOOK_EXTS, ...BATCH_C, ...BATCH_A_CODE, ...BATCH_B1, ...BATCH_D, ...BATCH_VHDL, ...BATCH_LISP, ...BATCH_HASKELL, ...BATCH_OCAML, ...BATCH_FSHARP, ...BATCH_NIX, ...BATCH_SERVERCONF]),
      removed: [],
    })
  })

  it('grep hook source set: gains the 19 indexed extensions it missed, plus the four Lisp dialects the old regex never knew; clj was already covered', () => {
    const missed19 = ['.mts', '.cts', '.mjs', '.cjs', '.pyi', '.kts', '.hxx', '.ps1', '.psm1', '.psd1', '.cls', '.trigger', '.sc', '.lua', '.ex', '.exs', '.dart', '.zig', '.r']
    expect(missed19).toHaveLength(19)
    expect(diff((e) => OLD_GREP_SOURCE_EXT_RE.test(`x${e}`), 'grepSource')).toEqual({
      added: sorted([...missed19, '.ruby', '.rake', '.bzl', '.star', ...PHP_INC, ...SF_MARKUP, ...COBOL_COPYBOOK_EXTS, ...BATCH_C, ...BATCH_A_CODE, ...BATCH_B1, ...BATCH_D, ...BATCH_VHDL, ...BATCH_LISP_GREP_ADDED, ...BATCH_HASKELL, ...BATCH_OCAML, ...BATCH_FSHARP, ...BATCH_NIX]),
      removed: [],
    })
  })

  it('pack fences: every old fence kept except .fish (not indexed); every other indexed extension gains its language fence', () => {
    const now = (ext: string): string => fenceFor(detectLanguage(`x${ext}`), ext)
    const changedOrRemoved = Object.entries(OLD_LANG_MAP).filter(([e, f]) => now(e) !== f).map(([e]) => e)
    expect(changedOrRemoved).toEqual(['.fish'])
    expect(now('.fish')).toBe('')
    const added = [...EXTENSION_LANGUAGE.keys()].filter((e) => !(e in OLD_LANG_MAP) && now(e) !== '')
    expect(sorted(added)).toEqual(sorted([...EXTENSION_LANGUAGE.keys()].filter((e) => !(e in OLD_LANG_MAP) && e !== '.env')))
    expect(fenceFor(detectLanguage('Dockerfile'), '')).toBe('dockerfile')
  })

  it('labels: unchanged except Apex, which used to print as the bare id', () => {
    const ids: Language[] = [...LANGUAGE_SPECS.map((s) => s.id), 'unknown']
    const changed = ids.filter((id) => languageLabel(id) !== (OLD_LABELS[id] ?? id))
    expect(changed).toEqual([...BATCH_TEMPLATES_IDS, ...BATCH_SERVERCONF_IDS, 'abap', 'sas', 'pli', 'rpg', 'jcl', ...BATCH_A_IDS, ...BATCH_B1_IDS, ...BATCH_D_IDS, ...BATCH_VHDL_IDS, ...BATCH_LISP_IDS, ...BATCH_HASKELL_IDS, ...BATCH_OCAML_IDS, ...BATCH_FSHARP_IDS, ...BATCH_NIX_IDS, 'abl', 'apex'])
    expect(languageLabel('apex')).toBe('Apex')
  })
})

describe('language table: every row reaches an extractor', () => {
  const parserSrc = fs.readFileSync(path.join(REPO_ROOT, 'src', 'parser.ts'), 'utf8')

  it('each own-result language has its own branch in parser.ts (regex rows are enforced by the NO_TREE_SITTER_EXTRACTORS type)', () => {
    const own = LANGUAGE_SPECS.filter((s) => s.extraction === 'own-result').map((s) => s.id)
    expect(own.length, 'the own-result population must be non-empty').toBeGreaterThanOrEqual(5)
    for (const id of own) expect(parserSrc, `no \`language === '${id}'\` branch in src/parser.ts`).toContain(`language === '${id}'`)
  })

  it('no extension or basename is claimed by two rows', () => {
    const exts = LANGUAGE_SPECS.flatMap((s) => [...s.extensions])
    expect(exts.length).toBe(new Set(exts).size)
    for (const e of exts) expect(e, 'extensions are lowercase with a leading dot').toMatch(/^\.[a-z0-9]+$/)
    const bases = NAMED_ROWS.flatMap((s) => [...(s.basenames ?? [])])
    expect(bases.length).toBe(new Set(bases).size)
  })

  // `detectLanguage` looks `basenames` up under a lower-cased basename and `exactBasenames` under the literal one, so a row that spells a basename in its display case declares a key no lookup can ever produce and the language goes undetected: `Caddyfile`, the spelling every Caddy install ships and the README advertises, resolved to `unknown` while `caddy.conf` beside it worked. Asserting the round trip rather than the spelling catches any other way the two sides can disagree.
  it('every basename in the table resolves back to its own row', () => {
    const rows = NAMED_ROWS.filter((s) => (s.basenames?.length ?? 0) + (s.exactBasenames?.length ?? 0) > 0)
    expect(rows.length, 'the basename population must be non-empty').toBeGreaterThanOrEqual(10)
    for (const s of rows) {
      for (const b of s.basenames ?? []) {
        expect(b, `${s.id}: \`basenames\` is matched lower-cased, so \`${b}\` is unreachable; use \`exactBasenames\` for a case-exact key`).toBe(b.toLowerCase())
        expect(detectLanguage(b), `${s.id}: basename \`${b}\``).toBe(s.id)
      }
      for (const b of s.exactBasenames ?? []) expect(detectLanguage(b), `${s.id}: exact basename \`${b}\``).toBe(s.id)
    }
  })

  // The server-config trio is one feature: someone reading nginx.conf and someone reading httpd.conf want the same offer, so the three rows share their hint flags or the odd one out is a mistake rather than a decision. Nginx shipped as that odd one out -- an extractor, a fixture and a changelog line promising `read "file::symbol"`, over a row spread from DATA that answered false to every flag, so the bash hook never made the offer for the one config file most people have. Markup and data rows produce symbols without being symbol-bearing on purpose, which is why this is scoped to the family rather than asserted of every adapter that returns something.
  it('the server-config languages agree on their hint flags', () => {
    const family = ['nginx', 'caddy', 'apache'] as const
    const rows = family.map((id) => LANGUAGE_SPECS.find((s) => s.id === id))
    for (const [i, s] of rows.entries()) expect(s, `no ${family[i]} row in the table`).toBeDefined()
    const flags = rows.map((s) => JSON.stringify(FLAGS.map((f) => languageHasFlag(s!.id, f))))
    expect(new Set(flags).size, `${family.map((id, i) => `${id}=${flags[i]}`).join(' ')} (flags: ${FLAGS.join(', ')})`).toBe(1)
    for (const s of rows) expect(languageHasFlag(s!.id, 'symbolBearing'), `${s!.id} resolves named blocks, so it is symbol-bearing`).toBe(true)
  })

  it('the doctor count of non-tree-sitter languages matches the architecture doc', () => {
    const doc = fs.readFileSync(path.join(REPO_ROOT, 'docs', 'C4_RUNTIME_ARCHITECTURE.md'), 'utf8')
    const m = /\((\d+) non-tree-sitter languages\)/.exec(doc)
    expect(m, 'docs/C4_RUNTIME_ARCHITECTURE.md must still state the adapter language count').not.toBeNull()
    expect(Number(m?.[1])).toBe(nonTreeSitterLanguageCount())
  })

  it('the component diagram states the table row count, and its generator derives it from the table', () => {
    const svg = fs.readFileSync(path.join(REPO_ROOT, 'demo', 'diagrams', 'c4_level3_components.svg'), 'utf8')
    const m = /\((\d+) languages \+ formats\)/.exec(svg)
    expect(m, 'demo/diagrams/c4_level3_components.svg must still state the language count').not.toBeNull()
    expect(Number(m?.[1])).toBe(LANGUAGE_SPECS.length)
    // The generator's count is the number of `id: '` rows in this file, so it must match the table too.
    const specsSrc = fs.readFileSync(path.join(REPO_ROOT, 'src', 'language_specs.ts'), 'utf8')
    expect(specsSrc.match(/\bid: '/g)?.length).toBe(LANGUAGE_SPECS.length)
    const script = fs.readFileSync(path.join(REPO_ROOT, 'scripts', 'generate-architecture-diagrams.py'), 'utf8')
    expect(script).toContain('(__LANGUAGE_COUNT__ languages + formats)')
    expect(script).not.toMatch(/\(\d+ languages \+ formats\)/)
  })
})
