/** `refs`, `ask`, `semantic`, and `trace --bodies` must warn (and self-heal) when the rows they answer from are stale, the same way `symbol`/`read`/`skeleton`/`outline` already did. `staleWarning`/`healStaleIndex` (read_commands.ts) existed and were wired into exactly those four single-file commands. `refs`, `ask`, and `semantic` answer from however many distinct files their query happens to match -- none of which the caller named as a single spec -- and `trace --bodies` resolves a traceback frame's file the same way `symbol`/`read` resolve a spec's file, yet had no staleness check of its own at all. Before this fix, editing a file on disk (without going through the edit hook / dirty-queue) left every one of these four commands silently serving the pre-edit rows with no warning and no self-heal -- exactly the trap `read_commands_stale_self_heal_e2e.test.ts` already covers for the other four commands. Driven through the REAL registered command functions (`runRefs`, `runAsk`, `runSemantic`, `cmdTrace`) against a real, unmocked index built with `indexFileSync` -- same discipline as `read_commands_stale_self_heal_e2e.test.ts` and `trace_bodies_e2e.test.ts`. `runAsk`'s backend spawn (codex/claude, neither installed here) is the one thing stubbed, since this is not a test of the backend integration and `warnIfFilesStale` runs before that spawn regardless of its outcome. */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type * as ChildProcess from 'node:child_process'

// `runAsk`'s backend spawn is the only thing this file needs to fake -- but `spawnSync` is also how `src/util.ts::runGit` resolves the project root (`git rev-parse --show-toplevel`), and `resolveProjectRoot` runs on every one of these commands to scope their DB queries. A blanket fake broke `runAsk`/`runSemantic`/`cmdTrace --bodies` silently: `runGit` read the fake `{status: 0, stdout: 'answer'}` as a real git toplevel of `answer`, so `resolveProjectRoot` scoped the query to a bogus root and every real hit vanished with no error -- confirmed by diffing this test's real-`spawnSync` debug run against the faked one. Only fake the call whose first argument is not `git`, so `runGit`'s own spawn passes straight through to the real binary.
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof ChildProcess>()
  const realSpawnSync = actual.spawnSync
  return {
    ...actual,
    execFileSync: vi.fn(() => (process.platform === 'win32' ? 'C:\\Windows\\System32\\cmd.exe\n' : '/bin/echo\n')),
    spawnSync: vi.fn((command: unknown, args?: unknown, options?: unknown) => {
      // runGit starts the real git by its full path on Windows (src/util.ts::gitExecutable), so git is recognised by its file name, not by the bare word.
      if (typeof command === 'string' && /(^|[\\/])git(\.exe)?$/i.test(command)) return (realSpawnSync as (...a: unknown[]) => unknown)(command, args, options)
      return { status: 0, stdout: 'answer', stderr: '', pid: 1, output: [], signal: null }
    }),
  }
})

import { indexFileSync } from '../src/parser.js'
import { normalizePath } from '../src/paths.js'
import { getFileEntry } from '../src/index_reader.js'
import { fingerprintFile } from '../src/fingerprint.js'
import { runSemantic } from '../src/read_semantic.js'
import { runRefs } from '../src/read_refs.js'
import { runAsk } from '../src/graph_commands.js'
import { cmdTrace } from '../src/text_commands.js'
import { captureStdout } from './helpers/capture-stdout.js'

let root: string
let origCwd: string
let warnSpy: ReturnType<typeof vi.spyOn>

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'tg-stale-multi-'))
  origCwd = process.cwd()
  process.chdir(root)
  warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
})

afterEach(() => {
  process.chdir(origCwd)
  rmSync(root, { recursive: true, force: true })
  warnSpy.mockRestore()
  vi.restoreAllMocks()
})

function capturedWarnings(): string {
  return warnSpy.mock.calls.map((c: unknown[]) => String(c[0])).join('\n')
}

describe('stale-index warning reaches multi-file answer commands', () => {
  // refs heals the files its query hit and then asks again, so the fresh rows are the answer and there is nothing left to warn about; the warning for a reparse that fails is pinned in refs_heals_then_requeries.test.ts.
  it('runRefs self-heals when the referenced file changed out of band, and answers from the healed rows', () => {
    const defFile = join(root, 'refstale_def9k.ts')
    const callerFile = join(root, 'refstale_caller9k.ts')
    writeFileSync(defFile, 'export function refStaleTarget9k(): number {\n  return 1\n}\n')
    writeFileSync(callerFile, "import { refStaleTarget9k } from './refstale_def9k.js'\nrefStaleTarget9k()\n")
    indexFileSync(normalizePath(defFile))
    indexFileSync(normalizePath(callerFile))

    // Genuine staleness: edit the CALLING file directly on disk, bypassing the dirty queue, so its row's sha no longer matches its current bytes.
    writeFileSync(callerFile, "import { refStaleTarget9k } from './refstale_def9k.js'\n// touched\nrefStaleTarget9k()\n")

    let code = -1
    const out = captureStdout(() => {
      code = runRefs({ spec: `${defFile}::refStaleTarget9k` })
    })
    expect(code).toBe(0)
    // HAND-DERIVED: the inserted comment line moves the call from line 2 to line 3.
    expect(out).toMatch(/refstale_caller9k\.ts:3:/)
    expect(out).not.toMatch(/refstale_caller9k\.ts:2:/)
    expect(capturedWarnings()).not.toMatch(/changed on disk/)

    const resolvedCaller = normalizePath(callerFile)
    expect(getFileEntry(resolvedCaller)?.sha).toBe(fingerprintFile(resolvedCaller))
  })

  it('runAsk warns and self-heals when a matched file changed out of band', async () => {
    const file = join(root, 'askstale9k.ts')
    writeFileSync(file, 'export function askStaleUniqueTerm9k(): number {\n  return 1\n}\n')
    indexFileSync(normalizePath(file))

    writeFileSync(file, 'export function askStaleUniqueTerm9k(): number {\n  return 2\n}\n')

    await runAsk({ question: 'askStaleUniqueTerm9k' })
    expect(capturedWarnings(), 'ask served a stale row with no warning').toMatch(/changed on disk/)

    const resolved = normalizePath(file)
    expect(getFileEntry(resolved)?.sha).toBe(fingerprintFile(resolved))
  })

  it('runSemantic (FTS fallback, no embedding model needed) warns and self-heals for a stale hit', async () => {
    const file = join(root, 'semanticstale9k.ts')
    writeFileSync(file, 'export function semanticStaleUniqueTerm9k(): number {\n  return 1\n}\n')
    indexFileSync(normalizePath(file))

    writeFileSync(file, 'export function semanticStaleUniqueTerm9k(): number {\n  return 2\n}\n')

    const { code } = await runSemantic('semanticStaleUniqueTerm9k', {})
    expect(code).toBe(0)
    expect(capturedWarnings(), 'semantic served a stale hit with no warning').toMatch(/changed on disk/)

    const resolved = normalizePath(file)
    expect(getFileEntry(resolved)?.sha).toBe(fingerprintFile(resolved))
  })

  it('cmdTrace --bodies warns and self-heals a frame file that changed out of band', () => {
    const modFile = join(root, 'tracestale9k.py')
    writeFileSync(modFile, 'def traceStaleHelper9k():\n    x = 1\n    return x\n')
    indexFileSync(normalizePath(modFile))

    writeFileSync(modFile, 'def traceStaleHelper9k():\n    x = 2\n    return x\n')

    const tbFile = join(root, 'tb.txt')
    writeFileSync(
      tbFile,
      ['Traceback (most recent call last):', `  File "${modFile}", line 3, in traceStaleHelper9k`, '    return x', 'ValueError: bad'].join('\n') + '\n',
    )

    const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
    try {
      cmdTrace(tbFile, { bodies: true })
    } finally {
      stdoutSpy.mockRestore()
    }
    expect(capturedWarnings(), 'trace --bodies served a stale frame body with no warning').toMatch(/changed on disk/)

    const resolved = normalizePath(modFile)
    expect(getFileEntry(resolved)?.sha).toBe(fingerprintFile(resolved))
  })

  // Thirty caller files, so the scanned set is wider than the 25-file staleness budget. Caller 27 sorts past it: only a check over the rows actually printed reaches that file.
  function seedCallersBeyondBudget(tag: string): string {
    const sym = `capStale${tag}`
    const defFile = join(root, `${tag}_def.ts`)
    writeFileSync(defFile, `export function ${sym}(): number {\n  return 1\n}\n`)
    indexFileSync(normalizePath(defFile))
    for (let i = 0; i < 30; i++) {
      const caller = join(root, `${tag}_caller_${String(i).padStart(2, '0')}.ts`)
      writeFileSync(caller, `import { ${sym} } from './${tag}_def.js'\n${sym}()\n`)
      indexFileSync(normalizePath(caller))
    }
    writeFileSync(join(root, `${tag}_caller_27.ts`), `import { ${sym} } from './${tag}_def.js'\n// touched\n${sym}()\n`)
    return `${defFile}::${sym}`
  }

  it('runRefs checks and heals a stale row in a printed file past the staleness budget', () => {
    const spec = seedCallersBeyondBudget('plainbudget')
    let code = -1
    const out = captureStdout(() => {
      code = runRefs({ spec })
    })
    expect(code).toBe(0)
    expect(out).toMatch(/plainbudget_caller_27\.ts:3:/)
    expect(out).not.toMatch(/plainbudget_caller_27\.ts:2:/)
    expect(capturedWarnings()).not.toMatch(/changed on disk/)
  })

  it('runRefs --exclude-tests checks and heals a stale row in a printed file past the staleness budget', () => {
    const spec = seedCallersBeyondBudget('exbudget')
    const out = captureStdout(() => {
      runRefs({ spec, excludeTests: true })
    })
    expect(out).toMatch(/exbudget_caller_27\.ts:3:/)
    expect(out).not.toMatch(/exbudget_caller_27\.ts:2:/)
  })

  it('runRefs --grep checks and heals a stale row in a printed file past the staleness budget', () => {
    const spec = seedCallersBeyondBudget('grepbudget')
    const out = captureStdout(() => {
      runRefs({ spec, grep: 'grepbudget_caller' })
    })
    expect(out).toMatch(/grepbudget_caller_27\.ts:3:/)
    expect(out).not.toMatch(/grepbudget_caller_27\.ts:2:/)
  })
})
