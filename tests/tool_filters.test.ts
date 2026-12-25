import { afterEach, describe, expect, it } from 'vitest'

import { CompressedOutput, ToolFilter } from '../src/tool_filters/base.js'
import {
  detectFromCommand,
  compressOutput,
  deliverCompressed,
  filterByName,
  selectFilter,
  TOOL_FILTERS,
} from '../src/tool_filters/dispatch.js'
import { GenericFilter } from '../src/tool_filters/generic.js'
import { grepFilter } from '../src/tool_filters/shell_file.js'
import {
  byteLength,
  capBytes,
  capLongLines,
  splitOwnTrailingNotices,
  dedupeConsecutive,
  dedupeNumericRuns,
  hasBareBackgroundOrNewline,
  hasHighEntropyToken,
  normalise,
  preserveStderrOnError,
  safeDecode,
  sanitizeControlChars,
  shlexSplit,
  squeezeBlankLines,
  stripPrefixes,
  stripProgress,
  truncateMiddle,
  truncateMiddleSmart,
} from '../src/tool_filters/helpers.js'

const NUL = String.fromCharCode(0)
const ESC = String.fromCharCode(27)

describe('helpers: encoding + normalisation', () => {
  it('safeDecode strips null bytes', () => {
    expect(safeDecode(`a${NUL}b${NUL}c`)).toBe('abc')
    expect(safeDecode('clean')).toBe('clean')
  })

  // CAPTURE: git 2.53.0 status/ls-files/diff -z, rg 15.2.0 --null/-0, GNU grep -Z, GNU find -print0 (temp repo).
  it.each([
    { cmd: 'git status -z', argv: ['git', 'status', '-z'], stdout: `?? alpha.txt${NUL}?? beta.txt${NUL}`, expected: '?? alpha.txt\n?? beta.txt' },
    { cmd: 'git ls-files -z', argv: ['git', 'ls-files', '-z'], stdout: `alpha.txt${NUL}beta.txt${NUL}`, expected: 'alpha.txt\nbeta.txt' },
    { cmd: 'git diff --name-only -z', argv: ['git', 'diff', '--name-only', '-z'], stdout: `alpha.txt${NUL}beta.txt${NUL}`, expected: 'alpha.txt\nbeta.txt' },
    { cmd: 'rg -l --null', argv: ['rg', '-l', '--null', 'needle', 'alpha.txt', 'beta.txt'], stdout: `beta.txt${NUL}alpha.txt${NUL}`, expected: 'beta.txt\nalpha.txt' },
    { cmd: 'rg -0 -n', argv: ['rg', '-0', '-n', 'needle', 'alpha.txt', 'beta.txt'], stdout: `beta.txt${NUL}2:needle two\nalpha.txt${NUL}1:needle one\n`, expected: 'beta.txt\n2:needle two' },
    { cmd: 'grep -Z -n', argv: ['grep', '-Z', '-n', 'needle', 'alpha.txt', 'beta.txt'], stdout: `alpha.txt${NUL}1:needle one\nbeta.txt${NUL}2:needle two\n`, expected: 'alpha.txt\n1:needle one' },
    { cmd: 'grep -z -n', argv: ['grep', '-z', '-n', 'a', 'alpha.txt'], stdout: `1:alpha one${NUL}2:beta two${NUL}3:gamma${NUL}`, expected: '1:alpha one\n2:beta two\n3:gamma' },
    { cmd: 'find -print0', argv: ['find', 'alpha.txt', 'beta.txt', '-print0'], stdout: `alpha.txt${NUL}beta.txt${NUL}`, expected: 'alpha.txt\nbeta.txt' },
  ])('$cmd keeps each NUL-separated record on its own line', ({ argv, stdout, expected }) => {
    expect(new GenericFilter().apply(stdout, '', 0, argv).text).toContain(expected)
  })

  it.each([
    { cmd: 'git status', argv: ['git', 'status'] },
    { cmd: 'rg', argv: ['rg', 'needle', 'alpha.txt'] },
    { cmd: 'grep -n', argv: ['grep', '-n', 'needle', 'alpha.txt'] },
    { cmd: 'grep -e z (the z is a pattern, not a flag)', argv: ['grep', '-e', 'z', 'alpha.txt'] },
    { cmd: 'find', argv: ['find', 'alpha.txt'] },
    { cmd: 'cat', argv: ['cat', 'alpha.txt'] },
  ])('$cmd without a NUL-output flag still drops NUL bytes', ({ argv }) => {
    expect(new GenericFilter().apply(`ab${NUL}cd${NUL}`, '', 0, argv).text).toContain('abcd')
  })

  it('sanitizeControlChars removes C0/C1 controls but keeps tab/newline', () => {
    const input = `keep\ttab\nnewline${String.fromCharCode(7)}${String.fromCharCode(1)}drop`
    expect(sanitizeControlChars(input)).toBe('keep\ttab\nnewlinedrop')
  })

  it('stripProgress keeps only the segment after the last carriage return', () => {
    expect(stripProgress('10%\r50%\r100%')).toBe('100%')
    expect(stripProgress('a\nb')).toBe('a\nb')
  })

  it('stripProgress does not wipe a line whose only \\r is a trailing one left behind by a \\r\\r\\n run (e.g. curl -v on Windows, whose per-line \\r\\n survives one CRLF-collapse pass as a lone trailing \\r)', () => {
    // Simulates post-CRLF-collapse state: `replace(/\r\n/g, '\n')` on '> GET / HTTP/1.1\r\r\n' only consumes the second \r + \n, leaving a single trailing \r on the line.
    expect(stripProgress('> GET / HTTP/1.1\r\n< HTTP/1.1 200 OK\r')).toBe(
      '> GET / HTTP/1.1\n< HTTP/1.1 200 OK',
    )
    // A genuine mid-line progress overwrite immediately followed by a trailing \r must still collapse to the final state, not survive whole.
    expect(stripProgress('10%\r50%\r100%\r')).toBe('100%')
  })

  it('normalise collapses CRLF, strips ANSI, and collapses progress', () => {
    const input = `done\r\n${ESC}[32mgreen${ESC}[0m\r\nstep1\rstep2`
    const out = normalise(input)
    expect(out).toBe('done\ngreen\nstep2')
    expect(out).not.toContain(ESC)
  })

  it('normalise can skip progress collapsing', () => {
    expect(normalise('a\rb', { skipProgress: true })).toBe('a\rb')
  })
})

describe('helpers: entropy + dedupe', () => {
  it('hasHighEntropyToken flags UUIDs, long hex, and JWTs', () => {
    expect(hasHighEntropyToken('id 550e8400-e29b-41d4-a716-446655440000 ok')).toBe(true)
    expect(hasHighEntropyToken('sha 0123456789abcdef0123456789abcdef0123')).toBe(true)
    expect(hasHighEntropyToken('eyJhbGciOi.eyJzdWIiOiIxMjM0.SflKxwRJSMeKKF2QT4f')).toBe(true)
    expect(hasHighEntropyToken('a normal log line')).toBe(false)
  })

  it('dedupeConsecutive collapses runs >= minRun and leaves short runs intact', () => {
    expect(dedupeConsecutive(['x', 'x', 'x', 'y'])).toEqual(['x  (×3)', 'y'])
    expect(dedupeConsecutive(['x', 'y'])).toEqual(['x', 'y'])
  })

  it('dedupeConsecutive entropyBypass emits high-entropy lines verbatim', () => {
    const uuid = 'req 550e8400-e29b-41d4-a716-446655440000'
    const out = dedupeConsecutive([uuid, uuid, uuid], { entropyBypass: true })
    expect(out).toEqual([uuid, uuid, uuid])
  })

  it('dedupeNumericRuns collapses lines differing only in digits', () => {
    const out = dedupeNumericRuns(['line 1', 'line 2', 'line 3'], { minRun: 2 })
    expect(out[0]).toBe('line 1')
    expect(out[1]).toContain('similar lines collapsed')
  })
})

describe('helpers: capping', () => {
  it('truncateMiddle keeps head + marker + tail', () => {
    const lines = Array.from({ length: 100 }, (_, i) => `L${i}`)
    const out = truncateMiddle(lines, 10)
    expect(out.length).toBe(11) // 10 + marker
    expect(out[0]).toBe('L0')
    expect(out[out.length - 1]).toBe('L99')
    expect(out.some((l) => l.includes('elided by token-goat'))).toBe(true)
  })

  it('truncateMiddleSmart preserves an error-signal line from the middle', () => {
    const lines = Array.from({ length: 200 }, (_, i) => (i === 120 ? 'fatal: boom' : `progress ${i}`))
    const out = truncateMiddleSmart(lines, 40)
    expect(out.join('\n')).toContain('fatal: boom')
  })

  it('preserves compiler warnings in high-volume generic output', () => {
    const lines = Array.from({ length: 240 }, (_, i) => `progress ${i}`)
    const compilerError = 'src/main.ts(4,2): error TS2322: type mismatch'
    const gccWarning = 'src/main.c:42:8: warning: implicit declaration of a function'
    const dotnetWarning = 'src/App.cs(9,17): warning CS0168: variable is never used'
    lines[50] = compilerError
    lines[90] = gccWarning
    lines[170] = dotnetWarning
    lines[120] = 'warning level is configured'

    const output = new GenericFilter().apply(lines.join('\n'), '', 0, [], { maxLines: 40 })

    expect(output.text).toContain(compilerError)
    expect(output.text).toContain(gccWarning)
    expect(output.text).toContain(dotnetWarning)
    expect(output.text).not.toContain('warning level is configured')
  })

  it('capBytes truncates oversized text at a line boundary with a marker', () => {
    const text = Array.from({ length: 50 }, (_, i) => `line-${i}`).join('\n')
    const out = capBytes(text, 60)
    expect(byteLength(out)).toBeLessThanOrEqual(60)
    expect(out).toContain('bytes elided by token-goat')
  })

  it('capBytes leaves text within budget unchanged', () => {
    expect(capBytes('short', 1000)).toBe('short')
  })

  it('capBytes never splits a multi-byte UTF-8 character when no newline is nearby', () => {
    // '中' is 3 bytes in UTF-8 (E4 B8 AD). No newlines, so the line-boundary rescue never triggers and the raw byte cut must fall back to a character-boundary-safe cut instead.
    const filler = 'a'.repeat(50)
    const text = filler + '中'.repeat(50)
    const markerLen = Buffer.byteLength('\n... [999 bytes elided by token-goat]', 'utf8')
    // Land the cut 1 byte into the first CJK character.
    const maxBytes = filler.length + 1 + markerLen
    const out = capBytes(text, maxBytes)
    expect(out).not.toContain('�')
    expect(byteLength(out)).toBeLessThanOrEqual(maxBytes)
  })

  it('capLongLines truncates an oversized line with an inline marker', () => {
    const [out] = capLongLines(['x'.repeat(500)], 400)
    expect(out).toContain('[100 chars elided]')
    expect(out.startsWith('x'.repeat(400))).toBe(true)
  })

  it('capLongLines leaves lines within budget unchanged', () => {
    expect(capLongLines(['short'], 100)).toEqual(['short'])
  })

  it('capLongLines never splits a surrogate pair at the cut boundary', () => {
    // U+1F600 (😀) is a high/low surrogate pair. A naive `slice(0, 5)` lands exactly between the pair, leaving a lone high surrogate that decodes as U+FFFD once the string is round-tripped through UTF-8 bytes (as happens whenever this output is written to stdout or serialized).
    const line = 'ab' + '😀'.repeat(40)
    const [out] = capLongLines([line], 5)
    const cutPart = out.slice(0, out.indexOf('  … ['))
    expect(cutPart).toBe('ab😀')
    expect(Buffer.from(cutPart, 'utf8').toString('utf8')).not.toContain('�')
    expect(out).toContain('[78 chars elided]')
  })

  it('squeezeBlankLines collapses 3+ blank lines to one', () => {
    expect(squeezeBlankLines('a\n\n\n\nb')).toBe('a\n\nb')
  })

  it('preserveStderrOnError returns combined output only on non-zero exit with stderr', () => {
    expect(preserveStderrOnError('out', 'err', 1)).toBe('out\n---\nerr')
    expect(preserveStderrOnError('out', 'err', 0)).toBeNull()
    expect(preserveStderrOnError('out', '', 1)).toBeNull()
  })
})

describe('helpers: command parsing', () => {
  it('shlexSplit honours quotes and escapes', () => {
    expect(shlexSplit('git commit -m "hello world"')).toEqual(['git', 'commit', '-m', 'hello world'])
    expect(shlexSplit("echo 'a b' c")).toEqual(['echo', 'a b', 'c'])
  })

  it('shlexSplit throws on an unterminated quote', () => {
    expect(() => shlexSplit('echo "unterminated')).toThrow()
  })

  it('stripPrefixes resolves pass-through wrappers and multi-token launchers', () => {
    expect(stripPrefixes(['sudo', 'time', 'pytest', '-q'])).toEqual(['pytest', '-q'])
    expect(stripPrefixes(['python', '-m', 'pytest'])).toEqual(['pytest'])
    expect(stripPrefixes(['uv', 'run', 'ruff', 'check'])).toEqual(['ruff', 'check'])
    expect(stripPrefixes(['npx', 'jest'])).toEqual(['jest'])
    expect(stripPrefixes(['FOO=bar', 'eslint', '.'])).toEqual(['eslint', '.'])
  })

  // Fixture provenance: HAND-DERIVED. The flag spellings are read off each launcher's own documented CLI (`npx --yes`/`-y`/`--package`, `uv run --no-sync`, `uv tool run --python`, `pnpm exec --silent`), not off token-goat's tables. `npx --yes vitest run` used to resolve to `--yes`, which no filter claims, so the most common scripted spelling of a test run fell back to generic compression.
  it('stripPrefixes skips a launcher’s own options to reach the binary behind them', () => {
    expect(stripPrefixes(['npx', '--yes', 'vitest', 'run'])).toEqual(['vitest', 'run'])
    expect(stripPrefixes(['npx', '-y', 'vitest', 'run'])).toEqual(['vitest', 'run'])
    expect(stripPrefixes(['uv', 'run', '--no-sync', 'pytest'])).toEqual(['pytest'])
    expect(stripPrefixes(['pnpm', 'exec', '--silent', 'eslint', '.'])).toEqual(['eslint', '.'])
    expect(stripPrefixes(['uv', 'tool', 'run', '--python', '3.12', 'ruff', 'check'])).toEqual(['ruff', 'check'])
    // A value-taking flag takes its value with it, and `--` ends the launcher's options.
    expect(stripPrefixes(['npx', '-p', 'some-pkg', 'vitest', 'run'])).toEqual(['vitest', 'run'])
    expect(stripPrefixes(['npx', '--', 'vitest', 'run'])).toEqual(['vitest', 'run'])
  })

  // The over-consume direction is the one that hurts: resolving to a flag's value rather than the binary would run vitest's filter over jest's output, and dropping the lines you wanted improves the ratio. The flags belonging to the binary itself must also survive, since filters read them.
  it('stripPrefixes stops at the binary and keeps the binary’s own flags', () => {
    expect(stripPrefixes(['npx', '--package', 'vitest', 'jest'])).toEqual(['jest'])
    expect(stripPrefixes(['npx', '--yes', 'vitest', 'run', '--reporter=json'])).toEqual(['vitest', 'run', '--reporter=json'])
    // Nothing but options: there is no binary to find, so the argv is returned as it arrived rather than emptied.
    expect(stripPrefixes(['npx', '--yes'])).toEqual(['--yes'])
  })

  it('stripPrefixes strips a leading env assignment whose value is a path', () => {
    expect(stripPrefixes(['PATH=/usr/local/bin', 'git', 'log'])).toEqual(['git', 'log'])
  })

  it('stripPrefixes strips env assignments that follow a passthrough wrapper', () => {
    expect(stripPrefixes(['env', 'FOO=bar', 'git', 'log'])).toEqual(['git', 'log'])
  })

  it('stripPrefixes treats -i as a valueless flag for sudo/env (no value to consume)', () => {
    expect(stripPrefixes(['sudo', '-i', 'docker', 'ps'])).toEqual(['docker', 'ps'])
    expect(stripPrefixes(['env', '-i', 'cargo', 'build'])).toEqual(['cargo', 'build'])
  })

  // FORMAT-DERIVED: sudo's value flags, read off sudo.ws/docs/man/sudo.man on 2026-12-24; -n takes none.
  it('stripPrefixes reads sudo and env value flags from their own manuals, not the nice set', () => {
    expect(stripPrefixes(['sudo', '-n', 'docker', 'ps'])).toEqual(['docker', 'ps'])
    expect(stripPrefixes(['sudo', '-g', 'docker', 'docker', 'ps'])).toEqual(['docker', 'ps'])
    expect(stripPrefixes(['sudo', '-C', '5', 'docker', 'ps'])).toEqual(['docker', 'ps'])
    expect(stripPrefixes(['sudo', '-h', 'build.internal', 'docker', 'ps'])).toEqual(['docker', 'ps'])
    expect(stripPrefixes(['env', '-C', '/srv/app', 'pytest', '-q'])).toEqual(['pytest', '-q'])
  })

  it('stripPrefixes keeps consuming the value of flags that already took one', () => {
    expect(stripPrefixes(['sudo', '-u', 'root', 'docker', 'ps'])).toEqual(['docker', 'ps'])
    expect(stripPrefixes(['env', '-u', 'PATH', 'pytest', '-q'])).toEqual(['pytest', '-q'])
    expect(stripPrefixes(['nice', '-n', '10', 'pytest'])).toEqual(['pytest'])
  })
})

describe('CompressedOutput', () => {
  it('computes savings, tokens, and percentage', () => {
    const co = new CompressedOutput('out', 100, 25, 'demo')
    expect(co.bytesSaved).toBe(75)
    expect(co.tokensSaved).toBe(Math.round(75 / 4)) // FORMAT-DERIVED from src/stats.ts's savedTokensFromBytes (bytes/4), the codebase-wide pricing constant compressedTokensSaved now delegates to
    expect(co.percentSaved).toBeCloseTo(75)
  })

  it('clamps savings at zero when output grew', () => {
    const co = new CompressedOutput('xxxx', 2, 4, 'demo')
    expect(co.bytesSaved).toBe(0)
    expect(co.tokensSaved).toBe(0)
    expect(co.withMarker()).toBe('xxxx') // no marker on a no-op
  })

  it('appends a marker that names the filter and the opt-out env var', () => {
    const co = new CompressedOutput('body', 1000, 100, 'generic')
    const marked = co.withMarker()
    expect(marked).toContain('generic filter -')
    expect(marked).toContain('disable via TOKEN_GOAT_BASH_COMPRESS')
  })
})

describe('GenericFilter (golden)', () => {
  it('strips ANSI/progress and dedupes consecutive lines', () => {
    const norm = normalise(`${ESC}[32mok${ESC}[0m\ndup\ndup\ndup\ndup`)
    const body = new GenericFilter().compress(norm, '', 0, [])
    expect(body).toContain('ok')
    expect(body).toContain('×4')
    expect(body).not.toContain(ESC)
  })

  it('apply() produces a smaller output with a marker for noisy input', () => {
    const raw = [`${ESC}[1mBuild${ESC}[0m`, ...Array.from({ length: 30 }, () => 'compiling...')].join('\n')
    const result = new GenericFilter().apply(raw, '', 0, [])
    expect(result.compressedBytes).toBeLessThan(result.originalBytes)
    expect(result.withMarker()).toContain('disable via TOKEN_GOAT_BASH_COMPRESS')
    expect(result.text).toContain('×')
  })

  it('apply() returns empty output for empty input', () => {
    const result = new GenericFilter().apply('', '', 0, [])
    expect(result.text).toBe('')
    expect(result.originalBytes).toBe(0)
  })

  it('apply() accounts for UTF-8 bytes in the original streams', () => {
    const raw = 'snowman ☃ and emoji 😀'
    const result = new GenericFilter().apply(raw, '', 0, [])
    expect(result.originalBytes).toBe(Buffer.byteLength(raw, 'utf8'))
  })
})

describe("apply(): normalisation early-exit ratio uses pre-normalisation size, not pre-truncation size", () => {
  const ENV_KEY = 'TOKEN_GOAT_FILTER_MAX_BYTES'
  const previous = process.env[ENV_KEY]

  afterEach(() => {
    if (previous === undefined) delete process.env[ENV_KEY]
    else process.env[ENV_KEY] = previous
  })

  it('does NOT early-exit on normalisation when truncation alone produced the size drop', () => {
    // maxInput is tiny relative to the raw payload, so truncation alone already shrinks the stream to well under 60% of its original size. The surviving text has no \r progress markers, ANSI codes, or control chars, so normalise() does nothing to it beyond the truncation that already happened.
    process.env[ENV_KEY] = '200'
    const lines: string[] = []
    for (let i = 0; i < 2000; i++) lines.push(`plain distinct line number ${i} with no normalisable content`)
    const raw = lines.join('\n')
    expect(Buffer.byteLength(raw, 'utf8')).toBeGreaterThan(2000)

    const result = new GenericFilter().apply(raw, '', 0, [])
    expect(result.notes.join(' ')).not.toContain('early-exit: normalisation alone sufficient')
  })

  it('DOES early-exit on normalisation when it achieves >=40% reduction beyond truncation', () => {
    // Same tiny maxInput, but the surviving (truncated) text is dense with \r progress-bar updates, so stripProgress() collapses it to just the final segment -- a large reduction that truncation alone did not produce.
    process.env[ENV_KEY] = '200'
    const progress = Array.from({ length: 4000 }, (_, i) => `${i}%`).join('\r')
    const result = new GenericFilter().apply(progress, '', 0, [])
    expect(result.notes.join(' ')).toContain('early-exit: normalisation alone sufficient')
    expect(result.text, 'which branch compressed the output tells the model nothing it can act on').not.toContain('early-exit')
  })
})

describe('apply(): redacts secret-shaped values before returning', () => {
  // hooks_bash.ts's maybeCompressRewrite rewrites plain `env`/`printenv`/etc. Bash calls to run through this exact `apply()` pipeline by default -- its output is what an agent sees live, in the same turn. Every other place token-goat persists or serves tool output (bash_output_cache, disk_cache, web_cache, mcp_cache) already redacts secret-shaped values before the text leaves that module; this pipeline is the one live, model-visible path that must do the same. The key below is a fixture, not a credential: this test exists to prove the filter redacts a value of that shape, so a literal one has to be present for it to have anything to redact.
  it('redacts an AWS access key id that survives filtering into the final body', () => {
    const fakeAwsKey = 'AKIA' + 'ABCDEFGHIJKLMNOP'
    const raw = `AWS_ACCESS_KEY_ID=${fakeAwsKey}\nsome other output line`
    const result = new GenericFilter().apply(raw, '', 0, [])
    expect(result.text).not.toContain(fakeAwsKey)
    expect(result.text).toContain('[REDACTED:aws_access_key]')
  })

  it('redacts a GitHub token that survives filtering into the final body', () => {
    const raw = `GITHUB_TOKEN=ghp_${'a'.repeat(36)}\nsome other output line`
    const result = new GenericFilter().apply(raw, '', 0, [])
    expect(result.text).not.toContain('ghp_' + 'a'.repeat(36))
    expect(result.text).toContain('[REDACTED:github_token]')
  })

  // Regression (HAND-DERIVED: offset computed independently against helpers.ts's own LONG_LINE_MAX_CHARS constant, not read off its source): apply()'s truncators (clipWideLines, capLongLines, truncateMiddleSmart, capBytes) used to run BEFORE step 9.5's redactSecrets(body). capLongLines (step 7.5) is the tightest of the four for a single long line -- it head-truncates to LONG_LINE_MAX_CHARS (1000), tighter than clipWideLines's 2000-char keep -- so a credential straddling ITS cut is the one that actually reaches the final body: the surviving piece is shorter than the AWS pattern's fixed 20-char match, so the pattern that would have caught the whole key no longer recognises the remnant. Field name deliberately avoids any redaction keyword. Asserts absence of a FRAGMENT (4+ trailing AKIA chars), not just the full key: a full-key-only assertion passes even while a fragment leaks, per this repo's own fixture-provenance lesson.
  it('never leaves a raw AKIA fragment when a key straddles capLongLines\' 1000-char cut', () => {
    const key = 'AKIA' + 'ABCDEFGHIJ123456' // 20 chars total, fixed-length pattern, no keyword fallback
    const prefix = 'x'.repeat(990) // capLongLines keeps only the first 1000 chars of an over-long line
    const suffix = 'y'.repeat(200) // pushes the line past LONG_LINE_MAX_CHARS (1000) without engaging clipWideLines's separate 4000-char threshold
    const line = prefix + key + suffix
    expect(line.length).toBeGreaterThan(1000)
    expect(line.length).toBeLessThan(4000)
    const result = new GenericFilter().apply(line, '', 0, [])
    expect(result.text).not.toMatch(/AKIA[0-9A-Z]{4,}/)
  })

  // Regression, found live while dogfooding the capLongLines fix above through the real `token-goat compress` binary (HAND-DERIVED: the key is a fixed-length AWS-shaped literal, not read off any matcher). apply() itself always redacts (Step 1.5/9.5), but its caller, dispatch.ts's deliverCompressed(), only ships `compressed.text` when the net-benefit gate (`worthApplying`) clears the configured floor; below the floor it used to fall back to `combineStreams(stdout, stderr)` -- the RAW, pre-redaction streams -- discarding the redaction apply() had already done. A single-line input that is just a bare credential guarantees the gate fails (the redaction placeholder is not smaller than the key it replaces, so there is no net saving to clear the floor), which is exactly the shape that reproduces this: `apply()` redacts it, but the old fallback re-introduced the raw key on the one path that decides what the model actually receives (`deliverCompressed`'s own doc comment calls itself "the single definition of what the model actually receives").
  it('never leaves a raw AKIA fragment when redaction alone does not clear the net-benefit floor', () => {
    const key = 'AKIA' + 'ABCDEFGHIJ123456' // 20 chars total, fixed-length pattern, no keyword fallback
    const filter = new GenericFilter()
    const compressedOnly = compressOutput(filter, key, '', 0, [])
    // Pin the premise this test relies on: redaction alone must not clear the net-benefit floor, so the fallback branch under test actually runs (a full-key -> placeholder swap is not a net byte saving here).
    expect(compressedOnly.worthApplying(100)).toBe(false)
    const delivered = deliverCompressed(filter, key, '', 0, [])
    expect(delivered.applied).toBe(false)
    expect(delivered.text).not.toMatch(/AKIA[0-9A-Z]{4,}/)
  })
})

describe('error-passthrough filters', () => {
  class PassthroughFilter extends ToolFilter {
    readonly name = 'passthrough'
    override readonly errorPassthrough = true
  }

  it('returns raw combined output on non-zero exit with stderr', () => {
    const f = new PassthroughFilter()
    const body = f.compress('partial', 'boom: failed', 1, [])
    expect(body).toBe('partial\n---\nboom: failed')
  })

  it('compresses normally on a clean exit', () => {
    const f = new PassthroughFilter()
    const body = f.compress('clean output', '', 0, [])
    expect(body).toBe('clean output')
  })
})

describe('dispatch: detection + compound handling', () => {
  class EchoFilter extends ToolFilter {
    readonly name = 'echo-test'
    override readonly binaries = new Set(['mytool'])
  }

  afterEach(() => {
    // Drop any test filters registered during a case.
    while (TOOL_FILTERS.length) TOOL_FILTERS.pop()
  })

  it('selectFilter returns a registered match after prefix stripping', () => {
    TOOL_FILTERS.push(new EchoFilter())
    expect(selectFilter(['sudo', 'mytool', '-x'])?.name).toBe('echo-test')
    expect(selectFilter(['othertool'])).toBeNull()
  })

  // A leading `cd DIR &&`/`cd DIR ;` displaces argv[0] away from the real command, so no filter matches at all (measured: 32.7x more output on an unfiltered `cd DIR && ls -la` versus plain `ls -la`). Peeling it back to the real command must restore dispatch.
  it('selectFilter peels a leading `cd DIR &&` before matching', () => {
    TOOL_FILTERS.push(new EchoFilter())
    expect(selectFilter(shlexSplit('cd /some/dir && mytool -x'))?.name).toBe('echo-test')
  })

  it('selectFilter peels a leading `cd DIR ;` before matching', () => {
    TOOL_FILTERS.push(new EchoFilter())
    expect(selectFilter(shlexSplit('cd /some/dir ; mytool -x'))?.name).toBe('echo-test')
  })

  it('selectFilter peels a quoted directory containing a space', () => {
    TOOL_FILTERS.push(new EchoFilter())
    expect(selectFilter(shlexSplit('cd "my dir" && mytool -x'))?.name).toBe('echo-test')
  })

  it('selectFilter does not peel a bare `cd` with no directory', () => {
    TOOL_FILTERS.push(new EchoFilter())
    expect(selectFilter(shlexSplit('cd'))).toBeNull()
  })

  it('selectFilter does not peel a `cd DIR` with no following command', () => {
    TOOL_FILTERS.push(new EchoFilter())
    expect(selectFilter(shlexSplit('cd /some/dir'))).toBeNull()
  })

  // Guard: pipes never displace argv[0] (matches() only inspects argv[0]), so this must keep working exactly as before -- it is not part of the bug and must not be "fixed".
  it('selectFilter still matches through a pipe, unaffected by the cd peel', () => {
    TOOL_FILTERS.push(new EchoFilter())
    expect(selectFilter(shlexSplit('mytool -x | cat'))?.name).toBe('echo-test')
  })

  it('detectFromCommand rejects compound and redirected commands', () => {
    TOOL_FILTERS.push(new EchoFilter())
    expect(detectFromCommand('mytool a && mytool b')).toBeNull()
    expect(detectFromCommand('mytool a | grep x')).toBeNull()
    expect(detectFromCommand('mytool a ; mytool b')).toBeNull()
    expect(detectFromCommand('mytool a > out.txt')).toBeNull()
    expect(detectFromCommand('mytool $(date)')).toBeNull()
  })

  it('detectFromCommand distinguishes literal substitution markers from active shell substitutions', () => {
    TOOL_FILTERS.push(new EchoFilter())
    expect(detectFromCommand("mytool -m '$(date)'")?.filter.name).toBe('echo-test')
    expect(detectFromCommand("mytool -m '`date`'")?.filter.name).toBe('echo-test')
    expect(detectFromCommand('mytool -m \\$(date)')?.filter.name).toBe('echo-test')
    expect(detectFromCommand('mytool -m "$(date)"')).toBeNull()
    expect(detectFromCommand('mytool -m "`date`"')).toBeNull()
  })

  it('detectFromCommand resolves a simple recognised command', () => {
    TOOL_FILTERS.push(new EchoFilter())
    const det = detectFromCommand('python -m mytool run')
    expect(det?.filter.name).toBe('echo-test')
    expect(det?.argv).toEqual(['mytool', 'run'])
  })

  // Regression (bug #242): a bare `&` backgrounds the command; spawnSync's piped stdio then blocks on the backgrounded grandchild's inherited stdout until it exits or the wrapper's timeout kills the process tree the user wanted kept running. Newline-separated compounds slip past the `&&`/`|`/`;` checks the same way and must be rejected too.
  it('detectFromCommand rejects a backgrounded command and a newline-separated compound', () => {
    TOOL_FILTERS.push(new EchoFilter())
    expect(detectFromCommand('mytool run &')).toBeNull()
    expect(detectFromCommand('mytool run&')).toBeNull()
    expect(detectFromCommand('mytool a\nmytool b')).toBeNull()
    // A literal & inside a quoted argument is not a background operator.
    const det = detectFromCommand('mytool -m "a & b"')
    expect(det?.filter.name).toBe('echo-test')
    // Legitimate && is still rejected, unaffected by the new check.
    expect(detectFromCommand('mytool a && mytool b')).toBeNull()
  })

  // Regression: the compound gates used naive `command.includes('|')`/`includes(';')`, which cannot tell a shell pipeline from a quoted regex alternation. `grep -E 'foo|bar' src/` is a single command, but it was disqualified from compression entirely (measured on a real corpus: 346 of 1,553 pipe-rejected results had no shell pipe at all). The masking machinery already existed and was applied one line below, to `hasBareBackgroundOrNewline`.
  //
  // Fixture provenance: HAND-DERIVED -- these are ordinary POSIX shell command strings whose quoting semantics come from the POSIX shell grammar (quoted `|`/`;` are literal characters, https://pubs.opengroup.org/onlinepubs/9699919799/utilities/V3_chap02.html#tag_18_02_02), not read off token-goat's own matchers.
  it('detectFromCommand treats a quoted |, ; or && as literal text, not a control operator', () => {
    TOOL_FILTERS.push(new EchoFilter())
    expect(detectFromCommand("mytool -E 'foo|bar' src/")?.filter.name).toBe('echo-test')
    expect(detectFromCommand('mytool -E "foo|bar" src/')?.filter.name).toBe('echo-test')
    expect(detectFromCommand("mytool -m 'a; b'")?.filter.name).toBe('echo-test')
    expect(detectFromCommand("mytool -m 'a && b'")?.filter.name).toBe('echo-test')
    expect(detectFromCommand("mytool -m 'a || b'")?.filter.name).toBe('echo-test')
  })

  // The other half, and it is not optional: a test that only proves the gate got looser cannot tell this fix from a regression. Every one of these is a genuinely compound command.
  it('detectFromCommand still rejects a genuinely piped or chained command', () => {
    TOOL_FILTERS.push(new EchoFilter())
    expect(detectFromCommand("mytool -E 'foo|bar' src/ | head -5")).toBeNull()
    expect(detectFromCommand("mytool -m 'a; b' ; mytool c")).toBeNull()
    expect(detectFromCommand("mytool -m 'a && b' && mytool c")).toBeNull()
    expect(detectFromCommand("mytool -m 'a || b' || mytool c")).toBeNull()
    // An unbalanced quote must not become a way to smuggle a pipeline past the gate.
    expect(detectFromCommand("mytool -E 'foo | head -5")).toBeNull()
  })

  // Fixture provenance: HAND-DERIVED -- these are redirection spellings from the POSIX shell grammar's redirection section (https://pubs.opengroup.org/onlinepubs/9699919799/utilities/V3_chap02.html#tag_18_07) plus bash's `&>`, read off the grammar rather than off token-goat's own matcher.
  it('hasBareBackgroundOrNewline reads a file-descriptor duplication as part of its token, not as a background operator', () => {
    expect(hasBareBackgroundOrNewline('npm test 2>&1')).toBe(false)
    expect(hasBareBackgroundOrNewline('echo oops >&2')).toBe(false)
    expect(hasBareBackgroundOrNewline('npm run b 1>&2')).toBe(false)
    expect(hasBareBackgroundOrNewline('cat 0<&3')).toBe(false)
    expect(hasBareBackgroundOrNewline('npm test &> log')).toBe(false)
    expect(hasBareBackgroundOrNewline('npm test &>> log')).toBe(false)
  })

  // The other half: a gate that only got looser is indistinguishable from a broken one.
  it('hasBareBackgroundOrNewline still reports a genuinely backgrounded or multi-line command', () => {
    expect(hasBareBackgroundOrNewline('npm start &')).toBe(true)
    expect(hasBareBackgroundOrNewline('npm start & npm test')).toBe(true)
    expect(hasBareBackgroundOrNewline('npm test 2>&1 & npm start')).toBe(true)
    expect(hasBareBackgroundOrNewline('npm run a\nnpm run b')).toBe(true)
    expect(hasBareBackgroundOrNewline('npm run a && npm run b')).toBe(false)
  })

  it('the real grep filter claims a quoted-alternation grep as a single command', () => {
    TOOL_FILTERS.push(grepFilter)
    const det = detectFromCommand("grep -rn -E 'TODO|FIXME' src/")
    expect(det?.filter.name).toBe('grep')
    expect(det?.argv).toEqual(['grep', '-rn', '-E', 'TODO|FIXME', 'src/'])
    expect(detectFromCommand("grep -rn -E 'TODO|FIXME' src/ | wc -l")).toBeNull()
  })
})

describe('dispatch: filterByName + profiles', () => {
  it('filterByName resolves the generic fallback and rejects unknowns', () => {
    expect(filterByName('generic')).toBeInstanceOf(GenericFilter)
    expect(filterByName('does-not-exist')).toBeNull()
  })

  it('compressOutput honours the aggressive profile line cap', () => {
    const raw = Array.from({ length: 400 }, (_, i) => `unique-line-${i}`).join('\n')
    const result = compressOutput(new GenericFilter(), raw, '', 0, [], { compressionProfile: 'aggressive' })
    expect(result.text.split('\n').length).toBeLessThanOrEqual(51) // 50 + marker line
  })
})

describe('splitOwnTrailingNotices', () => {
  // HAND-DERIVED: each expected pair is the input cut at the notice, written out here rather than read back from the splitter. The notice spellings themselves are FORMAT-DERIVED from their producers, `capTokens` and `capBytes` in src/tool_filters/helpers.ts.
  it.each([
    ['a token cap', 'line one\nline two\n[token-goat: output capped at ~2000 tokens]', 'line one\nline two'],
    ['a byte elision', 'line one\n... [4096 bytes elided by token-goat]', 'line one'],
  ])('splits off %s', (_name, input, body) => {
    const r = splitOwnTrailingNotices(input)
    expect(r.body).toBe(body)
    expect(body + r.notices).toBe(input)
  })

  it('leaves a body with no trailing notice untouched', () => {
    const r = splitOwnTrailingNotices('build succeeded in 10.4s')
    expect(r).toEqual({ body: 'build succeeded in 10.4s', notices: '' })
  })

  // Anchored at the end on purpose. A notice-shaped line in the middle of the output came from the command, not from us, and moving it outside the fence would hand an attacker the one placement the fence exists to deny.
  it('leaves a notice-shaped line that is not at the end inside the body', () => {
    const text = '[token-goat: output capped at ~10 tokens]\nmore real output'
    expect(splitOwnTrailingNotices(text)).toEqual({ body: text, notices: '' })
  })
})
