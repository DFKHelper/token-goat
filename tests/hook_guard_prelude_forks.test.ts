// PROVENANCE: HAND-DERIVED: a fake mktemp prints one new path per call, as mktemp does; a fake node answers the second route.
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

// The prelude ends at `exec 3>&2`; a command without that marker has no prelude to count.
const execAt = (cmd: string): number => {
  const at = cmd.indexOf('exec 3>&2')
  if (at === -1) throw new Error('no `exec 3>&2` marker: the prelude moved, so its substitutions are unknown')
  return at
}
const substitutionsBeforeExec = (cmd: string): number => cmd.slice(0, execAt(cmd)).split('$(').length - 1

// Writes `on` to the probe file when the host shell still has noclobber set where the route begins.
const withProbe = (cmd: string, probe: string): string => {
  const at = execAt(cmd)
  return `${cmd.slice(0, at)}case $- in *C*) echo on >> '${probe}';; esac; ${cmd.slice(at)}`
}

const withHoldFilesProbe = (cmd: string): string => {
  const at = execAt(cmd)
  return `${cmd.slice(0, at)}if [ -n "$1" ] && [ -f "$1" ] && ` +
    `[ -n "$2" ] && [ -f "$2" ]; then printf ready; else printf missing; fi; ` +
    `exit 0; ${cmd.slice(at)}`
}

interface GuardRun {
  status: number | null
  stdout: string
  stderr: string
  mktempCalls: number
}

// The host shell's state when the guarded command starts: an inherited set -u, a host set -C, the fake mktemp's mode, the hook event.
interface Host {
  nounset?: boolean
  noclobber?: boolean
  mktemp?: 'fails' | 'hold-and-sibling'
  omitFakeMktemp?: boolean
  pathEnv?: string
  probeHoldFiles?: boolean
  probeNoclobber?: boolean
  tmpDir?: string
  event?: 'subagent_stop'
}

function runGuard(dir: string, hookBody: string, host: Host = {}): GuardRun {
  if (SH === null) throw new Error('no sh on this host')
  const calls = path.join(dir, 'calls')
  const fails = host.mktemp === 'fails' ? 'exit 1\n' : ''
  const sibling = host.mktemp === 'hold-and-sibling' ? ': > "$f.o"\n' : ''
  if (!host.omitFakeMktemp) {
    fs.writeFileSync(
      path.join(dir, 'mktemp'),
      `#!/bin/sh\necho x >> "${shPath(calls)}"\n${fails}f="${shPath(dir)}/hold.$$"\n: > "$f"\nchmod 600 "$f"\n${sibling}echo "$f"\n`,
      { mode: 0o755 },
    )
  }
  fs.writeFileSync(path.join(dir, 'hook.sh'), hookBody)
  const cmd = buildGuardedCommand({
    shell: 'sh',
    native: ['/bin/sh', shPath(path.join(dir, 'hook.sh')), ...(host.event ? [host.event] : [])],
    safe: SAFE,
    marker: shPath(path.join(dir, 'notice')),
  })
  const probed = host.probeHoldFiles
    ? withHoldFilesProbe(cmd)
    : host.probeNoclobber
      ? withProbe(cmd, shPath(path.join(dir, 'probe')))
      : cmd
  const script = `${host.nounset ? 'set -u; ' : ''}${host.noclobber ? 'set -C; ' : ''}${probed}`
  const o = spawnSync(SH, ['-c', script], {
    cwd: dir,
    env: {
      ...process.env,
      PATH: host.pathEnv ?? `${dir}${path.delimiter}${process.env['PATH'] ?? ''}`,
      ...(host.tmpDir ? { TMPDIR: shPath(host.tmpDir) } : {}),
    },
    encoding: 'utf8',
    windowsHide: true,
  })
  const mktempCalls = fs.existsSync(calls)
    ? fs.readFileSync(calls, 'utf8').split('\n').filter((l) => l !== '').length
    : 0
  return { status: o.status, stdout: o.stdout, stderr: o.stderr, mktempCalls }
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
      stderr: '',
      mktempCalls: 1,
    })
  })

  runIf('the prelude creates hold files when PATH omits usr/bin', () => {
    const dir = scratch()
    const o = runGuard(dir, '', {
      omitFakeMktemp: true,
      pathEnv: dir,
      probeHoldFiles: true,
      tmpDir: dir,
    })
    expect(o, 'both capture files exist although PATH cannot resolve mktemp').toEqual({
      status: 0,
      stdout: 'ready',
      stderr: '',
      mktempCalls: 0,
    })
  })

  runIf('a crashing hook gives the safe answer, exit 0, and still one mktemp', () => {
    const o = runGuard(scratch(), 'exit 1\n')
    expect(o, 'a broken hook falls through to the safe answer').toEqual({
      status: 0,
      stdout: SAFE,
      stderr: '',
      mktempCalls: 1,
    })
  })

  runIf('a pre-existing $1.o under an inherited set -u still gets the healthy hook answer', () => {
    const o = runGuard(scratch(), `printf '%s' '{"ok":1}'\n`, { nounset: true, mktemp: 'hold-and-sibling' })
    expect(o, 'the refused noclobber takes the /tmp fallback, and $2 must be set for set -u').toEqual({
      status: 0,
      stdout: '{"ok":1}',
      stderr: '',
      mktempCalls: 3,
    })
  })

  runIf('a host set -C is still on when the route begins', () => {
    const dir = scratch()
    const o = runGuard(dir, `printf '%s' '{"ok":1}'\n`, { noclobber: true, probeNoclobber: true })
    const probe = path.join(dir, 'probe')
    expect(o.status, 'the healthy hook still answers with exit 0').toBe(0)
    expect(fs.existsSync(probe) ? fs.readFileSync(probe, 'utf8') : '', 'the prelude must not clear host noclobber').toBe(
      'on\n',
    )
  })

  runIf('a crashed route under a host set -C empties its holds, so the next route answers cleanly', () => {
    const dir = scratch()
    fs.writeFileSync(path.join(dir, 'node'), `#!/bin/sh\nprintf '%s' '{"ok":2}'\n`, { mode: 0o755 })
    const o = runGuard(dir, `printf 'junk'\nexit 1\n`, { noclobber: true })
    expect(o, 'a refused > leaves junk and a shell error in the holds for the next route to replay').toEqual({
      status: 0,
      stdout: '{"ok":2}',
      stderr: '',
      mktempCalls: 1,
    })
  })

  // win32 is skipped (NTFS has no POSIX modes); stdout must be an object, so the listing goes to a file.
  it.runIf(process.platform !== 'win32')('both hold files are 0600 whatever the host umask', () => {
    const dir = scratch()
    const listing = path.join(dir, 'modes.txt')
    const prev = process.umask(0o022)
    try {
      // Only the ten mode characters: macOS ls appends '@' to a file that carries extended attributes.
      const list = `ls -l "${shPath(dir)}"/hold.* | awk '{print substr($1,1,10)}' > "${shPath(listing)}"\n`
      const o = runGuard(dir, `${list}printf '%s' '{"ok":1}'\n`)
      expect(o.stdout, 'the healthy hook answers, so the listing is not what reached stdout').toBe('{"ok":1}')
      const modes = fs.readFileSync(listing, 'utf8').trim().split('\n')
      expect(modes, 'the stderr hold and the stdout hold, each listed by mode').toEqual(['-rw-------', '-rw-------'])
    } finally {
      process.umask(prev)
    }
  })

  runIf('a forwarded async marker under a host set -C is sent once, then the answer follows it', () => {
    const o = runGuard(scratch(), `printf '%s\\n' '{"async":true}'\nprintf '%s' '{"ok":1}'\n`, {
      noclobber: true,
      event: 'subagent_stop',
    })
    expect(o, 'a refused > keeps the marker in the stdout hold, so the host gets it twice').toEqual({
      status: 0,
      stdout: '{"async":true}\n{"ok":1}',
      stderr: '',
      mktempCalls: 1,
    })
  })

  runIf('a failed mktemp under an inherited set -u still gives the safe answer', () => {
    const o = runGuard(scratch(), `printf '%s' '{"ok":1}'\n`, { nounset: true, mktemp: 'fails' })
    expect(o, 'no hold file means no route, so the safe answer prints with exit 0').toEqual({
      status: 0,
      stdout: SAFE,
      stderr: '',
      mktempCalls: 3,
    })
  })

  it('a command with no exec marker is refused rather than counted', () => {
    expect(() => substitutionsBeforeExec('set -- "$(mktemp)"')).toThrow('no `exec 3>&2` marker')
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
