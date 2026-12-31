import * as os from 'node:os'
import { fileURLToPath } from 'node:url'

import { defineConfig } from 'vitest/config'

import { idleForRun, resolveMaxWorkers, sampleIdleCpus } from './tests/setup/max-workers.js'
import { isCiRun } from './tests/setup/ci-run.js'
import FileStartReporter from './tests/setup/file-start-reporter.js'
import RetryVisibilityReporter from './tests/setup/retry-visibility-reporter.js'
import { MeasuredSequencer } from './tests/setup/shard-sequencer.js'

const cpus = os.cpus().length
const memoryGb = os.totalmem() / 2 ** 30
const sampledIdle = sampleIdleCpus(() => os.cpus(), 100)
const idle = idleForRun(process.env, sampledIdle)
const maxWorkers = resolveMaxWorkers(process.platform, cpus, memoryGb, idle)
const width = resolveMaxWorkers(process.platform, cpus, memoryGb)
const sampleLabel = sampledIdle === undefined ? 'unavailable' : sampledIdle.toFixed(2)
const override = process.env['TOKEN_GOAT_TEST_MAX_WORKERS']
const reason = override ? `set by TOKEN_GOAT_TEST_MAX_WORKERS=${override}` : `width ${width}`
const ciNote = !override && idle === undefined && sampledIdle !== undefined ? ', CI: not applied' : ''
process.stderr.write(`token-goat tests: maxWorkers=${maxWorkers} (${reason}, idle sample ${sampleLabel}${ciNote})\n`)

export default defineConfig({
  test: {
    // Per-checkout cache: the default sits in the shared C:/Projects/node_modules (vite searches for the workspace root above the checkout), where concurrent worktree runs, and the vitest a test spawns, collide on its rmdir (ENOTEMPTY).
    fsModuleCachePath: fileURLToPath(new URL('./node_modules/.vitest-cache', import.meta.url)),
    sequence: { sequencer: MeasuredSequencer },
    setupFiles: ['./tests/setup/isolate-home.ts', './tests/setup/reset-hint-stats.ts', './tests/setup/load-regex-extractors.ts'],
    globalSetup: ['./tests/setup/build-bundle.ts', './tests/setup/seed-embed-model.ts'],
    // Name where tests live rather than enumerating everywhere they don't. With `exclude` alone, vitest's default include is `**/*.test.ts` across the whole working tree, so the suite was defined by subtraction: any test file anywhere joined it, including in untracked scratch directories. That is not hypothetical -- a draft test left in an untracked folder broke an unrelated full-suite run with `Cannot find module './helpers/bundle.js'`, because it was resolving a relative import from a directory that is not `tests/`. The first two patterns match exactly the 766 tracked test files, and tests/guards/test_suite_include_covers_every_test_file.test.ts fails if a tracked test file ever falls outside them, which is the failure that matters more: a test silently not running looks identical to a test passing. The third is not a place tests are written: retry_visibility_reporter.test.ts generates a deliberately flaky probe into `.vitest-probe/` and spawns a real vitest run over it, and a positional path there is a filter over collected files rather than an addition to them, so the probe has to be collectable or that spawn finds no tests at all -- which is exactly how tightening this was caught.
    include: ['tests/**/*.test.ts', 'vscode-extension/tests/**/*.test.ts', '.vitest-probe/*.test.ts'],
    // Still excluded for the case `include` cannot cover: a checked-out agent worktree under .claude/ contains its own `tests/` directory, which the first pattern would otherwise match.
    exclude: ['**/node_modules/**', '**/dist/**', '**/.claude/**'],
    // Vitest's 5s default was inherited, never chosen for this suite, and it is too tight here: a full run is 311 files with ~29s of transform and ~62s of prepare, so a test doing ordinary work (a cold module-graph import, one real SQLite round-trip) can blow 5s purely from contention and fail while passing standalone. Two different tests failed that way on consecutive runs, which is a property of the bound rather than of either test. Raising it does not weaken hang detection: nothing here relies on the global bound to catch a hang -- tests that genuinely care about latency assert their own tighter bound explicitly (see cli_statusline.test.ts, which asserts elapsed < 3000ms), and a real hang still fails, just later. The suite has since grown from those 311 files to 430, with ~95s of transform and ~200s of setup, and the bound started biting again at exactly the same place: across six consecutive full runs, two runs each failed one test with "Test timed out in 30000ms" and no assertion failure anywhere -- `parser_markdown_closing_hash.test.ts` in one, `languages.test.ts > csharp adapter` in another. Both are one `parseFile` call over a few lines of fixture, both complete in about 1.6s standalone, and both were the first call in their worker to load their language's grammar. Confirmed as a property of the bound rather than of this change by reverting the change entirely and reproducing the same shape in a different unrelated file. Same reasoning as the 5s -> 30s raise above, same evidence, one size larger.
    testTimeout: 60000,
    hookTimeout: 60000,
    // CI-only: rerun a failing test once before reporting it. Absorbs a genuinely transient infra-level flake (a shared runner's fork/worker RPC losing a heartbeat under load, surfacing as "[vitest-worker]: Timeout calling 'onTaskUpdate'" with no assertion failure anywhere in the run) rather than a real regression, which fails the same way deterministically and still gets reported after the retry. Distinct from a whole-suite re-run, which the workflow used to do and no longer does: that re-paid the whole run's contention, so one slow test can sink all three attempts, which is exactly what happened when this was removed. Left off locally so a real local failure is never silently retried away mid-development.
    retry: isCiRun(process.env) ? 1 : 0,
    // Keep the default reporter and add one that makes a CONSUMED retry visible. The retry above is deliberate, but it is also a flake-hiding mechanism by construction -- a test that fails then passes reads exactly like one that passed first time -- so without this a real flake can live in the suite indefinitely. The reporter never fails the build (that would undo the retry) and emits nothing at all when no test was retried. CI adds a start line per file so a hang names its file; local runs keep the default output.
    reporters: ['default', new RetryVisibilityReporter(), ...(isCiRun(process.env) ? [new FileStartReporter()] : [])],
    pool: 'forks',
    minWorkers: 1,
    // Derived from the machine: the known-stable 4 (Windows) / 6 (Linux, macOS) on anything the size of a CI runner, 12 on a roomy non-CI Windows workstation, more only on a machine large enough that the heap exhaustion those numbers protect against cannot recur. Why those numbers and where the bar sits: tests/setup/max-workers.ts.
    maxWorkers,
    coverage: {
      provider: 'v8',
      reporter: ['text', 'lcov'],
      include: ['src/**/*.ts'],
      exclude: ['src/main.ts'],
    },
  },
})
