/** `token-goat doctor --probe <harness>`: start the harness headless on one real prompt with a probe nonce set, then read back which of token-goat's context hooks fired and whether what they said reached the model. The hook half is src/probe_marker.ts. Only harnesses whose headless mode has been run against this code are listed; each costs one prompt on the user's own account. */
import { randomBytes } from 'node:crypto'
import { readdirSync, rmSync } from 'node:fs'
import path from 'node:path'
import { BRIDGE_CAPABILITY_MATRIX } from './bridges_status.js'
import { JETBRAINS_NOT_WIRED_MESSAGE } from './bridges/jetbrains_install.js'
import type { HarnessName } from './bridges/types.js'
import { displaySafeText } from './paths.js'
import { resolveOnPath, spawnCommandFor } from './process_util.js'
import { spawnOwned, type OwnedChild } from './process_tree.js'
import { PROBE_EVENT_TAGS, PROBE_NONCE_ENV, probeDir } from './probe_marker.js'
import { HOOK_PROBE_ENV } from './stats.js'
import type { HookEventName } from './types.js'

/** The prompt every probe sends. No quote, `%`, `!`, `^`, `&`, `|`, `<` or `>`, so it passes through cmd.exe unchanged when the harness is a `.cmd` shim. */
export const PROBE_PROMPT = 'Reply with every line of your context that begins with token-goat probe marker, copied exactly, one per line. If there are none, reply NONE.'

/** How each probeable harness runs one prompt headless. Each invocation was run against the probe marker on claude 2.1.284, codex-cli 0.158.0 and Copilot CLI 1.0.88; the same subcommand and `-p` shape, given a different prompt, was only seen accepted (it reached the login or trust check, not an argument error) on claude 2.1.296, codex-cli 0.159.3 and Copilot CLI 1.0.95, and the marker run was not repeated there. Copilot gets no `--allow-all-tools`: the prompt needs no tool, and a diagnostic has no business granting the model every tool in the user's project. */
export const PROBE_COMMANDS: Readonly<Partial<Record<HarnessName, { readonly bin: string; readonly args: readonly string[] }>>> = {
  claudecode: { bin: 'claude', args: ['-p', PROBE_PROMPT] },
  codex: { bin: 'codex', args: ['exec', PROBE_PROMPT] },
  copilot_cli: { bin: 'copilot', args: ['-p', PROBE_PROMPT] },
}

/** Hosts that run inside an editor and have no headless mode to send one prompt through, so `doctor --probe` cannot drive them. Exit code 3 names this case apart from 1 (a hook is at fault) and 2 (the harness failed before its model replied). */
export const IDE_HOSTS_WITHOUT_PROBE: ReadonlySet<string> = new Set(['vscode', 'visualstudio', 'jetbrains'])
export const NO_HEADLESS_PROBE_EXIT_CODE = 3

/** The stderr line for `doctor --probe` on a host that runs inside an editor and has no headless mode. */
export function noHeadlessProbeMessage(host: string): string {
  const base = `${host} has no headless mode, so doctor --probe cannot send it a prompt; run token-goat doctor to check its install and hooks`
  return host === 'jetbrains' ? `${base}. ${JETBRAINS_NOT_WIRED_MESSAGE}` : base
}

/** `message` with each spelling of the resolved binary path replaced by `<harness>`; on Windows the match ignores case and slash direction and must end at a path-segment boundary, since `C:/x/Claude.exe` and `c:\x\claude.exe` name one file. */
export function hideResolvedPath(message: string, resolved: string): string {
  if (resolved === '') return message
  if (process.platform !== 'win32') return message.split(resolved).join('<harness>')
  const fold = (text: string): string => text.replaceAll('\\', '/').toLowerCase()
  const haystack = fold(message)
  const needle = fold(resolved)
  if (haystack.length !== message.length || needle.length !== resolved.length) return message.split(resolved).join('<harness>')
  let out = ''
  let from = 0
  for (let at = haystack.indexOf(needle); at !== -1; at = haystack.indexOf(needle, Math.max(from, at + 1))) {
    if (/[a-z0-9._-]/.test(haystack[at + needle.length] ?? '')) continue
    out += message.slice(from, at) + '<harness>'
    from = at + needle.length
  }
  return out + message.slice(from)
}

export function isProbeHarness(name: string): name is HarnessName {
  return Object.prototype.hasOwnProperty.call(PROBE_COMMANDS, name)
}

/** Variables that would make the hooks the child runs take themselves for a different harness than the one being probed. A probe started from inside Claude Code inherits its markers, and detectHarness() checks those ahead of codex's. */
const MISLEADING_ENV = ['TOKEN_GOAT_HARNESS_OVERRIDE', 'CLAUDE_CODE_SESSION_ID', 'CLAUDE_CODE_VERSION', 'CLAUDE_CODE_ENTRYPOINT', 'CLAUDECODE', 'CODEX_SESSION_ID', 'CODEX_SESSION']

const PROBE_TIMEOUT_MS = 240_000

export type ProbeEventResult = 'reached' | 'fired_not_delivered' | 'not_fired' | 'not_wired' | 'inconclusive'
export type ProbeRunStatus = 'ok' | 'not_installed' | 'timeout' | 'failed' | 'spawn_failed'

export interface ProbeReport {
  readonly harness: HarnessName
  readonly command: string
  readonly status: ProbeRunStatus
  readonly exitCode: number | null
  readonly events: ReadonlyArray<{ readonly event: HookEventName; readonly result: ProbeEventResult }>
  /** The last lines of stderr, when the run did not finish cleanly. */
  readonly detail?: string
  /** The captured harness-side cause found anywhere in the run's output, which `detail` (its last lines) may not show. */
  readonly knownCause?: { readonly cause: string; readonly remedy: string } | null
}

/** Whether a failed run still carried a model reply: the prompt asks for marker lines or `NONE`, so the reply holds the nonce or the word NONE. Non-empty stdout is not enough: claude -p was captured printing `Not logged in · Please run /login` on stdout with exit 1. */
function modelReplied(stdout: string, nonce: string): boolean {
  return stdout.includes(nonce) || /\bNONE\b/.test(stdout)
}

/** One event's verdict. The marker is matched as a substring rather than a line: Copilot CLI 1.0.88 was captured echoing `<nonce>-S` with a timestamp run straight onto it, and the nonce is random, so a substring cannot match by accident. `modelReplied` false means the run failed with nothing on stdout, so a wired event that left no marker is `inconclusive` rather than blamed on the hook. */
export function classifyProbeEvent(opts: { wired: boolean; nonce: string; tag: string; stdout: string; receipts: ReadonlySet<string>; modelReplied: boolean }): ProbeEventResult {
  if (!opts.wired) return 'not_wired'
  if (!opts.modelReplied) return 'inconclusive'
  if (opts.stdout.includes(`${opts.nonce}-${opts.tag}`)) return 'reached'
  return opts.receipts.has(opts.tag) ? 'fired_not_delivered' : 'not_fired'
}

/** The child's environment: the caller's, minus {@link MISLEADING_ENV} and a `TERM_PROGRAM` Claude Code set, plus the nonce and the flag that keeps the probe's own hook calls out of `stats`. */
export function probeEnv(nonce: string, env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const child: NodeJS.ProcessEnv = { ...env }
  for (const key of MISLEADING_ENV) delete child[key]
  if (child['TERM_PROGRAM'] === 'claude-code') delete child['TERM_PROGRAM']
  child[PROBE_NONCE_ENV] = nonce
  child[HOOK_PROBE_ENV] = '1'
  return child
}

function receiptTags(nonce: string): Set<string> {
  const tags = new Set<string>()
  try {
    for (const name of readdirSync(probeDir())) {
      if (name.startsWith(`${nonce}.`)) tags.add(name.slice(nonce.length + 1))
    }
  } catch {
    // no probe directory: nothing fired
  }
  return tags
}

function removeReceipts(nonce: string): void {
  for (const tag of receiptTags(nonce)) rmSync(path.join(probeDir(), `${nonce}.${tag}`), { force: true })
}

function tail(text: string): string {
  return text.trim().split(/\r?\n/).slice(-5).join('\n')
}

// The codes spawnSync reports when the binary cannot be launched at all (EFTYPE is what Windows gives a file that is not an executable); anything else, such as ENOBUFS, means the harness ran. The code alone is the detail: the error message names the resolved binary path.
const START_ERROR_CODES: ReadonlySet<string> = new Set(['ENOENT', 'EACCES', 'EPERM', 'EINVAL', 'EFTYPE', 'ENOEXEC', 'ENOTDIR'])

const PROBE_MAX_OUTPUT_BYTES = 1024 * 1024

interface ProbeRun {
  status: number | null
  stdout: string
  stderr: string
  error?: NodeJS.ErrnoException
}

/** Run the harness as an owned child, so a time-out, an output overflow or this process ending takes its whole process tree down, not only the shell shim or launcher at its root. */
function runOwnedHarness(resolved: string, args: readonly string[], opts: { cwd: string; env: NodeJS.ProcessEnv; timeoutMs: number }): Promise<ProbeRun> {
  const command = spawnCommandFor(resolved, args)
  return new Promise<ProbeRun>((resolve) => {
    let owned: OwnedChild
    try {
      owned = spawnOwned(command.file, command.args, { cwd: opts.cwd, env: opts.env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], ...(command.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}) })
    } catch (err) {
      resolve({ status: null, stdout: '', stderr: '', error: err as NodeJS.ErrnoException })
      return
    }
    const { child } = owned
    const out: Buffer[] = []
    const err: Buffer[] = []
    let bytes = 0
    let cause: 'ETIMEDOUT' | 'ENOBUFS' | undefined
    let settled = false
    const settle = (run: ProbeRun): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      child.stdout?.destroy()
      child.stderr?.destroy()
      owned.release()
      resolve(run)
    }
    const stop = (why: 'ETIMEDOUT' | 'ENOBUFS'): void => {
      if (cause !== undefined || settled) return
      cause = why
      owned.kill()
    }
    const timer = setTimeout(() => stop('ETIMEDOUT'), opts.timeoutMs)
    const collect = (into: Buffer[]) => (chunk: Buffer): void => {
      if (cause !== undefined) return
      bytes += chunk.length
      into.push(chunk)
      if (bytes > PROBE_MAX_OUTPUT_BYTES) stop('ENOBUFS')
    }
    child.stdout?.on('data', collect(out))
    child.stderr?.on('data', collect(err))
    child.once('error', (e: NodeJS.ErrnoException) => {
      if (child.pid === undefined) settle({ status: null, stdout: '', stderr: '', error: e })
    })
    child.once('close', (code) => {
      const failure = cause === undefined ? undefined : Object.assign(new Error(`spawn ${cause}`), { code: cause })
      owned.endLeftovers()
      settle({ status: code, stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8'), ...(failure === undefined ? {} : { error: failure }) })
    })
  })
}

/** Run the probe for `harness` in `cwd`. `resolve` is the PATH lookup, a parameter only so a test can name a stand-in harness; everything after it (the spawn, the hooks the child runs, the receipt directory) is the shipping path. */
export async function runProbe(harness: HarnessName, opts: { cwd?: string; resolve?: (bin: string) => string | null; timeoutMs?: number } = {}): Promise<ProbeReport> {
  const spec = PROBE_COMMANDS[harness]
  if (spec === undefined) throw new Error(`no headless probe for ${harness}; supported: ${Object.keys(PROBE_COMMANDS).join(', ')}`)
  const command = `${spec.bin} ${spec.args[0] ?? ''} "<probe prompt>"`
  const implemented = BRIDGE_CAPABILITY_MATRIX.find((r) => r.harness === harness)?.implemented ?? new Set<HookEventName>()
  const probed = Object.keys(PROBE_EVENT_TAGS) as HookEventName[]
  const resolved = (opts.resolve ?? resolveOnPath)(spec.bin)
  if (resolved === null) {
    return { harness, command, status: 'not_installed', exitCode: null, events: probed.map((event) => ({ event, result: implemented.has(event) ? 'not_fired' : 'not_wired' })) }
  }
  const nonce = randomBytes(10).toString('hex')
  try {
    const run = await runOwnedHarness(resolved, spec.args, { cwd: opts.cwd ?? process.cwd(), env: probeEnv(nonce), timeoutMs: opts.timeoutMs ?? PROBE_TIMEOUT_MS })
    const stdout = run.stdout ?? ''
    const receipts = receiptTags(nonce)
    const timedOut = (run.error as NodeJS.ErrnoException | undefined)?.code === 'ETIMEDOUT'
    const status: ProbeRunStatus = timedOut ? 'timeout' : run.status === 0 ? 'ok' : 'failed'
    const output = `${run.stderr ?? ''}\n${stdout}`.trim()
    const detail = tail(output || hideResolvedPath(run.error?.message ?? '', resolved))
    const startError = (run.error as NodeJS.ErrnoException | undefined)?.code
    const spawnError = startError !== undefined && START_ERROR_CODES.has(startError) ? startError : undefined
    if (spawnError !== undefined) return { harness, command, status: 'spawn_failed', exitCode: null, events: probed.map((event) => ({ event, result: implemented.has(event) ? 'not_fired' : 'not_wired' })), detail: spawnError }
    const knownCause = probeCause(output)
    // A clean exit with an empty stdout is still judged on its receipts: that is the hook-ran-but-nothing-came-back case the probe exists to catch. A failed run is set aside only when its output names a captured harness-side cause; a timeout, or a failure with no such text, may be a hook that hung or blocked the prompt, so it is judged.
    const replied = status === 'ok' || modelReplied(stdout, nonce) || status === 'timeout' || knownCause === null
    const events = probed.map((event) => ({ event, result: classifyProbeEvent({ wired: implemented.has(event), nonce, tag: PROBE_EVENT_TAGS[event] ?? '', stdout, receipts, modelReplied: replied }) }))
    const report: ProbeReport = { harness, command, status, exitCode: run.status, events }
    return status === 'ok' ? report : { ...report, detail, knownCause }
  } finally {
    removeReceipts(nonce)
  }
}

const RESULT_TEXT: Record<ProbeEventResult, string> = {
  reached: 'reached the model',
  fired_not_delivered: 'hook ran, but the model never saw its output',
  not_fired: 'hook did not run',
  not_wired: 'not wired for this harness',
  inconclusive: 'not judged: the harness never produced a model reply',
}

export type ProbeVerdict = 'pass' | 'fail' | 'inconclusive'

/** Pass when the run finished and every wired event reached the model; inconclusive when the harness failed before the model replied, so no hook can be blamed; fail otherwise. */
export function probeVerdict(report: ProbeReport): ProbeVerdict {
  if (report.events.some((e) => e.result === 'inconclusive')) return 'inconclusive'
  if (report.status !== 'ok') return 'fail'
  return report.events.every((e) => e.result === 'reached' || e.result === 'not_wired') ? 'pass' : 'fail'
}

export function probePassed(report: ProbeReport): boolean {
  return probeVerdict(report) === 'pass'
}

/** Why a harness failed before its model replied, matched in order against the whole of its output. Each pattern is anchored to the start of a line and to the wording of one captured run (the fixture named beside it, tests/fixtures/doctor_probe, PROVENANCE.tsv), so a failing hook's own `unknown option` message echoed mid-line by the harness is not read as the harness rejecting a flag; a rate-limit or HTTP-status pattern is left out until one is captured. */
const PROBE_CAUSES: ReadonlyArray<{ readonly re: RegExp; readonly cause: string; readonly remedy: string }> = [
  // codex_untrusted_directory.stderr
  { re: /^Not inside a trusted directory and --skip-git-repo-check was not specified\./m, cause: 'the harness refused to run in an untrusted directory', remedy: 'run the probe from a git repository or a directory the harness trusts' },
  // claude_unknown_option.stderr and codex_unexpected_argument.stderr
  { re: /^error: (?:unknown option|unexpected argument) '/m, cause: 'the harness rejected a command-line flag', remedy: 'its CLI changed; update token-goat, or report the harness version' },
  // copilot_access_denied.stderr
  { re: /^Error: Access denied by policy settings/m, cause: 'the account or its organization policy denied the harness', remedy: 'check the Copilot access and policy settings of the signed-in account' },
  // claude_not_logged_in.stdout and copilot_no_authentication.stderr
  { re: /^(?:Not logged in · Please run \/login|Error: No authentication information found\.)/m, cause: 'the harness is not logged in', remedy: 'sign in to the harness, then run the probe again' },
]

/** The first known cause in a failed run's output, or null when none matches. */
export function probeCause(detail: string): { readonly cause: string; readonly remedy: string } | null {
  const hit = PROBE_CAUSES.find((c) => c.re.test(detail))
  return hit === undefined ? null : { cause: hit.cause, remedy: hit.remedy }
}

export function formatProbeReport(report: ProbeReport): string {
  const lines = [`Probe: ${report.command} (one real prompt on your account)`]

  const inconclusive = probeVerdict(report) === 'inconclusive'
  const mark = inconclusive ? '[WARN]' : '[FAIL]'
  if (report.status === 'not_installed') lines.push(`  [FAIL] ${PROBE_COMMANDS[report.harness]?.bin ?? report.harness} is not on PATH`)
  else if (report.status === 'timeout') lines.push(`  ${mark} the harness did not finish in time`)
  else if (report.status === 'spawn_failed') lines.push(displaySafeText(`  [FAIL] the harness could not be started: ${report.detail ?? 'unknown error'}`))
  else if (report.status === 'failed') lines.push(`  ${mark} the harness exited with code ${report.exitCode ?? 'unknown'}`)
  if (inconclusive) {
    const known = report.knownCause !== undefined ? report.knownCause : probeCause(report.detail ?? '')
    // The table's own text, never the harness output the lookup matched against; displaySafeText keeps the sink guard's rule uniform.
    lines.push(displaySafeText(known === null ? '  Probe inconclusive: the harness failed before the model replied; see its output below' : `  Probe inconclusive: ${known.cause}. ${known.remedy}`))
  }

  if (report.status !== 'not_installed' && report.status !== 'spawn_failed') {
    for (const e of report.events) {
      const eventMark = e.result === 'reached' ? '[OK]  ' : e.result === 'not_wired' ? '[--]  ' : e.result === 'inconclusive' ? '[??]  ' : '[FAIL]'
      lines.push(`  ${eventMark} ${e.event.padEnd(19)} ${RESULT_TEXT[e.result]}`)
    }
  }
  // The harness's stderr: its text, not token-goat's, so it is escaped before it lands in a report that also reaches the model as an MCP tool result.
  if (report.status !== 'spawn_failed' && report.detail !== undefined && report.detail !== '') lines.push(...displaySafeText(report.detail).split('\n').map((l) => `         ${l}`))
  return lines.join('\n')
}
