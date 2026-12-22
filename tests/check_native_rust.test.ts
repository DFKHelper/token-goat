/** Lint gate as a child on Windows; fake cargo.cmd records args, no real cargo. Provenance: HAND-DERIVED. */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { chmodSync, closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

import { killIfCommandLine } from './helpers/kill_if_command_line.js'
import { nativeRustTimeoutMs } from '../scripts/check-native-rust.mjs'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const SCRIPT = path.join(ROOT, 'scripts', 'check-native-rust.mjs')

describe('nativeRustTimeoutMs', () => {
  it('reads the step bound from TG_CHECK_NATIVE_RUST_TIMEOUT_MS only when it is a positive integer', () => {
    expect(nativeRustTimeoutMs(120_000, {})).toBe(120_000)
    expect(nativeRustTimeoutMs(120_000, { TG_CHECK_NATIVE_RUST_TIMEOUT_MS: '' })).toBe(120_000)
    expect(nativeRustTimeoutMs(120_000, { TG_CHECK_NATIVE_RUST_TIMEOUT_MS: '0' })).toBe(120_000)
    expect(nativeRustTimeoutMs(120_000, { TG_CHECK_NATIVE_RUST_TIMEOUT_MS: '-1' })).toBe(120_000)
    expect(nativeRustTimeoutMs(120_000, { TG_CHECK_NATIVE_RUST_TIMEOUT_MS: 'NaN' })).toBe(120_000)
    expect(nativeRustTimeoutMs(120_000, { TG_CHECK_NATIVE_RUST_TIMEOUT_MS: '1.5' })).toBe(120_000)
    expect(nativeRustTimeoutMs(120_000, { TG_CHECK_NATIVE_RUST_TIMEOUT_MS: '300' })).toBe(300)
    expect(nativeRustTimeoutMs(120_000, { TG_CHECK_NATIVE_RUST_TIMEOUT_MS: '2147483647' })).toBe(2147483647)
    expect(nativeRustTimeoutMs(120_000, { TG_CHECK_NATIVE_RUST_TIMEOUT_MS: '2147483648' })).toBe(120_000)
  })
})

describe.skipIf(process.platform !== 'win32')('check-native-rust.mjs with only a cargo.cmd on PATH', () => {
  it('runs the fmt and clippy steps through the cmd shim and exits 0', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'tg-native-rust-'))
    try {
      const bin = path.join(root, 'bin')
      mkdirSync(bin)
      const calls = path.join(root, 'calls.txt')
      writeFileSync(path.join(bin, 'cargo.cmd'), ['@echo off', `echo %*>>"${calls}"`, ''].join('\r\n'))
      const env: NodeJS.ProcessEnv = { ...process.env, CARGO_HOME: path.join(root, 'no-cargo-home') }
      for (const key of Object.keys(env)) if (key.toUpperCase() === 'PATH') delete env[key]
      env.PATH = bin
      const r = spawnSync(process.execPath, [SCRIPT], { cwd: ROOT, env, encoding: 'utf8', timeout: 120_000 })
      const out = `${r.stdout}${r.stderr}`
      expect(r.status, out).toBe(0)
      expect(existsSync(calls) ? readFileSync(calls, 'utf8') : '', 'no cargo call reached the cmd shim').toContain('fmt -- --check')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('ends a cargo step that never exits: the bound fails the gate with its message and exit 1', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'tg-native-rust-hang-'))
    // Output goes to a file, not a pipe: a killed shim leaves its node child holding inherited handles.
    const out = openSync(path.join(root, 'out.txt'), 'w')
    const pidFile = path.join(root, 'stub.pid')
    try {
      const bin = path.join(root, 'bin')
      mkdirSync(bin)
      // The stub records its pid, then never answers. Its exit at 20 s is a backstop only a mutant without the bound reaches (exit 3, not 1).
      const stub = path.join(root, 'hang.cjs')
      writeFileSync(stub, "require('node:fs').writeFileSync(process.argv[2], String(process.pid))\nsetInterval(() => {}, 1000)\nsetTimeout(() => process.exit(3), 20_000)\n")
      writeFileSync(path.join(bin, 'cargo.cmd'), ['@echo off', `"${process.execPath}" "${stub}" "${pidFile}"`, ''].join('\r\n'))
      const env: NodeJS.ProcessEnv = { ...process.env, CARGO_HOME: path.join(root, 'no-cargo-home'), TG_CHECK_NATIVE_RUST_TIMEOUT_MS: '3000' }
      for (const key of Object.keys(env)) if (key.toUpperCase() === 'PATH') delete env[key]
      env.PATH = bin
      const r = spawnSync(process.execPath, [SCRIPT], { cwd: ROOT, env, stdio: ['ignore', out, out], timeout: 120_000 })
      const text = readFileSync(path.join(root, 'out.txt'), 'utf8')
      expect(r.status, text).toBe(1)
      expect(text).toContain('cargo fmt did not finish within 3000 ms and was killed')
    } finally {
      // Ends the stub this test started, by the pid it wrote, so the temp dir can be removed on Windows. Cleanup runs even if endStub throws; the closure keeps that throw out of this finally block.
      const endStub = (): void => {
        if (!existsSync(pidFile)) return
        try {
          killIfCommandLine(
            Number(readFileSync(pidFile, 'utf8')),
            (commandLine) => commandLine.includes(path.join(root, 'hang.cjs')),
            { signal: 'SIGKILL', tree: true },
          )
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== 'ESRCH') throw err
        }
      }
      try {
        endStub()
      } finally {
        closeSync(out)
        rmSync(root, { recursive: true, force: true })
      }
    }
  })
})

// One file, two roles: the stub prints the grandchild pid, then both hang past the 15 s safety wait.
const TREE_SOURCE = [
  "const fs = require('node:fs')",
  "const { spawn } = require('node:child_process')",
  'const [, , role, first, second] = process.argv',
  "if (role === 'grandchild') fs.writeFileSync(first, String(process.pid))",
  "else { fs.writeFileSync(first, String(process.pid)); const child = spawn(process.execPath, [__filename, 'grandchild', second], { stdio: 'inherit' }); fs.writeSync(1, 'grandchild ' + child.pid + '\\n') }",
  'setInterval(() => {}, 1000)',
  'setTimeout(() => process.exit(3), 20_000)',
  '',
].join('\n')

describe('check-native-rust.mjs ends the whole cargo tree when a step times out', () => {
  // Only an integer above 1 counts as a pid: an empty file is not one, and 0 signals our own group.
  const readPid = (pidFile: string): number | undefined => {
    if (!existsSync(pidFile)) return undefined
    const text = readFileSync(pidFile, 'utf8')
    if (text.trim() === '') return undefined
    const pid = Number(text)
    return Number.isInteger(pid) && pid > 1 ? pid : undefined
  }
  // Safety deadline only: a wait that times out fails the row; it never decides a pass.
  const SAFETY_MS = 15_000
  const within = <T>(event: Promise<T>): Promise<T | undefined> => {
    let timer: NodeJS.Timeout | undefined
    const deadline = new Promise<undefined>((resolve) => {
      timer = setTimeout(() => resolve(undefined), SAFETY_MS)
    })
    return Promise.race([event, deadline]).finally(() => clearTimeout(timer))
  }
  // Ends a process this row started, by its recorded pid, only while its command line names the tree.
  const endRecorded = (pidFile: string, tree: string): void => {
    const pid = readPid(pidFile)
    if (pid === undefined) return
    try {
      killIfCommandLine(pid, (commandLine) => commandLine.includes(tree), { signal: 'SIGKILL', tree: true })
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ESRCH') throw err
    }
  }

  it('ends the cargo tree on a timeout: no grandchild of the cargo stub survives the bound', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'tg-native-rust-tree-'))
    const stubPidFile = path.join(root, 'stub.pid')
    const grandchildPidFile = path.join(root, 'grandchild.pid')
    const tree = path.join(root, 'cargo-tree.cjs')
    let child: ChildProcess | undefined
    try {
      const bin = path.join(root, 'bin')
      mkdirSync(bin)
      writeFileSync(tree, TREE_SOURCE)
      const launch = `"${process.execPath}" "${tree}" stub "${stubPidFile}" "${grandchildPidFile}"`
      if (process.platform === 'win32') {
        writeFileSync(path.join(bin, 'cargo.cmd'), ['@echo off', launch, ''].join('\r\n'))
      } else {
        writeFileSync(path.join(bin, 'cargo'), ['#!/bin/sh', `exec ${launch}`, ''].join('\n'))
        chmodSync(path.join(bin, 'cargo'), 0o755)
      }
      const env: NodeJS.ProcessEnv = { ...process.env, CARGO_HOME: path.join(root, 'no-cargo-home'), TG_CHECK_NATIVE_RUST_TIMEOUT_MS: '1500' }
      for (const key of Object.keys(env)) if (key.toUpperCase() === 'PATH') delete env[key]
      env.PATH = bin
      // Pipes, not a file: the grandchild inherits them, so the inherited pipe closes only once it has exited.
      const started = spawn(process.execPath, [SCRIPT], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] })
      child = started
      let text = ''
      started.stdout.on('data', (chunk: Buffer) => { text += chunk.toString() })
      started.stderr.on('data', (chunk: Buffer) => { text += chunk.toString() })
      // The pipe closes only after every holder has exited, the grandchild included.
      const closed = await within(new Promise<number | null>((resolve, reject) => {
        started.on('error', reject)
        started.on('close', (code) => resolve(code))
      }))
      expect(closed, `a process the bound should have ended still holds the output pipe\n${text}`).not.toBeUndefined()
      expect(closed, text).toBe(1)
      expect(text).toContain('cargo fmt did not finish within 1500 ms and was killed')
      const grandchild = Number(/grandchild (\d+)/.exec(text)?.[1] ?? 0)
      expect(grandchild, `the stub printed no grandchild pid before the bound fired\n${text}`).toBeGreaterThan(1)
    } finally {
      try {
        // Ends the cargo child this row started by its handle; endRecorded ends the recorded tree.
        if (child !== undefined && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
      } finally {
        try {
          endRecorded(grandchildPidFile, tree)
        } finally {
          try {
            endRecorded(stubPidFile, tree)
          } finally {
            rmSync(root, { recursive: true, force: true })
          }
        }
      }
    }
  })

  // Provenance: HAND-DERIVED. POSIX only. Ruling 388-D: the bound is armed by a starter that fires it only once the stub has printed its pid, so the timeout ends the tree that exists, and the default timer stays covered by the rows above.
  it.skipIf(process.platform === 'win32')('runBounded ends the stub tree its timeout fires for once the stub has printed its pid', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'tg-run-bounded-timer-'))
    const stub = path.join(root, 'stub.cjs')
    const stubPidFile = path.join(root, 'stub.pid')
    const driverFile = path.join(root, 'driver.mjs')
    let driver: ChildProcess | undefined
    try {
      writeFileSync(stub, "require('node:fs').writeFileSync(process.argv[2], String(process.pid))\nprocess.stdout.write('stub\\n')\nsetInterval(() => {}, 1000)\nsetTimeout(() => process.exit(3), 60_000)\n")
      const scriptUrl = new URL('../scripts/check-native-rust.mjs', import.meta.url).href
      writeFileSync(driverFile, [
        "import { existsSync, readFileSync } from 'node:fs'",
        `import { runBounded } from ${JSON.stringify(scriptUrl)}`,
        `const pidFile = ${JSON.stringify(stubPidFile)}`,
        // Fires the bound once the pid file holds the stub's pid: the stub writes it before its readiness line.
        'const startWhenPrinted = (fire) => {',
        '  const poll = setInterval(() => {',
        '    if (existsSync(pidFile) && readFileSync(pidFile, "utf8").length > 0) { clearInterval(poll); fire() }',
        '  }, 20)',
        '  return poll',
        '}',
        `const result = await runBounded(process.execPath, [${JSON.stringify(stub)}, pidFile], { cwd: ${JSON.stringify(root)}, shell: false, timeout: 60_000, startTimer: startWhenPrinted })`,
        'process.stdout.write(`result ${JSON.stringify(result)}\\n`)',
        '',
      ].join('\n'))
      const started = spawn(process.execPath, [driverFile], { stdio: ['ignore', 'pipe', 'ignore'] })
      driver = started
      let text = ''
      started.stdout.on('data', (chunk: Buffer) => {
        text += chunk.toString()
      })
      const closed = within(new Promise<number | null>((resolve, reject) => {
        started.on('error', reject)
        started.on('close', (code) => resolve(code))
      }))
      expect(await closed, `the driver did not exit cleanly\n${text}`).toBe(0)
      expect(text, 'the bound did not end the run as a timeout').toContain('"timedOut":true')
      const stubPid = Number(readFileSync(stubPidFile, 'utf8'))
      let alive = true
      try {
        process.kill(stubPid, 0)
      } catch {
        alive = false
      }
      expect(alive, `the stub (pid ${stubPid}) outlived its timeout`).toBe(false)
    } finally {
      try {
        if (driver !== undefined) driver.kill('SIGKILL')
      } finally {
        try {
          endRecorded(stubPidFile, stub)
        } finally {
          rmSync(root, { recursive: true, force: true })
        }
      }
    }
  })

  // Provenance: HAND-DERIVED. POSIX only: forwarding signals the detached process group.
  it.skipIf(process.platform === 'win32')('runBounded forwards SIGTERM to the tree it started', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'tg-run-bounded-signal-'))
    const stub = path.join(root, 'stub.cjs')
    const stubPidFile = path.join(root, 'stub.pid')
    const driverFile = path.join(root, 'driver.mjs')
    let driver: ChildProcess | undefined
    try {
      writeFileSync(stub, "require('node:fs').writeFileSync(process.argv[2], String(process.pid))\nprocess.stdout.write('stub\\n')\nsetInterval(() => {}, 1000)\nsetTimeout(() => process.exit(3), 60_000)\n")
      const scriptUrl = new URL('../scripts/check-native-rust.mjs', import.meta.url).href
      writeFileSync(driverFile, `import { runBounded } from ${JSON.stringify(scriptUrl)}\nawait runBounded(process.execPath, [${JSON.stringify(stub)}, ${JSON.stringify(stubPidFile)}], { cwd: ${JSON.stringify(root)}, shell: false, timeout: 60_000 })\n`)
      const started = spawn(process.execPath, [driverFile], { stdio: ['ignore', 'pipe', 'ignore'] })
      driver = started
      let text = ''
      const printed = within(new Promise<boolean>((resolve) => {
        started.stdout.on('data', (chunk: Buffer) => {
          text += chunk.toString()
          if (text.includes('stub\n')) resolve(true)
        })
      }))
      // Listeners are attached before the signal is sent, so the close event cannot be missed.
      const closed = within(new Promise<number | null>((resolve, reject) => {
        started.on('error', reject)
        started.on('close', (code) => resolve(code))
      }))
      expect(await printed, `the stub never printed its readiness line\n${text}`).toBe(true)
      started.kill('SIGTERM')
      // The stdout pipe closes only after the stub, which inherited it, has exited with its driver.
      expect(await closed, `the stub outlived its driver after SIGTERM\n${text}`).toBe(143)
    } finally {
      try {
        if (driver !== undefined) driver.kill('SIGKILL')
      } finally {
        try {
          endRecorded(stubPidFile, stub)
        } finally {
          rmSync(root, { recursive: true, force: true })
        }
      }
    }
  })
})
