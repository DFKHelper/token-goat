// Regression: a single-argument read command silently dropped every extra space-separated positional. `read a.ts::x b.ts::y` returned only `x`, exit 0, no mention that the second spec was thrown away -- the shape an agent is most likely to type, because the merged form these commands advertise is comma-separated and space is the habit from every other CLI. A note for this existed and was wired to the four file-taking commands only, so `read`, `brief`, `section`, `refs` and `symbol` kept dropping in silence. Nothing tested the note at all, on any command, which is why the gap went unnoticed; this covers all nine.
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { afterEach, beforeAll, afterAll, describe, expect, it } from 'vitest'

import { run } from '../src/cli.js'
import { globalDbPath } from '../src/constants.js'
import { resolveIndexPath } from '../src/paths.js'
import { indexFileSync } from '../src/parser.js'
import { indexableDir } from './helpers/temp-config.js'
import { spyOnWrite, type WriteSpy } from './setup/spy-stdio.js'

let TMP: string
let fileA: string
let fileB: string
let docA: string
let docB: string
let refA: string
let refB: string

beforeAll(() => {
  // Inside the project root: refs scopes a file::symbol spec to the cwd project, so a fixture outside misses.
  TMP = indexableDir()
  fileA = join(TMP, 'a.ts')
  fileB = join(TMP, 'b.ts')
  docA = join(TMP, 'a.md')
  docB = join(TMP, 'b.md')
  writeFileSync(fileA, 'export function alpha(): number {\n  return 1\n}\n')
  writeFileSync(fileB, 'export function beta(): number {\n  return 2\n}\n')
  writeFileSync(docA, '# Doc A\n\n## Heading A\nbody a\n')
  writeFileSync(docB, '# Doc B\n\n## Heading B\nbody b\n')
  // `refs` exits 1 for a symbol nothing calls, so its own fixtures need a real call site or the positive control below cannot tell a working command from an empty result.
  refA = join(TMP, 'ref_a.ts')
  refB = join(TMP, 'ref_b.ts')
  writeFileSync(refA, 'export function gamma(): number {\n  return 3\n}\n')
  writeFileSync(refB, 'export function delta(): number {\n  return 4\n}\n')
  const refUse = join(TMP, 'ref_use.ts')
  writeFileSync(
    refUse,
    "import { gamma } from './ref_a.js'\nimport { delta } from './ref_b.js'\n\nexport function useBoth(): number {\n  return gamma() + delta()\n}\n",
  )
  // The CLI indexes only the file a spec names, so the call site has to be indexed here or `refs` reports no callers and exits 1 for a reason this test is not about.
  for (const f of [refA, refB, refUse]) indexFileSync(resolveIndexPath(f, TMP), globalDbPath())
})

afterAll(() => {
  rmSync(TMP, { recursive: true, force: true })
})

let stdout: string[]
let stderr: string[]
let stdoutSpy: WriteSpy | undefined
let stderrSpy: WriteSpy | undefined

afterEach(() => {
  stdoutSpy?.mockRestore()
  stderrSpy?.mockRestore()
  stdoutSpy = undefined
  stderrSpy = undefined
})

/** The exit code of the most recent {@link runCli} call. Recorded here because runCli restores the ambient `process.exitCode` on the way out, so a caller cannot read it afterwards. */
let lastExitCode = 0

/** Returns stdout and stderr together: a command with nothing to report (`refs` on a symbol with no callers) still says so, just on the other stream, and the point of these assertions is that the note never becomes the whole response. */
async function runCli(argv: string[]): Promise<string> {
  stdout = []
  stderr = []
  stdoutSpy = spyOnWrite(process.stdout, stdout)
  stderrSpy = spyOnWrite(process.stderr, stderr)
  const prev = process.exitCode
  process.exitCode = 0
  try {
    await run(['node', 'token-goat', ...argv])
    lastExitCode = typeof process.exitCode === 'number' ? process.exitCode : 0
  } finally {
    process.exitCode = prev
  }
  return stdout.join('') + stderr.join('')
}

describe('extra positional arguments are reported, never dropped in silence', () => {
  // Each entry is one command's natural two-argument misuse. `mergedSuggestion` is the comma form the note is expected to name; commands with no merged form say so instead of naming one.
  const CASES: Array<{ name: string; argv: () => string[]; noun: 'file' | 'spec'; dropped: () => string; mergedSuggestion: boolean }> = [
    { name: 'outline', argv: () => ['outline', fileA, fileB], noun: 'file', dropped: () => fileB, mergedSuggestion: true },
    { name: 'skeleton', argv: () => ['skeleton', fileA, fileB], noun: 'file', dropped: () => fileB, mergedSuggestion: true },
    { name: 'exports', argv: () => ['exports', fileA, fileB], noun: 'file', dropped: () => fileB, mergedSuggestion: true },
    { name: 'imports', argv: () => ['imports', fileA, fileB], noun: 'file', dropped: () => fileB, mergedSuggestion: true },
    { name: 'read', argv: () => ['read', `${fileA}::alpha`, `${fileB}::beta`], noun: 'spec', dropped: () => `${fileB}::beta`, mergedSuggestion: true },
    { name: 'brief', argv: () => ['brief', `${fileA}::alpha`, `${fileB}::beta`], noun: 'spec', dropped: () => `${fileB}::beta`, mergedSuggestion: true },
    { name: 'section', argv: () => ['section', `${docA}::Heading A`, `${docB}::Heading B`], noun: 'spec', dropped: () => `${docB}::Heading B`, mergedSuggestion: true },
    { name: 'refs', argv: () => ['refs', `${fileA}::alpha`, `${fileB}::beta`], noun: 'spec', dropped: () => `${fileB}::beta`, mergedSuggestion: true },
    { name: 'symbol', argv: () => ['symbol', 'alpha', 'beta'], noun: 'spec', dropped: () => 'beta', mergedSuggestion: false },
    { name: 'section --list', argv: () => ['section', '--list', docA, docB], noun: 'file', dropped: () => docB, mergedSuggestion: false },
  ]

  for (const c of CASES) {
    it(`${c.name} names the dropped argument`, async () => {
      const output = await runCli(c.argv())
      expect(output).toContain(`1 extra ${c.noun} argument ignored`)
      // The dropped value itself, not just a count: a bare count leaves the caller guessing which of the arguments it typed was the one that never ran.
      expect(output).toContain(c.dropped())
    })

    it(`${c.name} ${c.mergedSuggestion ? 'names the comma form that reads them all' : 'suggests no comma form, because it has none'}`, async () => {
      const output = await runCli(c.argv())
      if (c.mergedSuggestion) {
        expect(output).toContain(`token-goat ${c.name} "`)
      } else {
        // Suggesting a comma list here would print a command that does not work. `section --list` reads a plain file path and `symbol` searches one name; neither splits on commas.
        expect(output).toContain(`Run ${c.name} once per ${c.noun}.`)
        expect(output).not.toContain(`token-goat ${c.name} "`)
      }
    })

    it(`${c.name} still produces its normal output alongside the note`, async () => {
      const output = await runCli(c.argv())
      // The note is additive: the first argument is still served. A note that replaced the result would be a worse bug than the silent drop it reports.
      expect(output.replace(/^Note:.*\n?/, '').trim().length).toBeGreaterThan(0)
    })
  }

  // Provenance: CAPTURE. The failing spelling below is the note `token-goat read "src/read_spec.ts:40" "src/read_spec.ts:120"` printed against the installed binary, and `Could not read: src/read_spec.ts:40,src/read_spec.ts` is what running that printed command returned. The note's whole value is that the command it names runs as printed, so the suggestion is extracted from the note the run produces rather than pinned as a string here.
  it('runs every read command its own note names', async () => {
    const named: string[] = []
    for (const argv of [
      ['read', `${fileA}::alpha`, `${fileB}::beta`],
      ['read', `${fileA}:1`, `${fileB}:1`],
    ]) {
      const note = (await runCli(argv)).split('\n').find((l) => l.startsWith('Note:'))
      const suggested = /token-goat read "([^"]+)"/.exec(note ?? '')
      if (suggested === null) continue
      named.push(suggested[1]!)
      await runCli(['read', suggested[1]!])
      expect(lastExitCode, `note named a spec that does not run: ${suggested[1]!}`).toBe(0)
    }
    // Non-vacuous: the `::` pair above does get a comma form named, so the loop body ran.
    expect(named).toEqual([`${fileA}::alpha,${fileB}::beta`])
  })

  it('runs every comma form brief, refs and section name', async () => {
    const named: string[] = []
    for (const [command, first, second] of [
      ['brief', `${fileA}::alpha`, `${fileB}::beta`],
      ['refs', `${refA}::gamma`, `${refB}::delta`],
      ['section', `${docA}::Heading A`, `${docB}::Heading B`],
    ] as const) {
      // Positive control: without this, an unindexed fixture would exit 1 for every shape and the assertion below would hold for a reason that has nothing to do with the note.
      await runCli([command, first])
      expect(lastExitCode, `${command} cannot serve a single spec here`).toBe(0)

      const note = (await runCli([command, first, second])).split('\n').find((l) => l.startsWith('Note:'))
      const suggested = new RegExp(`token-goat ${command} "([^"]+)"`).exec(note ?? '')
      expect(suggested, `${command} named no comma form for two mergeable specs`).not.toBeNull()
      named.push(suggested![1]!)
      await runCli([command, suggested![1]!])
      expect(lastExitCode, `${command} note named a spec that does not run: ${suggested![1]!}`).toBe(0)
    }
    expect(named).toHaveLength(3)
  })

  // `section` left this list: its second word is always a heading unless it carries `::`, so no pair of plain words reaches the note any more (tests/cli_section_read_selector_vs_file.test.ts).
  it('names no comma form for the shapes brief and refs do not merge', async () => {
    for (const [command, first, second] of [
      ['brief', `${fileA}:1`, `${fileB}:1`],
      ['refs', `${refA}:1`, `${refB}:1`],
    ] as const) {
      const output = await runCli([command, first, second])
      expect(output).toContain(`Run ${command} once per spec.`)
      expect(output).not.toContain(`token-goat ${command} "`)
      // Why it cannot be named: none of the three reaches a multi-spec path for these shapes.
      await runCli([command, `${first},${second}`])
      expect(lastExitCode, `${command} unexpectedly served ${first},${second}`).toBe(1)
    }
  })

  it('names no comma form for line specs, which read does not merge', async () => {
    const output = await runCli(['read', `${fileA}:1`, `${fileB}:1`])
    expect(output).toContain('Run read once per spec.')
    expect(output).not.toContain('token-goat read "')
    // Why it cannot be named: the comma list splitter never reaches a `file:N` spec.
    await runCli(['read', `${fileA}:1,${fileB}:1`])
    expect(lastExitCode).toBe(1)
  })

  it('prints no note when a single argument was given', async () => {
    const output = await runCli(['read', `${fileA}::alpha`])
    expect(output).not.toContain(' ignored (')
  })

  it('accepts separate file and symbol, raw range, and heading arguments', async () => {
    const symbol = await runCli(['read', fileA, 'alpha'])
    expect(lastExitCode).toBe(0)
    expect(symbol).toContain('return 1')
    expect(symbol).not.toContain('extra spec argument ignored')

    const range = await runCli(['read', fileA, '1-2'])
    expect(lastExitCode).toBe(0)
    expect(range).toContain('return 1')

    const section = await runCli(['section', docA, 'Heading A'])
    expect(lastExitCode).toBe(0)
    expect(section).toContain('body a')
  })

  it('prints no note for the comma form these commands point at', async () => {
    const output = await runCli(['read', `${fileA}::alpha,${fileB}::beta`])
    expect(output).not.toContain(' ignored (')
  })

  it('counts and lists every dropped argument, not just the first', async () => {
    const output = await runCli(['outline', fileA, fileB, docA])
    expect(output).toContain('2 extra file arguments ignored')
    expect(output).toContain(fileB)
    expect(output).toContain(docA)
  })
})

// Provenance: CAPTURE for the defect: `token-goat skeleton $PWD/my proj/src dir/big file.ts` in C:/tgdog-pass2/q3 printed `Note: 3 extra file argument(s) ignored (proj/src, dir/big, file.ts). skeleton reads one file, or a comma-separated list: token-goat skeleton "C:/tgdog-pass2/q3/proj/my,proj/src,dir/big,file.ts"`, a path that names nothing. HAND-DERIVED for the expected suggestion: the words a shell split the path into, rejoined with spaces and quoted.
describe('a path holding spaces that a shell split into several arguments', () => {
  let bigFile: string
  let readMe: string

  beforeAll(() => {
    const srcDir = join(TMP, 'my proj', 'src dir')
    mkdirSync(srcDir, { recursive: true })
    bigFile = join(srcDir, 'big file.ts')
    writeFileSync(bigFile, 'export function zzBig(): number {\n  return 7\n}\n')
    readMe = join(TMP, 'my proj', 'read me.md')
    writeFileSync(readMe, '# Read Me\n\n## First Part\nbody\n')
  })

  for (const c of [
    { name: 'skeleton', argv: () => ['skeleton'], spaced: () => bigFile },
    { name: 'read', argv: () => ['read'], spaced: () => `${bigFile}::zzBig` },
    { name: 'section --list', argv: () => ['section', '--list'], spaced: () => readMe },
    { name: 'section', argv: () => ['section'], spaced: () => `${docA}::Heading A` },
  ]) {
    it(`${c.name} suggests the whole path quoted, and that command runs`, async () => {
      const spaced = c.spaced()
      const output = await runCli([...c.argv(), ...spaced.split(' ')])
      expect(output).toContain(`holding spaces, which a shell splits unless it is quoted: token-goat ${c.name} "${spaced}"`)
      expect(output).not.toContain('comma-separated list')
      expect(output).not.toContain(`Run ${c.name} once per`)
      await runCli([...c.argv(), spaced])
      expect(lastExitCode, `the suggested command failed: ${spaced}`).toBe(0)
    })
  }

  it('keeps the comma form when the words do not name one file together', async () => {
    const output = await runCli(['skeleton', fileA, fileB])
    expect(output).toContain(`token-goat skeleton "${fileA},${fileB}"`)
    expect(output).not.toContain('holding spaces')
  })
})
