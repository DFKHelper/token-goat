import * as fs from 'node:fs'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

import { trackedFiles } from '../helpers/tracked-files.js'
import { pinnedPopulation } from './population.js'

// A fake helper script that holds a bare endless interval outlives a run that failed before its owner killed it. A line passes when it ends its own process (a timer that exits, or a clearInterval) or carries a comment naming the ender.
const HERE = path.dirname(fileURLToPath(import.meta.url))
const TESTS_DIR = path.join(HERE, '..')
const BARE_INTERVAL = /setInterval\(\(\) => \{\}/
const OWN_END = /setTimeout\(|process\.exit\(|clearInterval\(/
const NAMED_ENDER = /\/\/.*\b(end|ends|ended|ender|killed|dies)\b/

// Files judged when this guard was added: each pins how many unended intervals the file may hold, and why they are safe.
const JUDGED: Record<string, { count: number; why: string }> = {
  'bridges/copilot_session_start_budget_seam.test.ts': { count: 1, why: 'fake entry; its afterEach ends the child it recorded' },
  'bridges/copilot_session_start_cleanup.test.ts': { count: 1, why: 'spawned child; the file afterEach ends it' },
  'bridges/copilot_session_start_identity.test.ts': { count: 3, why: 'spawned sleepers; the file afterEach ends them' },
  'bridges/copilot_session_start_stall.test.ts': { count: 2, why: 'afterEach at line 171 kills the child on every path' },
  'bridges/copilot_session_start_tree.test.ts': { count: 6, why: 'process-tree fakes; afterEach(cleanupTrees) ends each tree' },
  'check_native_rust.test.ts': { count: 1, why: 'stubs spawned by the check; afterEach ends them' },
  'claude_hidden_rules.test.ts': { count: 3, why: 'idle fakes; afterAll kills every child spawnFake started' },
  'eval_retrieval_harness_wiring.test.ts': { count: 2, why: 'stand-ins end on socket close; afterEach destroys the sockets' },
  'guards/a_test_never_waits_a_fixed_time.test.ts': { count: 2, why: 'fixture text inside a guard test, never run as a fake' },
  'guards/background_spawns_name_their_death.test.ts': { count: 1, why: 'fixture text inside a guard test, never run as a fake' },
  'hook_selftest_parallel.test.ts': { count: 3, why: 'helper jobs end on abort or SIGTERM; afterAll and finally reap them' },
  'hook_shim_deadline.test.ts': { count: 1, why: 'spawnSync kills it at its 60 s timeout; afterEach ends the spawned child' },
  'hook_watchdog_worker_death.test.ts': { count: 1, why: 'cleared by clearInterval when the worker exits' },
  'native_hook_client.test.ts': { count: 5, why: 'onTestFinished and afterAll reap the recorded pids; finally kills the child' },
  'owner_tied_decoy.test.ts': { count: 2, why: 'afterEach kills every started child' },
  'post_merge_worktree.test.ts': { count: 2, why: 'finally kills the child; the spawned tree ends with its owner' },
  'prepush_cap_smoke.test.ts': { count: 1, why: 'run inside a try/finally that ends the run (line 141)' },
  'prepush_green.test.ts': { count: 1, why: 'finally kills the driver tree and reads the recorded pid' },
  'prepush_jobrun.test.ts': { count: 2, why: 'afterEach kills the owners; the tagged reaper ends the rest' },
  'rewrite_permission_e2e.test.ts': { count: 2, why: 'afterAll kills the session and idle children' },
  'run_git_async_kill_fails.test.ts': { count: 1, why: 'afterEach ends the child' },
  'run_git_async_parity.test.ts': { count: 1, why: 'afterEach ends the child' },
  'run_git_async_reaps_tree.test.ts': { count: 1, why: 'afterEach ends the tree' },
  'shim_pending_connect_exit.test.ts': { count: 1, why: 'afterAll and afterEach end the child' },
  'spawn_async_tree.test.ts': { count: 3, why: 'finally kills the tree by its tag' },
  'stop_exact_install_id.test.ts': { count: 1, why: 'afterEach kills the child' },
  'test_run_root_sweep.test.ts': { count: 1, why: 'afterEach kills the stand-in; the detached one polls its owner' },
  'worker.test.ts': { count: 1, why: 'finally kills the bystander' },
  'worker_displaced_hidden.test.ts': { count: 1, why: 'afterEach kills every decoy' },
  'worker_lease_states.test.ts': { count: 4, why: 'spawnChild registers each child; afterEach kills them' },
  'worker_retire.test.ts': { count: 1, why: 'afterEach kills every child it pushed' },
  'worker_retire_e2e.test.ts': { count: 1, why: 'finally kills the stranger' },
}

function testFiles(): readonly string[] {
  const files = trackedFiles({ pathspec: ['tests'] })
    .map((rel) => rel.slice('tests/'.length))
    .filter((rel) => rel.endsWith('.ts'))
    .sort()
  return pinnedPopulation({
    what: 'test .ts files under tests/',
    items: files,
    floor: 1000,
    mustInclude: ['guards/endless_test_intervals_name_their_ender.test.ts'],
  })
}

function unendedSites(source: string): number[] {
  const sites: number[] = []
  source.split(/\r?\n/).forEach((line, i) => {
    if (!BARE_INTERVAL.test(line)) return
    if (OWN_END.test(line) || NAMED_ENDER.test(line)) return
    sites.push(i + 1)
  })
  return sites
}

describe('a test script that holds an endless interval names what ends it', () => {
  it('every bare endless interval ends on its line, or sits in a file judged when this guard was added', () => {
    const failures: string[] = []
    for (const rel of testFiles()) {
      const sites = unendedSites(fs.readFileSync(path.join(TESTS_DIR, rel), 'utf8'))
      if (sites.length === 0) continue
      const judged = JUDGED[rel]
      if (judged === undefined) {
        failures.push(`${rel}: lines ${sites.join(', ')} hold an endless interval; end it on that line or name the ender in a comment there`)
      } else if (sites.length > judged.count) {
        failures.push(`${rel}: ${sites.length} unended intervals, the ledger allows ${judged.count}`)
      } else if (sites.length < judged.count) {
        failures.push(`${rel}: ${sites.length} unended intervals, the ledger pins ${judged.count}: lower the pin`)
      }
    }
    expect(failures).toEqual([])
  })

  it('every ledger row names a file that still exists', () => {
    const present = new Set(testFiles())
    const gone = Object.keys(JUDGED).filter((rel) => !present.has(rel))
    expect(gone).toEqual([])
  })
})
