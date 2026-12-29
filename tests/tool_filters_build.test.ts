// Tests for the build-tool filter family (Batch E): make/cmake/gradle/maven/ant/bazel/meson/msbuild/dotnet/sbt/javac/cargo/go/nx/lerna/turbo/webpack

import { describe, expect, it } from 'vitest'
import {
  MakeFilter,
  CmakeFilter,
  BazelFilter,
  MesonFilter,
  CargoFilter,
  GoFilter,
  BUILD_FILTERS,
} from '../src/tool_filters/build.js'
import { GradleFilter, MavenFilter, AntFilter, SbtFilter, JavacFilter } from '../src/tool_filters/build_jvm.js'
import { MSBuildFilter, DotnetFilter } from '../src/tool_filters/build_dotnet.js'
import { NxFilter, LernaFilter, TurboFilter, WebpackFilter } from '../src/tool_filters/build_js.js'
import { selectFilter } from '../src/tool_filters/dispatch.js'
import type { ToolFilter } from '../src/tool_filters/base.js'

// --------------------------------------------------------------------------- Helpers ---------------------------------------------------------------------------

function apply(
  filter: ToolFilter,
  stdout: string,
  stderr: string,
  exitCode: number,
  argv: string[],
): string {
  return filter.apply(stdout, stderr, exitCode, argv).text
}

// --------------------------------------------------------------------------- Dispatch ordering ---------------------------------------------------------------------------

describe('BUILD_FILTERS dispatch ordering', () => {
  it('goTestFilter (Batch A) still wins for go test', () => {
    // GoFilter excludes 'test' subcommand; goTestFilter must win
    const f = selectFilter(['go', 'test', './...'])
    expect(f?.name).toBe('go-test')
  })

  it('GoFilter matches go build', () => {
    const f = selectFilter(['go', 'build', './...'])
    expect(f?.name).toBe('go')
  })

  it('CargoFilter matches cargo build', () => {
    const f = selectFilter(['cargo', 'build'])
    expect(f?.name).toBe('cargo')
  })

  it('CargoFilter matches cargo test', () => {
    const f = selectFilter(['cargo', 'test'])
    expect(f?.name).toBe('cargo')
  })
})

// --------------------------------------------------------------------------- MakeFilter ---------------------------------------------------------------------------

describe('MakeFilter', () => {
  const f = new MakeFilter()

  it('matches make', () => expect(f.matches(['make'])).toBe(true))
  it('matches gmake', () => expect(f.matches(['gmake', 'all'])).toBe(true))
  it('matches ninja', () => expect(f.matches(['ninja'])).toBe(true))
  it('matches configure script', () => expect(f.matches(['./configure'])).toBe(true))
  it('does not match gcc', () => expect(f.matches(['gcc', 'foo.c'])).toBe(false))

  it('drops make recursion markers', () => {
    const out = "make[1]: Entering directory '/build/foo'\ncc -c foo.c\nmake[1]: Leaving directory '/build/foo'\n"
    const result = apply(f, out, '', 0, ['make'])
    // Raw directory lines should be gone; only the note about them may remain
    expect(result).not.toContain("make[1]: Entering directory '/build/foo'")
    expect(result).not.toContain("make[1]: Leaving directory '/build/foo'")
  })

  it('keeps error lines', () => {
    const out = "make[1]: Entering directory '/tmp'\nfoo.c:5:3: error: use of undeclared identifier 'x'\nmake[1]: Leaving directory '/tmp'\n"
    const result = apply(f, out, '', 1, ['make'])
    expect(result).toContain("error: use of undeclared identifier")
  })

  it('drops [N%] building progress lines', () => {
    const out = Array.from({ length: 30 }, (_, i) => `[${i + 1}%] Building CXX object CMakeFiles/foo.cpp.o`).join('\n') + '\n'
    const result = apply(f, out, '', 0, ['make'])
    expect(result).not.toContain('[1%] Building')
  })

  it('dispatches go build from make binary list', () => {
    const out = 'go: downloading github.com/stretchr/testify v1.8.0\n# main.go\nmain.go:5:3: undefined: foo\n'
    const result = apply(f, out, '', 1, ['go', 'build', './...'])
    // The raw download line is gone; only the note may reference "go: downloading"
    expect(result).not.toContain('go: downloading github.com')
    expect(result).toContain('undefined: foo')
  })

  it('drops configure checking probe lines', () => {
    const out = 'checking for gcc... yes\nchecking whether gcc accepts -g... yes\nconfigure: creating ./config.status\n'
    const result = apply(f, out, '', 0, ['./configure'])
    expect(result).not.toContain('checking for gcc')
    expect(result).not.toContain('checking whether')
  })
})

describe('MakeFilter compiler and linker diagnostics', () => {
  const f = new MakeFilter()
  const plain = (n: number, base = 'f'): string[] => Array.from({ length: n }, (_, i) => `gcc -O2 -c ${base}${i}.c -o ${base}${i}.o`)
  // HAND-DERIVED: the shapes named in report_399_N14 finding 6 (BSD ld and clang driver warnings printed under a build); not captured from a live toolchain here
  const LD_WARN = "ld: warning: directory not found for option '-L/opt/foo/lib'"
  const CLANG_WARN = "clang: warning: argument unused during compilation: '-mmacosx-version-min=10.9' [-Wunused-command-line-argument]"
  const CC_ERR = "cc: error: unrecognized command-line option '-Wfoo'"

  it('keeps linker and driver warnings and errors between plain compiler lines', () => {
    const out = [...plain(10), LD_WARN, ...plain(5, 'g'), CLANG_WARN, ...plain(5, 'h'), CC_ERR].join('\n') + '\n'
    const result = apply(f, out, '', 1, ['make']).split('\n')
    for (const line of [LD_WARN, CLANG_WARN, CC_ERR]) expect(result).toContain(line)
    expect(result).not.toContain('gcc -O2 -c f3.c -o f3.o')
    expect(result).not.toContain('gcc -O2 -c g2.c -o g2.o')
  })

  // HAND-DERIVED: the linker wording named in the brief (`ld: fatal: ...` has no `error` word); not captured from a live toolchain here
  it('keeps a linker line that says fatal without the word error', () => {
    const LD_FATAL = 'ld: fatal: library -lfoo: not found'
    const out = [...plain(10), LD_FATAL, ...plain(5, 'g')].join('\n') + '\n'
    const result = apply(f, out, '', 1, ['make']).split('\n')
    expect(result).toContain(LD_FATAL)
    expect(result).not.toContain('gcc -O2 -c f3.c -o f3.o')
    expect(result).not.toContain('gcc -O2 -c g2.c -o g2.o')
  })

  it('still folds compiler lines that carry -Wno-error or a file named error.c', () => {
    const noisy = [...Array.from({ length: 12 }, (_, i) => `gcc -Wno-error -Wall -c error${i}.c -o error${i}.o`), 'cc -Werror=format -c error.c -o error.o', 'g++ -DNO_ERROR -c b.cc -o b.o', ...plain(8)]
    const result = apply(f, noisy.join('\n') + '\n', '', 0, ['make'])
    expect(result).not.toContain('error3.c')
    expect(result).not.toContain('-Wno-error')
    expect(result).not.toContain('-Werror=format')
    expect(result).toContain('compiler invocation')
  })
})

// PROVENANCE FORMAT-DERIVED: a make dry run (`-n`, `--just-print`, `--dry-run`, `--recon`) prints the recipe command lines without running them (GNU make manual, "Summary of Options"); `V=1`/`VERBOSE=1` are the variables CMake-generated makefiles and many projects read to echo each command line; `--trace` prints the recipe being run (GNU make 4.x manual). The command lines are shaped from those pages, not captured.
describe('MakeFilter keeps the command lines a dry or verbose run asked for', () => {
  const f = new MakeFilter()
  const cmds = (n: number): string[] => Array.from({ length: n }, (_, i) => `gcc -O2 -c src/f${i}.c -o obj/f${i}.o`)
  const body = cmds(40).join('\n') + '\n'
  const run = (argv: string[], text = body): string => f.apply(text, '', 0, argv).text

  it.each([
    ['-n', ['make', '-n']],
    ['--just-print', ['make', '--just-print', 'all']],
    ['--dry-run', ['gmake', '--dry-run']],
    ['--recon', ['make', '--recon']],
    ['-nk (n in a combined word)', ['make', '-nk']],
    ['-kn', ['make', '-kn', 'all']],
    ['-j4 -n', ['make', '-j4', '-n']],
    ['V=1', ['make', 'V=1']],
    ['VERBOSE=1', ['make', 'VERBOSE=1', 'all']],
    ['--trace', ['make', '--trace']],
    ['ninja -n', ['ninja', '-n']],
    ['ninja -v', ['ninja', '-v']],
  ])('keeps every command line when the run has %s', (_label, argv) => {
    const out = run(argv).split('\n')
    expect(out).toContain('gcc -O2 -c src/f3.c -o obj/f3.o')
    expect(out).toContain('gcc -O2 -c src/f39.c -o obj/f39.o')
    expect(out.join('\n')).not.toContain('compiler invocation')
  })

  it.each([
    ['-j4 -k, which is not a dry run', ['make', '-j4', '-k']],
    ['-j 4', ['make', '-j', '4']],
    ['a n inside the value of -C', ['make', '-C', 'n', 'all']],
    ['a n attached to the value of -C', ['make', '-Cn']],
    ['a n inside the value of -f', ['make', '-f', 'n.mk']],
    ['a target named like a flag', ['make', 'test-n', 'run-V=1x']],
    ['-n after --', ['make', 'all', '--', '-n']],
    ['V=0', ['make', 'V=0']],
    ['NVERBOSE=1, a different variable', ['make', 'NVERBOSE=1']],
    ['-v, which is the version flag for make', ['make', '-v']],
  ])('still folds the compiler lines when the run has %s', (_label, argv) => {
    const out = run(argv).split('\n')
    expect(out).not.toContain('gcc -O2 -c src/f3.c -o obj/f3.o')
    expect(out.join('\n')).toContain('compiler invocation')
  })

  it('keeps a plain make run of 200 compiler lines as short as before', () => {
    const out = run(['make'], cmds(200).join('\n') + '\n').split('\n')
    expect(out.length).toBeLessThan(5)
    expect(out.join('\n')).toContain('200 compiler invocation')
  })

  it('still holds the size limit on a dry run of 3000 command lines', () => {
    const big = cmds(3000).join('\n') + '\n'
    const out = run(['make', '-n'], big).split('\n')
    expect(out.length).toBeLessThan(2000)
    expect(out).toContain('gcc -O2 -c src/f0.c -o obj/f0.o')
  })
})

// --------------------------------------------------------------------------- CmakeFilter ---------------------------------------------------------------------------

describe('CmakeFilter', () => {
  const f = new CmakeFilter()

  it('matches cmake', () => expect(f.matches(['cmake', '..'])).toBe(true))
  it('matches ctest', () => expect(f.matches(['ctest'])).toBe(true))
  it('does not match make', () => expect(f.matches(['make'])).toBe(false))

  it('collapses [N%] Building lines', () => {
    const out = Array.from({ length: 20 }, (_, i) => `[${i + 1}%] Building CXX foo_${i}.cpp.o`).join('\n') + '\n'
    const result = apply(f, out, '', 0, ['cmake', '--build', '.'])
    expect(result).not.toContain('[1%] Building')
    expect(result).toContain('collapsed 20')
  })

  it('keeps Linking lines', () => {
    const out = '[50%] Building CXX foo.cpp.o\n[100%] Linking CXX executable myapp\n'
    const result = apply(f, out, '', 0, ['cmake', '--build', '.'])
    expect(result).toContain('[100%] Linking')
    // The [50%] Building line is suppressed; only its note referencing it may remain
    expect(result).not.toContain('[50%] Building CXX foo.cpp.o\n')
  })

  it('collapses -- Found package lines', () => {
    const out = Array.from({ length: 10 }, (_, i) => `-- Found LibFoo${i}: /usr/lib`).join('\n') + '\n-- Configuring done\n'
    const result = apply(f, out, '', 0, ['cmake', '..'])
    expect(result).not.toContain('Found LibFoo0')
    expect(result).toContain('collapsed 10')
    expect(result).toContain('Configuring done')
  })

  it('routes ctest to ctest compressor', () => {
    const out = '    1/10 Test #1: foo ... Passed  0.05 sec\n    2/10 Test #2: bar ... ***Failed  0.1 sec\n50% tests passed, 1 tests failed out of 2\n'
    const result = apply(f, out, '', 1, ['ctest'])
    expect(result).not.toContain('Test #1: foo')
    expect(result).toContain('***Failed')
    expect(result).toContain('50% tests passed')
  })
})

// --------------------------------------------------------------------------- GradleFilter ---------------------------------------------------------------------------

describe('GradleFilter', () => {
  const f = new GradleFilter()

  it('matches gradle build', () => expect(f.matches(['gradle', 'build'])).toBe(true))
  it('matches ./gradlew build', () => expect(f.matches(['./gradlew', 'build'])).toBe(true))
  it('matches camelCase subcommand bootJar', () => expect(f.matches(['./gradlew', 'bootJar'])).toBe(true))
  it('does not match unrelated subcommand', () => expect(f.matches(['gradle', 'unknownTask'])).toBe(false))

  it('keeps BUILD SUCCESSFUL', () => {
    const out = '> Task :compileJava\n> Task :classes\nBUILD SUCCESSFUL in 2s\n'
    const result = apply(f, out, '', 0, ['gradle', 'build'])
    expect(result).toContain('BUILD SUCCESSFUL')
    expect(result).not.toContain('> Task :compileJava\n')
  })

  it('keeps BUILD FAILED and error lines', () => {
    const out = '> Task :test FAILED\nerror: unmapped property\nBUILD FAILED in 3s\n'
    const result = apply(f, out, '', 1, ['gradle', 'test'])
    expect(result).toContain('BUILD FAILED')
    expect(result).toContain('error: unmapped property')
    expect(result).toContain('> Task :test FAILED')
  })

  it('drops task progress without FAILED', () => {
    const out = '> Task :compileJava\n> Task :test FAILED\nBUILD FAILED\n'
    const result = apply(f, out, '', 1, ['gradle', 'build'])
    expect(result).not.toContain('> Task :compileJava\n')
  })

  // HAND-DERIVED: the stack trace is 15 synthetic `\tat ...` frames built to straddle the filter's own MAX_STACK_FRAMES of 10; the assertion is about our cap emitting a marker, not about any Gradle wire format. The surrounding `FAILURE:` / `* What went wrong:` / `BUILD FAILED` lines are FORMAT-DERIVED from the Gradle User Manual, "Command-Line Interface" > "Executing tasks" (the failure report block Gradle prints on a failed build).
  it('says how many stack frames the 10-frame cap ate (regression: frames past the cap vanished with no marker, so a truncated trace read as one that genuinely ended there)', () => {
    const frames = Array.from({ length: 15 }, (_, i) => `\tat com.example.Frame${i}.run(Frame${i}.java:${i + 1})`)
    const out = [
      'FAILURE: Build failed with an exception.',
      '* What went wrong:',
      '\tjava.lang.IllegalStateException: boom',
      ...frames,
      'BUILD FAILED in 3s',
    ].join('\n') + '\n'
    const result = apply(f, out, '', 1, ['gradle', 'build'])
    expect(result).toContain('and 5 more stack frames')
    // Loss direction: the verdict and the frames inside the cap survive.
    expect(result).toContain('BUILD FAILED')
    expect(result).toContain('Frame0.java:1')
    expect(result).toContain('Frame9.java:10')
    // Must-not-appear: a suppressed frame is not silently reinstated somewhere else in the output.
    expect(result).not.toContain('Frame14.java:15')
  })

  // HAND-DERIVED: the drop categories are this filter's own declared responsibilities; the assertion is that each one is accounted for in a note, which is a property of our code and needs no capture of Gradle output.
  it('accounts for every category it drops (regression: this filter emitted no notes at all, so a dropped deprecation warning or download left no trace)', () => {
    const out = [
      'Starting a Gradle Daemon, 1 busy Daemon could not be reused',
      'Downloading https://services.gradle.org/distributions/gradle.zip',
      '> Task :compileJava',
      'Deprecated Gradle features were used in this build.',
      'Publishing a build scan to scans.gradle.com',
      'BUILD SUCCESSFUL in 2s',
    ].join('\n') + '\n'
    const result = apply(f, out, '', 0, ['gradle', 'build'])
    expect(result).toContain('BUILD SUCCESSFUL')
    expect(result).toContain('1 Gradle daemon lines')
    expect(result).toContain('1 download lines')
    expect(result).toContain(`1 '> Task :' progress lines`)
    expect(result).toContain('1 deprecation-warning lines')
    expect(result).toContain('1 build-scan lines')
  })

  it('drops download lines', () => {
    const out = 'Downloading https://services.gradle.org/distributions/gradle.zip\nBUILD SUCCESSFUL in 5s\n'
    const result = apply(f, out, '', 0, ['gradle', 'build'])
    expect(result).not.toContain('Downloading https://')
  })
})

// --------------------------------------------------------------------------- MavenFilter ---------------------------------------------------------------------------

describe('MavenFilter', () => {
  const f = new MavenFilter()

  it('matches mvn', () => expect(f.matches(['mvn', 'test'])).toBe(true))
  it('matches mvnw', () => expect(f.matches(['./mvnw', 'package'])).toBe(true))
  it('does not match gradle', () => expect(f.matches(['gradle'])).toBe(false))

  it('keeps [INFO] BUILD SUCCESS', () => {
    const out = '[INFO] BUILD SUCCESS\n'
    const result = apply(f, out, '', 0, ['mvn', 'test'])
    expect(result).toContain('BUILD SUCCESS')
  })

  it('drops download lines in test run', () => {
    const out = '[INFO] Downloading: https://repo1.maven.org/foo.jar\n[INFO] Tests run: 5, Failures: 0\n[INFO] BUILD SUCCESS\n'
    const result = apply(f, out, '', 0, ['mvn', 'test'])
    expect(result).not.toContain('Downloading:')
    expect(result).toContain('Tests run:')
  })

  it('on failure: extracts ERROR lines', () => {
    const out = '[INFO] Compiling\n[ERROR] Failed to execute: NullPointerException\n[INFO] BUILD FAILURE\n'
    const result = apply(f, out, '', 1, ['mvn', 'package'])
    expect(result).toContain('[ERROR] Failed to execute')
  })

  // PROVENANCE FORMAT-DERIVED: the layout (plain exception, frame and Caused by lines between [ERROR] lines) follows Maven Surefire's console report, https://maven.apache.org/surefire/maven-surefire-plugin/examples/junit.html ; the class names are made up.
  it('on failure: keeps exception, frame and Caused by lines in order', () => {
    const lines = [
      '[INFO] Running com.acme.OrderTest',
      '[ERROR] Tests run: 2, Failures: 1, Errors: 0, Skipped: 0, Time elapsed: 0.1 s <<< FAILURE! - in com.acme.OrderTest',
      'java.lang.AssertionError: expected:<3> but was:<4>',
      '\tat org.junit.Assert.fail(Assert.java:89)',
      '\tat com.acme.OrderTest.total(OrderTest.java:41)',
      'Caused by: java.io.IOException: disk full',
      '\t... 12 more',
      '[INFO] BUILD FAILURE',
    ]
    for (let i = 0; i < 40; i++) lines.splice(lines.length - 1, 0, `[INFO] chatter ${i}`)
    const result = apply(f, lines.join('\n') + '\n', '', 1, ['mvn', 'test'])
    const at = (s: string) => result.indexOf(s)
    for (const s of ['java.lang.AssertionError', 'OrderTest.java:41', 'Caused by: java.io.IOException: disk full', '... 12 more']) expect(at(s), s).toBeGreaterThan(-1)
    expect(at('AssertionError')).toBeLessThan(at('OrderTest.java:41'))
    expect(at('OrderTest.java:41')).toBeLessThan(at('Caused by'))
    expect(result).toContain('BUILD FAILURE')
  })
})

// --------------------------------------------------------------------------- AntFilter ---------------------------------------------------------------------------

describe('AntFilter', () => {
  const f = new AntFilter()

  it('matches ant', () => expect(f.matches(['ant', 'compile'])).toBe(true))
  it('does not match gradle', () => expect(f.matches(['gradle'])).toBe(false))

  it('collapses echo/mkdir/copy tasks', () => {
    const out = '    [echo] message1\n    [echo] message2\n    [mkdir] Created dir: target\n    [copy] Copying 5 files\nBUILD SUCCESSFUL\n'
    const result = apply(f, out, '', 0, ['ant'])
    expect(result).not.toContain('[echo] message1')
    expect(result).toContain('BUILD SUCCESSFUL')
    expect(result).toContain('×')
  })

  it('keeps javac error lines', () => {
    const out = '    [javac] error: cannot find symbol\nBUILD FAILED\n'
    const result = apply(f, out, '', 1, ['ant'])
    expect(result).toContain('[javac] error: cannot find symbol')
    expect(result).toContain('BUILD FAILED')
  })
})

// --------------------------------------------------------------------------- BazelFilter ---------------------------------------------------------------------------

describe('BazelFilter', () => {
  const f = new BazelFilter()

  it('matches bazel', () => expect(f.matches(['bazel', 'build', '//...'])).toBe(true))
  it('matches bazelisk', () => expect(f.matches(['bazelisk', 'test'])).toBe(true))

  it('collapses INFO: From Compiling', () => {
    const out = Array.from({ length: 15 }, (_, i) => `INFO: From Compiling src/foo_${i}.cc:`).join('\n') + '\nINFO: Build completed successfully\n'
    const result = apply(f, out, '', 0, ['bazel', 'build'])
    expect(result).not.toContain('INFO: From Compiling src/foo_0.cc')
    expect(result).toContain('collapsed 15')
    expect(result).toContain('Build completed successfully')
  })

  it('keeps FAILED test targets', () => {
    const out = '  PASSED: //foo:test (3s)\n  FAILED: //bar:test (2s)\nElapsed time: 10.5s\n'
    const result = apply(f, out, '', 1, ['bazel', 'test'])
    expect(result).toContain('FAILED: //bar:test')
    expect(result).not.toContain('PASSED: //foo')
    expect(result).toContain('collapsed 1 PASSED')
  })
})

// --------------------------------------------------------------------------- MesonFilter ---------------------------------------------------------------------------

describe('MesonFilter', () => {
  const f = new MesonFilter()

  it('matches meson', () => expect(f.matches(['meson', 'setup', 'builddir'])).toBe(true))
  it('does not match make', () => expect(f.matches(['make'])).toBe(false))

  it('keeps project metadata', () => {
    const out = 'The Meson build system\nVersion: 1.3.0\nProject name: myproject\nProject version: 2.0\nBuild targets in project: 3\n'
    const result = apply(f, out, '', 0, ['meson', 'setup', 'builddir'])
    expect(result).toContain('The Meson build system')
    expect(result).toContain('Project name: myproject')
  })

  it('collapses [N/M] Compiling progress lines', () => {
    const out = Array.from({ length: 50 }, (_, i) => `[${i + 1}/50] Compiling C++ file src/foo_${i}.cpp`).join('\n') + '\n'
    const result = apply(f, out, '', 0, ['meson', 'compile', '-C', 'builddir'])
    expect(result).not.toContain('[1/50] Compiling')
    expect(result).toContain('collapsed 50')
  })

  it('keeps [N/M] Linking lines', () => {
    const out = '[48/50] Compiling C++ foo.cpp\n[50/50] Linking target myapp\n'
    const result = apply(f, out, '', 0, ['meson', 'compile', '-C', 'builddir'])
    expect(result).toContain('[50/50] Linking')
  })

  it('drops dependency probe lines', () => {
    const out = "Dependency zlib found: YES 1.2.11\nDependency libpng found: NO\nProject name: myproject\n"
    const result = apply(f, out, '', 0, ['meson', 'setup', 'builddir'])
    expect(result).not.toContain('Dependency zlib')
    expect(result).toContain('collapsed')
  })

  // FORMAT-DERIVED: `Found ninja-1.11.1 at /usr/bin/ninja` and `Found pkg-config: /usr/bin/pkg-config (0.29.2)` are the tool-discovery lines `meson setup` prints, as documented in the Meson manual's "Running Meson" sample setup output. Cited from that reference rather than from this filter's own regex.
  it('discloses the count of suppressed tool-discovery lines instead of dropping them silently', () => {
    const out = 'Found ninja-1.11.1 at /usr/bin/ninja\nFound pkg-config: /usr/bin/pkg-config (0.29.2)\nFound CMake: /usr/bin/cmake (3.27.4)\nProject name: myproject\n'
    const result = apply(f, out, '', 0, ['meson', 'setup', 'builddir'])
    expect(result).toContain('Project name: myproject')
    expect(result).not.toContain('/usr/bin/ninja')
    expect(result).toContain('suppressed 2 "Found <tool>" discovery lines')
    // Must not over-count: `Found CMake:` is capitalised differently and is not one of the three matched tools, so it stays in the output rather than being counted as dropped.
    expect(result).toContain('Found CMake')
  })

  it('passthrough on non-zero exit (errorPassthrough=true)', () => {
    const out = 'meson.build:5:0: ERROR: Dependency "openssl" not found\n'
    const result = apply(f, out, '', 1, ['meson', 'setup', 'builddir'])
    expect(result).toContain('ERROR: Dependency "openssl" not found')
  })
})

// --------------------------------------------------------------------------- MSBuildFilter ---------------------------------------------------------------------------

describe('MSBuildFilter', () => {
  const f = new MSBuildFilter()

  it('matches msbuild', () => expect(f.matches(['msbuild', 'solution.sln'])).toBe(true))
  it('matches msbuild.exe', () => expect(f.matches(['C:/Program Files/msbuild.exe'])).toBe(true))
  it('does not match cmake', () => expect(f.matches(['cmake'])).toBe(false))

  it('keeps error lines', () => {
    const out = 'foo.cs(10,5): error CS0103: name does not exist\nBuild succeeded.\n'
    const result = apply(f, out, '', 1, ['msbuild'])
    expect(result).toContain('error CS0103')
  })

  it('deduplicates warnings by exact file+line+code repeat', () => {
    // Genuinely the same diagnostic, e.g. re-emitted for each of several build targets.
    const lines = Array.from({ length: 5 }, () => 'foo.cs(1,1): warning CS0649: field unused')
    const out = lines.join('\n') + '\n'
    const result = apply(f, out, '', 0, ['msbuild'])
    // Only first occurrence of CS0649 is kept
    const warningMatches = result.match(/warning CS0649/g) ?? []
    expect(warningMatches.length).toBe(1)
    expect(result).toContain('collapsed 4 duplicate warning')
  })

  // Regression: the dedup key was file path + code only, omitting the line number, so distinct warnings of the same code on different lines of the same file were wrongly collapsed even though the code's own comment states "same code in different files/lines is distinct".
  it('preserves the same warning code on distinct lines of the same file', () => {
    const lines = Array.from({ length: 5 }, (_, i) => `foo.cs(${i},1): warning CS0649: field unused`)
    const out = lines.join('\n') + '\n'
    const result = apply(f, out, '', 0, ['msbuild'])
    const warningMatches = result.match(/warning CS0649/g) ?? []
    expect(warningMatches.length).toBe(5)
    expect(result).not.toContain('collapsed')
  })

  it('collapses Copy task lines', () => {
    const out = '  Copy\n  Copy\n  Copy\n  CopyFilesToOutputDirectory\nBuild succeeded.\n'
    const result = apply(f, out, '', 0, ['msbuild'])
    expect(result).not.toContain('  Copy\n  Copy')
    expect(result).toContain('collapsed')
  })

  it('preserves the same warning code from distinct files', () => {
    const out = [
      'Foo.cs(10,5): warning CS0168: The variable \'x\' is declared but never used',
      'Bar.cs(22,9): warning CS0168: The variable \'y\' is declared but never used',
      'Baz.cs(3,1): warning CS0168: The variable \'z\' is declared but never used',
      'Build succeeded.',
    ].join('\n') + '\n'
    const result = apply(f, out, '', 0, ['msbuild'])
    // All three distinct files' warnings must survive, even though they share a code
    expect(result).toContain('Foo.cs(10,5)')
    expect(result).toContain('Bar.cs(22,9)')
    expect(result).toContain('Baz.cs(3,1)')
    const warningMatches = result.match(/warning CS0168/g) ?? []
    expect(warningMatches.length).toBe(3)
  })

  // Regression: the dedup key was file path + line + code, omitting the column, so two genuinely distinct warnings sharing a file, line, and code (e.g. two unused-parameter warnings on the same declaration line) were wrongly collapsed into one, silently dropping a real diagnostic.
  it('preserves the same warning code+line but distinct columns', () => {
    const out = [
      'Foo.cs(10,5): warning CS0168: The variable \'x\' is declared but never used',
      'Foo.cs(10,20): warning CS0168: The variable \'y\' is declared but never used',
      'Build succeeded.',
    ].join('\n') + '\n'
    const result = apply(f, out, '', 0, ['msbuild'])
    expect(result).toContain('Foo.cs(10,5)')
    expect(result).toContain('Foo.cs(10,20)')
    const warningMatches = result.match(/warning CS0168/g) ?? []
    expect(warningMatches.length).toBe(2)
    expect(result).not.toContain('collapsed')
  })
})

// --------------------------------------------------------------------------- DotnetFilter ---------------------------------------------------------------------------

describe('DotnetFilter', () => {
  const f = new DotnetFilter()

  it('matches dotnet', () => expect(f.matches(['dotnet', 'build'])).toBe(true))
  it('does not match dotnet-script', () => expect(f.matches(['dotnet-script'])).toBe(false))

  it('drops restore progress lines', () => {
    const out = 'Restoring packages for /src/foo.csproj\nInstalling Microsoft.Extensions.Logging 7.0.0\nRestore succeeded.\n'
    const result = apply(f, out, '', 0, ['dotnet', 'restore'])
    expect(result).not.toContain('Restoring packages')
    expect(result).not.toContain('Installing Microsoft')
  })

  it('collapses passed tests', () => {
    const out = Array.from({ length: 20 }, (_, i) => `  Passed Test_${i}`).join('\n') + '\nTest Run Successful.\n'
    const result = apply(f, out, '', 0, ['dotnet', 'test'])
    expect(result).not.toContain('  Passed Test_0')
    expect(result).toContain('Test Run Successful')
  })

  it('keeps failed test blocks', () => {
    const out = '  Failed TestFoo\n    Expected: 1\n    But was: 2\nTest Run Failed.\n'
    const result = apply(f, out, '', 1, ['dotnet', 'test'])
    expect(result).toContain('Failed TestFoo')
    expect(result).toContain('Expected: 1')
  })

  it('drops MSBuild noise and test runner banners during test', () => {
    const out = [
      'Determining projects to restore...',
      'All projects are up-to-date for restore.',
      '  MyProject -> /bin/Debug/net8.0/MyProject.dll',
      'Microsoft (R) Test Execution Command Line Tool Version 17.10.0',
      'Copyright (c) Microsoft Corporation.  All rights reserved.',
      'Starting test execution, please wait...',
      'A total of 1 test files matched the specified pattern.',
      '  Passed Test1',
      '  Passed Test2',
      'Passed!  - Failed: 0, Passed: 2, Skipped: 0, Total: 2, Duration: 50 ms - MyProject.dll (net8.0)',
    ].join('\n')
    const result = apply(f, out, '', 0, ['dotnet', 'test'])
    expect(result).not.toContain('Determining projects')
    expect(result).not.toContain('Microsoft (R) Test Execution')
    expect(result).not.toContain('Starting test execution')
    expect(result).not.toContain('  Passed Test1')
    expect(result).toContain('Passed!  - Failed: 0')
  })

  it('collapses "Build succeeded." repetitions to last', () => {
    const out = 'Build succeeded.\nBuild succeeded.\nBuild succeeded.\n'
    const result = apply(f, out, '', 0, ['dotnet', 'build'])
    const matches = result.match(/Build succeeded\./g) ?? []
    expect(matches.length).toBe(1)
  })
})

// --------------------------------------------------------------------------- SbtFilter ---------------------------------------------------------------------------

describe('SbtFilter', () => {
  const f = new SbtFilter()

  it('matches sbt', () => expect(f.matches(['sbt', 'compile'])).toBe(true))
  it('does not match gradle', () => expect(f.matches(['gradle'])).toBe(false))

  it('collapses [info] loading noise', () => {
    const out = Array.from({ length: 20 }, (_, i) => `[info] Loading project definition from /tmp/build${i}`).join('\n') + '\n[info] Compiling 3 Scala sources\n'
    const result = apply(f, out, '', 0, ['sbt', 'compile'])
    expect(result).not.toContain('Loading project definition')
    expect(result).toContain('[info] Compiling 3 Scala sources')
    expect(result).toContain('collapsed 20')
  })

  it('keeps [error] lines', () => {
    const out = '[error] /src/Foo.scala:5:3: not found: value x\n[success] Total time: 2 s\n'
    const result = apply(f, out, '', 1, ['sbt', 'compile'])
    expect(result).toContain('[error] /src/Foo.scala')
  })

  it('collapses verbose passing test lines', () => {
    const out = Array.from({ length: 10 }, (_, i) => `[info]   - test ${i} should work`).join('\n') + '\n[info] Tests: succeeded 10, failed 0\n'
    const result = apply(f, out, '', 0, ['sbt', 'test'])
    expect(result).not.toContain('- test 0 should work')
    expect(result).toContain('Tests: succeeded')
  })

  it('limits [warn] lines per category', () => {
    // same warning repeated 10 times
    const out = Array.from({ length: 10 }, () => '[warn] deprecation warning: use new API').join('\n') + '\n'
    const result = apply(f, out, '', 0, ['sbt', 'compile'])
    const matches = result.match(/deprecation warning/g) ?? []
    expect(matches.length).toBeLessThanOrEqual(5)
    expect(result).toContain('collapsed')
  })

  // Regression: the dedup key was truncated to the first 60 characters of each [warn] line, so distinct warnings sharing a long common file-path prefix collided and one was silently dropped as a false "repeat".
  it('does not drop a distinct [warn] line that shares its first 60 characters with another', () => {
    const longPrefix = '/home/ci/workspace/very-long-monorepo-name-example/backend-service/src/main/scala/com/example/app/service/OrderService.scala'
    const lines = Array.from({ length: 6 }, (_, i) => `[warn] ${longPrefix}:${100 + i}:5: distinct warning message number ${i}`)
    const out = lines.join('\n') + '\n'
    const result = apply(f, out, '', 0, ['sbt', 'compile'])
    for (let i = 0; i < 6; i++) {
      expect(result).toContain(`distinct warning message number ${i}`)
    }
  })
})

// --------------------------------------------------------------------------- JavacFilter ---------------------------------------------------------------------------

describe('JavacFilter', () => {
  const f = new JavacFilter()

  it('matches javac', () => expect(f.matches(['javac', 'Foo.java'])).toBe(true))
  it('does not match java', () => expect(f.matches(['java', '-jar', 'foo.jar'])).toBe(false))

  it('collapses Note: unchecked warnings', () => {
    const out = Array.from({ length: 5 }, (_, i) => `Note: Foo${i}.java uses unchecked or unsafe operations.`).join('\n') + '\n'
    const result = apply(f, out, '', 0, ['javac', 'Foo.java'])
    expect(result).not.toContain('Note: Foo0.java')
    expect(result).toContain('collapsed 5')
  })

  it('keeps error diagnostic blocks', () => {
    const out = 'Foo.java:10: error: cannot find symbol\n    bar();\n    ^\n1 error\n'
    const result = apply(f, out, '', 1, ['javac', 'Foo.java'])
    expect(result).toContain('error: cannot find symbol')
    expect(result).toContain('    bar();')
    expect(result).toContain('    ^')
    expect(result).toContain('1 error')
  })

  it('drops Note: Recompile summary', () => {
    const out = 'Note: Foo.java uses unchecked operations.\nNote: Recompile with -Xlint:unchecked for details.\n'
    const result = apply(f, out, '', 0, ['javac', 'Foo.java'])
    expect(result).not.toContain('Recompile with')
  })
})

// --------------------------------------------------------------------------- CargoFilter ---------------------------------------------------------------------------

describe('CargoFilter', () => {
  const f = new CargoFilter()

  it('matches cargo build', () => expect(f.matches(['cargo', 'build'])).toBe(true))
  it('matches cargo test', () => expect(f.matches(['cargo', 'test'])).toBe(true))
  it('matches cargo clippy', () => expect(f.matches(['cargo', 'clippy'])).toBe(true))
  it('does not match cargo wrong binary', () => expect(f.matches(['go', 'build'])).toBe(false))

  it('collapses many Compiling lines', () => {
    const stderr = Array.from({ length: 20 }, (_, i) => `   Compiling crate-${i} v0.1.0`).join('\n') + '\n    Finished dev in 5s\n'
    const result = apply(f, '', stderr, 0, ['cargo', 'build'])
    expect(result).not.toContain('Compiling crate-0')
    expect(result).toContain('[compiling 20 crates')
  })

  it('keeps short compile list verbatim', () => {
    const stderr = '   Compiling foo v0.1.0\n   Compiling bar v0.1.0\n    Finished dev in 1s\n'
    const result = apply(f, '', stderr, 0, ['cargo', 'build'])
    expect(result).toContain('Compiling foo')
    expect(result).toContain('Compiling bar')
  })

  it('keeps error diagnostics', () => {
    const stderr = 'error[E0308]: mismatched types\n  --> src/lib.rs:5:9\n'
    const result = apply(f, '', stderr, 1, ['cargo', 'build'])
    expect(result).toContain('error[E0308]')
  })

  // FORMAT-DERIVED: cargo's status lines are a verb right-aligned in 12 columns, then the package and version (cargo src/cargo/ops/cargo_generate_lockfile.rs print_lockfile_generation_changes: Updating, Adding, Removing, Downgrading).
  it('keeps the lines of cargo update that say which package moved to which version', () => {
    const stderr = [
      '    Updating crates.io index',
      '     Locking 4 packages to latest compatible versions',
      '    Updating serde v1.0.100 -> v1.0.200',
      '      Adding newdep v0.3.0',
      '    Removing olddep v0.2.0',
      '  Downgrading baz v1.2.0 -> v1.1.0',
      '    Updating git repository `https://github.com/a/b`',
    ].join('\n')
    const result = apply(f, '', stderr, 0, ['cargo', 'update'])
    expect(result).toContain('Updating serde v1.0.100 -> v1.0.200')
    expect(result).toContain('Adding newdep v0.3.0')
    expect(result).toContain('Removing olddep v0.2.0')
    expect(result).toContain('Downgrading baz v1.2.0 -> v1.1.0')
    expect(result).toContain('Locking 4 packages')
    expect(result).not.toContain('Updating crates.io index')
  })

  it('still drops the Updating progress lines of a build', () => {
    const stderr = '    Updating crates.io index\n    Updating git repository `https://github.com/a/b`\n   Compiling my-project v0.1.0\n    Finished dev in 3s\n'
    const result = apply(f, '', stderr, 0, ['cargo', 'build'])
    expect(result).not.toContain('Updating crates.io index')
    expect(result).not.toContain('Updating git repository')
  })

  it('drops Downloading/Downloaded progress', () => {
    const stderr = '   Downloaded serde v1.0.197\n   Downloading tokio v1.36.0\n   Compiling my-project v0.1.0\n    Finished dev in 3s\n'
    const result = apply(f, '', stderr, 0, ['cargo', 'build'])
    expect(result).not.toContain('Downloaded serde')
    expect(result).not.toContain('Downloading tokio')
    expect(result).toContain('Compiling my-project')
  })

  it('cargo test: injects [N tests passed] summary', () => {
    const stdout = 'running 5 tests\ntest foo::test1 ... ok\ntest foo::test2 ... ok\ntest foo::test3 ... ok\ntest result: ok. 3 passed; 0 failed\n'
    const result = apply(f, stdout, '', 0, ['cargo', 'test'])
    expect(result).toContain('[3 tests passed]')
    expect(result).not.toContain('test foo::test1 ... ok')
  })

  it('cargo test: keeps FAILED test lines', () => {
    const stdout = 'running 2 tests\ntest bar::test1 ... ok\ntest bar::test2 ... FAILED\ntest result: FAILED. 1 passed; 1 failed\n'
    const result = apply(f, stdout, '', 1, ['cargo', 'test'])
    expect(result).toContain('test bar::test2 ... FAILED')
    expect(result).not.toContain('test bar::test1 ... ok')
  })

  // Regression: the [N tests passed] summary was only flushed on a new "running N tests" header or at the very end of the loop, never before a FAILED/test-result line -- so passes that happened chronologically before a failure were reported AFTER it in the compressed output, misleadingly reading as if more tests passed after the run already reported FAILED.
  it('cargo test: flushes the pass-count summary before a FAILED line, not after', () => {
    const stdout = [
      'running 4 tests',
      'test foo ... ok',
      'test bar ... ok',
      'test baz ... FAILED',
      'test qux ... ok',
      'test result: FAILED. 3 passed; 1 failed',
    ].join('\n')
    const result = apply(f, stdout, '', 1, ['cargo', 'test'])
    const passIdx = result.indexOf('[2 tests passed]')
    const failIdx = result.indexOf('test baz ... FAILED')
    expect(passIdx).toBeGreaterThan(-1)
    expect(passIdx).toBeLessThan(failIdx)
  })

  // Regression: _compressBench used `runnerHeaderCount > 1` to decide whether to keep a "running N tests" header line, which drops the *first* occurrence (the common case: a single bench binary emits exactly one such header) and only keeps repeats -- the inverse of the "keep first occurrence, drop dupes" idiom used elsewhere in this file (e.g. MSBUILD_BUILD_STARTED_RE's `buildStartedCount === 0`). The header is useful context (how many benchmarks ran) and must not be silently dropped for the single-binary case.
  it('cargo bench: keeps the running-N-tests header for a single bench binary', () => {
    const stdout = 'running 3 tests\ntest bench_add ... bench:  12 ns/iter (+/- 3)\ntest bench_sub ... bench:  10 ns/iter (+/- 2)\ntest result: ok. 0 passed; 0 failed; 3 measured\n'
    const result = apply(f, stdout, '', 0, ['cargo', 'bench'])
    expect(result).toContain('running 3 tests')
  })

  it('significant compression on large cargo build', () => {
    const stderrLines = [
      ...Array.from({ length: 30 }, (_, i) => `   Downloaded crate-${i} v1.0.0`),
      ...Array.from({ length: 30 }, (_, i) => `   Compiling crate-${i} v1.0.0`),
      '    Finished dev [unoptimized + debuginfo] target(s) in 45.0s',
    ]
    const stderr = stderrLines.join('\n')
    const result = apply(f, '', stderr, 0, ['cargo', 'build'])
    expect(result.length).toBeLessThan(stderr.length * 0.5)
  })
})

// --------------------------------------------------------------------------- GoFilter ---------------------------------------------------------------------------

describe('GoFilter', () => {
  const f = new GoFilter()

  it('matches go build', () => expect(f.matches(['go', 'build', './...'])).toBe(true))
  it('matches go get', () => expect(f.matches(['go', 'get', 'github.com/foo/bar'])).toBe(true))
  it('matches go mod', () => expect(f.matches(['go', 'mod', 'tidy'])).toBe(true))
  it('does NOT match go test', () => expect(f.matches(['go', 'test', './...'])).toBe(false))
  it('does not match cargo', () => expect(f.matches(['cargo', 'build'])).toBe(false))

  it('drops # pkg/path header lines on go build', () => {
    const stderr = '# main\nmain.go:5:3: undefined: foo\n'
    const result = apply(f, '', stderr, 1, ['go', 'build', './...'])
    expect(result).not.toContain('# main\n')
    expect(result).toContain('undefined: foo')
  })

  it('collapses go: downloading lines', () => {
    const stdout = Array.from({ length: 20 }, (_, i) => `go: downloading github.com/foo/bar-${i} v1.0.0`).join('\n') + '\n'
    const result = apply(f, stdout, '', 0, ['go', 'get', 'github.com/foo/...'])
    expect(result).not.toContain('go: downloading github.com')
    expect(result).toContain('collapsed 20')
  })

  it('drops go: vet progress lines', () => {
    const stdout = 'go: vet ./...\n'
    const result = apply(f, stdout, '', 0, ['go', 'vet', './...'])
    expect(result).not.toContain('go: vet')
  })
})

// --------------------------------------------------------------------------- NxFilter ---------------------------------------------------------------------------

describe('NxFilter', () => {
  const f = new NxFilter()

  it('matches nx run', () => expect(f.matches(['nx', 'run', 'app:build'])).toBe(true))
  it('matches npx nx run', () => expect(f.matches(['npx', 'nx', 'run', 'app:build'])).toBe(true))
  it('matches pnpx nx', () => expect(f.matches(['pnpx', 'nx', 'build'])).toBe(true))
  it('does not match npx without nx', () => expect(f.matches(['npx', 'jest'])).toBe(false))

  it('collapses cache-hit lines', () => {
    const out = '> nx run app:build  [existing outputs match the cache, left as is]\ncache hit\nNX   Successfully ran target build\n'
    const result = apply(f, out, '', 0, ['nx', 'run', 'app:build'])
    expect(result).not.toContain('existing outputs match')
    expect(result).toContain('Successfully ran target build')
  })

  // FORMAT-DERIVED: `> nx run <project>:<target>` is the task header Nx prints above each task's output, as shown in the Nx documentation's "Run Tasks" guide sample terminal output. Cited from that reference rather than from this filter's own regex.
  it('discloses the count of dropped task headers on a green run', () => {
    const out = ['> nx run app:build', 'built app', '> nx run lib:build', 'built lib', 'NX   Successfully ran target build for 2 projects'].join('\n') + '\n'
    const result = apply(f, out, '', 0, ['nx', 'run-many', '--target=build'])
    expect(result).not.toContain('> nx run app:build')
    expect(result).toContain('dropped 2 task header lines')
    // Loss direction: the task output and the summary both survive the drop.
    expect(result).toContain('built app')
    expect(result).toContain('built lib')
    expect(result).toContain('Successfully ran target build')
  })

  it('discloses only the task headers past the sample cap on a red run', () => {
    const out = Array.from({ length: 8 }, (_, i) => `> nx run pkg${i}:build`).join('\n') + '\nNX   Failed\n'
    const result = apply(f, out, '', 1, ['nx', 'run-many', '--target=build'])
    expect(result).toContain('> nx run pkg0:build')
    expect(result).toContain('> nx run pkg4:build')
    expect(result).not.toContain('> nx run pkg5:build')
    expect(result).toContain('dropped 3 task header lines')
  })

  it('keeps summary lines', () => {
    const out = 'NX   Successfully ran target build for 3 projects\n'
    const result = apply(f, out, '', 0, ['nx', 'run-many', '--target=build'])
    expect(result).toContain('Successfully ran target build')
  })
})

// --------------------------------------------------------------------------- LernaFilter ---------------------------------------------------------------------------

describe('LernaFilter', () => {
  const f = new LernaFilter()

  it('matches lerna', () => expect(f.matches(['lerna', 'run', 'build'])).toBe(true))
  it('does not match npm', () => expect(f.matches(['npm'])).toBe(false))

  it('drops verbose and notice lines', () => {
    const out = 'lerna verb lifecycle @foo/bar~preinstall\nlerna notice cli v7.0.0\nlerna success done\n'
    const result = apply(f, out, '', 0, ['lerna', 'run', 'build'])
    expect(result).not.toContain('verb lifecycle')
    expect(result).not.toContain('notice cli')
    expect(result).toContain('lerna success done')
  })

  it('samples first 5 ran-npm-script lines and notes overflow', () => {
    const out = Array.from({ length: 10 }, (_, i) => `lerna info run Ran npm script 'build' in '@scope/pkg${i}'`).join('\n') + '\nlerna success done\n'
    const result = apply(f, out, '', 0, ['lerna', 'run', 'build'])
    // Should contain note about extra
    expect(result).toContain('…and 5 more')
    // And should NOT contain all 10 ran lines
    const matches = result.match(/Ran npm script/g) ?? []
    expect(matches.length).toBeLessThanOrEqual(5)
  })
})

// --------------------------------------------------------------------------- TurboFilter ---------------------------------------------------------------------------

describe('TurboFilter', () => {
  const f = new TurboFilter()

  it('matches turbo', () => expect(f.matches(['turbo', 'run', 'build'])).toBe(true))
  it('matches npx turbo', () => expect(f.matches(['npx', 'turbo', 'run', 'build'])).toBe(true))
  it('does not match npx jest', () => expect(f.matches(['npx', 'jest'])).toBe(false))

  it('collapses cache-hit tasks', () => {
    const out = '• Packages in scope: all\n• Running build\napp:build  cache hit, replaying logs e1a2b3c4\nTasks:    1 successful, 0 failed\n'
    const result = apply(f, out, '', 0, ['turbo', 'run', 'build'])
    expect(result).not.toContain('cache hit, replaying')
    expect(result).toContain('Tasks:    1 successful')
    expect(result).toContain('collapsed 1 cache-hit task')
  })

  it('keeps summary and scope lines', () => {
    const out = '• Packages in scope: app, lib\n• Running test\nTasks:    2 successful, 0 failed\nTime:    3.5s\n'
    const result = apply(f, out, '', 0, ['turbo', 'run', 'test'])
    expect(result).toContain('Packages in scope')
    expect(result).toContain('Tasks:    2 successful')
  })

  // PROVENANCE: FORMAT-DERIVED. The third run in vercel/turborepo v2.3.0 turborepo-tests/integration/tests/run-logging/log-prefix.t, with prysk's two-space indent removed and its `Time:\s*[\.0-9]+m?s` line instantiated; ExecutionSummary::print (crates/turborepo-lib/src/run/summary/execution.rs at v2.0.0, crates/turborepo-run-summary/src/execution.rs at v2.11.4) pads each label to the longest one.
  it('keeps the right-aligned run summary that follows a replayed cache hit', () => {
    const out = [
      '• Packages in scope: app-a',
      '• Running build in 1 packages',
      '• Remote caching disabled',
      'app-a:build: cache hit, replaying logs 612027951a2848ce',
      'app-a:build: ',
      'app-a:build: > build',
      'app-a:build: > echo build-app-a',
      'app-a:build: ',
      'app-a:build: build-app-a',
      '',
      ' Tasks:    1 successful, 1 total',
      'Cached:    1 cached, 1 total',
      '  Time:    41ms >>> FULL TURBO',
      '',
    ].join('\n')
    const lines = apply(f, out, '', 0, ['turbo', 'run', 'build']).split('\n')
    expect(lines).not.toContain('app-a:build: build-app-a')
    for (const mustKeep of [' Tasks:    1 successful, 1 total', 'Cached:    1 cached, 1 total', '  Time:    41ms >>> FULL TURBO']) {
      expect(lines).toContain(mustKeep)
    }
  })

  // PROVENANCE: FORMAT-DERIVED. Same prefix layout as the log-prefix.t run above (`<package>:<task>: ` before every line); turbo streams tasks concurrently, so lines of two tasks interleave. The interleaving and the task names are made up.
  it('decides per task: a cache hit hides only its own replayed lines, not another task\'s fresh output', () => {
    const out = [
      '• Running build in 2 packages',
      'app-a:build: cache hit, replaying logs 612027951a2848ce',
      'app-b:build: cache miss, executing 0a1b2c3d4e5f6071',
      'app-b:build: compiling src/index.ts',
      'app-a:build: replayed-a-line',
      'app-b:build: wrote dist/index.js (14 kB)',
      'app-a:build: another-replayed-a-line',
      ' Tasks:    2 successful, 2 total',
    ].join('\n')
    const lines = apply(f, out, '', 0, ['turbo', 'run', 'build']).split('\n')
    expect(lines).toContain('app-b:build: compiling src/index.ts')
    expect(lines).toContain('app-b:build: wrote dist/index.js (14 kB)')
    expect(lines).not.toContain('app-a:build: replayed-a-line')
    expect(lines).not.toContain('app-a:build: another-replayed-a-line')
  })
})

// --------------------------------------------------------------------------- WebpackFilter ---------------------------------------------------------------------------

describe('WebpackFilter', () => {
  const f = new WebpackFilter()

  it('matches webpack', () => expect(f.matches(['webpack'])).toBe(true))
  it('matches webpack-cli', () => expect(f.matches(['webpack-cli', '--config', 'webpack.config.js'])).toBe(true))
  it('matches vite build', () => expect(f.matches(['vite', 'build'])).toBe(true))
  it('does NOT match vite serve', () => expect(f.matches(['vite', 'serve'])).toBe(false))
  it('matches npx webpack', () => expect(f.matches(['npx', 'webpack', '--mode', 'production'])).toBe(true))
  it('matches esbuild', () => expect(f.matches(['esbuild', 'src/index.ts'])).toBe(true))

  it('collapses node_modules module lines in webpack output', () => {
    const out = './node_modules/ path section\n  ./node_modules/lodash/lodash.js 531 KiB [built]\n  ./node_modules/react/index.js 100 KiB\n  + 100 modules\nHash: abc123\n'
    const result = apply(f, out, '', 0, ['webpack'])
    expect(result).not.toContain('./node_modules/lodash')
    expect(result).toContain('Hash: abc123')
  })

  it('collapses Vite progress lines', () => {
    const out = 'vite v5.0.0 building for production...\ntransforming (100) src/components/Foo.vue\nrendering chunks (50) src/App.vue\ncomputing gzip size (100)\ndist/index.html  0.45 kB\n'
    const result = apply(f, out, '', 0, ['vite', 'build'])
    expect(result).not.toContain('transforming (100)')
    expect(result).not.toContain('rendering chunks')
    expect(result).toContain('dist/index.html')
    expect(result).toContain('collapsed')
  })
})

// --------------------------------------------------------------------------- BUILD_FILTERS completeness ---------------------------------------------------------------------------

describe('BUILD_FILTERS registry', () => {
  it('has 17 entries', () => {
    expect(BUILD_FILTERS).toHaveLength(17)
  })

  it('includes all expected filter names', () => {
    const names = new Set(BUILD_FILTERS.map(f => f.name))
    const expected = [
      'cargo', 'go', 'make', 'cmake', 'gradle', 'maven', 'ant', 'bazel',
      'meson', 'msbuild', 'dotnet', 'sbt', 'javac', 'nx', 'lerna', 'turbo', 'webpack',
    ]
    for (const name of expected) {
      expect(names.has(name), `missing filter: ${name}`).toBe(true)
    }
  })

  it('selectFilter resolves make', () => {
    const f = selectFilter(['make', 'all'])
    expect(f?.name).toBe('make')
  })

  it('selectFilter resolves cmake', () => {
    const f = selectFilter(['cmake', '--build', '.'])
    expect(f?.name).toBe('cmake')
  })

  it('selectFilter resolves gradle', () => {
    const f = selectFilter(['./gradlew', 'build'])
    expect(f?.name).toBe('gradle')
  })

  it('selectFilter dispatches bare gradle to GradleFilter, not MakeFilter', () => {
    const f = selectFilter(['gradle', 'build'])
    expect(f?.name).toBe('gradle')
  })

  it('selectFilter dispatches bare mvn to MavenFilter, not MakeFilter', () => {
    const f = selectFilter(['mvn', 'test'])
    expect(f?.name).toBe('maven')
  })

  it('selectFilter dispatches bare bazel to BazelFilter, not MakeFilter', () => {
    const f = selectFilter(['bazel', 'build', '//...'])
    expect(f?.name).toBe('bazel')
  })

  it('selectFilter resolves cargo', () => {
    const f = selectFilter(['cargo', 'build'])
    expect(f?.name).toBe('cargo')
  })

  it('selectFilter resolves webpack', () => {
    const f = selectFilter(['webpack', '--mode', 'production'])
    expect(f?.name).toBe('webpack')
  })
})
