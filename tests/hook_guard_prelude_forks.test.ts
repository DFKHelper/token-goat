// PROVENANCE: HAND-DERIVED: a fake mktemp prints one new path per call, as mktemp does.
import { spawnSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { buildGuardedCommand } from '../src/hook_guard.js'
import { resolveWindowsBash } from '../src/shell.js'

const SH = process.platform === 'win32' ? resolveWindowsBash() : '/bin/sh'
const SAFE = '{"safe":true}'
// Before `exec 3>&2`: one substitution for the primary hold, two for the /tmp fallback holds.
const PRELUDE_SUBSTITUTIONS = 3

// Forward slashes keep a Windows path whole inside the sh command text.
const shPath = (p: string): string => p.split(path.sep).join('/')

const substitutionsBeforeExec = (cmd: string): number =>
  cmd.slice(0, cmd.indexOf('exec 3>&2')).split('$(').length - 1

interface GuardRun {
  status: number | null
  stdout: string
  mktempCalls: number
}

function runGuard(dir: string, hookBody: string): GuardRun {
  if (SH === null) throw new Error('no sh on this host')
  const calls = path.join(dir, 'calls')
  fs.writeFileSync(
    path.join(dir, 'mktemp'),
    `#!/bin/sh\necho x >> "${shPath(calls)}"\nf="${shPath(dir)}/hold.$$"\n: > "$f"\necho "$f"\n`,
    { mode: 0o755 },
  )
  fs.writeFileSync(path.join(dir, 'hook.sh'), hookBody)
  const cmd = buildGuardedCommand({
    shell: 'sh',
    native: ['/bin/sh', shPath(path.join(dir, 'hook.sh'))],
    safe: SAFE,
    marker: shPath(path.join(dir, 'notice')),
  })
  const o = spawnSync(SH, ['-c', cmd], {
    cwd: dir,
    env: { ...process.env, PATH: `${dir}${path.delimiter}${process.env['PATH'] ?? ''}` },
    encoding: 'utf8',
    windowsHide: true,
  })
  const mktempCalls = fs.existsSync(calls)
    ? fs.readFileSync(calls, 'utf8').split('\n').filter((l) => l !== '').length
    : 0
  return { status: o.status, stdout: o.stdout, mktempCalls }
}

describe('the guard prelude spends one mktemp per job, not two', () => {
  const runIf = it.runIf(SH !== null)
  let root = ''
  let n = 0
  beforeAll(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-prelude-'))
  })
  afterAll(() => {
    fs.rmSync(root, { recursive: true, force: true })
  })
  const scratch = (): string => {
    const dir = path.join(root, `case${String(n++)}`)
    fs.mkdirSync(dir)
    return dir
  }

  runIf('a healthy hook takes one hold file and its answer passes through', () => {
    const o = runGuard(scratch(), `printf '%s' '{"ok":1}'\n`)
    expect(o, 'the happy path spends one mktemp and replays the hook answer').toEqual({
      status: 0,
      stdout: '{"ok":1}',
      mktempCalls: 1,
    })
  })

  runIf('a crashing hook gives the safe answer, exit 0, and still one mktemp', () => {
    const o = runGuard(scratch(), 'exit 1\n')
    expect(o, 'a broken hook falls through to the safe answer').toEqual({
      status: 0,
      stdout: SAFE,
      mktempCalls: 1,
    })
  })

  it('the prelude before exec holds three command substitutions', () => {
    const cmd = buildGuardedCommand({
      shell: 'sh',
      native: ['/bin/sh', '/x/hook.sh'],
      safe: SAFE,
      marker: '/x/notice',
    })
    expect(substitutionsBeforeExec(cmd), 'one primary hold and two /tmp fallback holds').toBe(
      PRELUDE_SUBSTITUTIONS,
    )
  })
})
