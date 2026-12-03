/** Guard: test code never waits a fixed time and then asserts. A wait of N milliseconds passes or fails by machine speed, and slow machines are first-class here, so a test waits on the event it needs (a file, a pid, a status, a promise) and keeps any clock only as a failure-path deadline. The scan walks the TypeScript syntax tree of every source file under tests/ (fixtures that run as child processes included) and vscode-extension/tests/, so a stall child held in a script string is not test code. It flags setTimeout / setInterval (and names bound to them) with a numeric delay, sleep / delay / wait helpers called with a numeric argument, Atomics.wait with a numeric timeout, and vitest retry. Every current site is listed in fixed_wait_baseline.json under a key made of its file, its enclosing test or function, its call text and an ordinal among identical call texts there, so adding or removing another site moves nobody's reason. A reason is `fixed-wait: unreviewed` (a real fixed wait waiting for its own fix) or `legitimate: <category>: <why>` with a category from a fixed list (poll, failure-deadline, modelled-stall, yield, self-test), and the scan checks each label against the site's shape: a poll must sit in a loop or recursive retry whose exit is not a clock comparison alone. A site absent from the baseline fails, and so does a baseline entry whose site is gone, so the list only shrinks. What it cannot see: a delay held in a non-const variable or a property, a call through a computed name, a wait built from Date.now() in a busy loop, a helper not named *sleep / *delay / *wait, and a timer written in a string or template. The way past a failure is never a longer timeout. */
import { readdirSync, readFileSync, type Dirent } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

import { categoryProblem, FIXED_WAIT_REASON, ordinalGroupProblems, parseReason } from './fixed_wait_reasons.js'
import { collectFixedWaits, diffAgainstBaseline, type WaitSite } from './fixed_wait_sites.js'
import { pinnedPopulation } from './population.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, '..', '..')
const SCAN_ROOTS = ['tests', 'vscode-extension/tests']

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

/** Test code: everything under the scan roots, fixtures too, because a fixture such as a held server runs as a child process and waits like any test. */
function testSources(dir: string, acc: string[] = []): string[] {
  for (const entry of readdirIfPresent(dir)) {
    if (entry.name.startsWith('.') || entry.name === 'node_modules') continue
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) testSources(full, acc)
    else if (SOURCE_FILE.test(entry.name)) acc.push(full)
  }
  return acc
}

const FILES = SCAN_ROOTS.flatMap((root) => testSources(path.join(ROOT, root))).map((abs) => path.relative(ROOT, abs).split(path.sep).join('/'))
const SITES = FILES.flatMap((rel) => collectFixedWaits(readFileSync(path.join(ROOT, rel), 'utf8'), rel))
const BASELINE = JSON.parse(readFileSync(BASELINE_PATH, 'utf8')) as Record<string, string>

const keysOf = (source: string, file = 'tests/scratch.test.ts'): string[] => collectFixedWaits(source, file).map((s) => s.key)
const siteOf = (source: string): WaitSite => {
  const sites = collectFixedWaits(source, 'tests/scratch.test.ts')
  expect(sites, 'the scratch source holds exactly one wait site').toHaveLength(1)
  return sites[0] as WaitSite
}
const labelled = (source: string, label: string): string | null => {
  const parsed = parseReason(`legitimate: ${label}: a reason that is long enough to pass the length rule`)
  if ('problem' in parsed || parsed.category === 'fixed-wait') throw new Error('the scratch label must parse')
  return categoryProblem(siteOf(source), parsed.category)
}
/** The reason a label is refused, or a marker string when it was accepted, so a missing refusal fails on the pattern and not on a type error. */
const refusal = (source: string, label: string): string => labelled(source, label) ?? 'ACCEPTED: no problem found'

describe('test code never waits a fixed time', () => {
  it('scans the real test tree', () => {
    pinnedPopulation({
      what: 'test source files under tests/ and vscode-extension/tests/',
      items: FILES,
      floor: 1000,
      mustInclude: [
        'tests/worker.test.ts',
        'tests/helpers/shell_argv.ts',
        'tests/fixtures/held_cli_server.ts',
        'vscode-extension/tests/security.test.ts',
        'tests/guards/a_test_never_waits_a_fixed_time.test.ts',
      ],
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
      'new fixed wait(s) in test code. Wait on the event the test needs (a file, a pid, a status, a promise) and keep a clock only as a failure-path deadline. Add a baseline entry only for a site that is a poll, a deadline, a modelled stall, a yield or a self-test, with `legitimate: <category>: <why>`. Never lengthen a delay.',
    ).toEqual([])
    expect(
      stale,
      'baseline entries whose site no longer exists (fixed, renamed or moved). Delete them from fixed_wait_baseline.json; if the site only moved to another function or changed its call text, the new key is the one to list.',
    ).toEqual([])
  })

  it('gives every baseline entry a reason in one of the two accepted forms', () => {
    const bad = Object.entries(BASELINE)
      .map(([key, reason]) => ({ key, parsed: parseReason(reason) }))
      .filter((row) => 'problem' in row.parsed)
      .map((row) => `${row.key}: ${(row.parsed as { problem: string }).problem}`)
    expect(bad, `a baseline reason is \`legitimate: <category>: <why, at least 20 characters>\` or exactly \`${FIXED_WAIT_REASON}\``).toEqual([])
  })

  it('labels every legitimate site with a category its shape supports', () => {
    const wrong = SITES.flatMap((site) => {
      const parsed = parseReason(BASELINE[site.key] ?? FIXED_WAIT_REASON)
      if ('problem' in parsed || parsed.category === 'fixed-wait') return []
      const problem = categoryProblem(site, parsed.category)
      return problem === null ? [] : [`${site.key} (line ${site.line}) is labelled ${parsed.category}, but ${problem}`]
    })
    expect(wrong, 'a label the site does not support. Relabel it `fixed-wait: unreviewed` when it is a real fixed wait; a clock-bounded loop that the event leaves is a failure-deadline, not a poll.').toEqual([])
  })

  it('keeps sites that share a key apart from the ordinal in one category', () => {
    expect(ordinalGroupProblems(BASELINE), 'deleting one of two identical calls slides the other onto its ordinal, so both must carry the same category').toEqual([])
  })
})

// HAND-DERIVED: the synthetic sources below are written by hand to hold one wait shape each; no external producer is involved, so they prove the scan's reading of the shape and nothing about vitest or Node.
describe('the fixed-wait scan', () => {
  it('flags a seeded new fixed wait in a scratch test source, and the baseline diff rejects it', () => {
    const source = ["it('waits', async () => {", '  await new Promise(r => setTimeout(r, 50))', '})'].join('\n')
    const keys = keysOf(source)
    expect(keys).toEqual(['tests/scratch.test.ts::it(waits)::setTimeout(r, 50)#1'])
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
    expect(keysOf(source)).toEqual(['tests/scratch.test.ts::wait::setTimeout(r, NAP)#1', 'tests/scratch.test.ts::waitLong::setTimeout(r, LONG)#1'])
  })

  it('flags sleep, delay and wait helpers called with a number, whatever prefix the helper has', () => {
    const source = [
      "it('a', async () => { await sleep(50) })",
      "it('b', async () => { await realDelay(20) })",
      "it('c', async () => { sleepSync(120) })",
      "it('d', async () => { await sleep(ms) })",
      "it('e', () => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25) })",
      "it('f', async () => { await wait(250) })",
      "it('g', async () => { await wait(GAP_MS) })",
      "it('h', async () => { await waitFor(250) })",
    ].join('\n')
    expect(keysOf(source).map((k) => k.replace('tests/scratch.test.ts::', ''))).toEqual([
      'it(a)::sleep(50)#1',
      'it(b)::realDelay(20)#1',
      'it(c)::sleepSync(120)#1',
      'it(e)::Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25)#1',
      'it(f)::wait(250)#1',
    ])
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
    expect(keysOf(source).map((k) => k.replace('tests/scratch.test.ts::', ''))).toEqual(['it(a)::pause(50)#1', 'it(b)::nap(50)#1', 'it(c)::snooze(50)#1'])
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
    expect(keysOf(source)).toEqual(['tests/scratch.test.ts::it(real)::sleep(50)#1'])
  })

  it('still reads code inside a template placeholder as code', () => {
    const source = 'const s = `${await new Promise(r => setTimeout(r, 50))}`'
    expect(keysOf(source)).toEqual(['tests/scratch.test.ts::<module>::setTimeout(r, 50)#1'])
  })

  it('flags retry options and .retry calls, and not a retry that is switched off', () => {
    const source = [
      "it('a', { retry: 2 }, () => {})",
      "it('b', () => { expect(x).retry(3) })",
      "it('c', { retry: 0 }, () => {})",
      "it('d', { retry: false }, () => {})",
    ].join('\n')
    expect(keysOf(source)).toEqual(['tests/scratch.test.ts::<module>::retry: 2#1', 'tests/scratch.test.ts::it(b)::expect(x).retry(3)#1'])
  })

  it('numbers identical call texts in one test, and nothing else', () => {
    const body = ["it('a', async () => {", '  await sleep(10)', '  await sleep(10)', '})'].join('\n')
    const before = keysOf(body)
    expect(before).toEqual(['tests/scratch.test.ts::it(a)::sleep(10)#1', 'tests/scratch.test.ts::it(a)::sleep(10)#2'])
    expect(keysOf(`// a new comment\n\nconst unrelated = 1\n${body}`)).toEqual(before)
  })

  // The shape of an earlier scheme's failure: its key was the enclosing name and an ordinal, so deleting the first poll of a test moved the second site onto the first one's key, and the `legitimate` reason of the poll slid onto the `fixed-wait` sleep(500) beside it, with only the last key reported stale.
  it('keeps a reason on its own site when an earlier site in the same test is deleted', () => {
    const withPoll = [
      "it('indexes a queued file', async () => {",
      '  while (!(heartbeatNamesPid())) {',
      "    if (exited) throw new Error('the daemon exited')",
      '    await sleep(50)',
      '  }',
      '  await sleep(500)',
      '  editHook()',
      '  while ((count = indexedSymbolCount()) === 0) {',
      '    if (exited) break',
      '    await sleep(25)',
      '  }',
      '})',
    ]
    const before = keysOf(withPoll.join('\n'))
    const [pollKey, sleepKey, secondPollKey] = before as [string, string, string]
    const baseline = {
      [pollKey]: 'legitimate: poll: ends when the heartbeat names the daemon pid',
      [sleepKey]: FIXED_WAIT_REASON,
      [secondPollKey]: 'legitimate: poll: ends when the edited symbol is indexed',
    }
    expect(diffAgainstBaseline(before, baseline)).toEqual({ added: [], stale: [] })
    // Delete the first poll loop (lines 2 to 5) from the scratch copy and scan again.
    const after = keysOf([...withPoll.slice(0, 1), ...withPoll.slice(5)].join('\n'))
    expect(after).toEqual([sleepKey, secondPollKey])
    expect(diffAgainstBaseline(after, baseline)).toEqual({ added: [], stale: [pollKey] })
    expect(baseline[after[0] as string]).toBe(FIXED_WAIT_REASON)
  })

  it('does not churn a site when an unrelated test is renamed', () => {
    const make = (title: string): string => [`it('${title}', () => {})`, "it('waits', async () => { await sleep(10) })"].join('\n')
    expect(keysOf(make('first name'))).toEqual(keysOf(make('a different name')))
  })

  it('fails the baseline diff on a baseline entry whose site was removed', () => {
    const kept = 'tests/scratch.test.ts::it(kept)::sleep(10)#1'
    const gone = 'tests/scratch.test.ts::it(gone)::sleep(10)#1'
    const baseline = { [gone]: FIXED_WAIT_REASON, [kept]: FIXED_WAIT_REASON }
    const keys = keysOf("it('kept', async () => { await sleep(10) })")
    expect(keys).toEqual([kept])
    expect(diffAgainstBaseline(keys, baseline)).toEqual({ added: [], stale: [gone] })
  })

  it('does not read a longer delay as a way past the guard', () => {
    expect(keysOf("it('a', async () => { await sleep(60000) })")).toHaveLength(1)
    expect(keysOf("it('a', async () => { await new Promise(r => setTimeout(r, 60_000)) })")).toHaveLength(1)
  })
})

describe('the reason check', () => {
  it('rejects a poll whose loop ends on a clock comparison alone', () => {
    // The shape of a helper that polls for a symbol until a timeout elapses: the clock, not the event, ends the loop, so the pass condition is elapsed time.
    const source = [
      'async function resolvesWithin(name: string, timeoutMs: number) {',
      '  const start = performance.now()',
      '  while (performance.now() - start < timeoutMs) {',
      '    if (found(name)) return performance.now() - start',
      '    await sleep(10)',
      '  }',
      '}',
    ].join('\n')
    expect(siteOf(source).loop).toBe('clock')
    expect(refusal(source, 'poll')).toMatch(/clock comparison alone/)
    // The same loop is a deadline-bounded wait that the event leaves: a failure-deadline, which the check accepts.
    expect(labelled(source, 'failure-deadline')).toBeNull()
  })

  it('accepts a poll whose loop ends on the event, a count or recursion, and rejects one that is not a loop', () => {
    const onEvent = 'async function until() { while (!fs.existsSync(file)) await sleep(10) }'
    const onBoth = 'async function until() { const deadline = Date.now() + 5000; while (!fs.existsSync(file) && Date.now() < deadline) await sleep(10) }'
    const onCount = 'async function until() { for (let i = 0; i < 100 && !ready(); i++) await sleep(10) }'
    const recursive = 'const poll = async (): Promise<void> => { if (!ready()) { await sleep(10); return poll() } }'
    const interval = "it('a', async () => { const poll = setInterval(() => { if (ready()) clearInterval(poll) }, 20) })"
    for (const source of [onEvent, onBoth, onCount, recursive, interval]) expect(labelled(source, 'poll'), source).toBeNull()
    expect(refusal("it('a', async () => { await sleep(10); expect(ready()).toBe(true) })", 'poll')).toMatch(/no loop/)
    expect(refusal('async function spin() { while (true) { await sleep(10) } }', 'poll')).toMatch(/no condition and no break/)
    expect(labelled('async function spin() { while (true) { if (ready()) break; await sleep(10) } }', 'poll')).toBeNull()
  })

  it('reads a clock name only through plain arithmetic, so a child or a function that merely mentions one is not a clock', () => {
    const source = [
      'const start = Date.now()',
      'const alive = (): boolean => spawn(sh, { timeout: start })',
      'async function until() { while (alive()) await sleep(10) }',
    ].join('\n')
    expect(siteOf(source).loop).toBe('other')
    expect(labelled(source, 'poll')).toBeNull()
  })

  it('accepts a failure-deadline only where a clock ends a wait on the failure path', () => {
    const rejects = "it('a', async () => { await new Promise((_, reject) => setTimeout(() => reject(new Error('never came')), 20000)) })"
    const sentinel = "it('a', async () => { await Promise.race([work(), new Promise((resolve) => setTimeout(() => resolve('hung'), 2000))]) })"
    const raced = "it('a', async () => { await Promise.race([work(), realDelay(5000).then(() => 'late')]) })"
    const bare = "it('a', async () => { await sleep(5000); expect(ready()).toBe(true) })"
    for (const source of [rejects, sentinel, raced]) expect(labelled(source, 'failure-deadline'), source).toBeNull()
    expect(refusal(bare, 'failure-deadline')).toMatch(/ends a wait on the failure path/)
  })

  it('accepts a modelled stall that is one positive wait outside a loop, a yield only at zero, and a self-test only in a test of the helper', () => {
    const stall = "it('a', async () => { await new Promise((r) => setTimeout(r, 20)) })"
    expect(labelled(stall, 'modelled-stall')).toBeNull()
    expect(refusal('async function until() { while (!ready()) await new Promise((r) => setTimeout(r, 20)) }', 'modelled-stall')).toMatch(/sits in a loop/)
    expect(labelled("it('a', async () => { await new Promise((r) => setTimeout(r, 0)) })", 'yield')).toBeNull()
    expect(refusal(stall, 'yield')).toMatch(/exactly 0/)
    expect(labelled("describe('sleepSync', () => { it('blocks', () => { sleepSync(120) }) })", 'self-test')).toBeNull()
    expect(refusal("describe('lock', () => { it('blocks', () => { sleepSync(120) }) })", 'self-test')).toMatch(/names the helper/)
  })

  it('accepts only the two reason forms and the five categories', () => {
    expect(parseReason(FIXED_WAIT_REASON)).toEqual({ category: 'fixed-wait', why: '' })
    expect(parseReason('legitimate: poll: ends when the pid file appears with its content')).toMatchObject({ category: 'poll' })
    expect(parseReason('legitimate: poll step in a loop bounded by a deadline or a count; the loop ends on the pid file')).toHaveProperty('problem')
    expect(parseReason('legitimate: sleeping: ends when the pid file appears with its content')).toHaveProperty('problem')
    expect(parseReason('legitimate: poll: too short')).toHaveProperty('problem')
    expect(parseReason('fixed-wait: reviewed and fine')).toHaveProperty('problem')
  })

  it('refuses two identical calls in one test that disagree on category', () => {
    const a = 'tests/scratch.test.ts::it(a)::sleep(10)#1'
    const b = 'tests/scratch.test.ts::it(a)::sleep(10)#2'
    expect(ordinalGroupProblems({ [a]: FIXED_WAIT_REASON, [b]: 'legitimate: poll: ends when the pid file appears' })).toHaveLength(1)
    expect(ordinalGroupProblems({ [a]: FIXED_WAIT_REASON, [b]: FIXED_WAIT_REASON })).toEqual([])
  })
})
