import { describe, it, expect } from 'vitest'
import { filterByName } from '../src/tool_filters/index.js'

/** A copy or build that failed must keep the line that says why, or the model runs it again. Every case goes through `apply` as the shipped path does. Fixture provenance, all FORMAT-DERIVED: rsync messages follow rsync 3.2.7 flist.c (https://raw.githubusercontent.com/RsyncProject/rsync/v3.2.7/flist.c, lines 1281-1290 and 1806, `rprintf(... "file has vanished: %s\n", full_fname(...))`, `"symlink has no referent: %s\n"`); the Xcode linker and compiler rows follow the samples in xcpretty's spec constants (https://raw.githubusercontent.com/xcpretty/xcpretty/master/spec/fixtures/constants.rb, SAMPLE_COMPILE_ERROR and SAMPLE_UNDEFINED_SYMBOLS); the Python traceback rows follow CPython's traceback printer (https://github.com/python/cpython/blob/3.12/Lib/traceback.py: `  File "%s", line %d, in %s`, source row indented 4, caret row under it). Paths and names are invented. */
function run(name: string, stdout: string, argv: string[], exitCode = 0, stderr = ''): string {
  const filter = filterByName(name)
  expect(filter).not.toBeNull()
  return filter?.apply(stdout, stderr, exitCode, argv).text as string
}

const plainFiles = (n: number): string[] => Array.from({ length: n }, (_, i) => `docs/section-${i}/file-${i}.txt`)

describe('rsync keeps the vanished-file and no-referent messages', () => {
  const argv = ['rsync', '-a', 'src/', 'dest/']
  const summary = ['', 'sent 1,234 bytes  received 56 bytes  2,580.00 bytes/sec', 'total size is 9,999  speedup is 7.75', 'rsync warning: some files vanished before they could be transferred (code 24) at main.c(1338) [sender=3.2.7]']

  it('shows a vanished file in a copy that ended with 24', () => {
    const out = run('rsync', ['sending incremental file list', ...plainFiles(40), 'file has vanished: "/data/src/tmp/a.part"', ...plainFiles(5), ...summary].join('\n'), argv, 24)
    expect(out).toContain('file has vanished: "/data/src/tmp/a.part"')
    expect(out).toContain('code 24')
    expect(out).not.toContain('docs/section-3/file-3.txt')
  })

  it('shows a link without its target in a copy that ended with 23', () => {
    const out = run('rsync', ['sending incremental file list', ...plainFiles(40), 'symlink has no referent: "/data/src/current"', ...summary].join('\n'), argv, 23)
    expect(out).toContain('symlink has no referent: "/data/src/current"')
  })

  it('shows a vanished directory', () => {
    const out = run('rsync', [...plainFiles(40), 'directory has vanished: "/data/src/cache"', ...summary].join('\n'), argv, 24)
    expect(out).toContain('directory has vanished: "/data/src/cache"')
  })

  it('keeps 30 of 45 such messages and counts the other 15', () => {
    const msgs = Array.from({ length: 45 }, (_, i) => `file has vanished: "/data/src/tmp/part-${i}"`)
    const out = run('rsync', [...plainFiles(10), ...msgs, ...summary].join('\n'), argv, 24)
    expect(out).toContain('part-0"')
    expect(out).toContain('part-29"')
    expect(out).not.toContain('part-30"')
    expect(out).toContain('15 more vanished-file and no-referent messages')
  })

  it('still collapses a copy of 500 plain files to the summary', () => {
    const out = run('rsync', ['sending incremental file list', ...plainFiles(500), ...summary].join('\n'), argv, 0)
    expect(out).not.toContain('docs/section-7/file-7.txt')
    expect(out).toContain('collapsed 500 per-file transfer lines')
    expect(out.split('\n').length).toBeLessThan(12)
  })
})

describe('xcodebuild keeps the rows that explain an error', () => {
  const noise = Array.from({ length: 6 }, (_, i) => `CompileC /build/obj/File${i}.o /src/File${i}.m normal x86_64 objective-c`)

  it('keeps the source row and the caret row under a compile error', () => {
    const stdout = [...noise, '/Users/dev/App/SampleTest.m:12:59: error: expected identifier', '                [[thread.lastMessage should] equal:thread.];', '                                                          ^', '** BUILD FAILED **'].join('\n')
    const out = run('xcode', stdout, ['xcodebuild', '-scheme', 'App'], 65)
    expect(out).toContain('[[thread.lastMessage should] equal:thread.];')
    expect(out).toContain('                                                          ^')
    expect(out).toContain('collapsed 6 compile/link steps')
  })

  it('keeps the linker reference rows under Undefined symbols', () => {
    const stdout = [...noise, 'Undefined symbols for architecture x86_64:', '  "_OBJC_CLASS_$_CABasicAnimation", referenced from:', '      objc-class-ref in ATZRadialProgressControl.o', 'ld: symbol(s) not found for architecture x86_64', '** BUILD FAILED **'].join('\n')
    const out = run('xcode', stdout, ['xcodebuild', '-scheme', 'App'], 65)
    expect(out).toContain('objc-class-ref in ATZRadialProgressControl.o')
    expect(out).toContain('"_OBJC_CLASS_$_CABasicAnimation", referenced from:')
  })

  it('keeps at most 30 indented rows after an error and counts the rest', () => {
    const rows = Array.from({ length: 45 }, (_, i) => `      sym-${i} in Lib.o`)
    const out = run('xcode', ['Undefined symbols for architecture x86_64:', ...rows, '** BUILD FAILED **'].join('\n'), ['xcodebuild'], 65)
    expect(out).toContain('sym-29 in Lib.o')
    expect(out).not.toContain('sym-30 in Lib.o')
    expect(out).toContain('15 more indented rows after an error')
  })

  it('still collapses the indented task rows of a build that succeeded', () => {
    const stdout = [...noise, '    cd /src', '    export PATH=/usr/bin', '** BUILD SUCCEEDED **'].join('\n')
    const out = run('xcode', stdout, ['xcodebuild'], 0)
    expect(out).not.toContain('export PATH')
    expect(out).toContain('collapsed 2 task-body lines')
  })
})

describe('pytest drops the source and caret rows of a library frame it hides', () => {
  const failure = (frames: string[]): string => ['=================================== FAILURES ===================================', '_________________________________ test_load ____________________________________', 'Traceback (most recent call last):', ...frames, 'ValueError: bad value', '=========================== short test summary info ============================', 'FAILED tests/test_a.py::test_load - ValueError: bad value'].join('\n')

  it('drops the two rows under a site-packages frame and keeps the rows under the user frame', () => {
    const out = run('pytest', failure([
      '  File "/app/src/a.py", line 3, in load',
      '    return parse(value)',
      '           ^^^^^^^^^^^^',
      '  File "/venv/lib/python3.12/site-packages/lib/parse.py", line 40, in parse',
      '    return json.loads(raw_text)',
      '           ^^^^^^^^^^^^^^^^^^^^',
    ]), ['pytest'], 1)
    expect(out).toContain('return parse(value)')
    expect(out).toContain('           ^^^^^^^^^^^^')
    expect(out).not.toContain('json.loads(raw_text)')
    expect(out).not.toContain('^^^^^^^^^^^^^^^^^^^^')
    expect(out).toContain('collapsed 1 external stack frame')
    expect(out).toContain('ValueError: bad value')
  })

  it('keeps a user frame that follows a hidden one, with its own rows', () => {
    const out = run('pytest', failure([
      '  File "/venv/lib/python3.12/site-packages/lib/parse.py", line 40, in parse',
      '    return json.loads(raw_text)',
      '  File "/app/src/b.py", line 9, in save',
      '    store(value)',
    ]), ['pytest'], 1)
    expect(out).not.toContain('json.loads(raw_text)')
    expect(out).toContain('File "/app/src/b.py", line 9, in save')
    expect(out).toContain('store(value)')
  })
})
