/** One list of dependency and generated directory names, read by every site that asks the same question. Fixture provenance: HAND-DERIVED frame lines in the shapes Node (`at f (path)`), CPython (`File "path", line N`) and Ruby paths take, with each directory name placed by hand; no captured trace. */
import { describe, expect, it } from 'vitest'

import { SKIP_DIRS } from '../src/baseline.js'
import { DEPENDENCY_DIR_NAMES, GENERATED_OUTPUT_DIRS } from '../src/path_containment.js'
import { isExternalStackTraceFrame } from '../src/tool_filters/stack_trace.js'

describe('stack frames inside a dependency directory are external', () => {
  it('collapses a frame under .venv, .tox and vendor/bundle, as it already does under node_modules and site-packages', () => {
    for (const dir of ['node_modules', 'site-packages', 'dist-packages', '.venv', '.tox', 'vendor/bundle']) {
      expect(isExternalStackTraceFrame(`    at run (/work/app/${dir}/lib/x.js:1:1)`), dir).toBe(true)
      expect(isExternalStackTraceFrame(`  File "C:/work/app/${dir}/lib/x.py", line 3, in run`), dir).toBe(true)
    }
  })

  it('keeps a project frame, and a directory that only contains a dependency name, as written', () => {
    expect(isExternalStackTraceFrame('    at run (/work/app/src/x.js:1:1)')).toBe(false)
    expect(isExternalStackTraceFrame('  File "/work/app/my.venv.d/x.py", line 3, in run')).toBe(false)
    expect(isExternalStackTraceFrame('    at run (/work/app/vendor/own.js:1:1)')).toBe(false)
  })

  it('does not treat a line that is not a frame as external', () => {
    expect(isExternalStackTraceFrame('error in /work/app/node_modules/x.js')).toBe(false)
  })
})

describe('the shared directory lists', () => {
  it('every dependency name is a name the list owns, once', () => {
    expect(new Set(DEPENDENCY_DIR_NAMES).size).toBe(DEPENDENCY_DIR_NAMES.length)
    expect(DEPENDENCY_DIR_NAMES).toContain('node_modules')
  })

  it('the project map skips every generated output directory the list names, and its tool-metadata trees', () => {
    for (const dir of GENERATED_OUTPUT_DIRS) expect(SKIP_DIRS.has(dir), dir).toBe(true)
    for (const dir of ['.git', '.hg', '.svn', '.idea', '.vscode']) expect(SKIP_DIRS.has(dir), dir).toBe(true)
    expect(SKIP_DIRS.size).toBe(GENERATED_OUTPUT_DIRS.length + 5)
  })
})
