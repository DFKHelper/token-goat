#!/usr/bin/env node
// Runs test files with the temp folder reached through a link (a junction on Windows, a symlink elsewhere), the way a macOS /var alias, a linked home or a short Windows name reaches it on a user's machine. Usage: node scripts/test-linked-temp.mjs [FILE...] [--max-workers N] [--print-env]. With no file it runs the test files changed since origin/main. --print-env makes the link, prints the temp folder a test would see and whether it differs from its real path, removes the link, and runs no test. The exit code is vitest's.
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync, rmdirSync, symlinkSync, unlinkSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { isMainModule } from './is-main-module.mjs'

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const TEST_FILE = /^tests\/.+\.test\.[cm]?[jt]sx?$/

/** @param {string[]} argv @returns {{files: string[], maxWorkers: number, printEnv: boolean}} */
export function parseArgs(argv) {
  const files = []
  let maxWorkers = 2
  let printEnv = false
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--print-env') printEnv = true
    else if (a === '--max-workers') maxWorkers = Number(argv[++i])
    else files.push(a)
  }
  if (!Number.isInteger(maxWorkers) || maxWorkers < 1) throw new Error('--max-workers needs a positive whole number')
  return { files, maxWorkers, printEnv }
}

/** @returns {string[]} the existing test files changed since origin/main (committed, staged, unstaged and untracked), with forward slashes */
export function changedTestFiles() {
  const run = (args) => spawnSync('git', args, { cwd: REPO, encoding: 'utf8', timeout: 30000, killSignal: 'SIGKILL' })
  const names = new Set()
  const base = run(['merge-base', 'origin/main', 'HEAD'])
  const from = base.status === 0 ? base.stdout.trim() : 'origin/main'
  for (const args of [['diff', '--name-only', `${from}`], ['ls-files', '--others', '--exclude-standard']]) {
    const res = run(args)
    if (res.status !== 0) throw new Error(`git ${args[0]} failed: ${res.stderr}`)
    for (const line of res.stdout.split('\n')) if (TEST_FILE.test(line.trim()) && existsSync(path.join(REPO, line.trim()))) names.add(line.trim())
  }
  return [...names].sort()
}

/** Makes a fresh folder holding a link to a real temp folder. @returns {{real: string, link: string, holder: string, remove: () => void}} remove() unlinks the link first and then removes the two empty folders it made, never anything inside the link. */
export function makeLinkedTemp() {
  const holder = mkdtempSync(path.join(os.tmpdir(), 'tg-linked-temp-'))
  const real = path.join(holder, 'real')
  const link = path.join(holder, 'link')
  mkdirSync(real)
  symlinkSync(real, link, process.platform === 'win32' ? 'junction' : 'dir')
  return {
    real,
    link,
    holder,
    remove() {
      try {
        if (lstatSync(link).isSymbolicLink() || process.platform === 'win32') unlinkSync(link)
      } catch {
        // already gone
      }
      // The link is gone by now, so the real folder is a plain folder this script made and holds only what the run wrote into it.
      try {
        if (!existsSync(link)) rmSync(real, { recursive: true, force: true })
        rmdirSync(holder)
      } catch {
        // in use or gone: left for the OS temp cleanup
      }
    },
  }
}

/** Ends a child and everything it started. @param {import('node:child_process').ChildProcess} child */
function killTree(child) {
  if (child.pid === undefined || child.exitCode !== null) return
  if (process.platform === 'win32') spawnSync('taskkill', ['/T', '/F', '/PID', String(child.pid)], { timeout: 30000, killSignal: 'SIGKILL', windowsHide: true })
  else {
    try {
      process.kill(-child.pid, 'SIGKILL')
    } catch {
      child.kill('SIGKILL')
    }
  }
}

/** @param {string[]} argv @returns {Promise<number>} the exit code to leave with */
export async function main(argv) {
  const { files, maxWorkers, printEnv } = parseArgs(argv)
  const linked = makeLinkedTemp()
  let child
  const stop = () => {
    if (child) killTree(child)
    linked.remove()
  }
  const onSignal = (code) => () => {
    stop()
    process.exit(code)
  }
  process.on('SIGINT', onSignal(130))
  process.on('SIGTERM', onSignal(143))
  process.on('SIGHUP', onSignal(129))
  try {
    if (printEnv) {
      console.log(`temp=${linked.link}`)
      console.log(`real=${realpathSync(linked.link)}`)
      console.log(`linked=${realpathSync(linked.link) !== linked.link}`)
      return 0
    }
    const targets = files.length > 0 ? files : changedTestFiles()
    if (targets.length === 0) {
      console.log('test-linked-temp: no changed test file to run')
      return 0
    }
    const env = { ...process.env, TMP: linked.link, TEMP: linked.link, TMPDIR: linked.link }
    const vitest = path.join(REPO, 'node_modules', 'vitest', 'vitest.mjs')
    // owner: this script; dies when vitest exits or on INT, TERM or HUP, which end its whole tree through killTree.
    child = spawn(process.execPath, [vitest, 'run', `--maxWorkers=${maxWorkers}`, ...targets], { cwd: REPO, env, stdio: 'inherit', detached: process.platform !== 'win32', windowsHide: true })
    return await new Promise((resolve) => {
      child.on('error', () => resolve(1))
      child.on('exit', (code, signal) => resolve(code ?? (signal ? 1 : 0)))
    })
  } finally {
    stop()
  }
}

if (isMainModule(import.meta.url)) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (error) => {
      console.error(`test-linked-temp: ${error instanceof Error ? error.message : String(error)}`)
      process.exit(1)
    },
  )
}
