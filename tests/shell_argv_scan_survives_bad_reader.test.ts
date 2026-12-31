// The reap's owned-process scan must outlive a process whose environ read ends its reader, and must never read that process as clean when it may be ours.
import { spawn, spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { describe, expect, it } from 'vitest'

import { noteRunStart, OWNER_VAR, POSIX_SH, REAP_SCRIPT, SH_LIVE, probeAlive, reapOwned } from './helpers/shell_argv.js'

// macOS has no /proc, so its reap scans with ps and reads no environ file.
describe.skipIf(POSIX_SH === null || process.platform === 'darwin')('the owned-process scan with a process whose environ read ends its reader', () => {
  const sh = POSIX_SH!
  const scanCall = 'grep -lzxF -e "$tg_needle"'
  const leafCall = 'cat "$1"'

  const startSleeper = async (env: NodeJS.ProcessEnv): Promise<{ pid: string; kill: () => void }> => {
    const child = spawn(sh, ['-c', 'echo $$; exec sleep 30'], { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true, env })
    const pid = await new Promise<string>((resolve, reject) => {
      child.once('error', reject)
      child.stdout.once('data', (chunk: Buffer) => { resolve(chunk.toString().trim()) })
    })
    expect(pid, 'the child printed no pid').toMatch(/^[1-9]\d*$/)
    return { pid, kill: () => { if (child.exitCode === null && child.signalCode === null) child.kill() } }
  }

  // The stub grep ends its parent (the shell or subshell that started it) when the named pid's environ is on its command line, and is the real grep otherwise.
  const withBadReader = (dir: string, badPid: string): string => {
    const realGrep = spawnSync(sh, ['-c', 'command -v grep'], { encoding: 'utf8', windowsHide: true }).stdout.trim()
    expect(realGrep, 'no grep on the shell path').not.toBe('')
    const stub = path.join(dir, 'grep').replace(/\\/g, '/')
    fs.writeFileSync(stub, ['#!/bin/sh', 'for a in "$@"; do', `  case $a in */${badPid}/environ) kill -KILL $PPID; exit 137 ;; esac`, 'done', `exec "${realGrep}" "$@"`, ''].join('\n'))
    fs.chmodSync(stub, 0o755)
    expect(REAP_SCRIPT.includes(scanCall), 'the reap script no longer scans with this grep call').toBe(true)
    const realCat = spawnSync(sh, ['-c', 'command -v cat'], { encoding: 'utf8', windowsHide: true }).stdout.trim()
    const catStub = path.join(dir, 'cat').replace(/\\/g, '/')
    fs.writeFileSync(catStub, ['#!/bin/sh', `case $1 in */${badPid}/environ) kill -KILL $PPID; exit 137 ;; esac`, `exec "${realCat}" "$@"`, ''].join('\n'))
    fs.chmodSync(catStub, 0o755)
    expect(REAP_SCRIPT.includes(leafCall), 'the reap script no longer reads a single environ with this call').toBe(true)
    return REAP_SCRIPT.replaceAll(scanCall, () => `"${stub}" -lzxF -e "$tg_needle"`).replace(leafCall, () => `"${catStub}" "$1"`)
  }

  // Provenance: HAND-DERIVED, the stub stands in for the unexplained death of 2026-12-30 (14 rows red at once, the reap shell ended with status 256 on step owned-scan); it ends the reader of one chosen pid's environ, the one fact that run implies. The bystander started before the run began (the run's start is noted as later), so it cannot carry the token.
  it('ends an owned process and reports no failure when the environ read of a bystander ends its reader', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-badreader-'))
    const token = `${process.pid}-${randomBytes(8).toString('hex')}`
    const bystander = await startSleeper({ ...process.env })
    const owned = await startSleeper({ ...process.env, [OWNER_VAR]: token })
    try {
      noteRunStart(token, Date.now() + 10_000)
      const failure = reapOwned(sh, token, withBadReader(dir, bystander.pid))
      expect(failure, 'the reap gave no verdict because one environ read ended its reader').toBeNull()
      expect(probeAlive(sh, `${SH_LIVE}; tg_live ${owned.pid}`), 'the owned process is still running after the reap that returned clean').toBe(false)
      expect(probeAlive(sh, `${SH_LIVE}; tg_live ${bystander.pid}`), 'the reap ended a process that does not carry the token').toBe(true)
    } finally {
      bystander.kill()
      owned.kill()
      reapOwned(sh, token)
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  // Provenance: HAND-DERIVED, from the MSYS2 runtime source (winsup/cygwin/pinfo.cc, _pinfo::environ): a read of another process's environ is a request that process must answer, so it can end its requester; a builtin read in the reap shell would end the shell itself, which every environ read must therefore avoid.
  it('never reads a process environ with a builtin of the reap shell', () => {
    expect(REAP_SCRIPT.includes('$(< '), 'the reap script reads a file with a builtin command substitution').toBe(false)
    expect(REAP_SCRIPT.includes('environ" ]'), 'the reap script tests an environ file in its own shell').toBe(false)
  })

  // Provenance: HAND-DERIVED, the mirror of the row above: the process whose environ read ends its reader is the owned one, so the reap cannot say none is left and must name it by pid and command line instead of reporting clean.
  it('names the process it could not read, with its command line, when that process may be the owned one', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-badreader-'))
    const token = `${process.pid}-${randomBytes(8).toString('hex')}`
    const owned = await startSleeper({ ...process.env, [OWNER_VAR]: token })
    try {
      const failure = reapOwned(sh, token, withBadReader(dir, owned.pid))
      expect(failure, 'the reap said all clean with an unreadable process that may be ours').not.toBeNull()
      expect(failure, 'the verdict names the unreadable process').toContain(owned.pid)
      expect(failure, 'the verdict carries its command line').toContain('sleep')
      expect(probeAlive(sh, `${SH_LIVE}; tg_live ${owned.pid}`), 'the unreadable process is still there to be named').toBe(true)
    } finally {
      owned.kill()
      expect(reapOwned(sh, token), 'the plain reap ends what the row left').toBeNull()
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})
