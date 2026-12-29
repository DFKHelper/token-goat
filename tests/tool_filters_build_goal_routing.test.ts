// Maven, Gradle and Cargo are routed by the goal, task or subcommand they really run, not by the first word that is not a flag.

import { describe, expect, it } from 'vitest'

import { CargoFilter } from '../src/tool_filters/build.js'
import { GradleFilter, MavenFilter } from '../src/tool_filters/build_jvm.js'

// PROVENANCE FORMAT-DERIVED: Maven's console layout ([INFO] banner lines, `Tests run:` summary, [WARNING] lines, `BUILD SUCCESS`) from https://maven.apache.org/surefire/maven-surefire-plugin/ and Maven's standard logger; no real capture is at hand.
function mavenRun(): string {
  const noise = Array.from({ length: 40 }, (_, i) => `[INFO] Copying resource ${i} to target/classes`)
  return [
    '[INFO] Scanning for projects...',
    '[INFO] --- maven-clean-plugin:3.2.0:clean (default-clean) @ demo ---',
    ...noise.slice(0, 20),
    '[WARNING] The POM for com.example:old:jar:1.0 is invalid, transitive dependencies are not added',
    ...noise.slice(20),
    '[INFO] Tests run: 12, Failures: 0, Errors: 0, Skipped: 1',
    ...noise.slice(0, 15),
    '[INFO] BUILD SUCCESS',
  ].join('\n')
}

describe('MavenFilter routing', () => {
  const keepsTotalsAndWarning = (argv: string[]): void => {
    const out = new MavenFilter().apply(mavenRun(), '', 0, argv).text
    expect(out).toContain('[INFO] Tests run: 12, Failures: 0, Errors: 0, Skipped: 1')
    expect(out).toContain('[WARNING] The POM for com.example:old:jar:1.0 is invalid, transitive dependencies are not added')
  }
  it('clean verify keeps the totals and the warning', () => keepsTotalsAndWarning(['mvn', 'clean', 'verify']))
  it('clean install keeps the totals and the warning', () => keepsTotalsAndWarning(['mvn', 'clean', 'install']))
  it('clean package keeps the totals and the warning', () => keepsTotalsAndWarning(['mvn', '-q', 'clean', 'package']))
  it('clean test keeps the totals and the warning', () => keepsTotalsAndWarning(['mvn', 'clean', 'test']))
  it('a leading option with a value does not hide the goal', () => keepsTotalsAndWarning(['mvn', '-pl', 'core', '-T', '4', 'clean', 'verify']))
  it('surefire:test counts as a test run', () => keepsTotalsAndWarning(['mvn', 'compile', 'surefire:test']))

  it('a profile named test is not the test goal', () => {
    const out = new MavenFilter().apply(mavenRun(), '', 0, ['mvn', '-P', 'test', 'clean']).text
    expect(out).toContain('elided by token-goat')
  })
  it('a goal word after -- is not a goal', () => {
    const out = new MavenFilter().apply(mavenRun(), '', 0, ['mvn', 'clean', '--', 'verify']).text
    expect(out).toContain('elided by token-goat')
  })
  it('a goal word inside a -D value is not a goal', () => {
    const out = new MavenFilter().apply(mavenRun(), '', 0, ['mvn', '-D', 'phase=verify', 'clean']).text
    expect(out).toContain('elided by token-goat')
  })

  const tree = Array.from({ length: 60 }, (_, i) => `[INFO] +- com.example:lib-${i}:jar:1.0:compile`).join('\n')
  it.each([
    [['mvn', 'dependency:tree']],
    [['mvn', 'clean', 'dependency:tree']],
    [['mvn', '-P', 'test', 'dependency:tree']],
    [['mvn', 'org.apache.maven.plugins:maven-dependency-plugin:3.6.0:tree']],
  ])('%j cuts a long dependency tree', (argv) => {
    const out = new MavenFilter().apply(tree, '', 0, argv).text
    expect(out).toContain('elided by token-goat')
    expect(out).not.toContain('lib-30:')
  })
})

describe('GradleFilter routing', () => {
  const f = new GradleFilter()
  it.each([
    [['gradle', 'clean', 'test']],
    [['gradle', '-p', 'sub', 'build']],
    [['gradle', '--console', 'plain', 'build']],
    [['./gradlew', ':app:test']],
    [['./gradlew', 'app:check']],
    [['gradle', 'build', '--tests', 'Foo']],
  ])('%j is matched', (argv) => expect(f.matches(argv)).toBe(true))
  it('a task word held in a flag value does not make an unknown task known', () => {
    expect(f.matches(['gradle', '-x', 'test', 'customTask'])).toBe(false)
  })
  it('an unknown task is still not matched', () => expect(f.matches(['gradle', 'unknownTask'])).toBe(false))

  const deps = Array.from({ length: 60 }, (_, i) => `+--- com.example:lib-${i}:1.0`).join('\n')
  it.each([
    [['gradle', 'clean', 'dependencies']],
    [['gradle', ':app:dependencies']],
    [['gradle', '--console', 'plain', 'dependencies']],
  ])('%j cuts a long dependency tree', (argv) => {
    const out = f.apply(deps, '', 0, argv).text
    expect(out).toContain('elided by token-goat')
    expect(out).not.toContain('lib-30:')
  })
  it('a dependencies word held in a -x value is not the task', () => {
    const out = f.apply(deps, '', 0, ['gradle', 'build', '-x', 'dependencies']).text
    expect(out).not.toContain('lines elided by token-goat]\n+--- com.example:lib-59')
  })
})

// PROVENANCE FORMAT-DERIVED: cargo's progress verbs and libtest's lines from https://doc.rust-lang.org/cargo/ and the libtest output format; `cargo +nightly` toolchain selection is rustup's, https://rust-lang.github.io/rustup/concepts/index.html.
const COMPILE_PROGRESS = [
  '   Compiling serde v1.0.200',
  '   Compiling regex v1.10.0',
  '   Compiling demo v0.1.0 (/work/demo)',
  '    Finished `test` profile [unoptimized + debuginfo] target(s) in 4.20s',
  '     Running unittests src/lib.rs (target/debug/deps/demo-abc)',
]

function libtestRun(failing: boolean): string {
  const passes = Array.from({ length: 40 }, (_, i) => `test tests::case_${i} ... ok`)
  return [
    'running 41 tests',
    ...passes.slice(0, 20),
    ...(failing ? ['test tests::broken ... FAILED'] : []),
    ...passes.slice(20),
    ...(failing ? ['', 'failures:', '', '---- tests::broken stdout ----', 'thread panicked at src/lib.rs:9:5:', 'assertion failed: left == right', '    Compiling in a test body is kept', '', 'failures:', '    tests::broken', ''] : ['']),
    `test result: ${failing ? 'FAILED. 40 passed; 1 failed' : 'ok. 40 passed; 0 failed'}; 0 ignored`,
  ].join('\n')
}

describe('CargoFilter routing', () => {
  it('+nightly is a toolchain, so cargo +nightly test still folds passing tests', () => {
    const out = new CargoFilter().apply(libtestRun(false), '', 0, ['cargo', '+nightly', 'test']).text
    expect(out).toContain('[40 tests passed]')
    expect(out).not.toContain('case_7 ... ok')
    expect(out).toContain('test result: ok. 40 passed; 0 failed; 0 ignored')
  })
  it('a value flag before the subcommand does not hide it', () => {
    const out = new CargoFilter().apply(libtestRun(false), '', 0, ['cargo', '--color', 'never', 'test']).text
    expect(out).toContain('[40 tests passed]')
  })
  it('progress lines on standard output are folded like those on standard error', () => {
    const stdout = `${COMPILE_PROGRESS.join('\n')}\n${libtestRun(false)}`
    const out = new CargoFilter().apply(stdout, '', 0, ['cargo', 'test']).text
    expect(out).not.toContain('Compiling serde')
    expect(out).toContain('[compiling 3 crates')
    expect(out).toContain('[40 tests passed]')
  })
  it('a failing test block, its warning and an error line stay whole', () => {
    const warning = ['warning: unused variable: `x`', ' --> src/lib.rs:3:9', '  |', '3 |     let x = 1;', '  |         ^ help: prefix it with an underscore: `_x`', '']
    const stdout = `${COMPILE_PROGRESS.slice(0, 3).join('\n')}\n${libtestRun(true)}`
    const out = new CargoFilter().apply(stdout, warning.join('\n'), 101, ['cargo', '+stable', 'test']).text
    expect(out).toContain('test tests::broken ... FAILED')
    expect(out).toContain('thread panicked at src/lib.rs:9:5:')
    expect(out).toContain('assertion failed: left == right')
    expect(out).toContain('    Compiling in a test body is kept')
    expect(out).toContain('warning: unused variable: `x`')
    expect(out).toContain('help: prefix it with an underscore: `_x`')
    expect(out).toContain('test result: FAILED. 40 passed; 1 failed; 0 ignored')
  })
})
