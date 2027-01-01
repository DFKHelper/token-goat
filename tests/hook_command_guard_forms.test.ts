/** Guarded hook command per host shell with a stand-in native client; conformance tests cover the real one. */
import { spawnSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { removeTree } from './helpers/remove_tree.js'

import {
  buildGuardedCommand,
  GUARD_VERSION,
  guardedPaths,
  HookCommandRewriteError,
  parseGuardedCommand,
  type GuardShell,
} from '../src/hook_guard.js'
import { ASYNC_DETACH_LINE, isAsyncDetachEligible, noopFor } from '../src/hook_adapters.js'
import { hookCommandRewrittenSpan, nativeHookCommandLine, splitHookCommand } from '../src/native_hook.js'
import { powerShellCommandArgs, resolvePowerShell, resolveWindowsBash } from '../src/shell.js'
import { HARNESS_HOOK_PAYLOADS } from './fixtures/harness_hook_payloads.js'
import { mapBounded, SPAWN_CONCURRENCY, spawnAsync } from './helpers/spawn_async.js'

const WIN = process.platform === 'win32'
const SPECIAL_DIR = `tg q'x $y %z% (a) & é`

const STAND_EXE = `process.stdin.resume()
process.stdin.on('end', () => {
const code = process.env.TG_TEST_EXIT === '2' ? 2 : 0
process.stdout.write(JSON.stringify(code === 2 ? { route: 'exe', decision: 'block' } : { route: 'exe' }))
process.exitCode = code
})
`
const STAND_SHIM = `process.stdin.resume()
process.stdin.on('end', () => {
const code = process.env.TG_TEST_EXIT === '2' ? 2 : 0
process.stdout.write(JSON.stringify(code === 2 ? { route: 'node', decision: 'block' } : { route: 'node' }))
process.exitCode = code
})
`

function shellProgram(
  shell: GuardShell,
): { program: string; args: (command: string) => string[]; verbatim?: boolean } | null {
  // cmd.exe /d /s /c "<command>": /s strips the outer quotes and keeps the inner ones, as a cmd host does.
  if (shell === 'cmd')
    return WIN
      ? {
          program: process.env['ComSpec'] ?? 'cmd.exe',
          args: (c) => ['/d', '/s', '/c', `"${c}"`],
          verbatim: true,
        }
      : null
  if (shell === 'sh') {
    const program = WIN ? resolveWindowsBash() : '/bin/sh'
    return program === null ? null : { program, args: (c) => ['-c', c] }
  }
  const program = resolvePowerShell()
  if (!WIN && !fs.existsSync(program)) return null
  return { program, args: powerShellCommandArgs }
}

const shells: GuardShell[] = (['sh', 'powershell', 'cmd'] as const).filter(
  (s) => s === 'sh' || shellProgram(s) !== null,
)
const CMD_SPECIAL_DIR = SPECIAL_DIR.replace('%z%', 'z')

interface Row {
  harness: string
  event: string
  shell: GuardShell
}

const wiringRows: Row[] = []
for (const c of HARNESS_HOOK_PAYLOADS) {
  for (const shell of shells)
    if (!wiringRows.some((r) => r.harness === c.harness && r.event === c.event && r.shell === shell))
      wiringRows.push({ harness: c.harness, event: c.event, shell })
}

type ExeState = 'ok' | 'missing' | 'empty' | 'not-executable' | 'garbage'
type Route = 'exe' | 'node' | 'safe'

interface Layout {
  exe: ExeState
  shim: boolean
  nodeAbs: boolean
  nodeOnPath: boolean
  dirName?: string
  exit?: 2
  // Command paths name the same files through the administrative share of localhost.
  unc?: true
}

let root = ''
let nodeCopy = ''

beforeAll(() => {
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-guard-forms-')))
  nodeCopy = path.join(root, WIN ? 'node-copy.exe' : 'node-copy')
  fs.copyFileSync(process.execPath, nodeCopy)
  fs.chmodSync(nodeCopy, 0o755)
})

afterAll(() => {
  if (root !== '') removeTree(root)
})

interface Outcome {
  status: number | null
  stdout: string
  route: Route
  markerWritten: boolean
  notice: { schema?: number; events?: Array<{ route?: string }> } | undefined
}

let counter = 0

/** The administrative-share UNC spelling of a local drive path. */
function uncOf(p: string): string {
  return `\\\\localhost\\${p.slice(0, 1)}$${p.slice(2)}`
}

async function run(row: Row, layout: Layout): Promise<Outcome> {
  const prog = shellProgram(row.shell)
  if (prog === null) throw new Error(`no ${row.shell} shell on this machine`)
  const dirName =
    row.shell === 'cmd' && layout.dirName === SPECIAL_DIR ? CMD_SPECIAL_DIR : (layout.dirName ?? 'd')
  const dir = path.join(root, `case-${String(counter++)}`, dirName)
  fs.mkdirSync(dir, { recursive: true })
  const exePath = path.join(dir, WIN ? 'tg-hook.exe' : 'tg-hook')
  const at = (p: string): string => (layout.unc === true ? uncOf(p) : p)
  const standExe = path.join(dir, 'stand_exe.cjs')
  const shim = path.join(dir, 'token-goat-shim.cjs')
  fs.writeFileSync(standExe, STAND_EXE)
  if (layout.shim) fs.writeFileSync(shim, STAND_SHIM)
  if (layout.exe === 'ok' || layout.exe === 'not-executable') fs.copyFileSync(nodeCopy, exePath)
  if (layout.exe === 'empty') fs.writeFileSync(exePath, '')
  if (layout.exe === 'garbage')
    fs.writeFileSync(exePath, Buffer.from([0x7f, 0x00, 0x01, 0x02, 0xff, 0xfe, 0x80, 0x81, 0x90]))
  if (layout.exe === 'not-executable' && !WIN) fs.chmodSync(exePath, 0o644)
  if (layout.exe === 'garbage' && !WIN) fs.chmodSync(exePath, 0o755)
  const nodeAbs = layout.nodeAbs ? process.execPath : path.join(dir, 'no-such-node', WIN ? 'node.exe' : 'node')
  const wired = nativeHookCommandLine(
    row.shell,
    at(exePath),
    row.harness as never,
    at(shim),
    row.event,
    at(path.join(dir, 'token-goat.mjs')),
  )
  const parsed = wired === undefined ? undefined : parseGuardedCommand(wired)
  if (parsed === undefined || parsed.kind !== 'v1')
    throw new Error(
      `the wiring row ${JSON.stringify(row)} did not produce a guarded command: ${String(wired)}`,
    )
  const marker = path.join(dir, 'hook-broken.json')
  const safe = noopFor(row.harness as never, row.event)
  expect(parsed.safe).toBe(safe)
  const command = buildGuardedCommand({
    shell: row.shell,
    native: [at(exePath), at(standExe), '--', nodeAbs, at(shim)],
    safe,
    marker: at(marker),
  })
  // The cmd form starts `powershell`, which cmd.exe finds on PATH: keep that directory on PATH.
  const shellDirs =
    row.shell === 'cmd'
      ? [
          path.dirname(prog.program),
          path.join(process.env['SystemRoot'] ?? 'C:/Windows', 'System32', 'WindowsPowerShell', 'v1.0'),
        ]
      : [path.dirname(prog.program), ...(row.shell === 'sh' && !WIN ? ['/usr/bin'] : [])]
  const pathEnv = (layout.nodeOnPath ? [path.dirname(process.execPath), ...shellDirs] : shellDirs).join(
    path.delimiter,
  )
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: pathEnv,
    ...(layout.exit === 2 ? { TG_TEST_EXIT: '2' } : { TG_TEST_EXIT: '' }),
  }
  const r = await spawnAsync(prog.program, prog.args(command), {
    env,
    timeoutMs: 60_000,
    cwd: dir,
    input: '{}',
    verbatim: prog.verbatim === true,
  })
  // A shell that ended by a signal, or was ended by the timer, has no route to read: fail with its signal and stderr, never as 'safe'.
  if (r.status === null)
    throw new Error(
      `${row.shell} shell for exe ${layout.exe} ended with no exit status (signal ${String(r.signal)}, timedOut ${String(r.timedOut)}, after ${String(r.durationMs)} ms); stdout ${JSON.stringify(r.stdout)}; stderr ${JSON.stringify(r.stderr)}`,
    )
  const out = r.stdout
  const route: Route = out.includes('"route":"exe"') ? 'exe' : out.includes('"route":"node"') ? 'node' : 'safe'
  return {
    status: r.status,
    stdout: out,
    route,
    markerWritten: fs.existsSync(marker),
    notice: fs.existsSync(marker) ? parseNotice(fs.readFileSync(marker, 'utf8')) : undefined,
  }
}

function expectedRoute(l: Layout): Route {
  if (l.exe === 'ok') return 'exe'
  if (l.shim && (l.nodeAbs || l.nodeOnPath)) return 'node'
  return 'safe'
}

const CASES: ReadonlyArray<readonly [string, Layout]> = [
  ['exe present', { exe: 'ok', shim: true, nodeAbs: true, nodeOnPath: true }],
  ['exe missing', { exe: 'missing', shim: true, nodeAbs: true, nodeOnPath: true }],
  ['exe and shim missing', { exe: 'missing', shim: false, nodeAbs: true, nodeOnPath: true }],
]

describe('the guarded command on every wiring row, in its own shell', () => {
  it('derives its rows from the wirings', () => {
    expect(wiringRows.length).toBeGreaterThan(10)
    expect(new Set(wiringRows.map((r) => r.harness))).toEqual(
      new Set(HARNESS_HOOK_PAYLOADS.map((c) => c.harness)),
    )
  })

  for (const row of wiringRows) {
    it(`${row.harness} ${row.event} via ${row.shell}: exe, Node, then the safe answer, exit 0`, async () => {
      // The three layouts are separate shell processes, so they run together; the assertions still run in layout order.
      const outs = await mapBounded(CASES, SPAWN_CONCURRENCY, ([, layout]) => run(row, layout))
      CASES.forEach(([name, layout], i) => {
        const o = outs[i]!
        const want = expectedRoute(layout)
        expect(o.route, `${name}: ${o.stdout}`).toBe(want)
        expect(o.status, name).toBe(0)
        if (want === 'safe') {
          expect(o.stdout, name).toBe(noopFor(row.harness as never, row.event))
          expect(o.markerWritten, name).toBe(true)
          expect(o.notice?.schema, name).toBe(1)
          expect(o.notice?.events?.[0]?.route, name).toBe('guard')
        } else expect(o.markerWritten, name).toBe(false)
      })
    })
  }
})

describe('the guard on the routes the wiring rows do not cross', () => {
  const rep = (shell: GuardShell): Row => ({ harness: 'claudecode', event: 'pre_tool_use', shell })
  const EXOTIC: ReadonlyArray<readonly [string, Layout]> = [
    ['exe of zero bytes', { exe: 'empty', shim: true, nodeAbs: true, nodeOnPath: false }],
    [
      'exe not executable (or not a program on Windows)',
      { exe: WIN ? 'garbage' : 'not-executable', shim: true, nodeAbs: true, nodeOnPath: false },
    ],
    ['exe of garbage bytes', { exe: 'garbage', shim: true, nodeAbs: true, nodeOnPath: false }],
    [
      'the registered node gone, node on PATH',
      { exe: 'missing', shim: true, nodeAbs: false, nodeOnPath: true },
    ],
    [
      'node missing from PATH and from its registered path',
      { exe: 'missing', shim: true, nodeAbs: false, nodeOnPath: false },
    ],
    [
      'special characters in every path, exe present',
      { exe: 'ok', shim: true, nodeAbs: true, nodeOnPath: false, dirName: SPECIAL_DIR },
    ],
    [
      'special characters in every path, exe missing',
      { exe: 'missing', shim: true, nodeAbs: true, nodeOnPath: false, dirName: SPECIAL_DIR },
    ],
    ['UNC paths, exe present', { exe: 'ok', shim: true, nodeAbs: true, nodeOnPath: false, unc: true }],
    ['UNC paths, exe missing', { exe: 'missing', shim: true, nodeAbs: true, nodeOnPath: false, unc: true }],
    ['UNC paths, nothing runs', { exe: 'missing', shim: false, nodeAbs: true, nodeOnPath: false, unc: true }],
    [
      'special characters in every path, nothing runs',
      { exe: 'missing', shim: false, nodeAbs: true, nodeOnPath: false, dirName: SPECIAL_DIR },
    ],
  ]
  for (const shell of shells) {
    for (const [name, layout] of EXOTIC) {
      it.skipIf(layout.unc === true && !WIN)(`${name} through ${shell}`, async () => {
        const o = await run(rep(shell), layout)
        expect(o.route, o.stdout).toBe(expectedRoute(layout))
        expect(o.status).toBe(0)
        if (o.route === 'safe') expect(o.markerWritten).toBe(true)
      })
    }
    it(`an exit 2 block with its JSON still blocks through ${shell}, on the exe and the Node route`, async () => {
      const exitTwo: Layout[] = [
        { exe: 'ok', shim: true, nodeAbs: true, nodeOnPath: false, exit: 2 },
        { exe: 'missing', shim: true, nodeAbs: true, nodeOnPath: false, exit: 2 },
      ]
      const runs = await mapBounded(exitTwo, SPAWN_CONCURRENCY, (layout) => run(rep(shell), layout))
      const viaExe = runs[0]!
      const viaNode = runs[1]!
      expect(viaExe.status).toBe(2)
      expect(JSON.parse(viaExe.stdout)).toEqual({ route: 'exe', decision: 'block' })
      expect(viaNode.status).toBe(2)
      expect(JSON.parse(viaNode.stdout)).toEqual({ route: 'node', decision: 'block' })
    })
  }
})

function prng(seed: number): () => number {
  let a = seed
  return () => {
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const ALPHABET = [..."abcXYZ019 _-./\\:'\"$&()%;|<>!*~`{}[]#=,@^+?é日\u{1F600}‘’‚‛"]

describe('the parser reads back what the builder wrote', () => {
  const rand = prng(20261117)
  const word = (): string => {
    const n = Math.floor(rand() * 14)
    return Array.from({ length: n }, () => ALPHABET[Math.floor(rand() * ALPHABET.length)]!).join('')
  }
  for (const shell of shells) {
    it(`round-trips random words through ${shell}`, () => {
      for (let i = 0; i < 300; i++) {
        // cmd.exe cannot carry a percent sign or double quote in a path word: the builder refuses it.
        const w = (): string => (shell === 'cmd' ? word().replace(/["%]/g, '') : word())
        const native = [w(), '--harness', w(), '--', w(), w(), w()]
        const safe = word().replace(/%/g, '')
        const marker = w()
        const line = buildGuardedCommand({ shell, native, safe, marker })
        const back = parseGuardedCommand(line)
        expect(back, JSON.stringify({ native, safe, marker })).toEqual({
          kind: 'v1',
          shell,
          native,
          safe,
          marker,
        })
      }
    })
  }
  it('round-trips the special-character path of every shell in both guard forms', () => {
    for (const shell of shells) {
      const bin = path.join(root || os.tmpdir(), shell === 'cmd' ? CMD_SPECIAL_DIR : SPECIAL_DIR, 'tg-hook.exe')
      const line = buildGuardedCommand({
        shell,
        native: [bin, '--', 'node', 'shim.cjs'],
        safe: '{"a":"it\'s"}',
        marker: bin + '.json',
      })
      const back = parseGuardedCommand(line)
      expect(back?.kind).toBe('v1')
      if (back?.kind === 'v1') expect(guardedPaths(back)).toEqual([bin, bin + '.json'])
      expect(splitHookCommand(line, shell)[0]).toBe(bin)
    }
  })
  it('refuses an unquotable word; reads a newer version as newer and a damaged one as malformed', () => {
    for (const bad of ['a\nb', 'a\rb', 'a\0b']) {
      expect(() =>
        buildGuardedCommand({ shell: 'sh', native: [bad], safe: '{}', marker: 'm' }),
      ).toThrow(HookCommandRewriteError)
    }
    if (WIN) {
      for (const bad of ['C:/a"b/tg-hook.exe', 'C:/%TEMP%/tg-hook.exe']) {
        expect(
          () =>
            buildGuardedCommand({
              shell: 'cmd',
              native: [bad, '--', 'node', 's.cjs'],
              safe: '{}',
              marker: 'm',
            }),
          bad,
        ).toThrow(HookCommandRewriteError)
      }
    }
    expect(parseGuardedCommand(`: tg-guard-v${String(GUARD_VERSION + 1)}; whatever`)).toEqual({
      kind: 'newer',
      version: GUARD_VERSION + 1,
    })
    expect(parseGuardedCommand(`: tg-guard-v${String(GUARD_VERSION)}; exit 0`)?.kind).toBe('malformed')
    expect(parseGuardedCommand('token-goat hook x')).toBeUndefined()
  })
})

describe('a UNC path in the sh form', () => {
  const UNC_EXE = uncOf('C:\\tg dir\\native\\tg-hook.exe')
  const input = (shell: GuardShell) => ({
    shell,
    native: [UNC_EXE, '--', 'node', 'C:\\s.cjs'],
    safe: '{}',
    marker: uncOf('C:\\tg dir\\m.json'),
  })

  it('is written with forward slashes, which Git Bash passes on whole, and has no backslash pair', () => {
    const command = buildGuardedCommand(input('sh'))
    expect(command).toContain(`'//localhost/C$/tg dir/native/tg-hook.exe'`)
    expect(command).not.toContain('\\\\')
    const parsed = parseGuardedCommand(command)
    const client = parsed?.kind === 'v1' ? parsed.native[0] : undefined
    expect(client).toBe('//localhost/C$/tg dir/native/tg-hook.exe')
  })

  it('stays a backslash UNC path in PowerShell, which keeps backslashes whole', () => {
    const parsed = parseGuardedCommand(buildGuardedCommand(input('powershell')))
    expect(parsed).toMatchObject({ kind: 'v1', native: [UNC_EXE, '--', 'node', 'C:\\s.cjs'] })
  })
})

describe('the early async-marker forwarding is built only for events that can be eligible', () => {
  const SHELLS_ALL: GuardShell[] = ['sh', 'powershell', 'cmd']
  const EVENTS = ['subagent_stop', 'post_tool_use', 'pre_tool_use', 'session_start', 'stop', 'user_prompt']
  const PAYLOAD = JSON.stringify({ tool_name: 'Write', tool_input: { file_path: 'a.ts' } })
  const canBeEligible = (event: string): boolean =>
    isAsyncDetachEligible(event, PAYLOAD) || isAsyncDetachEligible(event, '{}')
  const build = (shell: GuardShell, event: string): string =>
    buildGuardedCommand({
      shell,
      native: ['/x/tg-hook', '--event', event, '--', '/x/node', '/x/shim.cjs', event, '/x/e.mjs'],
      safe: '{}',
      marker: '/x/hook-broken.json',
    })
  const forwards = (shell: GuardShell, command: string): boolean =>
    shell === 'sh' ? command.includes('dd bs=1 count=15') : command.includes('function tgm')

  for (const shell of SHELLS_ALL) {
    it(`${shell}: exactly the events isAsyncDetachEligible can accept get the forwarding stage`, () => {
      for (const event of EVENTS) {
        expect({ event, forwards: forwards(shell, build(shell, event)) }).toEqual({
          event,
          forwards: canBeEligible(event),
        })
      }
    })

    it(`${shell}: the forwarding text round-trips and holds no word Grok CLI rewrites`, () => {
      for (const event of EVENTS) {
        const command = build(shell, event)
        expect(hookCommandRewrittenSpan(command, 'grok')).toBeUndefined()
        expect(parseGuardedCommand(command)).toMatchObject({
          kind: 'v1',
          native: ['/x/tg-hook', '--event', event, '--', '/x/node', '/x/shim.cjs', event, '/x/e.mjs'],
          safe: '{}',
          marker: '/x/hook-broken.json',
        })
      }
    })

    it(`${shell}: the marker the guard forwards is the one the shims print`, () => {
      const written = ASYNC_DETACH_LINE.trim().replaceAll('"', shell === 'cmd' ? "'+[char]34+'" : '"')
      expect(build(shell, 'subagent_stop')).toContain(written)
    })
  }
})

describe('a cmd hook path keeps ^ & and space, and refuses a percent pair', () => {
  // FORMAT-DERIVED: https://learn.microsoft.com/en-us/windows-server/administration/windows-commands/cmd
  const ARGV = ['/x/tg-hook', '--', '/x/node', '/x/shim.cjs', 'pre_tool_use', '/x/e.mjs']

  it('keeps the caret, ampersand and space inside the quoted PowerShell script', () => {
    const line = buildGuardedCommand({
      shell: 'cmd', native: ['C:/x ^& y/tg-hook', ...ARGV.slice(1)], safe: '{"a":true}', marker: '/x/hook-broken.json',
    })
    expect(line).toContain("'C:/x ^& y/tg-hook'")
  })

  it('refuses a percent pair in a path word instead of writing a command cmd.exe rewrites', () => {
    expect(() => buildGuardedCommand({
      shell: 'cmd', native: ['C:/x %PROBE_X% y/tg-hook', ...ARGV.slice(1)], safe: '{"a":true}', marker: '/x/hook-broken.json',
    })).toThrow(/percent sign/)
  })
})

describe('the cmd form answers when PowerShell cannot be started', () => {
  const ARGV = ['/x/tg-hook', '--', '/x/node', '/x/shim.cjs', 'pre_tool_use', '/x/e.mjs']
  const cmdLine = (safe: string): string =>
    buildGuardedCommand({ shell: 'cmd', native: ARGV, safe, marker: '/x/hook-broken.json' })

  // Provenance: CAPTURE (cmd.exe on Windows 11): a program cmd cannot find sets errorlevel 9009.
  it('ends with a branch on status 9009 that prints the safe answer and exits 0, else keeps the status', () => {
    const line = cmdLine('{"a":true}')
    expect(line.endsWith(' & if errorlevel 9009 (echo {"a":true}& exit /b 0) else exit /b')).toBe(true)
    expect(line.length, 'cmd.exe refuses a command line over 8191 characters').toBeLessThan(8191)
  })

  it('still parses back to its argv, safe answer and marker', () => {
    expect(parseGuardedCommand(cmdLine('{"a":true}'))).toMatchObject({
      kind: 'v1', shell: 'cmd', native: ARGV, safe: '{"a":true}', marker: '/x/hook-broken.json',
    })
  })

  it('prints nothing, exit 0, for a harness whose safe answer is empty', () => {
    expect(cmdLine('').endsWith(' & if errorlevel 9009 (type nul& exit /b 0) else exit /b')).toBe(true)
  })

  it.each(['{"a":"x & y"}&', '{"a":"b"} | x', '{"a":"b\\"c"}', '{"a":"b', '(x)', '{"a":"^"} ^', 'ON'])(
    'prints nothing for a safe answer cmd.exe would parse as more than one command (%s)',
    (safe) => {
      expect(cmdLine(safe).endsWith(' & if errorlevel 9009 (type nul& exit /b 0) else exit /b')).toBe(true)
    },
  )

  it('builds for every safe answer a harness prints, within the cmd line limit', () => {
    for (const harness of ['claudecode', 'codex', 'grok', 'kimi', 'copilot_cli'] as const) {
      for (const event of ['pre_tool_use', 'post_tool_use', 'stop', 'pre_compact', 'user_prompt_submit']) {
        const line = cmdLine(noopFor(harness, event))
        expect(line.length, `${harness} ${event}`).toBeLessThan(8191)
        const prints = noopFor(harness, event) === '' ? '(type nul&' : '(echo '
        expect(line, `${harness} ${event} prints its own safe answer`).toContain(prints)
        expect(parseGuardedCommand(line), `${harness} ${event}`).toMatchObject({ kind: 'v1', shell: 'cmd' })
      }
    }
  })

  // Provenance: CAPTURE: real cmd.exe on this host, PATH holding one empty directory (no PowerShell, no client).
  it.runIf(WIN)('prints the safe answer, exit 0, under cmd.exe when PowerShell is not on PATH', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-cmd-nops-'))
    try {
      const safe = '{"hookSpecificOutput":{"hookEventName":"PreToolUse"},"x":[1,2]}'
      const line = cmdLine(safe)
      // 10 s bound vs a 39 ms measured wall (verbose reporter, win32, one run); SIGKILL ends a hung cmd.exe.
      const r = spawnSync(process.env['ComSpec'] ?? 'cmd.exe', ['/d', '/s', '/c', `"${line}"`], {
        encoding: 'utf8', windowsVerbatimArguments: true, windowsHide: true, cwd: dir, input: '{}',
        timeout: 10_000, killSignal: 'SIGKILL',
        env: { PATH: dir, SystemRoot: process.env['SystemRoot'] ?? 'C:/Windows' },
      })
      expect({ status: r.status, stdout: r.stdout.trim() }).toEqual({ status: 0, stdout: safe })
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})

function parseNotice(raw: string): Outcome['notice'] {
  try {
    return JSON.parse(raw) as Outcome['notice']
  } catch (e) {
    throw new Error(`the notice the guard wrote is not JSON (${String(e)}): ${raw}`, { cause: e })
  }
}
