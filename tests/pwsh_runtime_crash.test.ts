import { describe, it, expect } from 'vitest'
import { directRuntimeCrash, wrappedRuntimeCrash, runPastRuntimeCrash, MAX_PWSH_RUNS } from './helpers/pwsh_runtime_crash.js'

// Provenance: CAPTURE, stdout and stderr of a direct pwsh on Linux CI that ended by SIGABRT before it ran the command, GitHub Actions run 52564355109, job 162639563333, 2026-12-29 (tests/powershell_runner.test.ts, row "wrapped exit code and output match direct pwsh for Write-Output a; return Get-Item ./nope"). The character after PublicKeyToken=b is U+FFB8 as logged, built with fromCharCode so no stray byte sits in this file.
const BANNER = '\nAn error has occurred that was not properly handled. Additional information is shown below. The PowerShell process will exit.\n'
const CRASH_STDERR = `Unhandled exception. System.IO.FileLoadException: The given assembly name was invalid.\nFile name: 'System.Runtime.Numerics, Version=10.0.0.0, Culture=neutral, PublicKeyToken=b${String.fromCharCode(0xffb8)}'\n   at System.Reflection.AssemblyNameParser.Parse(ReadOnlySpan\`1 name)\n   at System.Reflection.AssemblyName.ParseAsAssemblySpec(Char* pAssemblyName, Void* pAssemblySpec)\n`

const aborted = { status: null, signal: 'SIGABRT' as NodeJS.Signals, stdout: BANNER, stderr: CRASH_STDERR }

describe('directRuntimeCrash', () => {
  it('names the captured SIGABRT with the FileLoadException text as a crash', () => {
    const line = directRuntimeCrash(aborted)
    expect(line).toContain('SIGABRT')
    expect(line).toContain('System.IO.FileLoadException')
  })

  it('names the same report ended by exit 134 as a crash', () => {
    expect(directRuntimeCrash({ ...aborted, status: 134, signal: null })).toContain('exit 134')
  })

  it('does not excuse a run that exits 1 where 0 is expected', () => {
    expect(directRuntimeCrash({ status: 1, signal: null, stdout: '', stderr: '' })).toBeNull()
  })

  it('does not excuse a run that exits 1 even when its stderr holds the report', () => {
    expect(directRuntimeCrash({ status: 1, signal: null, stdout: BANNER, stderr: CRASH_STDERR })).toBeNull()
  })

  it('does not excuse a SIGABRT with no .NET text', () => {
    expect(directRuntimeCrash({ status: null, signal: 'SIGABRT', stdout: '', stderr: 'free(): invalid pointer\n' })).toBeNull()
  })

  it('does not excuse a crash that came after output of the command', () => {
    expect(directRuntimeCrash({ ...aborted, stdout: `a\n${BANNER}` })).toBeNull()
    expect(directRuntimeCrash({ ...aborted, stderr: `warning from the command\n${CRASH_STDERR}` })).toBeNull()
  })
})

describe('wrappedRuntimeCrash', () => {
  it('names exit 134 with the runtime report and nothing before it as a crash', () => {
    expect(wrappedRuntimeCrash(134, `${BANNER}${CRASH_STDERR}`)).toContain('System.IO.FileLoadException')
  })

  it('does not excuse exit 1, or exit 134 without the .NET text, or output before the report', () => {
    expect(wrappedRuntimeCrash(1, `${BANNER}${CRASH_STDERR}`)).toBeNull()
    expect(wrappedRuntimeCrash(134, 'Aborted\n')).toBeNull()
    expect(wrappedRuntimeCrash(134, `a\n${CRASH_STDERR}`)).toBeNull()
    expect(wrappedRuntimeCrash(null, `${BANNER}${CRASH_STDERR}`)).toBeNull()
  })
})

describe('runPastRuntimeCrash', () => {
  const crash = (r: { crashed: boolean }): string | null => (r.crashed ? 'crash line' : null)

  it('runs a crashed child again and returns the next result, logging one line', async () => {
    const results = [{ crashed: true }, { crashed: false }]
    const logged: string[] = []
    const out = await runPastRuntimeCrash(async () => results.shift()!, crash, (l) => logged.push(l))
    expect(out).toEqual({ crashed: false })
    expect(logged).toHaveLength(1)
    expect(logged[0]).toContain('crash line')
  })

  it('runs once when nothing crashed', async () => {
    let runs = 0
    await runPastRuntimeCrash(async () => { runs++; return { crashed: false } }, crash, () => undefined)
    expect(runs).toBe(1)
  })

  it('returns the third crash as it is, after exactly MAX_PWSH_RUNS runs', async () => {
    let runs = 0
    const logged: string[] = []
    const out = await runPastRuntimeCrash(async () => { runs++; return { crashed: true } }, crash, (l) => logged.push(l))
    expect(out).toEqual({ crashed: true })
    expect(runs).toBe(MAX_PWSH_RUNS)
    expect(logged).toHaveLength(MAX_PWSH_RUNS - 1)
  })
})
