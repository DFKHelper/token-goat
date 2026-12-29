import { describe, expect, it } from 'vitest'

import { detectLanguage, isVb6ClassModule, refineLanguageByContent, unsupportedLanguageName } from '../src/parser_types.js'
import { isLatexClassFile } from '../src/languages/sniff.js'

describe('.conf content sniff for nginx', () => {
  // HAND-DERIVED: nginx.org config syntax (`server { listen 80; }`); the other texts are typical INI, Apache and systemd files.
  const nginx = 'http {\n  server {\n    listen 80;\n    server_name a.example;\n  }\n}\n'
  it('reads a .conf with a server block as nginx', () => {
    expect(refineLanguageByContent('site.conf', 'ini', nginx)).toBe('nginx')
  })

  it('keeps INI, Apache and systemd style .conf files as they were', () => {
    const ini = '[server]\nhost = a\nport = 80\n'
    const apache = '<VirtualHost *:80>\n  ServerName a.example\n  DocumentRoot /var/www\n</VirtualHost>\n'
    const systemd = '[Service]\nExecStart=/bin/server --port 80\n'
    for (const text of [ini, apache, systemd, 'server = a;\n']) expect(refineLanguageByContent('x.conf', 'ini', text)).toBe('ini')
  })

  it('is linear on a 200000-character line', () => {
    expect(refineLanguageByContent('x.conf', 'ini', ' '.repeat(200000))).toBe('ini')
  })
})

describe('COBOL and Natural language routing', () => {
  it('maps COBOL and Natural source extensions in any case, and names Natural maps and DDMs as unsupported', () => {
    for (const p of ['src/PAYROLL.CBL', 'lib/pay.cob', 'copy/CUST.CPY', 'x/y.cobol']) expect(detectLanguage(p), p).toBe('cobol')
    for (const p of ['EMPRPT.NSP', 'calc.nsn', 'SUB.NSS', 'p.nsa', 'l.NSL', 'g.nsg', 'c.nsc', 'h.NSH']) expect(detectLanguage(p), p).toBe('natural')
    expect(unsupportedLanguageName('MAP01.NSM')).toBe('Natural map')
    expect(unsupportedLanguageName('EMPLOYEES.nsd')).toBe('Natural DDM')
    expect(unsupportedLanguageName('PAYROLL.CBL')).toBeUndefined()
  })
})

describe('Visual Basic language routing', () => {
  it('maps every VB extension, in any case, to vb, and leaves .cls on Apex by path', () => {
    for (const p of ['src/Module1.vb', 'legacy/Main.BAS', 'scripts/deploy.vbs', 'forms/Form1.frm', 'X.VB']) {
      expect(detectLanguage(p)).toBe('vb')
    }
    expect(detectLanguage('force-app/main/default/classes/ExampleController.cls')).toBe('apex')
  })

  it('refines a VB6 class module .cls to vb by content, and leaves every other .cls on apex', () => {
    // HAND-DERIVED: an invented class module carrying the header the VB6 IDE writes above every .cls (VERSION 1.0 CLASS, the BEGIN/MultiUse/END block, then the Attribute lines).
    const vb6 = 'VERSION 1.0 CLASS\nBEGIN\n  MultiUse = -1  \'True\nEND\nAttribute VB_Name = "CAssetInfo"\nOption Explicit\n'
    expect(isVb6ClassModule(vb6)).toBe(true)
    expect(isVb6ClassModule('\uFEFF\r\n\r\n' + vb6.replace(/\n/g, '\r\n'))).toBe(true)
    // HAND-DERIVED: a VBA-exported class (no VERSION block) still carries its Attribute VB_Name line.
    expect(isVb6ClassModule('Attribute VB_Name = "Sheet1"\nPublic Sub A()\nEnd Sub\n')).toBe(true)
    expect(refineLanguageByContent('C:/p/CAssetInfo.cls', 'apex', vb6)).toBe('vb')
    // HAND-DERIVED: ordinary Apex, including a comment that mentions the header text, stays Apex.
    const apex = 'public with sharing class Foo {\n  // VERSION 1.0 CLASS\n  // Attribute VB_Name = "x"\n  public void bar() {}\n}\n'
    expect(isVb6ClassModule(apex)).toBe(false)
    expect(refineLanguageByContent('force-app/classes/Foo.cls', 'apex', apex)).toBe('apex')
    // Only .cls is refined: VB6 header text inside another language's file changes nothing.
    expect(refineLanguageByContent('notes.md', 'markdown', vb6)).toBe('markdown')
    expect(isVb6ClassModule('VERSION 1.0 CLASS\0')).toBe(false)
  })

  it('reads a lone carriage return as a line break, so a classic Mac VBA class module is still VB6 (the Attribute line is its own line)', () => {
    // HAND-DERIVED: a VBA-exported class with no VERSION block, written with CR-only line endings; the Attribute line is the third line, so only a cut at the lone CR can see it start a line.
    const macVba = 'Option Compare Database\rOption Explicit\rAttribute VB_Name = "Sheet1"\rPublic Sub A()\rEnd Sub\r'
    expect(isVb6ClassModule(macVba)).toBe(true)
    expect(refineLanguageByContent('C:/p/Sheet1.cls', 'apex', macVba)).toBe('vb')
    // HAND-DERIVED: CR-only Apex whose comment mentions the header text stays Apex.
    expect(isVb6ClassModule('public class Foo {\r  // Attribute VB_Name = "x"\r}\r')).toBe(false)
  })

  it('refines a LaTeX .cls (a document class file) to unknown rather than misclaiming it as Apex', () => {
    // FORMAT-DERIVED: the LaTeX2e kernel requires a .cls to self-identify with \ProvidesClass{name}[...] near its head; https://www.latex-project.org/help/documentation/clsguide.pdf section 2.
    const latexCls = '\\NeedsTeXFormat{LaTeX2e}\n\\ProvidesClass{myclass}[2024/01/01 my custom class]\n\\LoadClass{article}\n'
    expect(isLatexClassFile(latexCls)).toBe(true)
    expect(refineLanguageByContent('styles/myclass.cls', 'apex', latexCls)).toBe('unknown')
    // A \documentclass driver file bundled next to a .cls is also LaTeX, not Apex.
    const latexDriver = '\\documentclass{article}\n\\usepackage{myclass}\n\\begin{document}\nHello\n\\end{document}\n'
    expect(isLatexClassFile(latexDriver)).toBe(true)
    expect(refineLanguageByContent('doc/driver.cls', 'apex', latexDriver)).toBe('unknown')
    // Ordinary Apex never contains a backslash command, so it is never misdetected as LaTeX.
    const apex = 'public with sharing class Foo {\n  public void bar() {}\n}\n'
    expect(isLatexClassFile(apex)).toBe(false)
  })
})

describe('detectLanguage', () => {
  it('returns typescript for .ts files', () => {
    expect(detectLanguage('src/foo.ts')).toBe('typescript')
    expect(detectLanguage('C:/proj/app.tsx')).toBe('typescript')
  })

  it('returns python for .py files', () => {
    expect(detectLanguage('module.py')).toBe('python')
    expect(detectLanguage('/abs/path/stub.pyi')).toBe('python')
  })

  it('returns javascript for .js / .mjs / .cjs', () => {
    expect(detectLanguage('a.js')).toBe('javascript')
    expect(detectLanguage('b.mjs')).toBe('javascript')
    expect(detectLanguage('c.cjs')).toBe('javascript')
  })

  it('returns unknown for an unrecognised extension', () => {
    expect(detectLanguage('data.xyz')).toBe('unknown')
    expect(detectLanguage('noextension')).toBe('unknown')
  })

  it('returns markdown for .md / .markdown / .mdx, but unknown for .rst', () => {
    // Regression: .mdx had no EXTENSION_LANGUAGE entry, so detectLanguage returned 'unknown' for it and the indexer (cmdIndex) skipped .mdx files entirely -- no headings ever got into the symbol index. MDX heading syntax is plain ATX and works with the existing markdown extractor, unlike .rst, which genuinely needs an underline-style heading parser that isn't implemented, so 'unknown' remains correct there.
    expect(detectLanguage('README.md')).toBe('markdown')
    expect(detectLanguage('README.markdown')).toBe('markdown')
    expect(detectLanguage('docs/Guide.mdx')).toBe('markdown')
    expect(detectLanguage('docs/notes.rst')).toBe('unknown')
  })

  it('classifies named files (Dockerfile, pyproject.toml) by basename', () => {
    expect(detectLanguage('Dockerfile')).toBe('dockerfile')
    expect(detectLanguage('repo/pyproject.toml')).toBe('toml')
    expect(detectLanguage('package.json')).toBe('json')
  })

  it('classifies .mk Makefile fragments as makefile', () => {
    // Regression: `.mk` had no EXTENSION_LANGUAGE entry, so an included Makefile fragment (config.mk, rules.mk, common.mk) resolved to 'unknown' and was indexed with zero symbols, even though a bare `Makefile` (basename) and extractMakefile both handled the same content.
    expect(detectLanguage('config.mk')).toBe('makefile')
    expect(detectLanguage('build/rules.mk')).toBe('makefile')
    expect(detectLanguage('COMMON.MK')).toBe('makefile')
  })

  it('is case-insensitive on the extension', () => {
    expect(detectLanguage('FOO.PY')).toBe('python')
    expect(detectLanguage('Bar.TS')).toBe('typescript')
  })

  it('classifies bare Gemfile/Rakefile as ruby by basename', () => {
    // Regression: Gemfile and Rakefile are plain Ruby syntax (no extension) -- the dominant, idiomatic dependency-manifest and task-runner files in virtually every real Ruby project, same class of has-extractor-but-no-dispatch-entry gap already fixed for bare `Makefile` / `.mk` fragments. FILENAME_LANGUAGE had no entry for either, so both fell through to 'unknown' and indexed zero symbols despite the ruby tree-sitter grammar handling their content fine.
    expect(detectLanguage('Gemfile')).toBe('ruby')
    expect(detectLanguage('repo/Gemfile')).toBe('ruby')
    expect(detectLanguage('Rakefile')).toBe('ruby')
    expect(detectLanguage('lib/tasks/RAKEFILE')).toBe('ruby')
  })

  it('classifies any ".env.<suffix>" variant as env_file, not just an enumerated list', () => {
    // FILENAME_LANGUAGE used to enumerate a fixed list of dotenv variants (.env.local, .env.example, .env.sample, .env.test, .env.production) -- any suffix a project actually uses that wasn't on that list (.env.development, .env.staging, .env.ci, .env.docker, ...) silently fell through to 'unknown'.
    expect(detectLanguage('.env')).toBe('env_file')
    expect(detectLanguage('.env.local')).toBe('env_file')
    expect(detectLanguage('.env.development')).toBe('env_file')
    expect(detectLanguage('.env.staging')).toBe('env_file')
    expect(detectLanguage('.env.ci')).toBe('env_file')
    expect(detectLanguage('backend/.env.docker')).toBe('env_file')
    // .envrc (direnv) has no dot after "env" and must stay distinct from the .env.<suffix> family.
    expect(detectLanguage('.envrc')).toBe('env_file')
  })

  it('classifies Salesforce Apex and source-format metadata', () => {
    expect(detectLanguage('force-app/main/default/classes/ExampleController.cls')).toBe('apex')
    expect(detectLanguage('force-app/main/default/triggers/ExampleTrigger.trigger')).toBe('apex')
    expect(detectLanguage('force-app/main/default/classes/ExampleController.cls-meta.xml')).toBe(
      'salesforce_metadata',
    )
    expect(detectLanguage('force-app/main/default/objects/Example__c/Example__c.object-meta.xml')).toBe(
      'salesforce_metadata',
    )
    expect(detectLanguage('force-app/main/default/flows/Example_Flow.flow-meta.xml')).toBe(
      'salesforce_metadata',
    )
    expect(detectLanguage('force-app\\main\\default\\permissionsetgroups\\Sales.PERMISSIONS ETGROUP-META.XML')).toBe(
      'salesforce_metadata',
    )
    expect(detectLanguage('force-app/main/default/unknown/Future.futureType-meta.xml')).toBe(
      'salesforce_metadata',
    )
  })

  it('classifies Aura and Visualforce markup', () => {
    for (const extension of [
      'cmp',
      'app',
      'evt',
      'intf',
      'design',
      'auradoc',
      'tokens',
      'page',
      'component',
      'email',
    ]) {
      expect(detectLanguage(`force-app\\main\\default\\ui\\Example.${extension.toUpperCase()}`)).toBe(
        'salesforce_markup',
      )
    }
  })
})

// unsupportedLanguageName had zero direct coverage: only 2 of its (then 9) mapped extensions (.swift, .dart) were exercised indirectly through read_commands.test.ts's skeleton/outline diagnostics, and that exercised the whole read_commands pipeline, not this function's own boundary (case-insensitivity, the remaining extensions, and the two `undefined` branches). .swift was removed from the map once src/languages/swift.ts shipped a real extractor -- see the 'returns undefined for a language token-goat already has an extractor for' case below.
describe('unsupportedLanguageName', () => {
  it('returns undefined for all recognized languages that now have extractors', () => {
    // Scala, Lua, Elixir, Dart, Zig, and R all now have symbol extractors (previously were in UNSUPPORTED_LANGUAGE_EXTENSIONS, now removed).
    expect(unsupportedLanguageName('App.scala')).toBeUndefined()
    expect(unsupportedLanguageName('Script.sc')).toBeUndefined()
    expect(unsupportedLanguageName('init.lua')).toBeUndefined()
    expect(unsupportedLanguageName('lib/module.ex')).toBeUndefined()
    expect(unsupportedLanguageName('test/module_test.exs')).toBeUndefined()
    expect(unsupportedLanguageName('lib/main.dart')).toBeUndefined()
    expect(unsupportedLanguageName('src/main.zig')).toBeUndefined()
    expect(unsupportedLanguageName('analysis.r')).toBeUndefined()
  })

  it('is case-insensitive on the extension', () => {
    // Case-insensitive check for .R extension (now supported)
    expect(unsupportedLanguageName('Analysis.R')).toBeUndefined()
  })

  it('returns undefined for a language token-goat already has an extractor for', () => {
    expect(unsupportedLanguageName('src/app.ts')).toBeUndefined()
    expect(unsupportedLanguageName('module.py')).toBeUndefined()
    expect(unsupportedLanguageName('Main.swift')).toBeUndefined()
  })

  it('returns undefined for a genuinely unrecognized extension', () => {
    expect(unsupportedLanguageName('data.xyz')).toBeUndefined()
    expect(unsupportedLanguageName('noextension')).toBeUndefined()
  })
})
