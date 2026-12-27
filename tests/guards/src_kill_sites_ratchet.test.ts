// tg-no-regex-preload
/** Ratchet on the kill sites in src/. Every kill should go through src/process_tree.ts (spawnOwned, its tree kill) or src/resident_process.ts (terminateProcessTree), where the verdict state machine in src/kill_verdict.ts judges the target. A kill written anywhere else skips that judgement and can end a process that the pid no longer belongs to. This scan counts, per src file, the lines that hold a kill by shape: a process.kill with a signal other than 0 (or none) reached through a process alias or a destructured kill; a `.kill(` on anything that is not the process object (a child handle); a taskkill program or its `/PID` argv flag; a kill command line (`kill -9`, `kill --`, `kill $pid`). A signal-0 probe, a comment and prose do not count. Each file is pinned to its exact count, so a rise fails with the file and line and a fall fails until the pin is lowered in the same commit. Provenance: HAND-DERIVED from the shapes above; the pins are read off the tree on 2026-11-29. What the scan cannot see: a kill held in a variable or called through a helper (terminateProcessTree and killProcessTree are sanctioned routes and are not counted), a process object passed as a value, and a kill command assembled from parts. */
// Blind spots accepted: a kill in a variable or built from parts; Stop-Process message text (cli_doctor_process.ts:76).
import * as fs from 'node:fs'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

import { pinnedPopulation } from './population.js'
import { codeHalf, type CodeHalf } from '../helpers/code_half.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.join(HERE, '..', '..')
const SRC_DIR = path.join(ROOT, 'src')

/** The two files whose kills are the sanctioned routes; the ratchet does not count them. */
const EXCLUDED: readonly string[] = ['src/process_tree.ts', 'src/resident_process.ts']

interface Pin {
  /** The kill sites the file holds today. */
  readonly count: number
  /** One line on why each site exists, read from the code. */
  readonly reason: string
}

/** Every src file's pinned kill sites. A file absent here holds none. */
const PINNED: Readonly<Record<string, Pin>> = {
  'src/bash_runner.ts': { count: 3, reason: 'owned.kill() ends a spawned shell tree on timeout (296, 361) and on output overflow (393)' },
  'src/bridges/copilot_session_start.ts': { count: 3, reason: 'embedded helper script kills its own group and root pid on failure (278, 291); shim kills its owner on error (383)' },
  'src/bridges/hermes_plugin.ts': { count: 3, reason: 'hermes_plugin.ts::pluginSource (_reap): the taskkill fallback when no Windows job holds the child (line 117), os.killpg of the POSIX child group (line 119), then proc.kill() of its direct child (line 123)' },
  'src/cli_doctor_harness_perf.ts': { count: 1, reason: 'owned Defender-query child is killed when its timer fires (145)' },
  'src/doctor_probe.ts': { count: 1, reason: 'owned harness child is ended on time-out or output overflow (stop)' },
  'src/cli_structured.ts': { count: 1, reason: 'owned php -l child is ended when its 30 s time limit fires (177)' },
  'src/git_async.ts': { count: 1, reason: 'owned git child is ended on timeout, overflow or abort (61)' },
  'src/graph_commands.ts': { count: 2, reason: 'owned ask backend child is ended on timeout (587) or output overflow (597) through owned.kill()' },
  'src/hook_selftest.ts': { count: 4, reason: 'self-test ends a job tree: taskkill of a live pid (135, 136), group SIGKILL (139), child handle (142)' },
  'src/hook_watchdog.ts': { count: 1, reason: 'watchdog worker SIGKILLs its own process after writing its answer (33)' },
  'src/image_ocr.ts': { count: 1, reason: 'owned OCR child is ended when its result settles in finish() (268)' },
  'src/stray_residents.ts': { count: 2, reason: 'past the deadline a resident group gets SIGKILL (158), or its pid when not a group leader (162)' },
  'src/worker_lifecycle.ts': { count: 1, reason: 'stopWorker signals the worker pid after its identity check, with ESRCH and EPERM handled (280)' },
}

/** One counted line: its 1-based number and its text. */
interface Site {
  readonly line: number
  readonly text: string
}

/** Every `.ts` file under `dir`, as forward-slash paths relative to `rel`. */
function walk(dir: string, rel: string, out: string[]): void {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const childRel = rel === '' ? entry.name : `${rel}/${entry.name}`
    if (entry.isDirectory()) walk(path.join(dir, entry.name), childRel, out)
    else if (entry.name.endsWith('.ts')) out.push(childRel)
  }
}

/** Both halves of a line (see code_half.ts) with the optional-chaining spellings folded; a whole-line comment has neither. */
function halvesOf(line: string): CodeHalf {
  const trimmed = line.trim()
  if (trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*')) return { code: '', text: '', live: '' }
  return codeHalf(line.replace(/\bglobalThis\.process\b/g, 'process').replace(/\?\.\(/g, '(').replace(/\?\./g, '.'))
}

/** The contents of every quoted or template literal on one code line. */
function literalsOf(code: string): string[] {
  return [...code.matchAll(/'((?:[^'\\]|\\.)*)'|"((?:[^"\\]|\\.)*)"|`((?:[^`\\]|\\.)*)`/g)].map((m) => m[1] ?? m[2] ?? m[3] ?? '')
}

/** The top-level arguments of the call whose opening parenthesis is at `open`, read to the line's end at most. */
function argsAt(code: string, open: number): string[] {
  const args: string[] = []
  let depth = 0
  let quote: string | undefined
  let cur = ''
  for (const ch of code.slice(open + 1)) {
    if (quote !== undefined) {
      if (ch === quote) quote = undefined
      cur += ch
      continue
    }
    if (ch === "'" || ch === '"' || ch === '`') quote = ch
    else if (ch === '(' || ch === '[' || ch === '{') depth++
    else if (ch === ')' || ch === ']' || ch === '}') {
      if (depth === 0) break
      depth--
    } else if (ch === ',' && depth === 0) {
      args.push(cur.trim())
      cur = ''
      continue
    }
    cur += ch
  }
  args.push(cur.trim())
  return args
}

/** Names this file binds to the process object: `process` itself, `const p = process`, `const p = require('node:process')`. */
function processNames(source: string): string[] {
  const names = new Set(['process'])
  const bound = /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:process|require\(\s*['"](?:node:)?process['"]\s*\))(?![\w$.(])/g
  for (const m of source.matchAll(bound)) names.add(m[1]!)
  return [...names]
}

/** Local names a file binds to `process.kill` by destructuring: `const { kill } = process`, `const { kill: stop } = process`. */
function killAliases(source: string, procs: readonly string[]): string[] {
  const names = new Set<string>()
  const pattern = new RegExp(String.raw`\b(?:const|let|var)\s*\{([^}]*)\}\s*=\s*(?:${procs.join('|')})(?![\w$.(])`, 'g')
  for (const m of source.matchAll(pattern)) {
    for (const part of m[1]!.split(',')) {
      const alias = /^\s*kill(?:\s*:\s*([A-Za-z_$][\w$]*))?\s*$/.exec(part)
      if (alias !== null) names.add(alias[1] ?? 'kill')
    }
  }
  return [...names]
}

/** True when a signal is sent with a value other than 0: a signal-0 call is a liveness probe, and any other call (signal given or not) is a kill. */
function sendsSignal(code: string, match: RegExpMatchArray): boolean {
  return argsAt(code, match.index! + match[0].length - 1)[1] !== '0'
}

/** True when one code line holds a kill site of any of the five shapes (os.killpg included). */
function isSite(half: CodeHalf, procs: readonly string[], aliases: readonly string[]): boolean {
  const { code, text } = half
  const proc = procs.join('|')
  for (const m of code.matchAll(new RegExp(String.raw`(?:^|[^\w$.])(?:${proc})\.kill\(`, 'g'))) {
    if (sendsSignal(code, m)) return true
  }
  // The code half blanks a bracket key, so it finds the shape; the text half names the key.
  const killKey = new RegExp(String.raw`^(?:^|[^\w$.])(?:${proc})\[\s*(['"])kill\1\s*\]\($`)
  for (const m of code.matchAll(new RegExp(String.raw`(?:^|[^\w$.])(?:${proc})\[\s*(['"])\s*\1\s*\]\(`, 'g'))) {
    if (killKey.test(text.slice(m.index, m.index + m[0].length)) && sendsSignal(code, m)) return true
  }
  if (aliases.length > 0) {
    for (const m of code.matchAll(new RegExp(String.raw`(?:^|[^\w$.])(?:${aliases.join('|')})\(`, 'g'))) {
      if (sendsSignal(code, m)) return true
    }
  }
  for (const m of code.matchAll(/\.kill(\.(?:call|apply|bind))?\(/g)) {
    const receiver = /([A-Za-z_$][\w$]*)$/.exec(code.slice(0, m.index))?.[1]
    if (m[1] !== undefined || receiver === undefined || !procs.includes(receiver)) return true
    // A `process` read off another object (`migrate.process.kill`) is not the global one the direct pattern reads, so it counts when it signals.
    if (code.charAt(m.index - receiver.length - 1) === '.' && sendsSignal(code, m)) return true
  }
  // The Python plugin source is a template string, so os.killpg (which signals a whole process group) is read from the text half.
  if (/(?:^|[^\w$.])os\.killpg\(/.test(text)) return true
  const literals = literalsOf(text)
  if (literals.some((l) => /^taskkill(?:\.exe)?(?:\s+\/|$)/i.test(l) || l === '/PID')) return true
  return literals.some((l) => /(?:^|[;&|(]\s*)(?:\S*\/)?kill(?:\s+(?:-|\$|\d)|$)/.test(l))
}

/** The code left on one line once block comments are cut, and whether a block comment is still open at its end. Quotes are tracked so a `/*` inside a literal opens nothing. */
function outsideBlocks(line: string, inBlock: boolean): { rest: string; open: boolean } {
  let rest = ''
  let open = inBlock
  let quote: string | undefined
  for (let i = 0; i < line.length; i++) {
    const ch = line.charAt(i)
    if (open) {
      if (ch === '*' && line.charAt(i + 1) === '/') {
        open = false
        i++
      }
      continue
    }
    if (quote !== undefined) {
      if (ch === '\\') {
        rest += ch + line.charAt(i + 1)
        i++
        continue
      }
      if (ch === quote) quote = undefined
    } else if (ch === '/' && line.charAt(i + 1) === '*') {
      open = true
      rest += ' '
      i++
      continue
    } else if (ch === '/' && line.charAt(i + 1) === '/') {
      return { rest: rest + line.slice(i), open: false }
    } else if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch
    }
    rest += ch
  }
  return { rest, open }
}

/** The kill sites in one file's source, one entry per line that holds at least one kill shape. */
function killSitesIn(source: string): Site[] {
  const procs = processNames(source)
  const aliases = killAliases(source, procs)
  const sites: Site[] = []
  let open = false
  source.split(/\r?\n/).forEach((raw, i) => {
    const cut = outsideBlocks(raw, open)
    open = cut.open
    const half = halvesOf(cut.rest)
    if (half.code !== '' && isSite(half, procs, aliases)) sites.push({ line: i + 1, text: raw.trim() })
  })
  return sites
}

const items: string[] = []
walk(SRC_DIR, '', items)
const srcPaths = items.map((rel) => `src/${rel}`)

describe('src kill-site ratchet', () => {
  it('holds each src file to its pinned kill-site count, with the file and line of any rise', () => {
    const counted = new Map<string, Site[]>()
    const population = pinnedPopulation({
      what: 'src/**/*.ts files',
      items: srcPaths,
      floor: 500,
      mustInclude: ['src/process_tree.ts', 'src/resident_process.ts', 'src/util.ts', 'src/bash_runner.ts'],
    })
    for (const file of population) {
      if (EXCLUDED.includes(file)) continue
      const sites = killSitesIn(fs.readFileSync(path.join(ROOT, file), 'utf8'))
      if (sites.length > 0) counted.set(file, sites)
    }
    const problems: string[] = []
    for (const file of [...new Set([...Object.keys(PINNED), ...counted.keys()])].sort()) {
      const sites = counted.get(file) ?? []
      const pinned = PINNED[file]?.count ?? 0
      if (sites.length > pinned) {
        problems.push(`rise: ${file} has ${sites.length} kill sites, pinned ${pinned}: ${sites.map((s) => `line ${s.line}: ${s.text}`).join(' | ')}`)
      } else if (sites.length < pinned) {
        problems.push(`fall: ${file} has ${sites.length} kill sites, pinned ${pinned}: lower its pin in this same commit`)
      }
    }
    expect(problems, 'every src file holds exactly its pinned kill sites').toEqual([])
  })

  it('gives every pin a positive count and a one-line reason', () => {
    for (const [file, pin] of Object.entries(PINNED)) {
      expect(Number.isInteger(pin.count) && pin.count > 0, `${file} pin count`).toBe(true)
      expect(pin.reason.length > 0 && !pin.reason.includes('\n'), `${file} pin reason`).toBe(true)
    }
  })

  it('counts each kill shape once per line and skips probes, comments and prose', () => {
    // Provenance: HAND-DERIVED from the four shapes; the planted lines are written from the rule, not from the matcher.
    const PROC = 'process'
    const bad = [
      `${PROC}.kill(pid, 'SIGTERM')`,
      `${PROC}.kill(pid)`,
      `${PROC}['kill'](pid, 'SIGKILL')`,
      'child.kill()',
      "root.kill('SIGKILL')",
      "const bin = 'taskkill.exe'",
      "const argv = ['/T', '/F', '/PID', String(pid)]",
      "const cmd = 'kill -9 ' + pid",
      "const stop = 'kill -- -' + pgid",
    ]
    expect(killSitesIn(bad.join('\n')).map((s) => s.line)).toEqual(bad.map((_, i) => i + 1))
    const good = [
      `${PROC}.kill(pid, 0)`,
      `${PROC}.kill(pid,0)`,
      `/* ${PROC}.kill(pid, 'SIGKILL') */`,
      ` * ${PROC}.kill(pid, 'SIGKILL')`,
      `const x = 1 // ${PROC}.kill(pid, 'SIGKILL')`,
      "const note = 'kill the daemon when it stalls'",
      'const kill = (x: number) => x',
    ]
    expect(killSitesIn(good.join('\n'))).toEqual([])
  })

  it('cuts a trailing comment only outside a literal, so a kill after `//` inside a string still counts', () => {
    // Provenance: HAND-DERIVED from the literal and comment rule; the planted lines are written from the rule, not from the matcher.
    expect(killSitesIn('const msg = "see // docs"; process.kill(pid)').map((s) => s.line)).toEqual([1])
    expect(killSitesIn("const msg = 'see // docs'; process.kill(pid)").map((s) => s.line)).toEqual([1])
    expect(killSitesIn('const t = `a // b`; process.kill(pid)').map((s) => s.line)).toEqual([1])
    expect(killSitesIn('const q = "say \\"//\\""; process.kill(pid)').map((s) => s.line)).toEqual([1])
    expect(killSitesIn('// process.kill(pid)')).toEqual([])
    expect(killSitesIn("const msg = 'see // docs' // process.kill(pid, 'SIGKILL')")).toEqual([])
  })

  it('counts a process kill reached through another object, and a kill command after a shell separator', () => {
    // Provenance: HAND-DERIVED from the shapes above (review F13 and F15); each planted line is written from the rule, not from the matcher.
    expect(killSitesIn("migrate.process.kill(pid,'SIGKILL')").map((s) => s.line), 'migrate.process.kill is a kill site').toEqual([1])
    expect(killSitesIn("sh -c 'sleep 5; kill -9 $pid'").map((s) => s.line), 'a kill after a semicolon in a shell literal').toEqual([1])
    expect(killSitesIn("execSync('echo ok && kill -9 4242')").map((s) => s.line), 'a kill after && in a shell literal').toEqual([1])
    expect(killSitesIn("execSync('echo kill -9')"), 'kill as an argument of echo is not a kill command').toEqual([])
    expect(killSitesIn("migrate.process.kill(pid, 0)"), 'a signal-0 probe through another object is not a kill').toEqual([])
  })

  it('skips every line of a block comment, including interior lines with no leading star', () => {
    // Provenance: HAND-DERIVED from the comment rule (review F14); the planted block is written from the rule, not from the matcher.
    const block = ['/*', "  process.kill(pid, 'SIGKILL')", '*/', "process.kill(pid, 'SIGKILL')"]
    expect(killSitesIn(block.join('\n')).map((s) => s.line), 'only the live kill after the block closes is a site').toEqual([4])
  })
})
