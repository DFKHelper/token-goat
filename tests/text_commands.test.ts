/** Regression tests for the todo / trace / logfold / lockdeps / note / hot / recent / ignores CLI commands. Every test drives the REAL registered command via the built bundle so the injected-seam trap cannot hide a broken default path. Mutation-verify targets (three non-trivial helpers): 1. logfold fold counter — break normalizeVolatile so near-identical lines do NOT collapse; the (xN) assertion fails; restore from scratchpad backup confirms recovery. 2. hot cross-file aggregation — break += to last-wins; multi-session total test fails; restore. 3. todo string-literal exclusion — break isInsideStringLiteral; a quoted TODO appears; restore. */

import { spawnSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { pathToFileURL } from 'node:url'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { normalizePath } from '../src/paths.js'
import { BUNDLE, ROOT } from './helpers/bundle.js'
import { runBatched, stopBatchCli } from './helpers/batch-cli.js'

interface RunResult {
  status: number | null
  stdout: string
  stderr: string
}

let tmpDir: string

// Batched against one long-lived bundle process, which costs 3.2ms per call against 218ms for a spawn -- the command itself is free, so a spawn here is ~215ms of Node evaluating the bundle. Calls carrying stdin still spawn for real: the batch protocol passes argv, cwd and env, not a stdin stream, and quietly dropping the input would make a `trace` assertion pass for the wrong reason. tests/batch_serve_equivalence.test.ts pins that the batched path and the spawned path produce identical stdout, stderr and status.
async function run(
  args: string[],
  opts: { cwd?: string; env?: NodeJS.ProcessEnv; input?: string } = {},
): Promise<RunResult> {
  if (opts.input !== undefined) {
    const res = spawnSync(process.execPath, [BUNDLE, ...args], {
      cwd: opts.cwd ?? tmpDir,
      encoding: 'utf8',
      timeout: 30000,
      env: opts.env ?? process.env,
      input: opts.input,
    })
    return { status: res.status, stdout: res.stdout ?? '', stderr: res.stderr ?? '' }
  }
  return runBatched(args, { cwd: opts.cwd ?? tmpDir, env: opts.env ?? process.env })
}

function isolatedEnv(base: string): NodeJS.ProcessEnv {
  return { ...process.env, LOCALAPPDATA: base, XDG_DATA_HOME: base, TOKEN_GOAT_HOME: base }
}

beforeAll(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-text-cmds-'))
})

afterAll(() => {
  stopBatchCli()
  fs.rmSync(tmpDir, { recursive: true, force: true })
})

// ── todo ────────────────────────────────────────────────────────────────────

describe('todo command', () => {
  it('finds TODO and FIXME markers in a source file', async () => {
    const src = path.join(tmpDir, 'markers.ts')
    fs.writeFileSync(src, 'const x = 1 // TODO: fix this\nfunction f() {} // FIXME: broken\n', 'utf8')
    const r = await run(['todo', src])
    expect(r.status, r.stderr).toBe(0)
    expect(r.stdout).toContain('TODO')
    expect(r.stdout).toContain('FIXME')
  })

  it('names each missing path on stderr, exits 1, and still searches the paths that exist', async () => {
    const src = path.join(tmpDir, 'present_for_missing_check.ts')
    fs.writeFileSync(src, 'const x = 1 // TODO: still searched\n', 'utf8')
    const gone1 = path.join(tmpDir, 'missing_todo_one.ts')
    const gone2 = path.join(tmpDir, 'missing_todo_two.ts')
    const r = await run(['todo', gone1, src, gone2])
    expect(r.status).toBe(1)
    expect(r.stderr).toContain('missing_todo_one.ts')
    expect(r.stderr).toContain('missing_todo_two.ts')
    expect(r.stdout).toContain('TODO')
  })

  it('a folder with no TODO markers exits 0', async () => {
    const dir = fs.mkdtempSync(path.join(tmpDir, 'empty-todo-'))
    fs.writeFileSync(path.join(dir, 'plain.ts'), 'const x = 1\n', 'utf8')
    const r = await run(['todo', dir])
    expect(r.status, r.stderr).toBe(0)
    expect(r.stdout).toContain('No TODO markers found.')
  })

  it('excludes TODO markers inside string literals (fail-on-buggy: breaks when isInsideStringLiteral is disabled)', async () => {
    const src = path.join(tmpDir, 'string_literal.ts')
    fs.writeFileSync(src, 'const msg = "TODO: this is in a string"\n', 'utf8')
    const r = await run(['todo', src])
    expect(r.status, r.stderr).toBe(0)
    // A TODO inside a double-quoted string must NOT appear as a marker item (file:line  TODO format).
    expect(r.stdout).not.toMatch(/:\d+\s+TODO/)
  })

  it('does not misclassify a comment after a string ending in an escaped backslash as inside the string (fail-on-buggy: single-char lookbehind miscounts escaped-backslash-then-quote)', async () => {
    const src = path.join(tmpDir, 'escaped_backslash.ts')
    fs.writeFileSync(src, 'const p = "path\\\\" // TODO: fix escaping\n', 'utf8')
    const r = await run(['todo', src])
    expect(r.status, r.stderr).toBe(0)
    expect(r.stdout).toMatch(/:\d+\s+TODO/)
  })

  it('does not drop a TODO whose comment line has an apostrophe before the marker (fail-on-buggy: single-quote parity misreads an apostrophe as an open string)', async () => {
    const src = path.join(tmpDir, 'apostrophe.ts')
    fs.writeFileSync(src, "# can't stop now, TODO: fix the parser\n", 'utf8')
    const r = await run(['todo', src])
    expect(r.status, r.stderr).toBe(0)
    expect(r.stdout).toMatch(/:\d+\s+TODO/)
  })

  it('still excludes a TODO inside a single-quoted-looking string when a real double-quoted string is open (guard: dropping single-quote gating must not reopen the double-quote exclusion)', async () => {
    const src = path.join(tmpDir, 'still_excluded.ts')
    fs.writeFileSync(src, 'const msg = "it\'s a TODO: fake marker"\n', 'utf8')
    const r = await run(['todo', src])
    expect(r.status, r.stderr).toBe(0)
    expect(r.stdout).not.toMatch(/:\d+\s+TODO/)
  })

  it('keeps a real marker that follows a rejected occurrence on the same line (regression: the scanner judged a line by its FIRST kind word, so prose "Note that" or a quoted "Note" ahead of a genuine FIXME:/TODO: dropped the whole line)', async () => {
    const src = path.join(tmpDir, 'marker_after_rejected.ts')
    // HAND-DERIVED: two line shapes written from the marker rules (upper case or colon = marker; double-quoted = excluded), independent of the scanner's regex. Line 1 has a prose word then a real FIXME; line 2 has a quoted kind word then a real TODO; line 3 has only prose and a quoted word, so it must stay excluded.
    fs.writeFileSync(
      src,
      '// Note that this is a hack; FIXME: replace with the real API\nconst label = "Note" // TODO: localize\nconst other = "TODO: fake" // note the hack here\n',
      'utf8',
    )
    const r = await run(['todo', src, '--json'])
    expect(r.status, r.stderr).toBe(0)
    const parsed = JSON.parse(r.stdout) as { items: Array<{ line: number; kind: string; text: string }> }
    expect(parsed.items.map((i) => [i.line, i.kind, i.text])).toEqual([
      [1, 'FIXME', 'replace with the real API'],
      [2, 'TODO', 'localize'],
    ])
  })

  it('does not match a marker name as a prefix of a longer identifier/word (regression: the marker regex had a leading \\b but no trailing one, so "\\s*:?\\s*" matched zero-width and swallowed the rest of a longer word like "NOTEBOOK" or "TODOLIST" into the captured text)', async () => {
    const src = path.join(tmpDir, 'prefix_word.ts')
    fs.writeFileSync(
      src,
      '// NOTEBOOK: this is just a variable name comment, not a marker\nconst TODOLIST = ["a", "b"]\nfunction HACKATHON() { return 1 }\n',
      'utf8',
    )
    const r = await run(['todo', src, '--json'])
    expect(r.status, r.stderr).toBe(0)
    const parsed = JSON.parse(r.stdout) as { items: Array<{ kind: string }> }
    expect(parsed.items).toEqual([])
  })

  it('does not report the ordinary English word "note" in prose as a NOTE marker (regression: the marker regex was case-insensitive, so "a note for this" matched; 681 of 800 hits on this repo were prose)', async () => {
    const src = path.join(tmpDir, 'prose_note.md')
    fs.writeFileSync(
      src,
      'A note for exactly this already existed and was printed elsewhere.\nNothing tested this note on any command.\nPlease note that the hack works here.\n',
      'utf8',
    )
    const r = await run(['todo', src, '--json'])
    expect(r.status, r.stderr).toBe(0)
    const parsed = JSON.parse(r.stdout) as { items: Array<{ kind: string }> }
    expect(parsed.items).toEqual([])
  })

  it('still reports a lower-case marker that carries a colon, which is a real comment convention', async () => {
    const src = path.join(tmpDir, 'lower_marker.ts')
    fs.writeFileSync(src, '// todo: fix this\n// note: the caller retries\n', 'utf8')
    const r = await run(['todo', src, '--json'])
    expect(r.status, r.stderr).toBe(0)
    const parsed = JSON.parse(r.stdout) as { items: Array<{ kind: string; text: string }> }
    expect(parsed.items.map((i) => i.kind)).toEqual(['TODO', 'NOTE'])
    expect(parsed.items.map((i) => i.text)).toEqual(['fix this', 'the caller retries'])
  })

  it('still reports an upper-case marker that carries no colon', async () => {
    const src = path.join(tmpDir, 'upper_no_colon.ts')
    fs.writeFileSync(src, '// TODO fix this\n', 'utf8')
    const r = await run(['todo', src, '--json'])
    expect(r.status, r.stderr).toBe(0)
    const parsed = JSON.parse(r.stdout) as { items: Array<{ kind: string; text: string }> }
    expect(parsed.items).toEqual([{ file: src, line: 1, kind: 'TODO', text: 'fix this' }])
  })

  it('--kinds limits which markers are reported', async () => {
    const src = path.join(tmpDir, 'kinds.ts')
    fs.writeFileSync(src, '// TODO: a\n// FIXME: b\n// HACK: c\n', 'utf8')
    const r = await run(['todo', src, '--kinds', 'HACK'])
    expect(r.status, r.stderr).toBe(0)
    expect(r.stdout).toContain('HACK')
    expect(r.stdout).not.toContain('TODO')
    expect(r.stdout).not.toContain('FIXME')
  })

  // Provenance: HAND-DERIVED the fixture lists one marker per kind; a trailing comma in --kinds splits to an empty kind that, as a substring match, hits every line.
  it('--kinds with a trailing comma ignores the empty kind instead of matching every line', async () => {
    const src = path.join(tmpDir, 'kinds_trailing_comma.ts')
    fs.writeFileSync(src, '// TODO: a\n// FIXME: b\nconst plain = 1\n', 'utf8')
    const r = await run(['todo', src, '--kinds', 'TODO,'])
    expect(r.status, r.stderr).toBe(0)
    expect(r.stdout).toContain('TODO')
    expect(r.stdout).not.toContain('FIXME')
    expect(r.stdout).not.toContain('plain')
  })

  it('--kinds made only of separators falls back to the default kinds like an empty --kinds', async () => {
    const src = path.join(tmpDir, 'kinds_only_commas.ts')
    fs.writeFileSync(src, '// TODO: a\n// FIXME: b\nconst plain = 1\n', 'utf8')
    const r = await run(['todo', src, '--kinds', ' , ,'])
    expect(r.status, r.stderr).toBe(0)
    expect(r.stdout).toContain('TODO')
    expect(r.stdout).toContain('FIXME')
    expect(r.stdout).not.toContain('plain')
  })

  it('--json emits parseable structured output', async () => {
    const src = path.join(tmpDir, 'json_out.ts')
    fs.writeFileSync(src, '// TODO: write tests\n// FIXME: handle error\n', 'utf8')
    const r = await run(['todo', src, '--json'])
    expect(r.status, r.stderr).toBe(0)
    const parsed = JSON.parse(r.stdout) as { items: Array<{ kind: string; text: string }> }
    expect(parsed.items.length).toBe(2)
    const kinds = parsed.items.map((i) => i.kind)
    expect(kinds).toContain('TODO')
    expect(kinds).toContain('FIXME')
  })

  it('--group kind groups output by marker type', async () => {
    const src = path.join(tmpDir, 'group.ts')
    fs.writeFileSync(src, '// TODO: a\n// FIXME: b\n', 'utf8')
    const r = await run(['todo', src, '--group', 'kind'])
    expect(r.status, r.stderr).toBe(0)
    expect(r.stdout).toContain('[TODO]')
    expect(r.stdout).toContain('[FIXME]')
  })

  it('treats a --kinds value with regex-special characters as a literal marker, not a regex pattern (regression: unescaped --kinds crashed cmdTodo with "Invalid regular expression")', async () => {
    const src = path.join(tmpDir, 'regex_kinds.ts')
    fs.writeFileSync(src, '// TODO: a\n', 'utf8')
    const r = await run(['todo', src, '--kinds', '('])
    expect(r.status, r.stderr).toBe(0)
    expect(r.stderr).not.toContain('Invalid regular expression')
    expect(r.stdout).toContain('No TODO markers found.')
  })
})

// ── trace ───────────────────────────────────────────────────────────────────

const SAMPLE_TRACEBACK = [
  'Traceback (most recent call last):',
  '  File "main.py", line 3, in run',
  '    result = helper()',
  '  File "/usr/lib/python3/site-packages/pkg/util.py", line 10, in util_fn',
  '    pass',
  'ValueError: bad input',
].join('\n')

describe('trace command', () => {
  it('filters stdlib/site-packages frames and keeps project frames', async () => {
    const r = await run(['trace'], { input: SAMPLE_TRACEBACK, cwd: tmpDir })
    expect(r.status, r.stderr).toBe(0)
    expect(r.stdout).toContain('main.py')
    expect(r.stdout).not.toContain('site-packages')
  })

  it('preserves the exception line', async () => {
    const r = await run(['trace'], { input: SAMPLE_TRACEBACK, cwd: tmpDir })
    expect(r.status, r.stderr).toBe(0)
    expect(r.stdout).toContain('ValueError: bad input')
  })

  it('emits a stderr note and exits 0 when no traceback is present', async () => {
    const r = await run(['trace'], { input: 'no traceback here\n', cwd: tmpDir })
    expect(r.status, r.stderr).toBe(0)
    expect(r.stderr).toContain('no traceback found')
  })

  it('--json emits parseable structured output', async () => {
    const r = await run(['trace', '--json'], { input: SAMPLE_TRACEBACK, cwd: tmpDir })
    expect(r.status, r.stderr).toBe(0)
    const parsed = JSON.parse(r.stdout) as { tracebacks: Array<{ frames: unknown[]; exception: string }> }
    expect(parsed.tracebacks.length).toBe(1)
    expect(parsed.tracebacks[0]?.exception).toContain('ValueError')
  })

  it('--keep N limits to last N project frames', async () => {
    const multi = [
      'Traceback (most recent call last):',
      '  File "a.py", line 1, in fa',
      '    x()',
      '  File "b.py", line 2, in fb',
      '    y()',
      'RuntimeError: oops',
    ].join('\n')
    const r = await run(['trace', '--keep', '1', '--json'], { input: multi, cwd: tmpDir })
    expect(r.status, r.stderr).toBe(0)
    const parsed = JSON.parse(r.stdout) as { tracebacks: Array<{ frames: unknown[] }> }
    expect(parsed.tracebacks[0]?.frames.length).toBe(1)
  })

  // Regression: a non-numeric or negative --keep value fell through Number.parseInt's NaN (NaN > 0 is false) or the sign check, so the `keepN > 0` guard silently disabled trimming instead of erroring, printing every frame unbounded.
  it('--keep abc errors instead of silently printing every frame', async () => {
    const multi = [
      'Traceback (most recent call last):',
      '  File "a.py", line 1, in fa',
      '    x()',
      'RuntimeError: oops',
    ].join('\n')
    const r = await run(['trace', '--keep', 'abc'], { input: multi, cwd: tmpDir })
    expect(r.status).not.toBe(0)
    expect(r.stderr).toContain('--keep')
  })

  it('--keep -5 errors instead of silently printing every frame', async () => {
    const multi = [
      'Traceback (most recent call last):',
      '  File "a.py", line 1, in fa',
      '    x()',
      'RuntimeError: oops',
    ].join('\n')
    const r = await run(['trace', '--keep', '-5'], { input: multi, cwd: tmpDir })
    expect(r.status).not.toBe(0)
    expect(r.stderr).toContain('--keep')
  })

  it('does not swallow the real traceback that follows a zero-frame traceback header (regression: an adjacent "Traceback (...)" header was consumed as the empty block\'s exception text instead of starting a new block)', async () => {
    const multi = [
      'Traceback (most recent call last):',
      'Traceback (most recent call last):',
      '  File "a.py", line 1, in fa',
      '    foo()',
      'ValueError: bad',
    ].join('\n')
    const r = await run(['trace', '--json'], { input: multi, cwd: tmpDir })
    expect(r.status, r.stderr).toBe(0)
    const parsed = JSON.parse(r.stdout) as { tracebacks: Array<{ frames: Array<{ file: string }>; exception: string }> }
    const real = parsed.tracebacks.find((t) => t.exception.includes('ValueError'))
    expect(real).toBeDefined()
    expect(real?.frames[0]?.file).toBe('a.py')
  })

  it('does not drop a second traceback whose frames run to EOF with no exception line (fail-on-buggy: trailing-frames flush is gated on the global blocks array, not scoped per block)', async () => {
    const multi = [
      'Traceback (most recent call last):',
      '  File "a.py", line 1, in fa',
      '    x()',
      'ValueError: first error',
      'Traceback (most recent call last):',
      '  File "b.py", line 2, in fb',
      '    y()',
    ].join('\n')
    const r = await run(['trace', '--json'], { input: multi, cwd: tmpDir })
    expect(r.status, r.stderr).toBe(0)
    const parsed = JSON.parse(r.stdout) as { tracebacks: Array<{ frames: Array<{ file: string }>; exception: string }> }
    expect(parsed.tracebacks.length).toBe(2)
    expect(parsed.tracebacks[0]?.exception).toContain('ValueError')
    expect(parsed.tracebacks[1]?.frames.length).toBe(1)
    expect(parsed.tracebacks[1]?.frames[0]?.file).toBe('b.py')
  })

  it('does not leak a following frame header into a preceding frame\'s context when two "File" lines are consecutive (regression: a frame with no printed source line stole the next frame\'s header text as its own context)', async () => {
    const multi = [
      'Traceback (most recent call last):',
      '  File "a.py", line 1, in fa',
      '  File "b.py", line 2, in fb',
      '    do_something()',
      'ValueError: oops',
    ].join('\n')
    const r = await run(['trace', '--json'], { input: multi, cwd: tmpDir })
    expect(r.status, r.stderr).toBe(0)
    const parsed = JSON.parse(r.stdout) as {
      tracebacks: Array<{ frames: Array<{ file: string; context?: string }> }>
    }
    const frames = parsed.tracebacks[0]?.frames ?? []
    expect(frames[0]?.file).toBe('a.py')
    expect(frames[0]?.context).toBe('')
    expect(frames[1]?.file).toBe('b.py')
    expect(frames[1]?.context).toBe('do_something()')
  })

  // Regression: a block whose frames were ALL non-project rendered as a bare "Traceback (most recent call last):" header with zero frames under it, which is indistinguishable from a block that genuinely carried nothing -- the reader cannot tell "this failure is entirely in dependency/runtime code" from "trace lost the frames", and the honest answer is the one that stops them re-reading the raw traceback.
  it('names the dropped frame count when every frame in a block was filtered out as non-project (plural)', async () => {
    const allForeign = [
      'Traceback (most recent call last):',
      '  File "/usr/lib/python3.11/site-packages/requests/api.py", line 59, in request',
      '    return session.request()',
      '  File "/usr/lib/python3.11/site-packages/urllib3/conn.py", line 12, in connect',
      '    sock.connect()',
      'ConnectionError: refused',
    ].join('\n')
    const r = await run(['trace'], { input: allForeign, cwd: tmpDir })
    expect(r.status, r.stderr).toBe(0)
    expect(r.stdout).toContain('Traceback (most recent call last):')
    expect(r.stdout).toContain('all 2 frames were filtered out as non-project')
    expect(r.stdout).toContain('ConnectionError: refused')
  })

  // The count==1 branch has its own noun/verb pair; asserting only the plural above would let "all 1 frames were filtered out" ship, which reads as a bug in the tool rather than a report about the traceback.
  it('agrees the noun and verb with the count when exactly one frame was filtered out as non-project (singular)', async () => {
    const oneForeign = [
      'Traceback (most recent call last):',
      '  File "/usr/lib/python3.11/site-packages/requests/api.py", line 59, in request',
      '    return session.request()',
      'ConnectionError: refused',
    ].join('\n')
    const r = await run(['trace'], { input: oneForeign, cwd: tmpDir })
    expect(r.status, r.stderr).toBe(0)
    expect(r.stdout).toContain('the only frame was filtered out as non-project')
    expect(r.stdout).not.toContain('all 1 frames')
  })

  // The notice must stay off the happy path: a block that kept frames already shows them, and an unconditional notice would claim frames were dropped on every ordinary traceback.
  it('does not emit the non-project notice for a block that kept at least one project frame', async () => {
    const r = await run(['trace'], { input: SAMPLE_TRACEBACK, cwd: tmpDir })
    expect(r.status, r.stderr).toBe(0)
    expect(r.stdout).not.toContain('filtered out as non-project')
  })

  // Regression: `--keep N` sliced the surviving project frames down to the last N and said nothing about the rest, so the output read as the complete project-frame set when it was not -- and the frames it dropped are the OUTER ones, i.e. the call path that led to the failure, which is the one thing `trace` exists to show. Six project frames kept down to two must name the four gone.
  const SIX_PROJECT_FRAMES = [
    'Traceback (most recent call last):',
    '  File "app/main.py", line 1, in fn1',
    '    call1()',
    '  File "app/router.py", line 2, in fn2',
    '    call2()',
    '  File "app/service.py", line 3, in fn3',
    '    call3()',
    '  File "app/repo.py", line 4, in fn4',
    '    call4()',
    '  File "app/db.py", line 5, in fn5',
    '    call5()',
    '  File "app/driver.py", line 6, in fn6',
    '    call6()',
    'ValueError: boom',
  ].join('\n')

  it('names how many frames --keep dropped, and drops the outer ones (plural)', async () => {
    const r = await run(['trace', '--keep', '2'], { input: SIX_PROJECT_FRAMES, cwd: tmpDir })
    expect(r.status, r.stderr).toBe(0)
    expect(r.stdout).toContain('...(4 more frames elided; use a higher --keep to see more)')
    // The notice sits above the frames because the elision happened there -- the kept frames are the innermost two, so an appended note would point at the wrong end of the call chain.
    expect(r.stdout.indexOf('elided')).toBeLessThan(r.stdout.indexOf('app/db.py'))
    expect(r.stdout).toContain('app/driver.py')
    expect(r.stdout).not.toContain('app/main.py')
    expect(r.stdout).toContain('ValueError: boom')
  })

  // The count==1 branch has its own noun; asserting only the plural above would let "1 more frames elided" ship, which reads as a bug in the tool rather than a report about the traceback.
  it('agrees the noun with the count when --keep drops exactly one frame (singular)', async () => {
    const r = await run(['trace', '--keep', '5'], { input: SIX_PROJECT_FRAMES, cwd: tmpDir })
    expect(r.status, r.stderr).toBe(0)
    expect(r.stdout).toContain('...(1 more frame elided; use a higher --keep to see more)')
    expect(r.stdout).not.toContain('1 more frames')
  })

  // --keep >= the frame count drops nothing, so an unconditional notice would claim an elision that never happened. Both the exactly-equal boundary and the over-count case must stay silent.
  it('emits no elision notice when --keep is at or above the project frame count', async () => {
    for (const keep of ['6', '99']) {
      const r = await run(['trace', '--keep', keep], { input: SIX_PROJECT_FRAMES, cwd: tmpDir })
      expect(r.status, r.stderr).toBe(0)
      expect(r.stdout, `--keep ${keep}`).not.toContain('elided')
      expect(r.stdout, `--keep ${keep}`).toContain('app/main.py')
    }
  })

  // A block can lose frames to the non-project filter AND then be truncated by --keep. The two notices must never both fire: --keep only slices when frames.length > keepN with keepN >= 1, so a truncated block always keeps at least one frame and can never also be the filtered-to-empty case. Assert each state prints its own notice and not the other's.
  it('does not emit contradictory notices when non-project filtering and --keep truncation both apply', async () => {
    const mixed = [
      'Traceback (most recent call last):',
      '  File "app/main.py", line 1, in fn1',
      '    call1()',
      '  File "/usr/lib/python3/site-packages/pkg/client.py", line 9, in send',
      '    sock.send()',
      '  File "app/repo.py", line 4, in fn4',
      '    call4()',
      '  File "app/db.py", line 5, in fn5',
      '    call5()',
      'ValueError: boom',
    ].join('\n')
    // 4 frames in, 1 non-project, 3 project survive, --keep 1 drops 2 of those 3.
    const r = await run(['trace', '--keep', '1'], { input: mixed, cwd: tmpDir })
    expect(r.status, r.stderr).toBe(0)
    expect(r.stdout).toContain('...(2 more frames elided; use a higher --keep to see more)')
    expect(r.stdout).not.toContain('filtered out as non-project')
    expect(r.stdout).toContain('app/db.py')
    expect(r.stdout).not.toContain('client.py')

    // The mirror state: every frame is non-project, so the filter notice fires and the --keep notice must stay silent even though --keep was passed.
    const allForeignWithKeep = [
      'Traceback (most recent call last):',
      '  File "/usr/lib/python3/site-packages/pkg/a.py", line 1, in a',
      '    a()',
      '  File "/usr/lib/python3/site-packages/pkg/b.py", line 2, in b',
      '    b()',
      'ValueError: boom',
    ].join('\n')
    const r2 = await run(['trace', '--keep', '1'], { input: allForeignWithKeep, cwd: tmpDir })
    expect(r2.status, r2.stderr).toBe(0)
    expect(r2.stdout).toContain('all 2 frames were filtered out as non-project')
    expect(r2.stdout).not.toContain('elided')
  })

  // CAPTURE: `node main.js` on node v26.13.1 for a throw in inner(), called from middle(), called from main(); frames are listed innermost first, so --keep must keep the throw site.
  const NODE_THREE_FRAMES = [
    'TypeError: boom inner',
    '    at inner (main.js:2:9)',
    '    at middle (main.js:5:3)',
    '    at main (main.js:8:3)',
  ].join('\n')

  it('keeps the throw site (innermost frame) under --keep for a Node stack, not the outermost frame', async () => {
    const r = await run(['trace', '--keep', '1'], { input: NODE_THREE_FRAMES, cwd: tmpDir })
    expect(r.status, r.stderr).toBe(0)
    expect(r.stdout).toContain('File "main.js", line 2, in inner')
    expect(r.stdout).not.toContain('line 8, in main')
    expect(r.stdout).toContain('...(2 more frames elided; use a higher --keep to see more)')
    expect(r.stdout).toContain('TypeError: boom inner')
  })

  // FORMAT-DERIVED: Rust std backtrace layout, frame 0 is the innermost call (the panic site); the same two-frame shape SAMPLE_RUST_WITH_BACKTRACE already parses.
  const RUST_TWO_FRAMES = [
    "thread 'main' panicked at src/main.rs:4:5:",
    'boom',
    'note: run with `RUST_BACKTRACE=1` environment variable to display a backtrace',
    'stack backtrace:',
    '   0: my_crate::helper',
    '             at src/helper.rs:20:5',
    '   1: my_crate::main',
    '             at src/main.rs:10:5',
  ].join('\n')

  it('keeps the innermost Rust backtrace frame under --keep', async () => {
    const r = await run(['trace', '--keep', '1'], { input: RUST_TWO_FRAMES, cwd: tmpDir })
    expect(r.status, r.stderr).toBe(0)
    expect(r.stdout).toContain('File "src/helper.rs", line 20, in my_crate::helper')
    expect(r.stdout).not.toContain('my_crate::main')
  })

  // FORMAT-DERIVED: the JDK Throwable.printStackTrace layout, innermost frame first, as the JVM shape test below parses it.
  const JVM_TWO_FRAMES = [
    'Exception in thread "main" java.lang.IllegalStateException: boom',
    '\tat com.example.Inner.run(Inner.java:12)',
    '\tat com.example.Main.main(Main.java:4)',
  ].join('\n')

  it('keeps the innermost JVM frame under --keep', async () => {
    const r = await run(['trace', '--keep', '1'], { input: JVM_TWO_FRAMES, cwd: tmpDir })
    expect(r.status, r.stderr).toBe(0)
    expect(r.stdout).toContain('File "Inner.java", line 12, in com.example.Inner.run')
    expect(r.stdout).not.toContain('com.example.Main.main')
  })

  // FORMAT-DERIVED: the .NET exception stack layout (innermost frame first), as the .NET shape test below parses it.
  const DOTNET_TWO_FRAMES = [
    'Unhandled exception. System.InvalidOperationException: boom',
    '   at MyApp.Inner.Run() in src/Inner.cs:line 12',
    '   at MyApp.Program.Main() in src/Program.cs:line 4',
  ].join('\n')

  it('keeps the innermost .NET frame under --keep', async () => {
    const r = await run(['trace', '--keep', '1'], { input: DOTNET_TWO_FRAMES, cwd: tmpDir })
    expect(r.status, r.stderr).toBe(0)
    expect(r.stdout).toContain('File "src/Inner.cs", line 12, in MyApp.Inner.Run()')
    expect(r.stdout).not.toContain('MyApp.Program.Main')
  })

  // CAPTURE: rustc 1.100.0, a panic run with RUST_BACKTRACE=1, which prints the thread id in parentheses after the thread name; the path is shortened to a project-relative one.
  const RUST_HEADER_WITH_THREAD_ID = [
    "thread 'main' (28952) panicked at src/main.rs:4:5:",
    'called `Option::unwrap()` on a `None` value',
  ].join('\n')

  it('reads a Rust panic header that carries a thread id in parentheses', async () => {
    const r = await run(['trace', '--json'], { input: RUST_HEADER_WITH_THREAD_ID, cwd: tmpDir })
    expect(r.status, r.stderr).toBe(0)
    const parsed = JSON.parse(r.stdout) as { tracebacks: Array<{ frames: Array<{ file: string; lineNo: number }>; exception: string }> }
    expect(parsed.tracebacks.length).toBe(1)
    expect(parsed.tracebacks[0]?.frames).toMatchObject([{ file: 'src/main.rs', lineNo: 4 }])
    expect(parsed.tracebacks[0]?.exception).toBe('called `Option::unwrap()` on a `None` value')
  })

  // The same header with a backtrace after it: the backtrace frames are kept, innermost first, as for the header without a thread id.
  it('reads the backtrace frames behind a Rust panic header that carries a thread id', async () => {
    const withBacktrace = RUST_TWO_FRAMES.replace("thread 'main' panicked at", "thread 'main' (28952) panicked at")
    const r = await run(['trace', '--json'], { input: withBacktrace, cwd: tmpDir })
    expect(r.status, r.stderr).toBe(0)
    const parsed = JSON.parse(r.stdout) as { tracebacks: Array<{ frames: Array<{ file: string; lineNo: number; func: string }> }> }
    expect(parsed.tracebacks[0]?.frames).toMatchObject([
      { file: 'src/helper.rs', lineNo: 20, func: 'my_crate::helper' },
      { file: 'src/main.rs', lineNo: 10, func: 'my_crate::main' },
    ])
  })

  // CAPTURE: node v26.13.1, the `at Array.map (<anonymous>)` frame sits mid-stack; the paths are shortened to main.js. A frame with no location must not end the block: the frames after it belong to the same traceback.
  const NODE_ANON_MID_STACK = [
    'TypeError: boom inner',
    '    at inner (main.js:2:9)',
    '    at middle (main.js:5:3)',
    '    at main (main.js:8:3)',
    '    at Array.map (<anonymous>)',
    '    at Object.<anonymous> (main.js:7:5)',
    '    at Module._compile (node:internal/modules/cjs/loader:1968:14)',
  ].join('\n')

  it('keeps the frames after a Node frame with no location in the same traceback', async () => {
    const r = await run(['trace', '--json'], { input: NODE_ANON_MID_STACK, cwd: tmpDir })
    expect(r.status, r.stderr).toBe(0)
    const parsed = JSON.parse(r.stdout) as { tracebacks: Array<{ frames: Array<{ file: string; lineNo: number }>; exception: string }> }
    expect(parsed.tracebacks).toHaveLength(1)
    expect(parsed.tracebacks[0]?.exception).toBe('TypeError: boom inner')
    expect(parsed.tracebacks[0]?.frames).toMatchObject([
      { file: 'main.js', lineNo: 2 },
      { file: 'main.js', lineNo: 5 },
      { file: 'main.js', lineNo: 8 },
      { file: 'main.js', lineNo: 7 },
    ])
  })

  // CAPTURE: node v26.13.1, a JSON.parse of invalid text, so the top frame is a builtin with no location; paths shortened to main.js.
  const NODE_ANON_FIRST_FRAME = [
    "SyntaxError: Unexpected token 'x', \"x\" is not valid JSON",
    '    at JSON.parse (<anonymous>)',
    '    at Object.<anonymous> (main.js:3:9)',
    '    at Module._compile (node:internal/modules/cjs/loader:1968:14)',
  ].join('\n')

  it('reads a Node stack whose first frame has no location, keeping the error header', async () => {
    const r = await run(['trace', '--json'], { input: NODE_ANON_FIRST_FRAME, cwd: tmpDir })
    expect(r.status, r.stderr).toBe(0)
    const parsed = JSON.parse(r.stdout) as { tracebacks: Array<{ frames: Array<{ file: string; lineNo: number }>; exception: string }> }
    expect(parsed.tracebacks).toHaveLength(1)
    expect(parsed.tracebacks[0]?.exception).toBe(NODE_ANON_FIRST_FRAME.split('\n')[0])
    expect(parsed.tracebacks[0]?.frames).toMatchObject([{ file: 'main.js', lineNo: 3 }])
  })

  // FORMAT-DERIVED: the JDK Throwable.printStackTrace layout; a lambda frame reports `(<generated>)` where a source line would be. The frames after it are the caller's and must be kept.
  const JVM_GENERATED_MID_STACK = [
    'Exception in thread "main" java.lang.IllegalStateException: boom',
    '\tat com.example.Inner.run(Inner.java:12)',
    '\tat com.example.Main.lambda$main$0(<generated>)',
    '\tat com.example.Main.main(Main.java:4)',
  ].join('\n')

  it('keeps the JVM frames after a <generated> frame in the same traceback', async () => {
    const r = await run(['trace', '--json'], { input: JVM_GENERATED_MID_STACK, cwd: tmpDir })
    expect(r.status, r.stderr).toBe(0)
    const parsed = JSON.parse(r.stdout) as { tracebacks: Array<{ frames: Array<{ file: string; lineNo: number }>; exception: string }> }
    expect(parsed.tracebacks).toHaveLength(1)
    expect(parsed.tracebacks[0]?.frames).toMatchObject([
      { file: 'Inner.java', lineNo: 12 },
      { file: 'Main.java', lineNo: 4 },
    ])
  })

  // Guard rows: these shapes already pass; they pin that the frame-without-location fix does not change them.
  it('keeps the .NET frames after a frame with no line number in the same traceback', async () => {
    const dotnet = [
      'Unhandled exception. System.InvalidOperationException: boom',
      '   at MyApp.Inner.Run() in src/Inner.cs:line 12',
      '   at System.Threading.Tasks.Task.Wait()',
      '   at MyApp.Program.Main() in src/Program.cs:line 4',
    ].join('\n')
    const r = await run(['trace', '--json'], { input: dotnet, cwd: tmpDir })
    expect(r.status, r.stderr).toBe(0)
    const parsed = JSON.parse(r.stdout) as { tracebacks: Array<{ frames: Array<{ file: string; lineNo: number }>; exception: string }> }
    expect(parsed.tracebacks).toHaveLength(1)
    expect(parsed.tracebacks[0]?.frames).toMatchObject([{ file: 'src/Inner.cs', lineNo: 12 }, { file: 'src/Program.cs', lineNo: 4 }])
  })

  it('keeps the Python frames after a <string> frame in the same traceback', async () => {
    const py = [
      'Traceback (most recent call last):',
      '  File "main.py", line 3, in <module>',
      '    run()',
      '  File "<string>", line 1, in <module>',
      '  File "main.py", line 6, in run',
      '    raise ValueError("boom")',
      'ValueError: boom',
    ].join('\n')
    const r = await run(['trace', '--json'], { input: py, cwd: tmpDir })
    expect(r.status, r.stderr).toBe(0)
    const parsed = JSON.parse(r.stdout) as { tracebacks: Array<{ frames: Array<{ file: string; lineNo: number }>; exception: string }> }
    expect(parsed.tracebacks).toHaveLength(1)
    expect(parsed.tracebacks[0]?.exception).toBe('ValueError: boom')
    const frames = parsed.tracebacks[0]?.frames ?? []
    expect(frames[0]).toMatchObject({ file: 'main.py', lineNo: 3 })
    expect(frames[frames.length - 1]).toMatchObject({ file: 'main.py', lineNo: 6 })
  })

  it('keeps the Rust frames after a std frame with no column in the same backtrace', async () => {
    const rust = [
      "thread 'main' panicked at src/main.rs:4:5:",
      'boom',
      'note: run with `RUST_BACKTRACE=1` environment variable to display a backtrace',
      'stack backtrace:',
      '   0: my_crate::helper',
      '             at src/helper.rs:20:5',
      '   1: std::panicking::begin_panic',
      '             at /rustc/abc/library/std/src/panicking.rs:676',
      '   2: my_crate::main',
      '             at src/main.rs:10:5',
    ].join('\n')
    const r = await run(['trace', '--json'], { input: rust, cwd: tmpDir })
    expect(r.status, r.stderr).toBe(0)
    const parsed = JSON.parse(r.stdout) as { tracebacks: Array<{ frames: Array<{ file: string; lineNo: number }>; exception: string }> }
    expect(parsed.tracebacks[0]?.frames).toMatchObject([{ file: 'src/helper.rs', lineNo: 20 }, { file: 'src/main.rs', lineNo: 10 }])
  })

  // A dependency folder under the project root is third-party code, not a project frame; the project frame beside it is the one kept.
  it('drops a node_modules frame under the project root from the project frames', async () => {
    const stack = [
      'TypeError: boom',
      `    at lib (${path.join(tmpDir, 'node_modules', 'lib', 'index.js')}:4:2)`,
      `    at main (${path.join(tmpDir, 'main.js')}:8:3)`,
    ].join('\n')
    const r = await run(['trace', '--json'], { input: stack, cwd: tmpDir })
    expect(r.status, r.stderr).toBe(0)
    const parsed = JSON.parse(r.stdout) as { tracebacks: Array<{ frames: Array<{ file: string; lineNo: number }> }> }
    expect(parsed.tracebacks[0]?.frames.map((f) => f.lineNo)).toEqual([8])
  })

  it('drops a relative .venv frame from the project frames, backslash form too', async () => {
    const py = [
      'Traceback (most recent call last):',
      '  File ".venv\\lib\\helper.py", line 3, in helper',
      '  File "main.py", line 6, in run',
      'ValueError: boom',
    ].join('\n')
    const r = await run(['trace', '--json'], { input: py, cwd: tmpDir })
    expect(r.status, r.stderr).toBe(0)
    const parsed = JSON.parse(r.stdout) as { tracebacks: Array<{ frames: Array<{ file: string; lineNo: number }> }> }
    expect(parsed.tracebacks[0]?.frames.map((f) => f.lineNo)).toEqual([6])
  })

  // A file:/// frame from outside the project is not a project frame, in the POSIX form and the Windows drive form alike.
  it('drops file:/// frames from outside the project root, POSIX and Windows-drive forms', async () => {
    const stack = [
      'TypeError: boom',
      '    at shared (file:///opt/shared/lib/helper.mjs:5:1)',
      '    at winShared (file:///C:/opt/shared/helper.mjs:6:1)',
      '    at main (main.mjs:8:3)',
    ].join('\n')
    const r = await run(['trace', '--json'], { input: stack, cwd: tmpDir })
    expect(r.status, r.stderr).toBe(0)
    const parsed = JSON.parse(r.stdout) as { tracebacks: Array<{ frames: Array<{ file: string; lineNo: number }> }> }
    expect(parsed.tracebacks[0]?.frames.map((f) => f.lineNo)).toEqual([8])
  })

  it('keeps a file:/// frame under the project root as a project frame', async () => {
    const inside = pathToFileURL(path.join(tmpDir, 'main.mjs')).href
    const stack = ['TypeError: boom', `    at main (${inside}:8:3)`].join('\n')
    const r = await run(['trace', '--json'], { input: stack, cwd: tmpDir })
    expect(r.status, r.stderr).toBe(0)
    const parsed = JSON.parse(r.stdout) as { tracebacks: Array<{ frames: Array<{ file: string; lineNo: number }> }> }
    expect(parsed.tracebacks[0]?.frames.map((f) => f.lineNo)).toEqual([8])
  })

  // A malformed file: URL is not a path we can judge, so the frame is not a project frame; the command still succeeds.
  it('treats a malformed file:/// frame as a non-project frame without failing the command', async () => {
    const stack = ['TypeError: boom', '    at bad (file:///%E0%A4%A:2:2)', '    at main (main.mjs:8:3)'].join('\n')
    const r = await run(['trace', '--json'], { input: stack, cwd: tmpDir })
    expect(r.status, r.stderr).toBe(0)
    const parsed = JSON.parse(r.stdout) as { tracebacks: Array<{ frames: Array<{ file: string; lineNo: number }> }> }
    expect(parsed.tracebacks[0]?.frames.map((f) => f.lineNo)).toEqual([8])
  })

  // A trace file saved as UTF-16LE with a byte-order mark is decoded, not read as UTF-8 bytes with NULs between every character.
  it('reads a trace file saved as UTF-16LE with a byte-order mark', async () => {
    const file = path.join(tmpDir, 'utf16_trace.txt')
    const text = 'Traceback (most recent call last):\n  File "main.py", line 3, in <module>\n    run()\nValueError: boom\n'
    fs.writeFileSync(file, Buffer.from(`\uFEFF${text}`, 'utf16le'))
    const r = await run(['trace', file, '--json'], { cwd: tmpDir })
    expect(r.status, r.stderr).toBe(0)
    const parsed = JSON.parse(r.stdout) as { tracebacks: Array<{ frames: Array<{ file: string; lineNo: number }>; exception: string }> }
    expect(parsed.tracebacks[0]?.frames).toMatchObject([{ file: 'main.py', lineNo: 3 }])
    expect(parsed.tracebacks[0]?.exception).toBe('ValueError: boom')
  })

  it('folds a log file saved as UTF-16LE with a byte-order mark', async () => {
    const file = path.join(tmpDir, 'utf16_log.txt')
    fs.writeFileSync(file, Buffer.from(`\uFEFF${'connecting to the cache\n'.repeat(3)}done\n`, 'utf16le'))
    const r = await run(['logfold', file], { cwd: tmpDir })
    expect(r.status, r.stderr).toBe(0)
    expect(r.stdout).toContain('connecting to the cache  (x3)')
    expect(r.stdout).toContain('done')
  })

  // The elision notice is a plain-text-renderer concern only; --json is frozen this cycle, so the payload must stay byte-identical to what the same input produced before the notice existed.
  it('leaves --json output unchanged when --keep truncates', async () => {
    const r = await run(['trace', '--keep', '2', '--json'], { input: SIX_PROJECT_FRAMES, cwd: tmpDir })
    expect(r.status, r.stderr).toBe(0)
    const parsed = JSON.parse(r.stdout) as { tracebacks: { frames: Record<string, unknown>[] }[] }
    expect(parsed.tracebacks).toHaveLength(1)
    expect(parsed.tracebacks[0]?.frames).toHaveLength(2)
    expect(r.stdout).not.toContain('elided')
    // No new key leaked onto the block or its frames from the count recomputation.
    expect(Object.keys(parsed.tracebacks[0] ?? {}).sort()).toEqual(['exception', 'frames'])
  })

  it('does not print a fabricated blank context line for a frame that had no source context in the original traceback (regression: cmdTrace\'s plain-text renderer checked f.context !== undefined, but parseTracebacks always assigns a string ("" for the no-context case), so the check was always true and printed a spurious blank indented line)', async () => {
    const multi = [
      'Traceback (most recent call last):',
      '  File "<frozen importlib._bootstrap>", line 219, in _call_with_frames_removed',
      '  File "app.py", line 5, in <module>',
      '    main()',
      'ValueError: bad',
    ].join('\n')
    const r = await run(['trace'], { input: multi, cwd: tmpDir })
    expect(r.status, r.stderr).toBe(0)
    expect(r.stdout).not.toContain('_call_with_frames_removed\n    \n')
  })

  it('keeps the exception line when the innermost frame has no source context (regression: parsePythonBlock decided "the next line is context" by checking only that it was not a File/Traceback line, so an unindented exception line directly after a context-less frame was consumed as that frame\'s context and the block\'s exception came back empty)', async () => {
    // CAPTURE: `python -c "import importlib; importlib.import_module('nonexistent_mod_xyz')"` on CPython 3.13.1; frozen-module frames carry no source line.
    const captured = [
      'Traceback (most recent call last):',
      '  File "<string>", line 1, in <module>',
      "    import importlib; importlib.import_module('nonexistent_mod_xyz')",
      '                      ~~~~~~~~~~~~~~~~~~~~~~~^^^^^^^^^^^^^^^^^^^^^^^',
      '  File "C:\\Python313\\Lib\\importlib\\__init__.py", line 88, in import_module',
      '    return _bootstrap._gcd_import(name[level:], package, level)',
      '           ~~~~~~~~~~~~~~~~~~~~~~^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^',
      '  File "<frozen importlib._bootstrap>", line 1387, in _gcd_import',
      '  File "<frozen importlib._bootstrap>", line 1360, in _find_and_load',
      '  File "<frozen importlib._bootstrap>", line 1324, in _find_and_load_unlocked',
      "ModuleNotFoundError: No module named 'nonexistent_mod_xyz'",
    ].join('\n')
    const r = await run(['trace', '--json'], { input: captured, cwd: tmpDir })
    expect(r.status, r.stderr).toBe(0)
    const parsed = JSON.parse(r.stdout) as { tracebacks: Array<{ frames: Array<{ context: string }>; exception: string }> }
    expect(parsed.tracebacks).toHaveLength(1)
    expect(parsed.tracebacks[0]?.exception).toBe("ModuleNotFoundError: No module named 'nonexistent_mod_xyz'")
    for (const f of parsed.tracebacks[0]?.frames ?? []) expect(f.context).not.toContain('ModuleNotFoundError')
  })

  it.skipIf(process.platform !== 'win32')(
    'recognizes a WSL-style /mnt/<drive>/... frame path as a project frame when cwd is the native Windows path to the same directory (regression: isProjectFrame did a raw path.resolve + lowercase compare with no WSL/MSYS drive-letter rewrite, so an in-project WSL-mount-path frame was dropped)',
    async () => {
      const driveMatch = /^([A-Za-z]):[\\/](.*)$/.exec(tmpDir)
      if (!driveMatch) throw new Error(`tmpDir is not a drive-letter path: ${tmpDir}`)
      const wslFrame = `/mnt/${driveMatch[1]!.toLowerCase()}/${driveMatch[2]!.replace(/\\/g, '/')}/worker.py`
      const traceback = [
        'Traceback (most recent call last):',
        `  File "${wslFrame}", line 7, in run_worker`,
        '    do_work()',
        'RuntimeError: boom',
      ].join('\n')
      const r = await run(['trace', '--json'], { input: traceback, cwd: tmpDir })
      expect(r.status, r.stderr).toBe(0)
      const parsed = JSON.parse(r.stdout) as { tracebacks: Array<{ frames: Array<{ file: string }> }> }
      const frames = parsed.tracebacks[0]?.frames ?? []
      expect(frames.length).toBe(1)
      expect(frames[0]?.file).toBe(wslFrame)
    },
  )

  it(
    'recognizes a project frame whose path casing differs from cwd beyond the drive letter, on a case-insensitive filesystem (regression: isProjectFrame\'s WSL/MSYS fix (ff6e226c) switched from a full lowercase compare to canonicalize(), which only lowercases the drive letter via lowercaseDriveLetter, so a same-file frame differing in case elsewhere in the path was silently dropped)',
    async () => {
      const upperFrame = `${tmpDir.toUpperCase().replace(/\\/g, '/')}/WORKER.PY`
      const traceback = [
        'Traceback (most recent call last):',
        `  File "${upperFrame}", line 7, in run_worker`,
        '    do_work()',
        'RuntimeError: boom',
      ].join('\n')
      const r = await run(['trace', '--json'], {
        input: traceback,
        cwd: tmpDir,
        env: { ...process.env, TOKEN_GOAT_CASE_INSENSITIVE_FS: '1' },
      })
      expect(r.status, r.stderr).toBe(0)
      const parsed = JSON.parse(r.stdout) as { tracebacks: Array<{ frames: Array<{ file: string }> }> }
      const frames = parsed.tracebacks[0]?.frames ?? []
      expect(frames.length).toBe(1)
      expect(frames[0]?.file).toBe(upperFrame)
    },
  )

  // ── Node.js grammar ──────────────────────────────────────────────────────

  const SAMPLE_NODE = [
    'Error: boom',
    '    at helper (main.js:12:34)',
    '    at Object.<anonymous> (node:internal/modules/cjs/loader:1105:14)',
  ].join('\n')

  it('parses a Node/V8 stack trace into the expected TraceBlock/TraceFrame shape', async () => {
    // cmdTrace filters every frame through isProjectFrame before printing (node:internal/... gets dropped -- covered separately below), so only the project-owned frame is expected to survive here; the with-func parse itself is asserted directly.
    const r = await run(['trace', '--json'], { input: SAMPLE_NODE, cwd: tmpDir })
    expect(r.status, r.stderr).toBe(0)
    const parsed = JSON.parse(r.stdout) as { tracebacks: Array<{ frames: Array<{ file: string; lineNo: number; func: string }>; exception: string }> }
    expect(parsed.tracebacks.length).toBe(1)
    expect(parsed.tracebacks[0]?.exception).toBe('Error: boom')
    const frames = parsed.tracebacks[0]?.frames ?? []
    expect(frames.length).toBe(1)
    expect(frames[0]).toMatchObject({ file: 'main.js', lineNo: 12, func: 'helper' })
  })

  it('filters Node internal-protocol frames (node:internal/...) via isProjectFrame, keeping project frames', async () => {
    const r = await run(['trace'], { input: SAMPLE_NODE, cwd: tmpDir })
    expect(r.status, r.stderr).toBe(0)
    expect(r.stdout).toContain('main.js')
    expect(r.stdout).not.toContain('node:internal')
  })

  it('parses the anonymous Node frame form (no function name/parens)', async () => {
    const anon = ['Error: anon boom', '    at main.js:3:1'].join('\n')
    const r = await run(['trace', '--json'], { input: anon, cwd: tmpDir })
    expect(r.status, r.stderr).toBe(0)
    const parsed = JSON.parse(r.stdout) as { tracebacks: Array<{ frames: Array<{ file: string; lineNo: number; func: string }> }> }
    const frames = parsed.tracebacks[0]?.frames ?? []
    expect(frames.length).toBe(1)
    expect(frames[0]).toMatchObject({ file: 'main.js', lineNo: 3, func: '' })
  })

  // ── Rust grammar ──────────────────────────────────────────────────────────

  const SAMPLE_RUST_NO_BACKTRACE = [
    "thread 'main' panicked at src/main.rs:10:5:",
    'called `Option::unwrap()` on a `None` value',
    'note: run with `RUST_BACKTRACE=1` environment variable to display a backtrace',
  ].join('\n')

  const SAMPLE_RUST_WITH_BACKTRACE = [
    "thread 'main' panicked at src/main.rs:10:5:",
    'called `Option::unwrap()` on a `None` value',
    'stack backtrace:',
    '   0: rust_begin_unwind',
    '             at /rustc/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/library/std/src/panicking.rs:665:5',
    '   1: my_crate::helper',
    '             at src/helper.rs:20:9',
    '   2: my_crate::main',
    '             at src/main.rs:10:5',
    '   3: core::ops::function::FnOnce::call_once',
    '             at /rustc/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/library/core/src/ops/function.rs:250:5',
  ].join('\n')

  it('parses a Rust panic with no backtrace section into a single panic-site frame', async () => {
    const r = await run(['trace', '--json'], { input: SAMPLE_RUST_NO_BACKTRACE, cwd: tmpDir })
    expect(r.status, r.stderr).toBe(0)
    const parsed = JSON.parse(r.stdout) as { tracebacks: Array<{ frames: Array<{ file: string; lineNo: number }>; exception: string }> }
    expect(parsed.tracebacks.length).toBe(1)
    const frames = parsed.tracebacks[0]?.frames ?? []
    expect(frames.length).toBe(1)
    expect(frames[0]).toMatchObject({ file: 'src/main.rs', lineNo: 10 })
    expect(parsed.tracebacks[0]?.exception).toBe('called `Option::unwrap()` on a `None` value')
  })

  it('prefers the parsed stack-backtrace frames over the single panic-site frame when RUST_BACKTRACE output is present (cmdTrace filters to project frames, so this proves the multi-frame backtrace -- not just the single panic-site frame -- was parsed: a fallback to the single frame would yield only 1 project frame here, not 2)', async () => {
    const r = await run(['trace', '--json'], { input: SAMPLE_RUST_WITH_BACKTRACE, cwd: tmpDir })
    expect(r.status, r.stderr).toBe(0)
    const parsed = JSON.parse(r.stdout) as { tracebacks: Array<{ frames: Array<{ file: string; lineNo: number; func: string }> }> }
    const frames = parsed.tracebacks[0]?.frames ?? []
    expect(frames.length).toBe(2)
    expect(frames[0]).toMatchObject({ file: 'src/helper.rs', lineNo: 20, func: 'my_crate::helper' })
    expect(frames[1]).toMatchObject({ file: 'src/main.rs', lineNo: 10, func: 'my_crate::main' })
  })

  it('filters rustc-internal (/rustc/...) frames via isProjectFrame, keeping the project frame', async () => {
    const r = await run(['trace'], { input: SAMPLE_RUST_WITH_BACKTRACE, cwd: tmpDir })
    expect(r.status, r.stderr).toBe(0)
    expect(r.stdout).toContain('main.rs')
    expect(r.stdout).not.toContain('/rustc/')
  })

  it('skips a numbered backtrace frame with no `at <file>:<line>:<col>` continuation instead of aborting the whole scan (regression: a location-less frame -- normal for std/core frames compiled without debug info -- used to break the loop entirely and silently drop every deeper frame after it)', async () => {
    const withLocationlessFrame = [
      "thread 'main' panicked at src/main.rs:10:5:",
      'boom',
      'stack backtrace:',
      '   0: rust_begin_unwind',
      '             at /rustc/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/library/std/src/panicking.rs:665:5',
      '   1: my_crate::helper',
      '             at src/helper.rs:20:9',
      // No `at ...` continuation for this frame -- a real, common shape for std/core frames.
      '   2: core::ops::function::FnOnce::call_once',
      '   3: my_crate::main',
      '             at src/main.rs:10:5',
    ].join('\n')
    const r = await run(['trace', '--json'], { input: withLocationlessFrame, cwd: tmpDir })
    expect(r.status, r.stderr).toBe(0)
    const parsed = JSON.parse(r.stdout) as { tracebacks: Array<{ frames: Array<{ file: string; lineNo: number; func: string }> }> }
    const frames = parsed.tracebacks[0]?.frames ?? []
    // Pre-fix: the loop broke on frame 2's missing `at` line, so frame 3 (my_crate::main) was silently dropped -- only frames 0 and 1 would be present here.
    expect(frames.map((f) => f.func)).toContain('my_crate::main')
    expect(frames.find((f) => f.func === 'my_crate::main')).toMatchObject({ file: 'src/main.rs', lineNo: 10 })
  })

  it('filters a Cargo-registry dependency frame via isProjectFrame', async () => {
    const withDep = [
      "thread 'main' panicked at src/main.rs:10:5:",
      'boom',
      'stack backtrace:',
      '   0: some_dep::do_thing',
      '             at /home/user/.cargo/registry/src/index.crates.io/some_dep-1.0.0/src/lib.rs:5:1',
      '   1: my_crate::main',
      '             at ./src/main.rs:10:5',
    ].join('\n')
    const r = await run(['trace'], { input: withDep, cwd: tmpDir })
    expect(r.status, r.stderr).toBe(0)
    expect(r.stdout).toContain('main.rs')
    expect(r.stdout).not.toContain('.cargo')
  })

  // ── JVM grammar ─────────────────────────────────────────────────────────

  const SAMPLE_JVM = [
    'Exception in thread "main" java.lang.NullPointerException: Cannot invoke "String.length()" because "s" is null',
    '\tat com.example.MyClass.doWork(MyClass.java:42)',
    '\tat com.example.External.doThing(/opt/vendor/External.java:5)',
    'Caused by: java.lang.IllegalStateException: root cause',
    '\tat com.example.Other.method(Other.java:5)',
    '\t... 3 more',
  ].join('\n')

  it('parses a JVM exception into the expected TraceBlock/TraceFrame shape, including a Caused by chain as its own block', async () => {
    // No out-of-project frame here (that's covered separately below) -- cmdTrace filters every frame through isProjectFrame before printing, so a frame this test doesn't want dropped must itself resolve as project-owned.
    const shapeOnly = [
      'Exception in thread "main" java.lang.NullPointerException: Cannot invoke "String.length()" because "s" is null',
      '\tat com.example.MyClass.doWork(MyClass.java:42)',
      '\tat com.example.MyClass.main(MyClass.java:10)',
      'Caused by: java.lang.IllegalStateException: root cause',
      '\tat com.example.Other.method(Other.java:5)',
      '\t... 3 more',
    ].join('\n')
    const r = await run(['trace', '--json'], { input: shapeOnly, cwd: tmpDir })
    expect(r.status, r.stderr).toBe(0)
    const parsed = JSON.parse(r.stdout) as { tracebacks: Array<{ frames: Array<{ file: string; lineNo: number; func: string }>; exception: string }> }
    expect(parsed.tracebacks.length).toBe(2)
    expect(parsed.tracebacks[0]?.exception).toContain('NullPointerException')
    const firstFrames = parsed.tracebacks[0]?.frames ?? []
    expect(firstFrames.length).toBe(2)
    expect(firstFrames[0]).toMatchObject({ file: 'MyClass.java', lineNo: 42, func: 'com.example.MyClass.doWork' })
    expect(parsed.tracebacks[1]?.exception).toContain('Caused by: java.lang.IllegalStateException')
    const secondFrames = parsed.tracebacks[1]?.frames ?? []
    expect(secondFrames.length).toBe(1)
    expect(secondFrames[0]).toMatchObject({ file: 'Other.java', lineNo: 5 })
  })

  it('filters a JVM frame with an absolute out-of-project file path via isProjectFrame, keeping the relative in-project frame', async () => {
    const r = await run(['trace'], { input: SAMPLE_JVM, cwd: tmpDir })
    expect(r.status, r.stderr).toBe(0)
    expect(r.stdout).toContain('MyClass.java')
    expect(r.stdout).not.toContain('External.java')
  })

  it('parses the Native Method/Unknown Source no-source-info JVM frame forms without crashing, and filters them out as non-project frames (regression: isProjectFrame treated the literal "Native Method"/"Unknown Source" marker text as a relative in-project path via canonicalize, wrongly keeping a frame with no real source location)', async () => {
    const noSource = [
      'java.lang.RuntimeException: boom',
      '\tat java.base/java.lang.Thread.run(Native Method)',
      '\tat com.example.MyClass.run(MyClass.java:7)',
    ].join('\n')
    const r = await run(['trace', '--json'], { input: noSource, cwd: tmpDir })
    expect(r.status, r.stderr).toBe(0)
    const parsed = JSON.parse(r.stdout) as { tracebacks: Array<{ frames: Array<{ file: string; lineNo: number }> }> }
    const frames = parsed.tracebacks[0]?.frames ?? []
    expect(frames.some((f) => f.file === 'Native Method')).toBe(false)
    expect(frames.some((f) => f.file === 'MyClass.java' && f.lineNo === 7)).toBe(true)
  })

  it('parses a logback %ex trace whose frames carry packaging data and whose Caused by header has no message (regression: JVM_FRAME_RE anchored `)` to end-of-line, so the very first `~[out/:na]` frame rejected the block and `trace` reported "no traceback found" for every Spring Boot log; JVM_HEADER_RE required `: message`, so a message-less `Caused by: java.lang.reflect.InvocationTargetException` block was dropped too)', async () => {
    // CAPTURE: stdout of a three-frame demo run under OpenJDK 17.0.19 with logback-classic 1.5.32, <configuration packagingData="true">, ConsoleAppender, pattern `%d{HH:mm:ss.SSS} %-5level %logger{36} - %msg%n`; the log-line prefix is left in so the fixture starts the way a real log does.
    const logbackCapture = [
      '11:10:47.756 ERROR com.example.demo.DemoApplication - Application run failed',
      'java.lang.IllegalStateException: Failed to load ApplicationContext',
      '\tat com.example.demo.DemoApplication.run(DemoApplication.java:9) ~[out/:na]',
      '\tat com.example.demo.DemoApplication.main(DemoApplication.java:11) ~[out/:na]',
      'Caused by: java.lang.reflect.InvocationTargetException',
      '\tat java.base/jdk.internal.reflect.NativeMethodAccessorImpl.invoke0(Native Method) ~[na:na]',
      '\tat java.base/jdk.internal.reflect.NativeMethodAccessorImpl.invoke(NativeMethodAccessorImpl.java:77) ~[na:na]',
      '\tat java.base/jdk.internal.reflect.DelegatingMethodAccessorImpl.invoke(DelegatingMethodAccessorImpl.java:43) ~[na:na]',
      '\tat java.base/java.lang.reflect.Method.invoke(Method.java:569) ~[na:na]',
      '\tat com.example.demo.DemoApplication.loadContext(DemoApplication.java:8) ~[out/:na]',
      '\t... 2 common frames omitted',
      'Caused by: java.lang.NullPointerException: bean is null',
      '\tat com.example.demo.DemoApplication.loadBean(DemoApplication.java:7) ~[out/:na]',
      '\t... 7 common frames omitted',
    ].join('\r\n')
    const r = await run(['trace', '--json'], { input: logbackCapture, cwd: tmpDir })
    expect(r.status, r.stderr).toBe(0)
    expect(r.stderr).not.toContain('no traceback found')
    const parsed = JSON.parse(r.stdout) as { tracebacks: Array<{ frames: Array<{ file: string; lineNo: number; func: string }>; exception: string }> }
    expect(parsed.tracebacks.map((b) => b.exception)).toEqual([
      'java.lang.IllegalStateException: Failed to load ApplicationContext',
      'Caused by: java.lang.reflect.InvocationTargetException',
      'Caused by: java.lang.NullPointerException: bean is null',
    ])
    // Must-not-drop list: every project frame of the real capture, with the packaging suffix stripped from the file rather than glued onto it.
    expect(parsed.tracebacks[0]?.frames).toEqual([
      { file: 'DemoApplication.java', lineNo: 9, func: 'com.example.demo.DemoApplication.run' },
      { file: 'DemoApplication.java', lineNo: 11, func: 'com.example.demo.DemoApplication.main' },
    ])
    expect(parsed.tracebacks[1]?.frames).toContainEqual({ file: 'DemoApplication.java', lineNo: 8, func: 'com.example.demo.DemoApplication.loadContext' })
    expect(parsed.tracebacks[2]?.frames).toEqual([{ file: 'DemoApplication.java', lineNo: 7, func: 'com.example.demo.DemoApplication.loadBean' }])
    for (const f of parsed.tracebacks.flatMap((b) => b.frames)) expect(f.file).not.toMatch(/[[\]~]/)
  })

  // ── .NET grammar ────────────────────────────────────────────────────────

  const SAMPLE_DOTNET = [
    'Unhandled exception. System.NullReferenceException: Object reference not set to an instance of an object.',
    '   at MyApp.Program.DoWork() in Program.cs:line 42',
    '   at MyApp.Program.External() in /opt/vendor/External.cs:line 5',
  ].join('\n')

  it('parses a .NET exception into the expected TraceBlock/TraceFrame shape', async () => {
    // No out-of-project frame here (that's covered separately below) -- cmdTrace filters every frame through isProjectFrame before printing, so a frame this test doesn't want dropped must itself resolve as project-owned.
    const shapeOnly = [
      'Unhandled exception. System.NullReferenceException: Object reference not set to an instance of an object.',
      '   at MyApp.Program.DoWork() in Program.cs:line 42',
      '   at MyApp.Program.Main(String[] args) in Program.cs:line 10',
    ].join('\n')
    const r = await run(['trace', '--json'], { input: shapeOnly, cwd: tmpDir })
    expect(r.status, r.stderr).toBe(0)
    const parsed = JSON.parse(r.stdout) as { tracebacks: Array<{ frames: Array<{ file: string; lineNo: number; func: string }>; exception: string }> }
    expect(parsed.tracebacks.length).toBe(1)
    expect(parsed.tracebacks[0]?.exception).toContain('NullReferenceException')
    const frames = parsed.tracebacks[0]?.frames ?? []
    expect(frames.length).toBe(2)
    expect(frames[0]).toMatchObject({ file: 'Program.cs', lineNo: 42, func: 'MyApp.Program.DoWork()' })
  })

  it('filters a .NET frame with an absolute out-of-project file path via isProjectFrame, keeping the relative in-project frame', async () => {
    const r = await run(['trace'], { input: SAMPLE_DOTNET, cwd: tmpDir })
    expect(r.status, r.stderr).toBe(0)
    expect(r.stdout).toContain('Program.cs')
    expect(r.stdout).not.toContain('External.cs')
  })

  it('parses a bare .NET exception (no "Unhandled exception." prefix) and filters out a frame with no source location as a non-project frame (regression: isProjectFrame treated an empty framePath as cwd itself via canonicalize, wrongly keeping a frame with no real source location)', async () => {
    const bare = [
      'System.InvalidOperationException: bad state',
      '   at MyApp.Program.DoWork() in Program.cs:line 9',
      '   at MyApp.Program.Main(String[] args)',
    ].join('\n')
    const r = await run(['trace', '--json'], { input: bare, cwd: tmpDir })
    expect(r.status, r.stderr).toBe(0)
    const parsed = JSON.parse(r.stdout) as { tracebacks: Array<{ frames: Array<{ file: string; lineNo: number; func: string }> }> }
    const frames = parsed.tracebacks[0]?.frames ?? []
    expect(frames.length).toBe(1)
    expect(frames[0]).toMatchObject({ file: 'Program.cs', lineNo: 9, func: 'MyApp.Program.DoWork()' })
  })

  // ── mixed grammars in one input ────────────────────────────────────────

  it('parses both a Python traceback and a Node stack trace present in the same input (mixed CI log)', async () => {
    const mixed = [SAMPLE_TRACEBACK, '', SAMPLE_NODE].join('\n')
    const r = await run(['trace', '--json'], { input: mixed, cwd: tmpDir })
    expect(r.status, r.stderr).toBe(0)
    const parsed = JSON.parse(r.stdout) as { tracebacks: Array<{ frames: Array<{ file: string }>; exception: string }> }
    expect(parsed.tracebacks.length).toBe(2)
    expect(parsed.tracebacks[0]?.exception).toContain('ValueError')
    expect(parsed.tracebacks[0]?.frames.some((f) => f.file === 'main.py')).toBe(true)
    expect(parsed.tracebacks[1]?.exception).toBe('Error: boom')
    expect(parsed.tracebacks[1]?.frames.some((f) => f.file === 'main.js')).toBe(true)
  })
})

// ── trace frame classification ──────────────────────────────────────────────

describe('trace frame classification', () => {
  const pyTraceback = (...frames: string[]): string => ['Traceback (most recent call last):', ...frames, 'ValueError: boom'].join('\n')
  const lineNosOf = (stdout: string): number[] => {
    const parsed = JSON.parse(stdout) as { tracebacks: Array<{ frames: Array<{ lineNo: number }> }> }
    return parsed.tracebacks[0]?.frames.map((f) => f.lineNo) ?? []
  }

  // Third-party folders inside the project root are dependency frames, while a project's own vendor/ source stays a project frame.
  it('counts venv, site-packages, dist-packages, .tox and vendor/bundle frames under the root as third-party', async () => {
    const input = pyTraceback(
      '  File "venv/lib/python3.12/site-packages/requests/api.py", line 4, in get',
      '  File "app/dist-packages/yaml/__init__.py", line 5, in load',
      '  File ".tox/py312/lib/tool.py", line 6, in run',
      '  File "vendor/bundle/gems/rack.py", line 7, in call',
      '  File "src/vendor/client.py", line 8, in send',
      '  File "main.py", line 9, in main',
    )
    const r = await run(['trace', '--json'], { input, cwd: tmpDir })
    expect(r.status, r.stderr).toBe(0)
    expect(lineNosOf(r.stdout)).toEqual([8, 9])
  })

  // A pseudo-file name such as <string> names no file, so it is never a project frame even under the root.
  it('does not count <string>, <stdin> or <frozen ...> frames as project frames', async () => {
    const input = pyTraceback(
      '  File "<string>", line 1, in <module>',
      '  File "<stdin>", line 2, in <module>',
      '  File "<frozen importlib._bootstrap>", line 3, in _call',
      '  File "main.py", line 9, in main',
    )
    const r = await run(['trace', '--json'], { input, cwd: tmpDir })
    expect(r.status, r.stderr).toBe(0)
    expect(lineNosOf(r.stdout)).toEqual([9])
  })

  // Rust panic headers: a drive-letter path in either slash form, a thread id, and the older form that puts the message before the path.
  it('reads Rust panic headers with a drive-letter path, a thread id, or the message before the path', async () => {
    const abs = path.join(tmpDir, 'src', 'main.rs')
    const headers = [
      `thread 'main' panicked at ${abs}:4:5:`,
      `thread 'main' panicked at ${abs.replace(/\\/g, '/')}:4:5:`,
      "thread 'main' (28952) panicked at src/main.rs:4:5:",
      "thread 'main' panicked at 'explicit panic', src/main.rs:4:5",
    ]
    for (const header of headers) {
      const r = await run(['trace', '--json'], { input: `${header}\nboom\n`, cwd: tmpDir })
      expect(r.status, r.stderr).toBe(0)
      expect(lineNosOf(r.stdout), header).toEqual([4])
    }
  })

  // A file:/// frame prints as its local path, with percent-escapes decoded, so its symbol can be looked up.
  it('prints a file:/// frame as its decoded local path', async () => {
    const abs = path.join(tmpDir, 'dir with space', 'app.mjs')
    fs.mkdirSync(path.dirname(abs), { recursive: true })
    const stack = ['TypeError: boom', `    at main (${pathToFileURL(abs).href}:8:3)`].join('\n')
    const r = await run(['trace', '--json'], { input: stack, cwd: tmpDir })
    expect(r.status, r.stderr).toBe(0)
    const parsed = JSON.parse(r.stdout) as { tracebacks: Array<{ frames: Array<{ file: string }> }> }
    expect(parsed.tracebacks[0]?.frames.map((f) => f.file)).toEqual([abs])
  })

  // A file URL with a host part is never a local path: it is dropped, and the command succeeds without reaching a network path.
  it('drops a file:// frame that names a host instead of a local path', async () => {
    const stack = ['TypeError: boom', '    at shared (file://server/share/x.mjs:5:1)', '    at main (main.mjs:8:3)'].join('\n')
    const r = await run(['trace', '--json'], { input: stack, cwd: tmpDir })
    expect(r.status, r.stderr).toBe(0)
    expect(lineNosOf(r.stdout)).toEqual([8])
  })

  // Pipe UTF-16LE with a byte-order mark through standard input: the same bytes that the file path already decodes.
  it('decodes a UTF-16LE trace piped through standard input', () => {
    const text = 'Traceback (most recent call last):\n  File "main.py", line 3, in <module>\n    run()\nValueError: boom\n'
    const res = spawnSync(process.execPath, [BUNDLE, 'trace', '--json'], {
      cwd: tmpDir,
      encoding: 'utf8',
      timeout: 30000,
      input: Buffer.from(`\uFEFF${text}`, 'utf16le'),
    })
    expect(res.status, res.stderr).toBe(0)
    const parsed = JSON.parse(res.stdout) as { tracebacks: Array<{ frames: Array<{ file: string; lineNo: number }>; exception: string }> }
    expect(parsed.tracebacks[0]?.frames).toMatchObject([{ file: 'main.py', lineNo: 3 }])
    expect(parsed.tracebacks[0]?.exception).toBe('ValueError: boom')
  })

  // logfold reads the same decoded text from standard input, so a UTF-16LE log piped in folds like its UTF-8 twin.
  it('folds a UTF-16LE log piped through standard input', () => {
    const res = spawnSync(process.execPath, [BUNDLE, 'logfold'], {
      cwd: tmpDir,
      encoding: 'utf8',
      timeout: 30000,
      input: Buffer.from('\uFEFFsame line\nsame line\n', 'utf16le'),
    })
    expect(res.status, res.stderr).toBe(0)
    expect(res.stdout).toBe('same line  (x2)\n')
  })
})

// ── logfold ─────────────────────────────────────────────────────────────────

describe('logfold command', () => {
  it('drops npm-summary lines via FILTERS', async () => {
    const input = 'added 5 packages in 1s\nhello world\n'
    const r = await run(['logfold'], { input })
    expect(r.status, r.stderr).toBe(0)
    expect(r.stdout).not.toContain('added 5 packages')
    expect(r.stdout).toContain('hello world')
  })

  it('folds across lines removed by output filters', async () => {
    const input = 'same line\nremote: Counting objects: 100% (1/1)\nsame line\n'
    const r = await run(['logfold'], { input })
    expect(r.status, r.stderr).toBe(0)
    expect(r.stdout).toBe('same line  (x2)\n')
  })

  it('folds consecutive identical lines with (xN) count (fail-on-buggy: breaks when normalizeVolatile is neutralized)', async () => {
    // Two lines that differ only in a timestamp — normalize should make them identical, so they fold.
    const input = '[12:00:01] connection hit\n[12:00:02] connection hit\n'
    const r = await run(['logfold'], { input })
    expect(r.status, r.stderr).toBe(0)
    // After normalizing timestamps both lines become '[HH:MM:SS] connection hit', so the fold must produce a single line with (x2).
    expect(r.stdout).toMatch(/\(x2\)/)
  })

  it('does NOT fold when --no-normalize is set and lines differ only in timestamp', async () => {
    const input = '[12:00:01] connection hit\n[12:00:02] connection hit\n'
    const r = await run(['logfold', '--no-normalize'], { input })
    expect(r.status, r.stderr).toBe(0)
    expect(r.stdout).not.toMatch(/\(x2\)/)
  })

  it('--tail N restricts input to last N lines', async () => {
    // Letters, not bare integers, so this fixture stays independent of the bare-integer normalization rule (which would otherwise fold "line 7"/"line 8"/"line 9" together).
    const letters = 'abcdefghij'.split('')
    const lines = letters.map((c) => `line ${c}`).join('\n')
    const r = await run(['logfold', '--tail', '3'], { input: lines })
    expect(r.status, r.stderr).toBe(0)
    expect(r.stdout).toContain('line j')
    expect(r.stdout).not.toContain('line a')
  })

  // Regression: a non-numeric or negative --tail value fell through Number.parseInt's NaN (Number.isFinite(NaN) is false) or the sign check, so the guard silently skipped the slice, printing every line unbounded instead of erroring.
  it('--tail abc errors instead of silently printing every line', async () => {
    const lines = Array.from({ length: 10 }, (_, i) => `line ${i}`).join('\n')
    const r = await run(['logfold', '--tail', 'abc'], { input: lines })
    expect(r.status).not.toBe(0)
    expect(r.stderr).toContain('--tail')
  })

  it('--tail -5 errors instead of silently printing every line', async () => {
    const lines = Array.from({ length: 10 }, (_, i) => `line ${i}`).join('\n')
    const r = await run(['logfold', '--tail', '-5'], { input: lines })
    expect(r.status).not.toBe(0)
    expect(r.stderr).toContain('--tail')
  })

  it('--json emits parseable structured output', async () => {
    const input = 'hello\nhello\n'
    const r = await run(['logfold', '--json'], { input })
    expect(r.status, r.stderr).toBe(0)
    const parsed = JSON.parse(r.stdout) as { lines: Array<{ text: string; count: number }> }
    // Pin the exact fold result -- length > 0 plus "some entry has count > 1" would still pass if the fold logic grouped the wrong lines together or miscounted, as long as some entry happened to end up with count > 1. The trailing newline no longer contributes a phantom `{ text: '', count: 1 }` row: it was an artifact of splitLines, and it made `--tail N` spend one of its N places on a blank line while the disclosure line counted real lines only.
    expect(parsed.lines).toEqual([{ text: 'hello', count: 2 }])
  })

  it('reads from a file when a src path is given', async () => {
    const src = path.join(tmpDir, 'log.txt')
    fs.writeFileSync(src, 'alpha\nbeta\n', 'utf8')
    const r = await run(['logfold', src])
    expect(r.status, r.stderr).toBe(0)
    expect(r.stdout).toContain('alpha')
  })

  it('folds consecutive lines that differ only by a bare integer (counter/PID/port/line-number/byte-count style)', async () => {
    const input = 'Retry 1 failed\nRetry 2 failed\nRetry 3 failed\n'
    const r = await run(['logfold'], { input })
    expect(r.status, r.stderr).toBe(0)
    expect(r.stdout).toContain('(x3)')
    // The printed line is the first real occurrence, not the placeholder form.
    expect(r.stdout).toContain('Retry 1 failed')
    expect(r.stdout).not.toContain('[N]')
  })

  it('control: already-identical consecutive lines still fold (bare-integer rule did not break this)', async () => {
    const input = 'same line here\nsame line here\nsame line here\n'
    const r = await run(['logfold'], { input })
    expect(r.status, r.stderr).toBe(0)
    expect(r.stdout).toContain('same line here  (x3)')
  })

  it('bare-integer normalization does not let the IP or timestamp rules lose priority to it (ordering fixture)', async () => {
    const input = [
      '[12:00:01] req 1 from 10.0.0.1',
      '[12:00:02] req 2 from 10.0.0.1',
      'uuid a1b2c3d4-e5f6-7890-abcd-ef1234567890 seen 1 times',
      'uuid a1b2c3d4-e5f6-7890-abcd-ef1234567890 seen 2 times',
      'hex deadbeefcafe0001 count 1',
      'hex deadbeefcafe0001 count 2',
      '',
    ].join('\n')
    const r = await run(['logfold'], { input })
    expect(r.status, r.stderr).toBe(0)
    // Each pair differs only in a value covered by an earlier rule plus a bare integer -- all three pairs should fold to (x2), which only happens if IP/UUID/HEX are still normalized (otherwise the differing IP/UUID/HEX text alone would keep each pair distinct).
    const x2Count = (r.stdout.match(/\(x2\)/g) ?? []).length
    expect(x2Count).toBe(3)
  })

  it('does not normalize digits embedded in a longer alphanumeric token (v2, utf8, x86_64, sha256, test_3_case)', async () => {
    const input = ['build v2 ok', 'build v3 ok', 'encode utf8 done', 'encode utf16 done', ''].join('\n')
    const r = await run(['logfold'], { input })
    expect(r.status, r.stderr).toBe(0)
    // v2/v3 and utf8/utf16 must NOT fold -- the digit is part of the token, not a bare integer.
    expect(r.stdout).not.toMatch(/\(x2\)/)
    expect(r.stdout).toContain('build v2 ok')
    expect(r.stdout).toContain('build v3 ok')
  })

  it('does not normalize digits flanked by underscores (x86_64, test_3_case, sha256)', async () => {
    const input = ['arch x86_64 build', 'arch x86_32 build', 'running test_3_case', 'running test_4_case', 'hash sha256 sum', ''].join(
      '\n',
    )
    const r = await run(['logfold'], { input })
    expect(r.status, r.stderr).toBe(0)
    expect(r.stdout).not.toMatch(/\(x2\)/)
    expect(r.stdout).toContain('arch x86_64 build')
    expect(r.stdout).toContain('running test_3_case')
    expect(r.stdout).toContain('hash sha256 sum')
  })

  it('bare integer normalization is bypassed by --no-normalize', async () => {
    const input = 'Retry 1 failed\nRetry 2 failed\n'
    const r = await run(['logfold', '--no-normalize'], { input })
    expect(r.status, r.stderr).toBe(0)
    expect(r.stdout).not.toMatch(/\(x2\)/)
  })

  it('--fold-repeats folds non-adjacent duplicates, attributing the total count to the first occurrence', async () => {
    const input = 'boom\nnoise\nboom\nnoise\nboom\n'
    const r = await run(['logfold', '--fold-repeats'], { input })
    expect(r.status, r.stderr).toBe(0)
    const parsed = await run(['logfold', '--fold-repeats', '--json'], { input })
    const lines = (JSON.parse(parsed.stdout) as { lines: Array<{ text: string; count: number }> }).lines
    // The trailing newline no longer yields an extra empty line from the raw split, so only the two real distinct keys appear.
    expect(lines).toEqual([
      { text: 'boom', count: 3 },
      { text: 'noise', count: 2 },
    ])
  })

  it('without --fold-repeats, the same interleaved input folds nothing (default stays consecutive-only)', async () => {
    const input = 'boom\nnoise\nboom\nnoise\nboom\n'
    const r = await run(['logfold', '--json'], { input })
    expect(r.status, r.stderr).toBe(0)
    const lines = (JSON.parse(r.stdout) as { lines: Array<{ text: string; count: number }> }).lines
    expect(lines.every((l) => l.count === 1)).toBe(true)
    // Five real lines; the trailing newline no longer contributes a sixth, empty one.
    expect(lines.length).toBe(5)
  })
})

// ── lockdeps ─────────────────────────────────────────────────────────────────

describe('lockdeps command', () => {
  it('parses package-lock.json and lists packages', async () => {
    const r = await run(['lockdeps', path.join(ROOT, 'package-lock.json')])
    expect(r.status, r.stderr).toBe(0)
    expect(r.stdout).toContain('commander')
    expect(r.stdout).toContain('package-lock.json')
  })

  it('auto-detects package-lock.json in a directory', async () => {
    const r = await run(['lockdeps', ROOT])
    expect(r.status, r.stderr).toBe(0)
    expect(r.stdout).toContain('commander')
  })

  it('--json emits parseable structured output', async () => {
    const r = await run(['lockdeps', path.join(ROOT, 'package-lock.json'), '--json'])
    expect(r.status, r.stderr).toBe(0)
    const parsed = JSON.parse(r.stdout) as { format: string; total: number; deps: unknown[] }
    expect(parsed.format).toBe('npm')
    expect(parsed.total).toBeGreaterThan(0)
    expect(parsed.deps.length).toBe(parsed.total)
  })

  it('parses a requirements.txt lockfile', async () => {
    const req = path.join(tmpDir, 'requirements.txt')
    fs.writeFileSync(req, 'requests==2.31.0\nnumpy>=1.24.0\n', 'utf8')
    const r = await run(['lockdeps', req])
    expect(r.status, r.stderr).toBe(0)
    expect(r.stdout).toContain('requests')
    expect(r.stdout).toContain('numpy')
  })

  it('captures the version for extras-qualified and ~= requirements (regression: `[extras]` sat between the name and the version operator, and `~` was absent from the operator class, so both `requests[security]==2.28.0` and `foo~=1.4.2` reported an empty version)', async () => {
    const req = path.join(tmpDir, 'requirements.txt')
    fs.writeFileSync(
      req,
      'requests[security]==2.28.0\ncelery[redis]>=5.0\nfoo~=1.4.2\nuvicorn[standard]~=0.20\n',
      'utf8',
    )
    const r = await run(['lockdeps', req, '--json'])
    expect(r.status, r.stderr).toBe(0)
    const parsed = JSON.parse(r.stdout) as { deps: Array<{ name: string; version: string }> }
    expect(parsed.deps).toContainEqual({ name: 'requests', version: '2.28.0', kind: 'unknown' })
    expect(parsed.deps).toContainEqual({ name: 'celery', version: '5.0', kind: 'unknown' })
    expect(parsed.deps).toContainEqual({ name: 'foo', version: '1.4.2', kind: 'unknown' })
    expect(parsed.deps).toContainEqual({ name: 'uvicorn', version: '0.20', kind: 'unknown' })
  })

  it('recovers the package name from a VCS #egg= fragment in requirements.txt instead of treating it as a comment (regression: stripping at the first "#" truncated "git+https://...#egg=name" URLs, silently dropping the real dependency and emitting a bogus "git" entry)', async () => {
    const req = path.join(tmpDir, 'requirements.txt')
    fs.writeFileSync(
      req,
      'requests==2.31.0\ngit+https://github.com/psf/requests-oauthlib.git@v1.3.0#egg=requests-oauthlib\nnumpy>=1.24.0\n',
      'utf8',
    )
    const r = await run(['lockdeps', req, '--json'])
    expect(r.status, r.stderr).toBe(0)
    const parsed = JSON.parse(r.stdout) as { deps: Array<{ name: string }> }
    const names = parsed.deps.map((d) => d.name)
    // The #egg= fragment recovers 'requests-oauthlib' as its own entry rather than a bogus 'git' one.
    expect(names).toEqual(['requests', 'requests-oauthlib', 'numpy'])
  })

  it('recovers the package name from an editable ("-e ") VCS #egg= fragment in requirements.txt (regression: pip\'s idiomatic editable-install form "-e git+...#egg=name" fell through to the generic "-" flag-line skip -- meant for plain option lines like "-r other.txt" -- and the whole dependency silently vanished, not just its egg name)', async () => {
    const req = path.join(tmpDir, 'requirements.txt')
    fs.writeFileSync(
      req,
      'requests==2.31.0\n-e git+https://github.com/psf/requests-oauthlib.git@v1.3.0#egg=requests-oauthlib\nnumpy>=1.24.0\n',
      'utf8',
    )
    const r = await run(['lockdeps', req, '--json'])
    expect(r.status, r.stderr).toBe(0)
    const parsed = JSON.parse(r.stdout) as { deps: Array<{ name: string }> }
    const names = parsed.deps.map((d) => d.name)
    expect(names).toEqual(['requests', 'requests-oauthlib', 'numpy'])
  })

  it('reads every requirement of a requirements.txt written with lone carriage returns (old Mac line endings)', async () => {
    // HAND-DERIVED: three requirement lines separated by a lone CR; a cut on LF alone sees one line and reports only the first package.
    const req = path.join(tmpDir, 'requirements.txt')
    fs.writeFileSync(req, 'requests==2.31.0\rnumpy>=1.24.0\rflask~=3.0\r', 'utf8')
    const r = await run(['lockdeps', req, '--json'])
    expect(r.status, r.stderr).toBe(0)
    const parsed = JSON.parse(r.stdout) as { deps: Array<{ name: string; version: string }> }
    expect(parsed.deps.map((d) => `${d.name}@${d.version}`)).toEqual(['requests@2.31.0', 'numpy@1.24.0', 'flask@3.0'])
  })

  it('does not fabricate a dependency from a "#egg=" fragment mentioned inside a comment line (regression: the #104 VCS-fragment recovery ran unconditionally on every raw line, so a doc comment giving a VCS-install example was parsed as a real dependency)', async () => {
    const req = path.join(tmpDir, 'requirements.txt')
    fs.writeFileSync(
      req,
      'requests==2.31.0\n# example: pip install git+https://github.com/psf/requests.git@main#egg=requests-old\n',
      'utf8',
    )
    const r = await run(['lockdeps', req, '--json'])
    expect(r.status, r.stderr).toBe(0)
    const parsed = JSON.parse(r.stdout) as { deps: Array<{ name: string }> }
    const names = parsed.deps.map((d) => d.name)
    expect(names).toEqual(['requests'])
  })

  it('does not fabricate a dependency from a "#egg=" fragment mentioned inside a trailing inline comment on an ordinary pinned dependency (regression: the egg-fragment recovery matched "#egg=" anywhere in the raw line, not just when the line itself is a VCS spec, so a normal pin with a trailing comment mentioning "#egg=" had its real dependency silently dropped and replaced by a fabricated one parsed from the comment)', async () => {
    const req = path.join(tmpDir, 'requirements.txt')
    fs.writeFileSync(
      req,
      'requests==2.31.0  # see git+https://github.com/example/fork.git#egg=requests-fork for internal patch\n',
      'utf8',
    )
    const r = await run(['lockdeps', req, '--json'])
    expect(r.status, r.stderr).toBe(0)
    const parsed2 = JSON.parse(r.stdout) as { deps: Array<{ name: string; version: string }> }
    expect(parsed2.deps).toEqual([{ name: 'requests', version: '2.31.0', kind: 'unknown' }])
  })

  it('parses an npm v1 lockfile (nested dependencies tree, no packages map) (regression: v1 lockfiles reported "Total: 0 packages" because only the v2/v3 packages map was read)', async () => {
    const v1Dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-v1-lock-'))
    const lockPath = path.join(v1Dir, 'package-lock.json')
    fs.writeFileSync(
      lockPath,
      JSON.stringify({
        name: 'v1-fixture',
        version: '1.0.0',
        lockfileVersion: 1,
        dependencies: {
          foo: { version: '1.0.0', dependencies: { bar: { version: '2.0.0' } } },
          baz: { version: '3.0.0', dev: true },
        },
      }),
      'utf8',
    )
    const r = await run(['lockdeps', lockPath, '--json'])
    expect(r.status, r.stderr).toBe(0)
    const parsed = JSON.parse(r.stdout) as {
      format: string
      total: number
      deps: Array<{ name: string; version: string; kind: string }>
    }
    expect(parsed.format).toBe('npm')
    expect(parsed.total).toBe(3)
    expect(parsed.deps).toContainEqual({ name: 'foo', version: '1.0.0', kind: 'direct' })
    expect(parsed.deps).toContainEqual({ name: 'bar', version: '2.0.0', kind: 'transitive' })
    expect(parsed.deps).toContainEqual({ name: 'baz', version: '3.0.0', kind: 'direct' })
    fs.rmSync(v1Dir, { recursive: true, force: true })
  })

  it('reads npm v1 dependency edges from each entry requires list at every nesting level (regression: buildNpmEdges took edges only from nested dependencies, so a hoisted bar showed no dependents and foo showed no depends-on)', async () => {
    // FORMAT-DERIVED: npm docs, package-lock.json "requires" (docs.npmjs.com/cli/v10/configuring-npm/package-lock-json): a v1 entry lists its own dependencies there.
    const v1Dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-v1-edges-'))
    const lockPath = path.join(v1Dir, 'package-lock.json')
    fs.writeFileSync(
      lockPath,
      JSON.stringify({
        name: 'v1-edges',
        version: '1.0.0',
        lockfileVersion: 1,
        requires: true,
        dependencies: {
          foo: { version: '1.0.0', requires: { bar: '^2.0.0', qux: '^1.0.0' }, dependencies: { qux: { version: '1.0.0', requires: { bar: '^2.0.0' } } } },
          bar: { version: '2.0.0' },
          baz: { version: '3.0.0', dev: true, requires: { bar: '^2.0.0' } },
        },
      }),
      'utf8',
    )
    const edges = async (name: string): Promise<{ dependsOn: string[]; dependedOnBy: string[] }> => {
      const r = await run(['lockdeps', lockPath, '--package', name, '--json'])
      expect(r.status, r.stderr).toBe(0)
      const parsed = JSON.parse(r.stdout) as { dependsOn: string[]; dependedOnBy: string[] }
      return { dependsOn: parsed.dependsOn, dependedOnBy: parsed.dependedOnBy }
    }
    expect(await edges('foo')).toEqual({ dependsOn: ['bar', 'qux'], dependedOnBy: [] })
    expect(await edges('bar')).toEqual({ dependsOn: [], dependedOnBy: ['baz', 'foo'] })
    expect(await edges('qux')).toEqual({ dependsOn: ['bar'], dependedOnBy: ['foo'] })
    fs.rmSync(v1Dir, { recursive: true, force: true })
  })

  it('picks requirements.txt first and orders the other requirements*.txt files by name, not by directory listing (regression: findLockfile took requirements*.txt files in readdir order, so on NTFS requirements-a.txt was chosen ahead of requirements.txt)', async () => {
    // HAND-DERIVED: one pinned requirement per file, in pip's requirements-file line format; the file names are the input under test.
    const reqDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-req-order-'))
    fs.writeFileSync(path.join(reqDir, 'requirements.txt'), 'requests==2.31.0\n', 'utf8')
    fs.writeFileSync(path.join(reqDir, 'requirements-dev.txt'), 'pytest==7.4.0\n', 'utf8')
    fs.writeFileSync(path.join(reqDir, 'requirements-a.txt'), 'six==1.16.0\n', 'utf8')
    const r = await run(['lockdeps', reqDir, '--json'])
    expect(r.status, r.stderr).toBe(0)
    const parsed = JSON.parse(r.stdout) as { file: string; others: string[] }
    expect(path.basename(parsed.file)).toBe('requirements.txt')
    expect(parsed.others.map((p) => path.basename(p))).toEqual(['requirements-a.txt', 'requirements-dev.txt'])
    fs.rmSync(reqDir, { recursive: true, force: true })
  })

  it('parses npm v2/v3 lockfile with nested dependencies (regression: nested node_modules paths like node_modules/parent/node_modules/child were incorrectly parsed as parent/node_modules/child instead of child)', async () => {
    const v2Dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-v2-lock-'))
    const lockPath = path.join(v2Dir, 'package-lock.json')
    fs.writeFileSync(
      lockPath,
      JSON.stringify({
        name: 'v2-fixture',
        version: '1.0.0',
        lockfileVersion: 2,
        packages: {
          '': { dependencies: { parent: '1.0.0', direct: '2.0.0' } },
          'node_modules/parent': { version: '1.0.0' },
          'node_modules/parent/node_modules/child': { version: '1.5.0' },
          'node_modules/direct': { version: '2.0.0' },
          'node_modules/transitive': { version: '3.0.0' },
        },
      }),
      'utf8',
    )
    const r = await run(['lockdeps', lockPath, '--json'])
    expect(r.status, r.stderr).toBe(0)
    const parsed = JSON.parse(r.stdout) as {
      format: string
      total: number
      deps: Array<{ name: string; version: string; kind: string }>
    }
    expect(parsed.format).toBe('npm')
    expect(parsed.total).toBe(4)
    expect(parsed.deps).toContainEqual({ name: 'parent', version: '1.0.0', kind: 'direct' })
    expect(parsed.deps).toContainEqual({ name: 'child', version: '1.5.0', kind: 'transitive' })
    expect(parsed.deps).toContainEqual({ name: 'direct', version: '2.0.0', kind: 'direct' })
    expect(parsed.deps).toContainEqual({ name: 'transitive', version: '3.0.0', kind: 'transitive' })
    fs.rmSync(v2Dir, { recursive: true, force: true })
  })

  it('does not mislabel a nested transitive dependency as direct when it shares a name with a real top-level direct dependency (regression: kind was decided by allDirect.has(name) alone -- a bare name match -- so a deeper package.json entry like node_modules/some-lib/node_modules/semver, which is genuinely transitive, was labeled "direct" purely because the project also directly depends on a top-level semver at a different version)', async () => {
    const nameCollisionDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-name-collision-lock-'))
    const lockPath = path.join(nameCollisionDir, 'package-lock.json')
    fs.writeFileSync(
      lockPath,
      JSON.stringify({
        name: 'collision-fixture',
        version: '1.0.0',
        lockfileVersion: 3,
        packages: {
          '': { dependencies: { semver: '^7.5.0' } },
          'node_modules/semver': { version: '7.5.0' },
          'node_modules/some-lib': { version: '1.0.0' },
          'node_modules/some-lib/node_modules/semver': { version: '5.7.1' },
        },
      }),
      'utf8',
    )
    const r = await run(['lockdeps', lockPath, '--json'])
    expect(r.status, r.stderr).toBe(0)
    const parsed = JSON.parse(r.stdout) as {
      deps: Array<{ name: string; version: string; kind: string }>
    }
    expect(parsed.deps).toContainEqual({ name: 'semver', version: '7.5.0', kind: 'direct' })
    expect(parsed.deps).toContainEqual({ name: 'semver', version: '5.7.1', kind: 'transitive' })
    fs.rmSync(nameCollisionDir, { recursive: true, force: true })
  })

  it('reports "unknown" (not fabricated "direct") for Pipfile.lock entries, since default/develop list the full resolved set with no dependency-edge data to distinguish direct from transitive (regression: parsePipfileLock hardcoded kind: "direct" for every entry, unlike the sibling parsers with the same no-edge-data limitation -- parseTomlPackages/parseYarnLock/parseRequirementsTxt -- which all correctly report "unknown")', async () => {
    const pipfileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-pipfile-lock-'))
    const lockPath = path.join(pipfileDir, 'Pipfile.lock')
    fs.writeFileSync(
      lockPath,
      JSON.stringify({
        _meta: {},
        default: { requests: { version: '==2.31.0' } },
        develop: { pytest: { version: '==7.4.0' } },
      }),
      'utf8',
    )
    const r = await run(['lockdeps', lockPath, '--json'])
    expect(r.status, r.stderr).toBe(0)
    const parsed = JSON.parse(r.stdout) as {
      format: string
      deps: Array<{ name: string; version: string; kind: string }>
    }
    expect(parsed.format).toBe('pipfile')
    expect(parsed.deps).toContainEqual({ name: 'requests', version: '2.31.0', kind: 'unknown' })
    expect(parsed.deps).toContainEqual({ name: 'pytest', version: '7.4.0', kind: 'unknown' })
    fs.rmSync(pipfileDir, { recursive: true, force: true })
  })

  it('parses a pnpm-lock.yaml (lockfileVersion 9, workspace-style importers wrapper), distinguishing direct from transitive by matching both name AND resolved version against the root importer (regression: pnpm-lock.yaml was entirely unsupported -- absent from LOCK_PRIORITY and parseLockFile -- so "token-goat lockdeps" in any pnpm project failed with "No lockfile found", the same gap already fixed for npm/yarn/poetry/uv/Pipfile/Cargo)', async () => {
    const pnpmDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-pnpm-lock-'))
    const lockPath = path.join(pnpmDir, 'pnpm-lock.yaml')
    fs.writeFileSync(
      lockPath,
      [
        "lockfileVersion: '9.0'",
        '',
        'importers:',
        '  .:',
        '    dependencies:',
        '      lodash:',
        '        specifier: ^4.17.21',
        '        version: 4.17.21',
        '    devDependencies:',
        '      typescript:',
        '        specifier: ^5.0.0',
        '        version: 5.0.0',
        '',
        'packages:',
        '',
        "  lodash@4.17.21:",
        "    resolution: {integrity: sha512-fake}",
        '',
        "  typescript@5.0.0:",
        "    resolution: {integrity: sha512-fake}",
        '',
        "  '@scope/transitive-dep@1.2.3':",
        "    resolution: {integrity: sha512-fake}",
        '',
      ].join('\n'),
      'utf8',
    )
    const r = await run(['lockdeps', lockPath, '--json'])
    expect(r.status, r.stderr).toBe(0)
    const parsed = JSON.parse(r.stdout) as {
      format: string
      total: number
      deps: Array<{ name: string; version: string; kind: string }>
    }
    expect(parsed.format).toBe('pnpm')
    expect(parsed.total).toBe(3)
    expect(parsed.deps).toContainEqual({ name: 'lodash', version: '4.17.21', kind: 'direct' })
    expect(parsed.deps).toContainEqual({ name: 'typescript', version: '5.0.0', kind: 'direct' })
    expect(parsed.deps).toContainEqual({ name: '@scope/transitive-dep', version: '1.2.3', kind: 'transitive' })
    fs.rmSync(pnpmDir, { recursive: true, force: true })
  })

  it('strips NESTED pnpm v9 peer-dependency suffixes from the resolved version (regression: `[^()]*` regex could not span the inner `(`, leaving `13.4.0(react-dom@18.2.0(react@18.2.0))` fused into the version)', async () => {
    const pnpmDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-pnpm-lock-nested-'))
    const lockPath = path.join(pnpmDir, 'pnpm-lock.yaml')
    fs.writeFileSync(
      lockPath,
      [
        "lockfileVersion: '9.0'",
        '',
        'importers:',
        '  .:',
        '    dependencies:',
        '      \'@testing-library/react\':',
        '        specifier: ^13.4.0',
        '        version: 13.4.0(react-dom@18.2.0(react@18.2.0))(react@18.2.0)',
        '',
        'packages:',
        '',
        "  '@testing-library/react@13.4.0(react-dom@18.2.0(react@18.2.0))(react@18.2.0)':",
        "    resolution: {integrity: sha512-fake}",
        '',
        "  react-dom@18.2.0(react@18.2.0):",
        "    resolution: {integrity: sha512-fake}",
        '',
      ].join('\n'),
      'utf8',
    )
    const r = await run(['lockdeps', lockPath, '--json'])
    expect(r.status, r.stderr).toBe(0)
    const parsed = JSON.parse(r.stdout) as {
      format: string
      deps: Array<{ name: string; version: string; kind: string }>
    }
    expect(parsed.format).toBe('pnpm')
    // Version is the clean semver, not the peer-suffixed key. Matching the (also-cleaned) importer version, it is correctly classified 'direct'.
    expect(parsed.deps).toContainEqual({ name: '@testing-library/react', version: '13.4.0', kind: 'direct' })
    // The nested peer (react-dom) is stripped of its own peer suffix too, and is transitive.
    expect(parsed.deps).toContainEqual({ name: 'react-dom', version: '18.2.0', kind: 'transitive' })
    fs.rmSync(pnpmDir, { recursive: true, force: true })
  })

  it('parses a pre-workspace pnpm-lock.yaml (lockfileVersion < 9, no importers wrapper, packages keys prefixed with "/" and peer-dependency-suffixed) without mis-splitting the scoped/peer-suffixed package keys', async () => {
    const pnpmDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-pnpm-lock-v6-'))
    const lockPath = path.join(pnpmDir, 'pnpm-lock.yaml')
    fs.writeFileSync(
      lockPath,
      [
        "lockfileVersion: '6.0'",
        '',
        'dependencies:',
        '  react-redux:',
        '    specifier: ^8.1.0',
        "    version: 8.1.0(react@18.2.0)",
        '',
        'packages:',
        '',
        "  /react-redux@8.1.0(react@18.2.0):",
        "    resolution: {integrity: sha512-fake}",
        '',
        "  /@babel/core@7.22.0:",
        "    resolution: {integrity: sha512-fake}",
        '',
      ].join('\n'),
      'utf8',
    )
    const r = await run(['lockdeps', lockPath, '--json'])
    expect(r.status, r.stderr).toBe(0)
    const parsed = JSON.parse(r.stdout) as {
      format: string
      deps: Array<{ name: string; version: string; kind: string }>
    }
    expect(parsed.format).toBe('pnpm')
    expect(parsed.deps).toContainEqual({ name: 'react-redux', version: '8.1.0', kind: 'direct' })
    expect(parsed.deps).toContainEqual({ name: '@babel/core', version: '7.22.0', kind: 'transitive' })
    fs.rmSync(pnpmDir, { recursive: true, force: true })
  })

  it('parses a true legacy pnpm-lock.yaml (lockfileVersion < 6, slash-separated "/name/version" package keys with no "@" version separator, and bare-string dependency-section values) instead of silently dropping every package (regression: splitPnpmPackageKey required an "@" separator and collectPnpmDirectVersions only read a `.version` field, both absent in this older format)', async () => {
    const pnpmDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-pnpm-lock-legacy-'))
    const lockPath = path.join(pnpmDir, 'pnpm-lock.yaml')
    fs.writeFileSync(
      lockPath,
      [
        "lockfileVersion: '5.4'",
        '',
        'dependencies:',
        '  lodash: 4.17.21',
        '',
        'packages:',
        '',
        '  /lodash/4.17.21:',
        '    resolution: {integrity: sha512-fake}',
        '',
        '  /@babel/core/7.12.10_@babel+core@7.12.10:',
        '    resolution: {integrity: sha512-fake}',
        '',
      ].join('\n'),
      'utf8',
    )
    const r = await run(['lockdeps', lockPath, '--json'])
    expect(r.status, r.stderr).toBe(0)
    const parsed = JSON.parse(r.stdout) as {
      format: string
      deps: Array<{ name: string; version: string; kind: string }>
    }
    expect(parsed.format).toBe('pnpm')
    expect(parsed.deps).toContainEqual({ name: 'lodash', version: '4.17.21', kind: 'direct' })
    expect(parsed.deps).toContainEqual({ name: '@babel/core', version: '7.12.10', kind: 'transitive' })
    fs.rmSync(pnpmDir, { recursive: true, force: true })
  })

  it('errors when no lockfile is found', async () => {
    const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-nolockfile-'))
    const r = await run(['lockdeps', emptyDir])
    expect(r.status).toBe(1)
    expect(r.stderr).toContain('No lockfile found')
    fs.rmdirSync(emptyDir)
  })

  it('honors an explicit lockfile argument over LOCK_PRIORITY when the directory also has a higher-priority lockfile (regression: findLockfile reduced an explicit file path to its containing directory and re-picked by LOCK_PRIORITY, silently discarding the caller\'s actual choice -- "lockdeps ./yarn.lock" in a dir that also had package-lock.json parsed package-lock.json instead)', async () => {
    const mixedDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-mixed-lock-'))
    fs.writeFileSync(
      path.join(mixedDir, 'package-lock.json'),
      JSON.stringify({
        name: 'npm-fixture',
        version: '1.0.0',
        lockfileVersion: 3,
        packages: { '': { dependencies: { 'npm-only-pkg': '1.0.0' } }, 'node_modules/npm-only-pkg': { version: '1.0.0' } },
      }),
      'utf8',
    )
    const yarnLockPath = path.join(mixedDir, 'yarn.lock')
    fs.writeFileSync(
      yarnLockPath,
      ['yarn-only-pkg@^1.0.0:', '  version "1.2.3"', '  resolved "https://example.com/yarn-only-pkg-1.2.3.tgz"', ''].join('\n'),
      'utf8',
    )

    const r = await run(['lockdeps', yarnLockPath, '--json'])
    expect(r.status, r.stderr).toBe(0)
    const parsed = JSON.parse(r.stdout) as {
      format: string
      file: string
      deps: Array<{ name: string; version: string }>
    }
    expect(parsed.format).toBe('yarn')
    expect(parsed.deps).toContainEqual({ name: 'yarn-only-pkg', version: '1.2.3', kind: 'unknown' })
    expect(parsed.deps.some((d) => d.name === 'npm-only-pkg')).toBe(false)

    fs.rmSync(mixedDir, { recursive: true, force: true })
  })

  describe('--package (single-package query)', () => {
    function writeGraphFixture(dir: string): string {
      const lockPath = path.join(dir, 'package-lock.json')
      fs.writeFileSync(
        lockPath,
        JSON.stringify({
          name: 'graph-fixture',
          version: '1.0.0',
          lockfileVersion: 3,
          packages: {
            '': { dependencies: { direct: '2.0.0', other: '1.0.0' } },
            'node_modules/direct': { version: '2.0.0', dependencies: { mid: '^1.0.0' } },
            'node_modules/mid': { version: '1.0.0', dependencies: { child: '^1.0.0' } },
            'node_modules/child': { version: '1.5.0' },
            'node_modules/other': { version: '1.0.0' },
          },
        }),
        'utf8',
      )
      return lockPath
    }

    it('returns a transitive package\'s version, direct deps, and reverse-lookup of which top-level deps pull it in', async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-lockdeps-pkg-'))
      const lockPath = writeGraphFixture(dir)
      const r = await run(['lockdeps', lockPath, '--package', 'child', '--json'])
      expect(r.status, r.stderr).toBe(0)
      const parsed = JSON.parse(r.stdout) as {
        package: string
        version: string
        kind: string
        graphAvailable: boolean
        dependsOn: string[]
        dependedOnBy: string[]
      }
      expect(parsed.package).toBe('child')
      expect(parsed.version).toBe('1.5.0')
      expect(parsed.kind).toBe('transitive')
      expect(parsed.graphAvailable).toBe(true)
      expect(parsed.dependsOn).toEqual([])
      expect(parsed.dependedOnBy).toEqual(['direct'])
      expect(parsed.dependedOnBy).not.toContain('other')
      fs.rmSync(dir, { recursive: true, force: true })
    })

    it('returns a direct package\'s own direct dependencies and excludes itself from the reverse lookup', async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-lockdeps-pkg-'))
      const lockPath = writeGraphFixture(dir)
      const r = await run(['lockdeps', lockPath, '--package', 'direct', '--json'])
      expect(r.status, r.stderr).toBe(0)
      const parsed = JSON.parse(r.stdout) as { package: string; kind: string; dependsOn: string[]; dependedOnBy: string[] }
      expect(parsed.package).toBe('direct')
      expect(parsed.kind).toBe('direct')
      expect(parsed.dependsOn).toEqual(['mid'])
      expect(parsed.dependedOnBy).toEqual([])
      fs.rmSync(dir, { recursive: true, force: true })
    })

    it('non-JSON output includes the package, version, depends-on, and depended-on-by sections', async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-lockdeps-pkg-'))
      const lockPath = writeGraphFixture(dir)
      const r = await run(['lockdeps', lockPath, '--package', 'child'])
      expect(r.status, r.stderr).toBe(0)
      expect(r.stdout).toContain('Package: child')
      expect(r.stdout).toContain('Version: 1.5.0')
      expect(r.stdout).toContain('Depends on (0):')
      expect(r.stdout).toContain('Depended on by direct/top-level deps (1):')
      expect(r.stdout).toContain('direct')
      fs.rmSync(dir, { recursive: true, force: true })
    })

    it('exits non-zero with a clear error, including a did-you-mean suggestion, when the package is not in the lockfile', async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-lockdeps-pkg-'))
      const lockPath = writeGraphFixture(dir)
      const r = await run(['lockdeps', lockPath, '--package', 'chil'])
      expect(r.status).toBe(1)
      expect(r.stderr).toContain('Package "chil" not found')
      expect(r.stderr).toContain('did you mean')
      expect(r.stderr).toContain('child')
      fs.rmSync(dir, { recursive: true, force: true })
    })

    it('degrades gracefully for lockfile formats with no parsed edge data (requirements.txt): version/kind still resolve, graph fields report unavailable', async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-lockdeps-pkg-req-'))
      const req = path.join(dir, 'requirements.txt')
      fs.writeFileSync(req, 'requests==2.31.0\nnumpy>=1.24.0\n', 'utf8')
      const r = await run(['lockdeps', req, '--package', 'requests', '--json'])
      expect(r.status, r.stderr).toBe(0)
      const parsed = JSON.parse(r.stdout) as {
        package: string
        version: string
        graphAvailable: boolean
        dependsOn: string[]
        dependedOnBy: string[]
      }
      expect(parsed.package).toBe('requests')
      expect(parsed.version).toBe('2.31.0')
      expect(parsed.graphAvailable).toBe(false)
      expect(parsed.dependsOn).toEqual([])
      expect(parsed.dependedOnBy).toEqual([])
      fs.rmSync(dir, { recursive: true, force: true })
    })

    it('leaves the default full-dump behavior (no --package) completely unchanged', async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-lockdeps-pkg-'))
      const lockPath = writeGraphFixture(dir)
      const r = await run(['lockdeps', lockPath, '--json'])
      expect(r.status, r.stderr).toBe(0)
      const parsed = JSON.parse(r.stdout) as { format: string; total: number; deps: unknown[] }
      expect(parsed.format).toBe('npm')
      expect(parsed.total).toBe(4)
      expect(parsed.deps.length).toBe(4)
      fs.rmSync(dir, { recursive: true, force: true })
    })

    // Regression: the root "" packages entry's optionalDependencies map was silently omitted from both parsePackageLockJson's allDirect set and buildNpmEdges's directNames set, so a package declared only as optional (e.g. fsevents) was misclassified as 'transitive' by the default dump, and excluded as a possible source in --package's reverse ("depended on by direct deps") lookup -- even though it is genuinely one of the project's own top-level dependencies, exactly like dependencies/devDependencies already are.
    it('treats a root-level optionalDependencies entry as direct, same as dependencies/devDependencies', async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-lockdeps-pkg-'))
      const lockPath = path.join(dir, 'package-lock.json')
      fs.writeFileSync(
        lockPath,
        JSON.stringify({
          name: 'optional-fixture',
          version: '1.0.0',
          lockfileVersion: 3,
          packages: {
            '': { dependencies: { direct: '1.0.0' }, optionalDependencies: { fsevents: '2.3.3' } },
            'node_modules/direct': { version: '1.0.0' },
            'node_modules/fsevents': { version: '2.3.3', dependencies: { child: '^1.0.0' } },
            'node_modules/child': { version: '1.0.0' },
          },
        }),
        'utf8',
      )
      const r = await run(['lockdeps', lockPath, '--package', 'fsevents', '--json'])
      expect(r.status, r.stderr).toBe(0)
      const parsed = JSON.parse(r.stdout) as { kind: string }
      expect(parsed.kind).toBe('direct')

      const reverse = await run(['lockdeps', lockPath, '--package', 'child', '--json'])
      expect(reverse.status, reverse.stderr).toBe(0)
      const reverseParsed = JSON.parse(reverse.stdout) as { dependedOnBy: string[] }
      expect(reverseParsed.dependedOnBy).toEqual(['fsevents'])
      fs.rmSync(dir, { recursive: true, force: true })
    })
  })
})

// ── note ─────────────────────────────────────────────────────────────────────

describe('note command', () => {
  let noteEnv: NodeJS.ProcessEnv
  let noteData: string

  beforeAll(async () => {
    noteData = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-note-'))
    noteEnv = isolatedEnv(noteData)
  })

  afterAll(async () => {
    // The shared batch server holds this dir's database open: end it first, then retry while the handle closes.
    stopBatchCli()
    fs.rmSync(noteData, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  })

  it('set then get round-trips a value', async () => {
    const rSet = await run(['note', 'set', 'greeting', 'hello'], { env: noteEnv, cwd: ROOT })
    expect(rSet.status, rSet.stderr).toBe(0)
    const rGet = await run(['note', 'get', 'greeting'], { env: noteEnv, cwd: ROOT })
    expect(rGet.status, rGet.stderr).toBe(0)
    expect(rGet.stdout.trim()).toBe('hello')
  })

  it('set over an existing key prints the value it replaced, and a repeat of the same value prints nothing extra', async () => {
    // HAND-DERIVED: the old value is the one set a moment earlier; before this, an overwrite printed only the new value and the old finding was gone with no trace.
    await run(['note', 'set', 'overwritten', 'first finding'], { env: noteEnv, cwd: ROOT })
    const r = await run(['note', 'set', 'overwritten', 'second finding'], { env: noteEnv, cwd: ROOT })
    expect(r.status, r.stderr).toBe(0)
    expect(r.stdout).toBe('Set: overwritten = second finding\nReplaced the previous value: first finding\n')
    const same = await run(['note', 'set', 'overwritten', 'second finding'], { env: noteEnv, cwd: ROOT })
    expect(same.stdout).toBe('Set: overwritten = second finding\n')
  })

  it('set past the 30-note limit names the note it removed', async () => {
    // HAND-DERIVED: MAX_ENTRIES is 30 and the oldest note goes first, so the 31st set evicts the first one set. Keys count down so that two sets landing in the same millisecond, which the eviction breaks by key order, still put the first one set last.
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-note-evict-'))
    try {
      const env = isolatedEnv(home)
      for (let i = 29; i >= 0; i--) {
        const r = await run(['note', 'set', `n${String(i).padStart(2, '0')}`, 'v'], { env, cwd: ROOT })
        expect(r.stdout, `set n${i} evicted nothing yet`).not.toContain('Removed')
      }
      const r = await run(['note', 'set', 'latest', 'v'], { env, cwd: ROOT })
      expect(r.status, r.stderr).toBe(0)
      expect(r.stdout).toBe('Set: latest = v\nRemoved the oldest note to stay within 30: n29\n')
    } finally {
      fs.rmSync(home, { recursive: true, force: true })
    }
  })

  it('list shows all stored keys', async () => {
    await run(['note', 'set', 'k1', 'v1'], { env: noteEnv, cwd: ROOT })
    await run(['note', 'set', 'k2', 'v2'], { env: noteEnv, cwd: ROOT })
    const r = await run(['note', 'list'], { env: noteEnv, cwd: ROOT })
    expect(r.status, r.stderr).toBe(0)
    expect(r.stdout).toContain('k1')
    expect(r.stdout).toContain('k2')
  })

  it('list shows how long ago each note was set', async () => {
    // HAND-DERIVED: a note set moments before the list reads as some seconds old; the spawned binary runs on the real clock, so the count itself is not pinned.
    await run(['note', 'set', 'aged', 'just now'], { env: noteEnv, cwd: ROOT })
    const r = await run(['note', 'list'], { env: noteEnv, cwd: ROOT })
    expect(r.status, r.stderr).toBe(0)
    expect(r.stdout).toMatch(/^aged \(set \d+s ago\) \[unverified\] = just now$/m)
  })

  it('sets, gets and lists a note keyed __proto__', async () => {
    // HAND-DERIVED: `__proto__` passes the key rule `note set` applies, and a plain object drops it on assignment.
    const rSet = await run(['note', 'set', '__proto__', 'kept'], { env: noteEnv, cwd: ROOT })
    expect(rSet.status, rSet.stderr).toBe(0)
    const rGet = await run(['note', 'get', '__proto__'], { env: noteEnv, cwd: ROOT })
    expect(rGet.status, rGet.stderr).toBe(0)
    expect(rGet.stdout).toBe('kept\n')
    const rList = await run(['note', 'list'], { env: noteEnv, cwd: ROOT })
    expect(rList.stdout).toMatch(/^__proto__ \(set \d+s ago\) \[unverified\] = kept$/m)
    const rJson = await run(['note', 'list', '--json'], { env: noteEnv, cwd: ROOT })
    const parsed = JSON.parse(rJson.stdout) as Record<string, string>
    expect(Object.hasOwn(parsed, '__proto__')).toBe(true)
    expect(parsed['__proto__']).toBe('kept')
  })

  it('get reports an Object.prototype name that was never set as not found', async () => {
    // HAND-DERIVED: no note named constructor is ever set in this suite, so the only thing a lookup can find under that name is Object.prototype.constructor.
    const r = await run(['note', 'get', 'constructor'], { env: noteEnv, cwd: ROOT })
    expect(r.stdout).not.toContain('function Object')
    expect(r.status).not.toBe(0)
    expect(r.stderr).toContain('Key not found: "constructor"')
  })

  it('list --json emits parseable structured output', async () => {
    const r = await run(['note', 'list', '--json'], { env: noteEnv, cwd: ROOT })
    expect(r.status, r.stderr).toBe(0)
    const parsed = JSON.parse(r.stdout) as Record<string, string>
    expect(typeof parsed).toBe('object')
  })

  it('unset removes a key', async () => {
    await run(['note', 'set', 'to-remove', 'bye'], { env: noteEnv, cwd: ROOT })
    const rUnset = await run(['note', 'unset', 'to-remove'], { env: noteEnv, cwd: ROOT })
    expect(rUnset.status, rUnset.stderr).toBe(0)
    const rGet = await run(['note', 'get', 'to-remove'], { env: noteEnv, cwd: ROOT })
    expect(rGet.status).toBe(1)
  })

  it('unset of a key that was never set reports it as not found, like get', async () => {
    // HAND-DERIVED: no note named never-set-key is created anywhere in this suite; the wording is the one `note get` already prints for a missing key.
    const r = await run(['note', 'unset', 'never-set-key'], { env: noteEnv, cwd: ROOT })
    expect(r.status).toBe(1)
    expect(r.stderr).toContain('Key not found: "never-set-key"')
    expect(r.stdout).not.toContain('Unset')
  })

  it('set and list print a value carrying an escape sequence or a line break escaped, while get returns it byte for byte', async () => {
    // HAND-DERIVED: ESC (0x1b) is a C0 control character, which displaySafeText writes as \x1b, and a line break inside a note, CRLF included, prints as one \n, the form `note list` already used for it. The value stands in for terminal colour codes copied into a note from a tool's output.
    const value = 'red \u001b[31mtext\u001b[0m\r\nsecond line'
    const shown = 'red \\x1b[31mtext\\x1b[0m\\nsecond line'
    const rSet = await run(['note', 'set', 'esc-value', value], { env: noteEnv, cwd: ROOT })
    expect(rSet.status, rSet.stderr).toBe(0)
    expect(rSet.stdout).toBe(`Set: esc-value = ${shown}\n`)
    const rReplace = await run(['note', 'set', 'esc-value', 'plain'], { env: noteEnv, cwd: ROOT })
    expect(rReplace.stdout).toBe(`Set: esc-value = plain\nReplaced the previous value: ${shown}\n`)
    await run(['note', 'set', 'esc-value', value], { env: noteEnv, cwd: ROOT })
    const rList = await run(['note', 'list'], { env: noteEnv, cwd: ROOT })
    expect(/^esc-value \(set \d+s ago\) \[unverified\] = (.*)$/m.exec(rList.stdout)?.[1]).toBe(shown)
    expect(rList.stdout).not.toContain('\u001b')
    const rGet = await run(['note', 'get', 'esc-value'], { env: noteEnv, cwd: ROOT })
    expect(rGet.stdout).toBe(`${value}\n`)
  })

  it('unset of a key twice succeeds once and then reports it as not found', async () => {
    // HAND-DERIVED: the first unset removes the only note under this key, so the second finds nothing.
    await run(['note', 'set', 'twice-key', 'v'], { env: noteEnv, cwd: ROOT })
    const first = await run(['note', 'unset', 'twice-key'], { env: noteEnv, cwd: ROOT })
    expect(first.status, first.stderr).toBe(0)
    expect(first.stdout).toContain('Unset: twice-key')
    const second = await run(['note', 'unset', 'twice-key'], { env: noteEnv, cwd: ROOT })
    expect(second.status).toBe(1)
    expect(second.stderr).toContain('Key not found: "twice-key"')
  })

  it('list prints a multi-line note on one line, and list --json keeps the real value', async () => {
    // HAND-DERIVED: the value is a heading, a bullet and a code fence on their own lines; each must stay inside the one `multi-list` line as a literal backslash-n.
    const value = 'line one\n## Fake heading\n- injected: bullet\n```\nfence'
    await run(['note', 'set', 'multi-list', value], { env: noteEnv, cwd: ROOT })
    const r = await run(['note', 'list'], { env: noteEnv, cwd: ROOT })
    expect(r.status, r.stderr).toBe(0)
    const line = r.stdout.split('\n').find((l) => l.startsWith('multi-list'))
    expect(line).toMatch(/ = line one\\n## Fake heading\\n- injected: bullet\\n```\\nfence$/)
    expect(r.stdout).not.toMatch(/^## Fake heading/m)
    const rJson = await run(['note', 'list', '--json'], { env: noteEnv, cwd: ROOT })
    const parsed = JSON.parse(rJson.stdout) as Record<string, string>
    expect(parsed['multi-list']).toBe(value)
  })

  it('clear removes all keys', async () => {
    await run(['note', 'set', 'tempkey', 'tempval'], { env: noteEnv, cwd: ROOT })
    const rClear = await run(['note', 'clear'], { env: noteEnv, cwd: ROOT })
    expect(rClear.status, rClear.stderr).toBe(0)
    const rList = await run(['note', 'list'], { env: noteEnv, cwd: ROOT })
    expect(rList.stdout).toContain('no notes')
  })

  it('exits 1 when no project root is found', async () => {
    const isolated = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-noproject-'))
    try {
      const r = await run(['note', 'set', 'k', 'v'], { env: noteEnv, cwd: isolated })
      expect(r.status).toBe(1)
      expect(r.stderr).toContain('No project root')
    } finally {
      fs.rmdirSync(isolated)
    }
  })
})

// ── hot ──────────────────────────────────────────────────────────────────────

describe('hot command', () => {
  it('refuses --project outside any project with the project-required error, not a global listing (regression: cmdHot printed global read counts with exit 0 when no project root was found)', async () => {
    // HAND-DERIVED: a fresh temp directory has no git repo or package.json above it, so findProject returns null for --project.
    const noProjectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-hot-noproject-'))
    const hotData = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-hot-noproject-data-'))
    const r = await run(['hot', '--project'], { cwd: noProjectDir, env: isolatedEnv(hotData) })
    expect(r.status).toBe(1)
    expect(r.stderr).toContain('No project root found from cwd')
    expect(r.stdout).toBe('')
    fs.rmSync(noProjectDir, { recursive: true, force: true })
    fs.rmSync(hotData, { recursive: true, force: true })
  })

  it('returns exit 0 with no session data and prints a notice', async () => {
    const hotData = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-hot-empty-'))
    try {
      const r = await run(['hot'], { env: isolatedEnv(hotData) })
      expect(r.status, r.stderr).toBe(0)
    } finally {
      fs.rmSync(hotData, { recursive: true, force: true })
    }
  })

  it('--project does not fold case on a case-sensitive filesystem (regression: cmdHot used a bare .toLowerCase() on both the project root and every candidate path instead of foldPath(), which is gated on isCaseInsensitiveFs()/TOKEN_GOAT_CASE_INSENSITIVE_FS -- so on a case-sensitive filesystem, a differently-cased sibling directory was wrongly treated as inside the project)', async () => {
      const hotData = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-hot-case-'))
      const projRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-hot-caseproj-'))
      try {
        fs.mkdirSync(path.join(projRoot, '.git'))
        const sessDir = path.join(hotData, 'sessions')
        fs.mkdirSync(sessDir, { recursive: true })
        // Recorded session paths are stored pre-normalized by the real hook path (normalizePath in paths.ts), matching the format findProject's own canonicalize()/foldPath() output uses -- reuse normalizePath itself for the fixture rather than hand-rolling a slash-flip + drive-lowercase (that reimplementation already caused a Windows-CI-only failure once before, see commit 442f42d3: a runner whose %TEMP% is pinned to its 8.3 short form, e.g. GitHub's windows-latest RUNNER~1, needs the same short-name expansion normalizePath performs, which a hand-rolled version silently skips).
        const projRootNorm = normalizePath(projRoot)
        const realFile = `${projRootNorm}/real.ts`
        // Same path as projRoot but with its basename's case flipped -- a distinct directory on a case-sensitive filesystem, and must NOT match under --project there.
        const upperRootNorm = `${projRootNorm.slice(0, projRootNorm.lastIndexOf('/'))}/${path.basename(projRootNorm).toUpperCase()}`
        const otherFile = `${upperRootNorm}/other-unrelated.ts`
        fs.writeFileSync(
          path.join(sessDir, 'sess1.json'),
          JSON.stringify({
            files: [
              { path: realFile, readCount: 3, lastReadAt: 1, wasEdited: false, sizeBytes: 100 },
              { path: otherFile, readCount: 9, lastReadAt: 1, wasEdited: false, sizeBytes: 100 },
            ],
            hintsShown: [], webFetches: [], bashOutputs: [], curlDownloads: [],
          }),
          'utf8',
        )
        const r = await run(['hot', '--project', '--json'], {
          cwd: projRoot,
          env: { ...isolatedEnv(hotData), TOKEN_GOAT_CASE_INSENSITIVE_FS: '0' },
        })
        expect(r.status, r.stderr).toBe(0)
        const parsed = JSON.parse(r.stdout) as { entries: Array<{ path: string; readCount: number }> }
        const paths = parsed.entries.map((e) => e.path)
        expect(paths).toContain(realFile)
        expect(paths).not.toContain(otherFile)
      } finally {
        fs.rmSync(hotData, { recursive: true, force: true })
        fs.rmSync(projRoot, { recursive: true, force: true })
      }
    })

  it('aggregates readCount across multiple session files (fail-on-buggy: breaks when += is replaced with last-wins)', async () => {
    const hotData = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-hot-multi-'))
    try {
      const sessDir = path.join(hotData, 'sessions')
      fs.mkdirSync(sessDir, { recursive: true })
      const file = '/fake/project/src/auth.ts'
      // Session 1: readCount 3; Session 2: readCount 5 — total must be 8.
      fs.writeFileSync(
        path.join(sessDir, 'sess1.json'),
        JSON.stringify({ files: [{ path: file, readCount: 3, lastReadAt: 1, wasEdited: false, sizeBytes: 100 }], hintsShown: [], webFetches: [], bashOutputs: [], curlDownloads: [] }),
        'utf8',
      )
      fs.writeFileSync(
        path.join(sessDir, 'sess2.json'),
        JSON.stringify({ files: [{ path: file, readCount: 5, lastReadAt: 2, wasEdited: false, sizeBytes: 100 }], hintsShown: [], webFetches: [], bashOutputs: [], curlDownloads: [] }),
        'utf8',
      )
      const r = await run(['hot', '--json'], { env: isolatedEnv(hotData) })
      expect(r.status, r.stderr).toBe(0)
      const parsed = JSON.parse(r.stdout) as { entries: Array<{ path: string; readCount: number }> }
      const entry = parsed.entries.find((e) => e.path === file)
      expect(entry, 'entry for fake file').toBeDefined()
      expect(entry?.readCount, 'sum of readCounts across sessions').toBe(8)
    } finally {
      fs.rmSync(hotData, { recursive: true, force: true })
    }
  })

  it('aggregates readCount for the same file recorded under different casings across sessions on a case-insensitive filesystem (regression: loadAllSessionReadCounts keyed its totals map on the raw path string, not foldPath(path) -- normalizePath only lowercases the drive letter, so the same physical file read with two different literal casings in separate sessions split into two map entries instead of merging, undercounting the true readCount and risking dropping a genuinely hot file out of a --limit-bounded result)', async () => {
    const hotData = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-hot-casemix-'))
    try {
      const sessDir = path.join(hotData, 'sessions')
      fs.mkdirSync(sessDir, { recursive: true })
      const lower = '/fake/project/src/Auth.ts'
      const upper = '/fake/project/src/AUTH.ts'
      fs.writeFileSync(
        path.join(sessDir, 'sess1.json'),
        JSON.stringify({ files: [{ path: lower, readCount: 3, lastReadAt: 1, wasEdited: false, sizeBytes: 100 }], hintsShown: [], webFetches: [], bashOutputs: [], curlDownloads: [] }),
        'utf8',
      )
      fs.writeFileSync(
        path.join(sessDir, 'sess2.json'),
        JSON.stringify({ files: [{ path: upper, readCount: 5, lastReadAt: 2, wasEdited: false, sizeBytes: 100 }], hintsShown: [], webFetches: [], bashOutputs: [], curlDownloads: [] }),
        'utf8',
      )
      const r = await run(['hot', '--json'], { env: { ...isolatedEnv(hotData), TOKEN_GOAT_CASE_INSENSITIVE_FS: '1' } })
      expect(r.status, r.stderr).toBe(0)
      const parsed = JSON.parse(r.stdout) as { entries: Array<{ path: string; readCount: number }> }
      expect(parsed.entries.length, 'must merge into one entry, not split across two casings').toBe(1)
      expect(parsed.entries[0]?.readCount, 'sum of readCounts across differently-cased sessions').toBe(8)
    } finally {
      fs.rmSync(hotData, { recursive: true, force: true })
    }
  })

  it('--limit N caps the result set', async () => {
    const hotData = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-hot-limit-'))
    try {
      const sessDir = path.join(hotData, 'sessions')
      fs.mkdirSync(sessDir, { recursive: true })
      const files = Array.from({ length: 10 }, (_, i) => ({
        path: `/fake/file${i}.ts`,
        readCount: i + 1,
        lastReadAt: i,
        wasEdited: false,
        sizeBytes: 10,
      }))
      fs.writeFileSync(
        path.join(sessDir, 'multi.json'),
        JSON.stringify({ files, hintsShown: [], webFetches: [], bashOutputs: [], curlDownloads: [] }),
        'utf8',
      )
      const r = await run(['hot', '--limit', '3', '--json'], { env: isolatedEnv(hotData) })
      expect(r.status, r.stderr).toBe(0)
      const parsed = JSON.parse(r.stdout) as { entries: unknown[] }
      expect(parsed.entries.length).toBe(3)
    } finally {
      fs.rmSync(hotData, { recursive: true, force: true })
    }
  })

  // Regression: a zero, non-numeric, or negative --limit value fell through Number.parseInt's NaN (NaN > 0 is false) or the sign check, so the `limit > 0` guard silently skipped the slice, printing every entry unbounded instead of erroring or applying the limit.
  it('--limit 0/abc/-5 all error instead of silently printing every entry', async () => {
    const hotData = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-hot-badlimit-'))
    try {
      const sessDir = path.join(hotData, 'sessions')
      fs.mkdirSync(sessDir, { recursive: true })
      const files = Array.from({ length: 10 }, (_, i) => ({
        path: `/fake/file${i}.ts`,
        readCount: i + 1,
        lastReadAt: i,
        wasEdited: false,
        sizeBytes: 10,
      }))
      fs.writeFileSync(
        path.join(sessDir, 'multi.json'),
        JSON.stringify({ files, hintsShown: [], webFetches: [], bashOutputs: [], curlDownloads: [] }),
        'utf8',
      )
      for (const bad of ['abc', '-5']) {
        const r = await run(['hot', '--limit', bad], { env: isolatedEnv(hotData) })
        expect(r.status, `--limit ${bad}`).not.toBe(0)
        expect(r.stderr).toContain('--limit')
      }
      // --limit 0 must be rejected, not silently sliced to an empty result -- a .slice(0, 0) would print "No session read data found." even though read data genuinely exists (the files written above), a false-clean claim about the cache's contents. Matches runFind's own --limit validation for the same failure mode.
      const zero = await run(['hot', '--limit', '0', '--json'], { env: isolatedEnv(hotData) })
      expect(zero.status, zero.stderr).not.toBe(0)
      expect(zero.stderr).toContain('--limit')
    } finally {
      fs.rmSync(hotData, { recursive: true, force: true })
    }
  })

  // Regression: --project filtering totals down to zero entries printed the same "No session read data found." notice as the genuinely-empty-cache case, wrongly claiming no read data exists at all when read data exists but none of it falls under this project root. Same empty-vs-filtered-store distinction runNoteList makes for --stale-only.
  it('--project filtering to zero entries names the total instead of claiming no data exists at all', async () => {
    const hotData = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-hot-projempty-'))
    const projRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-hot-projemptyroot-'))
    try {
      fs.mkdirSync(path.join(projRoot, '.git'))
      const sessDir = path.join(hotData, 'sessions')
      fs.mkdirSync(sessDir, { recursive: true })
      fs.writeFileSync(
        path.join(sessDir, 'sess1.json'),
        JSON.stringify({
          files: [{ path: '/some/unrelated/project/file.ts', readCount: 4, lastReadAt: 1, wasEdited: false, sizeBytes: 100 }],
          hintsShown: [], webFetches: [], bashOutputs: [], curlDownloads: [],
        }),
        'utf8',
      )
      const r = await run(['hot', '--project'], { cwd: projRoot, env: isolatedEnv(hotData) })
      expect(r.status, r.stderr).toBe(0)
      expect(r.stdout).not.toBe('No session read data found.\n')
      expect(r.stdout).toContain('1 file')
    } finally {
      fs.rmSync(hotData, { recursive: true, force: true })
      fs.rmSync(projRoot, { recursive: true, force: true })
    }
  })
})

// ── recent ──────────────────────────────────────────────────────────────────

describe('recent command', () => {
  it('returns exit 0 and prints the header in a fresh process', async () => {
    const r = await run(['recent', '5'])
    expect(r.status, r.stderr).toBe(0)
    // No session is saved in this isolated home: the answer says so rather than claiming the session read nothing.
    expect(r.stdout).toContain('No saved session found')
    expect(r.stdout).not.toContain('No files read')
  })

  it('--json emits parseable structured output', async () => {
    const r = await run(['recent', '--json'])
    expect(r.status, r.stderr).toBe(0)
    const parsed = JSON.parse(r.stdout) as { entries: unknown[]; scope: string }
    expect(parsed.scope).toBe('none')
    expect(Array.isArray(parsed.entries)).toBe(true)
  })

  // Regression: a non-numeric or negative n argument fell through Number.parseInt's NaN (NaN > 0 is false) or the sign check, so the `n > 0 ? n : 20` fallback silently defaulted to printing (up to) every entry instead of erroring.
  it('recent abc errors instead of silently falling back to the default limit', async () => {
    const r = await run(['recent', 'abc'])
    expect(r.status).not.toBe(0)
    expect(r.stderr).toContain('recent')
  })

  it('recent -5 errors instead of silently falling back to the default limit', async () => {
    // `--` forces commander to treat "-5" as the positional n argument rather than an unrecognized option flag, so this exercises requireNonNegativeInt's sign check.
    const r = await run(['recent', '--', '-5'])
    expect(r.status).not.toBe(0)
    expect(r.stderr).toContain('recent')
  })

  // A limit of 0 would slice the sorted entries list down to zero and print "No files read in this session yet." -- an absolute claim about the session's contents -- even when files were genuinely read. Reject explicitly instead of silently rendering that false-clean result, matching runFind's own --limit validation (read_commands.ts) and graph_commands.ts's --top validation for the same failure mode.
  it('recent 0 errors instead of silently reporting an empty session', async () => {
    const r = await run(['recent', '0'])
    expect(r.status).not.toBe(0)
    expect(r.stderr).toContain('recent')
  })
})

// ── ignores ──────────────────────────────────────────────────────────────────

describe('ignores command', () => {
  it('reports walk mode and exits 0', async () => {
    const r = await run(['ignores'], { cwd: ROOT })
    expect(r.status, r.stderr).toBe(0)
    expect(r.stdout).toContain('Walk mode')
  })

  it('--json emits parseable structured output with expected keys', async () => {
    const r = await run(['ignores', '--json'], { cwd: ROOT })
    expect(r.status, r.stderr).toBe(0)
    const parsed = JSON.parse(r.stdout) as { walkMode: string; excludeTests: boolean; blockedRoots: string[]; nonGitBuiltins: string[] }
    expect(['git', 'non-git']).toContain(parsed.walkMode)
    expect(typeof parsed.excludeTests).toBe('boolean')
    expect(Array.isArray(parsed.blockedRoots)).toBe(true)
  })

  it('detects git mode for this repo', async () => {
    const r = await run(['ignores', '--json'], { cwd: ROOT })
    expect(r.status, r.stderr).toBe(0)
    const parsed = JSON.parse(r.stdout) as { walkMode: string }
    expect(parsed.walkMode).toBe('git')
  })

  // Regression: `map`/`todo`/`conflicts`/`hot --project` all walk the filesystem directly via baseline.ts's walkProject, which never consults git ls-files/.gitignore and never excludes .env/*.d.ts (that filtering exists only in walk_index.ts's isWalkExcluded, wired to nothing but `token-goat index --walk`). The old report claimed ".gitignore exclusions are active" (git mode) and ".env, .env.*, *.d.ts" are "built-in exclusions" (non-git mode) as if those applied to every walk-based command -- false for map/todo/conflicts/hot in both modes. The report must scope those claims to `token-goat index` specifically and surface the one exclusion set (SKIP_DIRS) that genuinely applies to every walkProject-based command.
  it('scopes the gitignore/.env claims to `index`, not every walk-based command', async () => {
    const r = await run(['ignores', '--json'], { cwd: ROOT })
    expect(r.status, r.stderr).toBe(0)
    const parsed = JSON.parse(r.stdout) as {
      skipDirs: string[]
      walkIndexBuiltinExclusions: string[]
      indexRespectsGitignore: boolean
    }
    // SKIP_DIRS is the only exclusion map/todo/conflicts/hot actually apply, in every mode.
    expect(parsed.skipDirs).toContain('node_modules')
    expect(parsed.skipDirs).toContain('.git')
    // .env/*.d.ts filtering is real, but only for `token-goat index --walk` -- never reported as a blanket non-git-mode guarantee.
    expect(parsed.walkIndexBuiltinExclusions).toContain('.env')
    expect(parsed.walkIndexBuiltinExclusions).toContain('*.d.ts')
    expect(parsed.indexRespectsGitignore).toBe(true)

    const text = (await run(['ignores'], { cwd: ROOT })).stdout
    // The human-readable report must name `token-goat index` explicitly wherever it claims gitignore/.env/.d.ts exclusion, so it never reads as a guarantee about every command.
    expect(text).toContain('token-goat index')
    expect(text).toContain('map/todo/conflicts')
  })

  // Regression: worker.blocked_roots is only ever consulted by cli.ts's cmdIndex (`token-goat index`/`index --walk`) and worker.ts's drain loop, both via isUnderBlockedRoot -- neither baseline.ts's walkProject nor any of its callers (map/todo/conflicts/hot --project) ever check it. The old report printed "Blocked roots (config): <paths>" as an unscoped, bare fact directly beneath the map/todo/conflicts exclusion explanation, misleadingly implying those commands honor it too. Prove the claim is false first (a blocked root's file still surfaces via `todo`), then require the report to name which commands actually enforce it.
  it('scopes the "Blocked roots" claim to the commands that actually enforce it (todo still sees a blocked-root file)', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-ignores-blocked-'))
    const proj = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-ignores-blocked-proj-'))
    try {
      const env = isolatedEnv(home)
      const src = path.join(proj, 'marker.ts')
      fs.writeFileSync(src, 'const x = 1 // TODO: should this be blocked?\n', 'utf8')

      const exclude = await run(['project', 'exclude', proj], { cwd: proj, env })
      expect(exclude.status, exclude.stderr).toBe(0)

      // The blocked root is real (config.toml now has it), but `todo` (a walkProject-based command) never consults blocked_roots, so the marker still surfaces.
      const todoResult = await run(['todo', src], { cwd: proj, env })
      expect(todoResult.status, todoResult.stderr).toBe(0)
      expect(todoResult.stdout).toContain('TODO')

      const text = (await run(['ignores'], { cwd: proj, env })).stdout
      expect(text).toContain(proj)
      // The claim must name the commands that genuinely enforce blocked_roots (index / worker), not read as a bare, unscoped guarantee sitting right below the map/todo/conflicts line.
      expect(text).toMatch(/Blocked roots.*(index|worker)/i)
    } finally {
      fs.rmSync(home, { recursive: true, force: true })
      fs.rmSync(proj, { recursive: true, force: true })
    }
  })
})

describe('isProjectFrame path boundary check', () => {
  it('does not match sibling directories with similar names (regression: path boundary bug with startsWith)', async () => {
    // Bug: if project root is /tmp/abc, a frame from /tmp/abc-fork/file.py should NOT match because startsWith("/tmp/abc") on "/tmp/abc-fork/file.py" returns true without boundary check.
    const sibling = tmpDir + '-fork'
    const traceback = [
      'Traceback (most recent call last):',
      `  File "${sibling}/src/something.py", line 1, in test`,
      '    result = helper()',
      'ValueError: bad input',
    ].join('\n')
    const r = await run(['trace', '--json'], { input: traceback, cwd: tmpDir })
    expect(r.status, r.stderr).toBe(0)
    const parsed = JSON.parse(r.stdout) as { tracebacks: Array<{ frames: Array<{ file: string }> }> }
    // The fork path should NOT be treated as a project frame (0 frames) If the bug exists, this will fail and show 1 frame instead of 0
    expect(parsed.tracebacks[0]?.frames.length).toBe(0)
  })

  it('still matches actual project subdirectories and exact project root', async () => {
    // Real project frames should still be matched
    const traceback = [
      'Traceback (most recent call last):',
      `  File "${tmpDir}/src/something.py", line 1, in test`,
      '    result = helper()',
      `  File "${tmpDir}", line 2, in root`,
      '    run()',
      'ValueError: bad input',
    ].join('\n')
    const r = await run(['trace', '--json'], { input: traceback, cwd: tmpDir })
    expect(r.status, r.stderr).toBe(0)
    const parsed = JSON.parse(r.stdout) as { tracebacks: Array<{ frames: Array<{ file: string }> }> }
    // Both the subdirectory and the exact root should be treated as project frames (2 frames)
    expect(parsed.tracebacks[0]?.frames.length).toBe(2)
  })
})
