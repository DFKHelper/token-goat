/** Guard: test code never waits a fixed time and then asserts. A wait of N milliseconds passes or fails by machine speed, and slow machines are first-class here, so a test waits on the event it needs (a file, a pid, a status, a promise) and keeps any clock only as a failure-path deadline. The scan walks the TypeScript syntax tree of every file under tests/, so a stall child held in a script string is not test code. It flags setTimeout / setInterval (and names bound to them) with a numeric delay, sleep / delay helpers called with a numeric argument, Atomics.wait with a numeric timeout, and vitest retry. Every current site is listed in fixed_wait_baseline.json with a reason: `legitimate: ...` names the event it waits on or the stall it models, `fixed-wait: unreviewed` is a real fixed wait waiting for its own fix. A site absent from the baseline fails, and so does a baseline entry whose site is gone, so the list only shrinks. What it cannot see: a delay held in a non-const variable or a property, a call through a computed name, a wait built from Date.now() in a busy loop, and a helper named something other than *sleep / *delay. The way past a failure is never a longer timeout. */
import { readdirSync, readFileSync, type Dirent } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

import { collectFixedWaits, diffAgainstBaseline } from './fixed_wait_sites.js'
import { pinnedPopulation } from './population.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const TESTS_ROOT = path.resolve(HERE, '..')
const ROOT = path.resolve(TESTS_ROOT, '..')

const BASELINE_PATH = path.join(HERE, 'fixed_wait_baseline.json')
const SOURCE_FILE = /\.(c|m)?(t|j)s$/

function readdirIfPresent(dir: string): Dirent[] {
  try {
    return readdirSync(dir, { withFileTypes: true })
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw err
  }
}

/** Test code under tests/: fixtures are sample inputs for the indexer, not code a test runs. */
function testSources(dir: string, acc: string[] = []): string[] {
  for (const entry of readdirIfPresent(dir)) {
    if (entry.name.startsWith('.') || entry.name === 'node_modules') continue
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      if (path.relative(TESTS_ROOT, full).split(path.sep).join('/') !== 'fixtures') testSources(full, acc)
    } else if (SOURCE_FILE.test(entry.name)) acc.push(full)
  }
  return acc
}

const FILES = testSources(TESTS_ROOT).map((abs) => path.relative(ROOT, abs).split(path.sep).join('/'))
const SITES = FILES.flatMap((rel) => collectFixedWaits(readFileSync(path.join(ROOT, rel), 'utf8'), rel))
const BASELINE = JSON.parse(readFileSync(BASELINE_PATH, 'utf8')) as Record<string, string>

const keysOf = (source: string, file = 'tests/scratch.test.ts'): string[] => collectFixedWaits(source, file).map((s) => s.key)

describe('test code never waits a fixed time', () => {
  it('scans the real test tree', () => {
    pinnedPopulation({
      what: 'test source files under tests/',
      items: FILES,
      floor: 1000,
      mustInclude: ['tests/worker.test.ts', 'tests/helpers/shell_argv.ts', 'tests/guards/a_test_never_waits_a_fixed_time.test.ts'],
    })
    // A floor on the baseline would block fixing a site, so this one only catches a scan that collapsed to nothing.
    pinnedPopulation({ what: 'wait sites the scan recognises', items: SITES.map((s) => s.key), floor: 40 })
  })

  it('lists every site in the baseline, and lists no site that is gone', () => {
    const { added, stale } = diffAgainstBaseline(
      SITES.map((s) => s.key),
      BASELINE,
    )
    const where = (key: string): string => {
      const site = SITES.find((s) => s.key === key)
      return site === undefined ? key : `${key} (line ${site.line}: ${site.text})`
    }
    expect(
      added.map(where),
      'new fixed wait(s) in test code. Wait on the event the test needs (a file, a pid, a status, a promise) and keep a clock only as a failure-path deadline. Add a baseline entry only for a site that is a poll, a deadline or a modelled stall, with `legitimate: <the event it waits on or the stall it models>`. Never lengthen a delay.',
    ).toEqual([])
    expect(
      stale,
      'baseline entries whose site no longer exists (fixed, renamed or moved). Delete them from fixed_wait_baseline.json; if the site only moved to another function, the new key is the one to list.',
    ).toEqual([])
  })

  it('gives every baseline entry a reason in one of the two accepted forms', () => {
    const bad = Object.entries(BASELINE)
      .filter(([, reason]) => reason !== 'fixed-wait: unreviewed' && !(reason.startsWith('legitimate: ') && reason.length >= 'legitimate: '.length + 20))
      .map(([key, reason]) => `${key}: ${reason}`)
    expect(bad, 'a baseline reason is `legitimate: <why, at least 20 characters>` or exactly `fixed-wait: unreviewed`').toEqual([])
  })
})

// HAND-DERIVED: the synthetic sources below are written by hand to hold one wait shape each; no external producer is involved, so they prove the scan's reading of the shape and nothing about vitest or Node.
describe('the fixed-wait scan', () => {
  it('flags a seeded new fixed wait in a scratch test source, and the baseline diff rejects it', () => {
    const source = ["it('waits', async () => {", '  await new Promise(r => setTimeout(r, 50))', '})'].join('\n')
    const keys = keysOf(source)
    expect(keys).toEqual(['tests/scratch.test.ts::it(waits)#1'])
    expect(diffAgainstBaseline(keys, BASELINE).added).toEqual(keys)
  })

  it('flags a numeric const and constant arithmetic as the delay, and not a parameter', () => {
    const source = [
      'const NAP = 50',
      'const LONG = 5 * 1000',
      'const wait = async () => { await new Promise(r => setTimeout(r, NAP)) }',
      'const waitLong = async () => { await new Promise(r => setTimeout(r, LONG)) }',
      'function nap(ms: number) { return new Promise(r => setTimeout(r, ms)) }',
    ].join('\n')
    expect(keysOf(source)).toEqual(['tests/scratch.test.ts::wait#1', 'tests/scratch.test.ts::waitLong#1'])
  })

  it('flags sleep and delay helpers called with a number, whatever prefix the helper has', () => {
    const source = [
      "it('a', async () => { await sleep(50) })",
      "it('b', async () => { await realDelay(20) })",
      "it('c', async () => { sleepSync(120) })",
      "it('d', async () => { await sleep(ms) })",
      "it('e', () => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25) })",
    ].join('\n')
    expect(keysOf(source)).toEqual(['tests/scratch.test.ts::it(a)#1', 'tests/scratch.test.ts::it(b)#1', 'tests/scratch.test.ts::it(c)#1', 'tests/scratch.test.ts::it(e)#1'])
  })

  it('follows a timer through an import alias, promisify and a destructured binding', () => {
    const source = [
      "import { setTimeout as pause } from 'node:timers/promises'",
      "import { promisify } from 'node:util'",
      'const nap = promisify(setTimeout)',
      "const { setTimeout: snooze } = require('node:timers/promises')",
      "it('a', async () => { await pause(50) })",
      "it('b', async () => { await nap(50) })",
      "it('c', async () => { await snooze(50) })",
      "it('d', async () => { await pause(ms) })",
    ].join('\n')
    expect(keysOf(source)).toEqual(['tests/scratch.test.ts::it(a)#1', 'tests/scratch.test.ts::it(b)#1', 'tests/scratch.test.ts::it(c)#1'])
  })

  it('passes a stall child whose source sits in a string or template', () => {
    const source = [
      "spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'])",
      "writeFileSync(file, 'setInterval(() => {}, 1000)')",
      'writeFileSync(file, `const f = ${JSON.stringify(release)}; setInterval(() => {}, 50)`)',
      "const script = ['  await sleep(500)', '  setTimeout(r, 200)'].join('\\n')",
      "it('real', async () => { await sleep(50) })",
    ].join('\n')
    // The one real call beside the strings proves the scan was live while it skipped them.
    expect(keysOf(source)).toEqual(['tests/scratch.test.ts::it(real)#1'])
  })

  it('still reads code inside a template placeholder as code', () => {
    const source = "const s = `${await new Promise(r => setTimeout(r, 50))}`"
    expect(keysOf(source)).toEqual(['tests/scratch.test.ts::<module>#1'])
  })

  it('flags retry options and .retry calls, and not a retry that is switched off', () => {
    const source = [
      "it('a', { retry: 2 }, () => {})",
      "it('b', () => { expect(x).retry(3) })",
      "it('c', { retry: 0 }, () => {})",
      "it('d', { retry: false }, () => {})",
    ].join('\n')
    expect(keysOf(source)).toEqual(['tests/scratch.test.ts::<module>#1', 'tests/scratch.test.ts::it(b)#1'])
  })

  it('keys a site by enclosing name and ordinal, so an edit elsewhere in the file does not move it', () => {
    const body = ["it('a', async () => {", '  await sleep(10)', '  await sleep(20)', '})'].join('\n')
    const before = keysOf(body)
    expect(before).toEqual(['tests/scratch.test.ts::it(a)#1', 'tests/scratch.test.ts::it(a)#2'])
    expect(keysOf(`// a new comment\n\nconst unrelated = 1\n${body}`)).toEqual(before)
  })

  it('fails the baseline diff on a baseline entry whose site was removed', () => {
    const baseline = { 'tests/scratch.test.ts::it(gone)#1': 'fixed-wait: unreviewed', 'tests/scratch.test.ts::it(kept)#1': 'fixed-wait: unreviewed' }
    const keys = keysOf("it('kept', async () => { await sleep(10) })")
    expect(diffAgainstBaseline(keys, baseline)).toEqual({ added: [], stale: ['tests/scratch.test.ts::it(gone)#1'] })
  })

  it('does not read a longer delay as a way past the guard', () => {
    expect(keysOf("it('a', async () => { await sleep(60000) })")).toHaveLength(1)
    expect(keysOf("it('a', async () => { await new Promise(r => setTimeout(r, 60_000)) })")).toHaveLength(1)
  })
})
