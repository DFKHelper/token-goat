import { afterAll, describe, it, expect } from 'vitest'
import { spawnSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { canRunPowerShell, resolvePowerShell } from '../src/shell.js'
import { BUNDLE } from './helpers/bundle.js'

// HAND-DERIVED: the wrapped program is node printing its own arguments as JSON, so the expected stdout is the list of words typed after the program name, written out by hand; nothing here reads the wrapper's quoting code.
const SCRATCH = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-wrapped-words-'))
const PRINT_ARGS = path.join(SCRATCH, 'print_args.cjs').split(path.sep).join('/')
fs.writeFileSync(PRINT_ARGS, 'console.log(JSON.stringify(process.argv.slice(2)))\n')
afterAll(() => fs.rmSync(SCRATCH, { recursive: true, force: true }))
const pwshPath = resolvePowerShell({ PATH: process.env['PATH'] })
const hasPwsh = /^pwsh/i.test(path.basename(pwshPath)) && canRunPowerShell()

const wrap = (verb: string, wrapperArgs: string[], words: string[]) =>
  spawnSync(process.execPath, [BUNDLE, verb, ...wrapperArgs, 'node', PRINT_ARGS, ...words], { stdio: ['ignore', 'pipe', 'pipe'], timeout: 60_000 })

const shells: Array<[string, string[], boolean]> = [['default shell', [], true], ['--shell pwsh', ['--shell', 'pwsh'], hasPwsh]]

describe('compress, run and bash hand the wrapped command its words as typed', () => {
  for (const [label, shellArgs, available] of shells) {
    describe.skipIf(!available)(label, () => {
      for (const verb of ['compress', 'run', 'bash']) {
        it(`${verb}: a version flag after the first word belongs to the wrapped command`, () => {
          const r = wrap(verb, ['--no-compress', ...shellArgs], ['-v', 'x'])
          expect(r.stderr.toString()).toBe('')
          expect(JSON.parse(r.stdout.toString())).toEqual(['-v', 'x'])
          expect(r.status).toBe(0)
        })
      }

      it('flags the wrapper also owns keep their meaning for the wrapped command after the first word', () => {
        const r = wrap('run', ['--no-compress', ...shellArgs], ['-f', 'x', '--timeout', '1', '-q', '--stdin', '-c', 'y'])
        expect(r.stderr.toString()).toBe('')
        expect(JSON.parse(r.stdout.toString())).toEqual(['-f', 'x', '--timeout', '1', '-q', '--stdin', '-c', 'y'])
        expect(r.status).toBe(0)
      })

      it('a word with a space stays one argument', () => {
        const r = wrap('run', ['--no-compress', ...shellArgs], ['old report.txt'])
        expect(JSON.parse(r.stdout.toString())).toEqual(['old report.txt'])
      })

      it('a word with a quote, a dollar sign and an empty word arrive unchanged', () => {
        const r = wrap('run', ['--no-compress', ...shellArgs], ["it's", '$HOME', '', 'say "hi"'])
        expect(JSON.parse(r.stdout.toString())).toEqual(["it's", '$HOME', '', 'say "hi"'])
      })

      it('the wrapper flags before the first word still work', () => {
        const r = wrap('run', ['--filter', 'generic', '--timeout', '30', '--no-compress', ...shellArgs], ['a b'])
        expect(JSON.parse(r.stdout.toString())).toEqual(['a b'])
        expect(r.status).toBe(0)
      })
    })
  }

  for (const lead of [['--cwd', SCRATCH], [`--cwd=${SCRATCH}`], ['--notice', 'hello', '--cwd', SCRATCH]]) {
    it(`a global option before the verb (${lead[0]?.split('=')[0]} x${lead.length}) leaves the wrapped command its flags`, () => {
      const r = spawnSync(process.execPath, [BUNDLE, ...lead, 'run', '--no-compress', 'node', PRINT_ARGS, '-v', 'x'], { stdio: ['ignore', 'pipe', 'pipe'], timeout: 60_000 })
      expect(r.stderr.toString()).toBe('')
      expect(r.stdout.toString().trim().split('\n').pop()).toBe('["-v","x"]')
      expect(r.status).toBe(0)
    })
  }

  it('one word is still a whole command line', () => {
    const r = spawnSync(process.execPath, [BUNDLE, 'run', '--no-compress', 'node -e "console.log(1+1)"'], { stdio: ['ignore', 'pipe', 'pipe'], timeout: 60_000 })
    expect(r.stdout.toString().trim()).toBe('2')
    expect(r.status).toBe(0)
  })

  it('-c still carries a whole command line and a hook-style --cmd-b64 payload still runs', () => {
    const b64 = Buffer.from('node -e "console.log(3)"', 'utf8').toString('base64')
    const a = spawnSync(process.execPath, [BUNDLE, 'compress', '--no-compress', '-c', 'node -e "console.log(2)"'], { stdio: ['ignore', 'pipe', 'pipe'], timeout: 60_000 })
    const b = spawnSync(process.execPath, [BUNDLE, 'compress', '--no-compress', '--cmd-b64', b64], { stdio: ['ignore', 'pipe', 'pipe'], timeout: 60_000 })
    expect(a.stdout.toString().trim()).toBe('2')
    expect(b.stdout.toString().trim()).toBe('3')
  })
})
