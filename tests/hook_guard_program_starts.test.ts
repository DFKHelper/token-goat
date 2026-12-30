// PROVENANCE: HAND-DERIVED: counting stubs wrap the real programs; every expected answer follows from the rule in SH_OUT_SQUEEZED.
import { spawnSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { buildGuardedCommand } from '../src/hook_guard.js'
import { resolveWindowsBash } from '../src/shell.js'

const SAFE = '{"safe":true}'
const shPath = (p: string): string => p.split(path.sep).join('/')

// Programs the wrapper could start; builtins (printf, echo, [, true, read) never reach PATH.
const WATCHED = ['cat', 'rm', 'tr', 'dd', 'mktemp', 'head', 'tail', 'sed', 'awk', 'grep', 'wc', 'cut', 'od', 'sleep', 'expr']

interface ShellSpec {
  name: string
  argv: string[]
  setup?: (dir: string) => string[] | null
}

function probe(argv: string[]): boolean {
  const r = spawnSync(argv[0]!, [...argv.slice(1), '-c', 'exit 0'], { encoding: 'utf8', windowsHide: true })
  return r.status === 0
}

function shells(): ShellSpec[] {
  const out: ShellSpec[] = []
  if (process.platform === 'win32') {
    const bash = resolveWindowsBash()
    if (bash !== null) out.push({ name: 'git bash', argv: [bash] })
    return out
  }
  for (const name of ['sh', 'dash', 'bash']) if (probe([name])) out.push({ name, argv: [name] })
  if (probe(['busybox', 'sh'])) out.push({ name: 'busybox ash', argv: ['busybox', 'sh'] })
  // zsh enters sh mode when started under the name sh, so the test runs it through a symlink of that name.
  const zsh = spawnSync('zsh', ['-c', 'command -v zsh'], { encoding: 'utf8' })
  if (zsh.status === 0 && zsh.stdout.trim() !== '') out.push({ name: 'zsh as sh', argv: [zsh.stdout.trim()], setup: (d) => {
    const link = path.join(d, 'sh')
    if (!fs.existsSync(link)) fs.symlinkSync(zsh.stdout.trim(), link)
    return [link]
  } })
  return out
}

interface Run {
  status: number | null
  stdout: string
  stderr: string
  starts: Record<string, number>
}

function makeRunner(root: string, spec: ShellSpec): (hookBody: string, opts?: { event?: string }) => Run {
  let n = 0
  return (hookBody, opts = {}) => {
    const dir = path.join(root, `${spec.name.replace(/\W/g, '_')}-${String(n++)}`)
    fs.mkdirSync(dir, { recursive: true })
    const stubs = path.join(dir, 'stubs')
    fs.mkdirSync(stubs)
    const counts = path.join(dir, 'counts')
    let prelude = ''
    for (const name of WATCHED) {
      const found = spawnSync(spec.argv[0]!, [...spec.argv.slice(1), '-c', `command -v ${name}`], { encoding: 'utf8' })
      const real = found.stdout.trim()
      // busybox ash runs its own copy of a program without looking at PATH and prints the bare name here, so only a shell function can count it.
      if (found.status === 0 && real === name) prelude += `${name}() { echo ${name} >> "${shPath(counts)}"; command ${name} "$@"; }; `
      if (found.status !== 0 || !real.startsWith('/')) continue
      fs.writeFileSync(path.join(stubs, name), `#!/bin/sh\necho ${name} >> "${shPath(counts)}"\nexec "${real}" "$@"\n`, {
        mode: 0o755,
      })
    }
    fs.writeFileSync(path.join(dir, 'hook.sh'), hookBody)
    const cmd = buildGuardedCommand({
      shell: 'sh',
      native: ['/bin/sh', shPath(path.join(dir, 'hook.sh')), ...(opts.event ? [opts.event] : [])],
      safe: SAFE,
      marker: shPath(path.join(dir, 'notice')),
    })
    const argv = spec.setup ? spec.setup(dir)! : spec.argv
    const o = spawnSync(argv[0]!, [...argv.slice(1), '-c', prelude + cmd], {
      cwd: dir,
      env: { ...process.env, PATH: `${stubs}${path.delimiter}${process.env['PATH'] ?? ''}` },
      encoding: 'latin1',
      maxBuffer: 64 * 1024 * 1024,
      windowsHide: true,
    })
    const starts: Record<string, number> = {}
    if (fs.existsSync(counts)) {
      for (const l of fs.readFileSync(counts, 'utf8').split('\n')) if (l !== '') starts[l] = (starts[l] ?? 0) + 1
    }
    return { status: o.status, stdout: o.stdout, stderr: o.stderr, starts }
  }
}

const SHELL_NAMES = ['git bash', 'sh', 'dash', 'bash', 'busybox ash', 'zsh as sh']
const AVAILABLE = shells()

it('finds a shell to run the wrapper in', () => {
  expect(AVAILABLE.length).toBeGreaterThan(0)
})

describe.each(SHELL_NAMES)('the sh guard in %s', (shellName) => {
  const found = AVAILABLE.find((s) => s.name === shellName)
  describe.skipIf(found === undefined)('rows', () => {
  const spec = found!
  let root = ''
  let run: ReturnType<typeof makeRunner>
  beforeAll(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-starts-'))
    run = makeRunner(root, spec)
  })
  afterAll(() => {
    fs.rmSync(root, { recursive: true, force: true })
  })

  // The hook body prints a payload file to stdout, stderr text to fd 2, and exits with `code`.
  const hook = (out: Buffer | string, code: number, err = ''): string => {
    const id = String(Math.random()).slice(2)
    const file = path.join(root, `payload-${id}`)
    fs.writeFileSync(file, out)
    const errFile = path.join(root, `err-${id}`)
    fs.writeFileSync(errFile, err)
    return `cat "${shPath(file)}"\ncat "${shPath(errFile)}" >&2\nexit ${String(code)}\n`
  }

  it('a hook that answers with nothing starts only mktemp and one rm', () => {
    const o = run('exit 0\n')
    expect({ status: o.status, stdout: o.stdout, stderr: o.stderr }).toEqual({ status: 0, stdout: '', stderr: '' })
    expect(o.starts, 'programs the wrapper started around a hook that prints nothing').toEqual({ mktemp: 1, rm: 1 })
  })

  const OBJECT_ROWS: Array<[string, string]> = [
    ['an object', '{"a":1}'],
    ['an object and a final newline', '{"a":1}\n'],
    ['an object with CRLF endings', '{"a":1}\r\n'],
    ['spaced lines holding an object', '  \r\n {\r\n "a" : 1\r\n}\r\n\r\n  '],
    ['an empty object', '{}'],
    ['blank lines only', '\n\n \t\n'],
    ['nothing', ''],
  ]
  for (const [name, text] of OBJECT_ROWS) {
    it(`exit 0 with ${name} replays the bytes`, () => {
      const o = run(hook(text, 0, 'note'))
      expect({ status: o.status, stdout: o.stdout, stderr: o.stderr }).toEqual({ status: 0, stdout: text, stderr: 'note' })
    })
  }

  const JUNK_ROWS: Array<[string, string]> = [
    ['text before an object', 'hi {"a":1}'],
    ['text after an object', '{"a":1} tail\n'],
    ['plain text', 'hello\n'],
    ['a lone open brace', '{'],
    ['a lone close brace', '}\n'],
    ['text on a line before an object', 'oops\n{"a":1}\n'],
  ]
  for (const [name, text] of JUNK_ROWS) {
    it(`exit 0 with ${name} gives the safe answer`, () => {
      const o = run(hook(text, 0, 'noise'))
      expect({ status: o.status, stdout: o.stdout, stderr: o.stderr }).toEqual({ status: 0, stdout: SAFE, stderr: '' })
    })
  }

  it('exit 0 with a 1 MB object replays every byte', () => {
    const text = `{"k":"${'x'.repeat(1024 * 1024)}"}\n`
    const o = run(hook(text, 0))
    expect(o.status).toBe(0)
    expect(o.stdout.length).toBe(text.length)
    expect(o.stdout === text).toBe(true)
  })

  it('exit 0 with 1 MB of text gives the safe answer', () => {
    const o = run(hook(`x${'y'.repeat(1024 * 1024)}\n`, 0))
    expect({ status: o.status, stdout: o.stdout }).toEqual({ status: 0, stdout: SAFE })
  })

  it('exit 0 with a 20000 line object replays it', () => {
    const text = `{\n${'"a":1,\n'.repeat(20000)}"z":2\n}\n`
    const o = run(hook(text, 0))
    expect(o.status).toBe(0)
    expect(o.stdout === text).toBe(true)
  })

  it('exit 2 with stderr text blocks with that text', () => {
    const o = run(hook('', 2, 'denied by hook'))
    expect({ status: o.status, stdout: o.stdout, stderr: o.stderr }).toEqual({
      status: 2,
      stdout: '',
      stderr: 'denied by hook',
    })
  })

  it('exit 2 with a stdout object blocks with it', () => {
    const o = run(hook('{"decision":"block"}\r\n', 2))
    expect({ status: o.status, stdout: o.stdout, stderr: o.stderr }).toEqual({
      status: 2,
      stdout: '{"decision":"block"}\r\n',
      stderr: '',
    })
  })

  const SILENT_ROWS: Array<[string, string, string]> = [
    ['nothing', '', ''],
    ['blank stderr', '', ' \r\n\t\n'],
    ['stdout text that is no object', 'nope\n', ''],
    ['an object with text after it', '{"a":1} x', ''],
  ]
  for (const [name, out, err] of SILENT_ROWS) {
    it(`exit 2 with ${name} is a crash and gives the safe answer`, () => {
      const o = run(hook(out, 2, err))
      expect({ status: o.status, stdout: o.stdout, stderr: o.stderr }).toEqual({ status: 0, stdout: SAFE, stderr: '' })
    })
  }

  it('exit 1 gives the safe answer', () => {
    const o = run(hook('{"a":1}', 1, 'boom'))
    expect({ status: o.status, stdout: o.stdout, stderr: o.stderr }).toEqual({ status: 0, stdout: SAFE, stderr: '' })
  })
  })
})
