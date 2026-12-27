import { spawnSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as path from 'node:path'

import { describe, expect, it } from 'vitest'

import { markerPath } from '../src/hook_ipc.js'

import { gitInitInto } from './helpers/git-repo.js'
import { busyTrace } from './helpers/sqlite_busy_trace.js'
import { bashDenyPayload, blockAutostart, cli, cliAsync, cold, expectSameRun, expectServedTotal, registerHookServerCleanup, relay, relayResult, runNode, sandbox, servedBySlot, servedTotal, startServer, until, waitForSlots } from './helpers/hook_server_sandbox.js'

registerHookServerCleanup()

describe('serving hook calls', () => {
  it('autostarts on the first hook call, then serves the next one with output identical to a cold run', async () => {
    const sb = sandbox()
    const baseline = cold(sb, ['hook', 'pre_tool_use'], { input: bashDenyPayload('hs-serve-cold') })
    expect(baseline.status, baseline.stderr).toBe(0)
    expect((JSON.parse(baseline.stdout) as { decision?: string }).decision, `stdout ${baseline.stdout}; stderr ${baseline.stderr}`).toBe('block')

    // Nothing to talk to yet: the client dispatches nothing, and starts slot 0 in the background.
    expect(relay(sb, 'pre_tool_use', bashDenyPayload('hs-serve-first'))).toBeNull()
    expect(fs.existsSync(markerPath('spawn-0', sb.dataDir))).toBe(true)
    const [started] = await waitForSlots(sb, [0])
    expect(started?.served).toBe(0)

    expect(relay(sb, 'pre_tool_use', bashDenyPayload('hs-serve-warm'))).toBe(baseline.stdout)
    await expectServedTotal(sb, 1)
  })

  // HAND-DERIVED: a hook payload past MAX_FRAME_BYTES (64 MiB, src/hook_ipc.ts) was handed over, the server dropped the connection on reading its length, and the client counted that as a lost request and failed it open, so the hook ran nowhere.
  it('runs a hook whose payload is too large for one frame locally, rather than failing it open', async () => {
    const sb = sandbox()
    blockAutostart(sb, [1])
    startServer(sb, 0)
    await waitForSlots(sb, [0])
    const payload = JSON.stringify({ ...(JSON.parse(bashDenyPayload('hs-oversize')) as object), padding: 'x'.repeat(65 * 1024 * 1024) })
    expect(relay(sb, 'pre_tool_use', payload)).toBeNull()
    expect(servedBySlot(sb)).toEqual({ 0: 0 })
  })

  // HAND-DERIVED: the recorder (tests/helpers/sqlite_busy_trace.ts) lists every busy_timeout the server process sets on a connection; the deny payload opens no database for its decision, so the connections seen are the stats write the request makes after it answers.
  it('opens the connections of a hook request with the short hook waits, not the 15 s indexing budget', async () => {
    const sb = sandbox()
    const trace = busyTrace(sb.base)
    blockAutostart(sb, [1])
    startServer(sb, 0, trace.env)
    await waitForSlots(sb, [0])
    expect(relay(sb, 'pre_tool_use', bashDenyPayload('hs-db-waits'))).not.toBeNull()
    await until('the hook request set a busy_timeout', () => (trace.seen().length > 0 ? true : undefined))
    expect(Math.max(...trace.seen())).toBeLessThan(1000)
  })

  it('does the same through the CommonJS client a shim loads, which finds the launcher beside its own file', async () => {
    const sb = sandbox()
    const baseline = cold(sb, ['hook', 'pre_tool_use'], { input: bashDenyPayload('hs-cjs-cold') })
    const driver = path.join(sb.base, 'relay-driver.cjs')
    fs.writeFileSync(driver, "const [clientPath, event] = process.argv.slice(2)\nrequire(clientPath).relayViaServer(event, require('node:fs').readFileSync(0, 'utf8')).then((out) => process.stdout.write(JSON.stringify({ out: out ?? null })))\n")
    const argv = [driver, path.join(path.dirname(sb.bundle), 'token-goat-hook-client.cjs'), 'pre_tool_use']
    // The CommonJS build has no import.meta.url; the start it makes here is proof its stand-in named the right directory, since the launcher it spawns is the one beside the client.
    expect(relayResult(runNode(sb, argv, { input: bashDenyPayload('hs-cjs-first') }))).toBeNull()
    await waitForSlots(sb, [0])
    expect(relayResult(runNode(sb, argv, { input: bashDenyPayload('hs-cjs-warm') }))).toBe(baseline.stdout)
    await expectServedTotal(sb, 1)
  })

  it('runs each request under its caller environment and working directory, so session state lands in each caller own home', async () => {
    const sb = sandbox()
    startServer(sb, 0)
    await waitForSlots(sb, [0])
    const homeA = path.join(sb.base, 'home-a')
    const homeB = path.join(sb.base, 'home-b')
    const envFile = path.join(sb.proj, '.env')
    fs.writeFileSync(envFile, 'FOO=bar\n')
    // Aged past the two-second tick so the first read is not racy: a file written moments before its first read counts as changed.
    const aged = new Date(Date.now() - 60 * 1000)
    fs.utimesSync(envFile, aged, aged)
    // Same session id from both homes: the .env re-read deny (src/hooks_read.ts) is keyed on session state under TOKEN_GOAT_HOME, so B must see a first read even after A has read the file.
    const read = JSON.stringify({ tool_name: 'Read', tool_input: { file_path: envFile }, session_id: 'hs-shared-session' })
    const decision = (out: string | null): string | undefined => {
      expect(out).not.toBeNull()
      return (JSON.parse(out as string) as { decision?: string }).decision
    }

    const a1 = relay(sb, 'pre_tool_use', read, { env: { TOKEN_GOAT_HOME: homeA } })
    expect(decision(a1)).not.toBe('block')
    // The server writes its stats row and closes its connections after the caller has the answer, and a call that reaches it meanwhile is answered busy and falls back (src/hook_client.ts HANDSHAKE_TIMEOUT_MS); the served count is the signal that work is over.
    await expectServedTotal(sb, 1)
    const b1 = relay(sb, 'pre_tool_use', read, { env: { TOKEN_GOAT_HOME: homeB } })
    expect(b1).toBe(a1)
    await expectServedTotal(sb, 2)
    // The host ran A's Read and sent its PostToolUse: a read counts once its result arrived, and the refusal below rests on that. FORMAT-DERIVED: post Read payload shape as in tests/hook_registry_policy_spawns_e2e.test.ts.
    const readDone = JSON.stringify({ tool_name: 'Read', tool_input: { file_path: envFile }, tool_response: { file: { content: 'FOO=bar' } }, session_id: 'hs-shared-session' })
    relay(sb, 'post_tool_use', readDone, { env: { TOKEN_GOAT_HOME: homeA } })
    await expectServedTotal(sb, 3)
    const a2 = relay(sb, 'pre_tool_use', read, { env: { TOKEN_GOAT_HOME: homeA } })
    expect(decision(a2), `second read answered ${String(a2)}`).toBe('block')
    await expectServedTotal(sb, 4)
    expect(fs.existsSync(path.join(homeA, 'sessions', 'hs-shared-session.json'))).toBe(true)
    expect(fs.existsSync(path.join(homeB, 'sessions', 'hs-shared-session.json'))).toBe(true)
    expect(fs.existsSync(path.join(sb.home, 'sessions', 'hs-shared-session.json'))).toBe(false)

    // Relative paths resolve against each caller's own directory, one after the other in the same process.
    const dirA = path.join(sb.base, 'cwd-a')
    const dirB = path.join(sb.base, 'cwd-b')
    fs.mkdirSync(dirA)
    fs.mkdirSync(dirB)
    fs.writeFileSync(path.join(dirA, 'doc.md'), '# A\n\n## Part\n\nfrom directory A\n')
    fs.writeFileSync(path.join(dirB, 'doc.md'), '# B\n\n## Part\n\nfrom directory B\n')
    expect(cli(sb, ['section', 'doc.md::Part'], { cwd: dirA }).stdout).toContain('from directory A')
    expect(cli(sb, ['section', 'doc.md::Part'], { cwd: dirB }).stdout).toContain('from directory B')
    await expectServedTotal(sb, 6)
  })
})

describe('warm CLI', () => {
  it('answers read-only commands with the same stdout, stderr and exit code as a cold run, including a failing one', async () => {
    const sb = sandbox()
    startServer(sb, 0)
    await waitForSlots(sb, [0])
    const cases: string[][] = [
      ['section', 'notes.md::Alpha'],
      ['outline', 'notes.md'],
      ['section', 'missing.md::Alpha'],
    ]
    let served = 0
    for (const args of cases) {
      const expected = cold(sb, args)
      const actual = cli(sb, args)
      expectSameRun(actual, expected)
      served++
      await expectServedTotal(sb, served, args.join(' '))
    }
    // HAND-DERIVED guard on the fixture itself: the failing case really fails, and the others really print the file.
    expect(cold(sb, ['section', 'missing.md::Alpha']).status).toBe(1)
    expect(cold(sb, ['section', 'notes.md::Alpha']).stdout).toContain('alpha body')
  })

  // The index-backed analysis commands. Each was left to a fresh Node start on every call although it only reads the index, and a served run is worth having only if it prints what the cold run prints, byte for byte.
  it('answers the index-backed analysis commands with the same stdout, stderr and exit code as a cold run', async () => {
    const sb = sandbox()
    // HAND-DERIVED fixture: two source files and a test file whose call graph is written out below, so each command's answer is known before it runs.
    fs.mkdirSync(path.join(sb.proj, 'src'))
    fs.mkdirSync(path.join(sb.proj, 'tests'))
    fs.writeFileSync(path.join(sb.proj, 'src', 'helper.ts'), 'export function scaleValue(value: number, factor: number): number {\n  return value * factor\n}\n\nexport function unusedHelper(): number {\n  return 0\n}\n')
    fs.writeFileSync(
      path.join(sb.proj, 'src', 'calc.ts'),
      "import { scaleValue } from './helper'\n\nexport interface CalcOptions {\n  factor: number\n}\n\nexport function computeTotal(values: number[], opts: CalcOptions): number {\n  let total = 0\n  for (const v of values) total += scaleValue(v, opts.factor)\n  return total\n}\n\nexport function reportTotal(values: number[]): string {\n  return String(computeTotal(values, { factor: 2 }))\n}\n",
    )
    fs.writeFileSync(path.join(sb.proj, 'tests', 'calc.test.ts'), "import { computeTotal } from '../src/calc'\n\nexport function checkComputeTotal(): boolean {\n  return computeTotal([1], { factor: 1 }) === 1\n}\n")
    gitInitInto(sb.proj)
    expect(fs.existsSync(path.join(sb.proj, '.git', 'HEAD')), 'the project is a git repository').toBe(true)
    expect(spawnSync('git', ['add', '-A'], { cwd: sb.proj }).status).toBe(0)
    const indexed = cold(sb, ['index', '.'])
    expect(indexed.status, indexed.stderr).toBe(0)
    // Each case with a line its cold run must print, so a pair of empty answers cannot pass as equal.
    const cases: Array<[string[], string]> = [
      [['find', 'compute'], 'src/calc.ts'],
      [['locate', 'computeTotal'], 'src/calc.ts:7-11 [function] computeTotal'],
      [['callers', 'scaleValue'], 'computeTotal\tsrc/calc.ts:9'],
      [['call-chain', 'scaleValue'], 'scaleValue -> computeTotal -> reportTotal'],
      [['impact', 'scaleValue'], 'reportTotal\t(hops: 2)'],
      [['dead'], 'unusedHelper\tsrc/helper.ts:5'],
      [['deps', 'src/calc.ts'], 'src/helper.ts'],
      [['types'], 'CalcOptions\tinterface\tsrc/calc.ts:3'],
      [['scope', 'src/calc.ts:9'], 'computeTotal\tfunction\tsrc/calc.ts:7-11'],
      [['similar', 'src/calc.ts::computeTotal'], 'reportTotal\tfunction\tsrc/calc.ts:13'],
      [['context-for', 'compute the scaled total'], 'src/calc.ts::computeTotal'],
      [['test-for', 'src/calc.ts'], 'tests/calc.test.ts'],
      [['callers', 'noSuchSymbolAnywhere'], 'Symbol not found: "noSuchSymbolAnywhere"'],
    ]
    // The cold runs only read the index, so they start together before the server does: one after another they were 13 Node starts in a row, and with a status call per case the test took 45 s alone and passed its 120 s limit under full-suite load.
    const expected = await Promise.all(cases.map(([args]) => cliAsync(sb, args, { env: { TOKEN_GOAT_HOOK_SERVER: '0' } })))
    cases.forEach(([args, mustPrint], i) => expect(expected[i]!.stdout + expected[i]!.stderr, args.join(' ')).toContain(mustPrint))
    // The failing case really fails, so the exit code is compared on a non-zero one too.
    expect(expected[cases.length - 1]!.status).toBe(1)
    startServer(sb, 0)
    await waitForSlots(sb, [0])
    cases.forEach(([args], i) => expectSameRun(cli(sb, args), expected[i]!))
    // One call at a time, so the total reaches the case count only if every call was served.
    await expectServedTotal(sb, cases.length)
  }, 120_000)

  it('leaves --help to the local CLI', async () => {
    const sb = sandbox()
    startServer(sb, 0)
    await waitForSlots(sb, [0])
    expectSameRun(cli(sb, ['section', '--help']), cold(sb, ['section', '--help']))
    expect(servedTotal(sb)).toBe(0)
  })
})
