/** Hermes Agent hook shim source and its command builder. */
import { ARGV_GUARD_MARKER } from '../hook_guard.js'
import { nativeHookBinary, nativeHookCommandLine, nativeHookExecParts } from '../native_hook.js'
import { installEntryPath, installNodePath, quotePosixShellWord } from '../process_util.js'
import { hookCommandFor } from '../util.js'
import { shimFailOpen, SHIM_RESOLVE_ENTRY } from './shim_fail_open.js'
import { SHIM_REQUIRES } from './shim_common.js'

// Child timeout for the shim's token-goat run; shim and plugin each spawn it directly, so timeouts never nest.
export const HERMES_SHIM_TIMEOUT_MS = 12_000

/** Node source for the Hermes Agent hook shim. Hermes passes its event name as argv[2]; the shim maps it to a token-goat event, forwards the payload to `token-goat hook <event>` with TOKEN_GOAT_HARNESS_OVERRIDE=hermes, and answers in Hermes's contract. A second copy of the translation lives in src/bridges/hermes_hooks.ts; tests/hermes_hooks.test.ts pins both. */
export const HERMES_HOOK_SCRIPT = `#!/usr/bin/env node
// token-goat Hermes Agent hook shim. A deny is exit 2 with block JSON on stdout and the reason on stderr; a rewrite is a modify directive on stdout; anything else is silence.
'use strict'
const fs = require('node:fs')
${SHIM_REQUIRES}

${SHIM_RESOLVE_ENTRY}

${shimFailOpen(`''`)}

// Hermes event -> token-goat event; token-goat names map to themselves. pre_llm_call answers a context object.
const EVENTS = { pre_tool_call: 'pre_tool_use', pre_llm_call: 'user_prompt_submit', pre_tool_use: 'pre_tool_use', user_prompt_submit: 'user_prompt_submit' }
// Hermes tool_input key -> token-goat key, per tool; reversed when a rewrite comes back. Keep in step with hermes_hooks.ts.
const KEYS = { read_file: { path: 'file_path' }, patch: { path: 'file_path' }, write_file: { path: 'file_path' }, search_files: { file_glob: 'glob' } }
const SHIM_FALLBACK_TIMEOUT_MS = ${HERMES_SHIM_TIMEOUT_MS}
const SHIM_MAX_BUFFER_BYTES = 32 * 1024 * 1024

function isObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parseObject(text) {
  try {
    const parsed = JSON.parse(text)
    return isObject(parsed) ? parsed : undefined
  } catch {
    return undefined
  }
}

function translate(event, tool, stdout) {
  const none = { exit: 0, stdout: '' }
  const parsed = parseObject(stdout)
  if (!parsed) return none
  const hso = isObject(parsed.hookSpecificOutput) ? parsed.hookSpecificOutput : {}
  if (event === 'user_prompt_submit') {
    const context = hso.additionalContext
    return typeof context === 'string' && context.trim() !== '' ? { exit: 0, stdout: JSON.stringify({ context }) } : none
  }
  if (event !== 'pre_tool_use') return none
  let reason
  if (parsed.decision === 'block') reason = parsed.reason
  else if (hso.permissionDecision === 'deny') reason = hso.permissionDecisionReason
  if (typeof reason === 'string' && reason !== '') return { exit: 2, stdout: JSON.stringify({ action: 'block', message: reason }), reason }
  if (isObject(hso.updatedInput)) {
    const from = Object.prototype.hasOwnProperty.call(KEYS, tool) ? KEYS[tool] : {}
    const back = Object.fromEntries(Object.entries(from).map(([key, to]) => [to, key]))
    const args = Object.fromEntries(Object.entries(hso.updatedInput).map(([key, value]) => [Object.prototype.hasOwnProperty.call(back, key) ? back[key] : key, value]))
    return { exit: 0, stdout: JSON.stringify({ action: 'modify', args }) }
  }
  return none
}

function main() {
  const argEvent = process.argv[2] || ''
  if (!Object.prototype.hasOwnProperty.call(EVENTS, argEvent)) return
  const tgEvent = EVENTS[argEvent]
  const input = fs.readFileSync(0, 'utf8')
  const payload = parseObject(input)
  // A pre_llm_call keeps its user message under extra.user_message; relay normalization reads a prompt key only.
  const prompted = payload && payload.hook_event_name === 'pre_llm_call' && isObject(payload.extra) && typeof payload.extra.user_message === 'string'
  const forward = prompted ? JSON.stringify(Object.assign({}, payload, { prompt: payload.extra.user_message })) : input
  const env = Object.assign({}, process.env, { TOKEN_GOAT_HARNESS_OVERRIDE: 'hermes' })
  const entryPath = process.argv[3]
  // No baked entry: fail open with no action. A shell spawn here ran whatever token-goat PATH held, outside the timeout.
  if (!entryPath) {
    console.error('token-goat: this Hermes hook has no token-goat entry baked in; run token-goat install --hermes to fix it')
    return
  }
  const opts = { input: forward, encoding: 'utf8', env, timeout: SHIM_FALLBACK_TIMEOUT_MS, killSignal: 'SIGKILL', maxBuffer: SHIM_MAX_BUFFER_BYTES }
  const res = spawnSync(process.execPath, [entryPath, 'hook', tgEvent], opts)
  if (res.status !== 0 || !res.stdout) return
  const out = translate(tgEvent, payload && payload.tool_name, res.stdout)
  if (out.exit === 2) {
    process.stdout.write(out.stdout)
    process.stderr.write(out.reason)
    process.exitCode = 2
  } else if (out.stdout) {
    process.stdout.write(out.stdout)
  }
}

try {
  main()
} catch {
  // Fail open: write nothing, exit 0. Hermes treats a hook that allows as a pass.
}
`

/** Hook command for `eventArg`: POSIX argv words with the guard marker last; the win32 cmd guard. */
export function hermesHookCommandFor(scriptPath: string, eventArg: string, opts: { sync?: boolean } = {}): string {
  const bin = nativeHookBinary(installEntryPath(), opts)
  if (process.platform === 'win32') {
    const native = nativeHookCommandLine('cmd', bin, 'hermes', scriptPath, eventArg)
    return native ?? hookCommandFor(scriptPath, eventArg)
  }
  // Hermes spawns hook commands with shell=False, so POSIX gets argv words, not a shell line.
  const exec = bin === undefined ? undefined : nativeHookExecParts(bin, 'hermes', scriptPath, eventArg)
  const words = exec === undefined
    ? [installNodePath(), scriptPath, eventArg, installEntryPath() ?? '']
    : [exec.command, ...exec.args]
  return [...words.map(quotePosixShellWord), ARGV_GUARD_MARKER].join(' ')
}
