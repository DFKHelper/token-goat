/** Text fragments shared by the generated harness hook shims. Four bridges ship a Node shim that does the same three things before any harness-specific translation: require the same modules, reject an event name outside the closed `HOOK_EVENTS` set, and reach `token-goat hook <event>` through the same three-step ladder (in-process hook lib, then the baked entry via `process.execPath`, then a PATH-based `shell: true` call). Those parts were byte-identical copies in {@link ../claudecode.ts}, {@link ../codex.ts}, {@link ../grok.ts} and {@link ../kimi.ts}, so a fix to the spawn ladder or the event allowlist had to be applied four times or silently diverge. They live here once and are interpolated into each shim template. What is deliberately NOT here: everything downstream of `stdout`. Each harness has its own response contract and its own fail-open shape (`{}` for Claude Code and Codex, `{"decision":"allow"}` for Grok on `pre_tool_use`, empty stdout for Kimi), and forcing those through one template would be worse than the duplication it removed. Grok also keeps its own `VALID_HOOK_EVENTS`: it genuinely has no `session_start` event. These are fragments of generated JavaScript, not TypeScript. They must stay free of backticks and `${` so they interpolate verbatim. */

/** File name the Claude Code, Codex, Grok and Kimi shims are installed under. `.cjs` rather than `.js` because Node picks a `.js` file's module system from the nearest package.json above it: a `{"type":"module"}` anywhere over the harness config, a home directory set up for ES modules being enough, made the shim an ES module where the `require` it opens with is undefined, and every hook failed before it could print `{}`. */
export const SHIM_FILE = 'token-goat-shim.cjs'

/** The name earlier installs wired. It stays on disk as a {@link legacyShimForwarder} because a harness session started before the upgrade keeps running the hook commands it read at startup. */
export const LEGACY_SHIM_FILE = 'token-goat-shim.js'

/** Written to {@link LEGACY_SHIM_FILE}. A dynamic `import()` loads the `.cjs` shim from either module system, and when even that fails the catch answers `noOp`, whatever the shim itself prints for "no change" on that harness: `{}` for most, nothing at all for Kimi, which reads a bare `{}` on a prompt hook as text to add to the context. */
export function legacyShimForwarder(noOp: '{}' | ''): string {
  const answer = noOp === '' ? '' : `
  try { process.stdout.write('${noOp}') } catch {}`
  return `#!/usr/bin/env node
// Forwards to token-goat-shim.cjs for hook commands wired before the shim was renamed.
import('./token-goat-shim.cjs').catch(() => {${answer}
  process.exitCode = 0
});
`
}

/** The three `require`s every shim opens with. */
export const SHIM_REQUIRES = `const { spawnSync } = require('node:child_process')
const path = require('node:path')
const { pathToFileURL } = require('node:url')`

/** The closed hook-event allowlist, kept in sync with `HOOK_EVENTS` in ../types.ts. */
export const SHIM_VALID_HOOK_EVENTS = `// Keep in sync with HOOK_EVENTS in src/types.ts. eventName is validated against this closed
// set before being concatenated into a shell command string, so a hostile argv (e.g.
// 'pre_tool_use & calc.exe') can never reach the shell parser.
const VALID_HOOK_EVENTS = new Set([
  'pre_tool_use',
  'post_tool_use',
  'notification',
  'stop',
  'pre_compact',
  'post_compact',
  'user_prompt_submit',
  'subagent_stop',
  'subagent_start',
  'session_start',
  'post_tool_use_failure',
])`

export { SHIM_TRY_SERVER } from './shim_try_server.js'

/** Wait for the watchdog's kill; its worker retries `{}` at most 60 times. 1.5 s covers a starved host. */
export const SHIM_WATCHDOG_PARK_MS = 1_500
// Grok's 5 s host timeout bounds it; writing nothing is deliberate, as the worker may have written `{}`.

/** The shim side of the hook watchdog (hook_watchdog.ts): arm after the hook library import unless the shim's own timer already abandoned the call, and claim the one answer before the shim writes anything. Needs `shimAbandoned` from {@link shimFallbackTimeoutConst}; shared by every shim that calls the hook library in process. */
export const SHIM_WATCHDOG = `let shimWatchdog
function shimArmWatchdog(mod) {
  if (typeof mod.armHookWatchdog === 'function') shimWatchdog = mod.armHookWatchdog()
}
// Claim after disarm(); a lost claim parks on a ref'd timer in case the worker died holding the flag.
async function shimClaimAnswer() {
  const watchdog = shimWatchdog
  if (!watchdog) return
  await watchdog.disarm()
  if (watchdog.claimAnswer()) return
  setTimeout(() => process.exit(0), ${SHIM_WATCHDOG_PARK_MS})
  await new Promise(() => {})
}`

/** The in-process call's deferred bookkeeping (`relayInProcess`'s `afterReply`, relay.ts): its latency row is written after the answer, not before. The queue drains on `exit`, which runs after the shim's final stdout write has flushed, whichever bridge's `main` wrote it, so the shared shims need no per-bridge write site. Each item is fail-soft, so a failed stat never changes the answer. */
export const SHIM_AFTER_ANSWER = `const shimAfterAnswer = [];
process.on('exit', () => {
  for (const work of shimAfterAnswer.splice(0)) {
    try { work(); } catch {}
  }
});`

/** `tryInProcess()`: the resident server, then the in-process `dist/token-goat-hook.mjs` fast path. Requires {@link SHIM_TRY_SERVER} alongside it. */
export const SHIM_TRY_IN_PROCESS = `${SHIM_WATCHDOG}
${SHIM_AFTER_ANSWER}

// Attempts the in-process hook call: import()s dist/token-goat-hook.mjs (a sibling of
// the baked token-goat entry path, built with zero load-time side effects -- unlike
// the CLI entry, which runs the full argv-parsing CLI as a side effect of being
// loaded) and calls its exported relayInProcess() directly, avoiding a second node
// process spawn entirely. Returns undefined (triggering the spawnSync fallback below)
// when entryPath is absent, the sibling file doesn't exist (an older install predating
// this file), or anything else goes wrong -- this must never throw. harnessWaitMs, when
// the caller has one (Claude Code's async-detach marker time -- see SHIM_ASYNC_DETACH),
// is forwarded straight through: this runs in the same process as the caller, so its
// performance.now() reading shares the same origin and needs no conversion.
async function tryInProcess(entryPath, eventName, input, harnessWaitMs) {
  let timer
  const cutOff = new Promise((resolve) => {
    timer = setTimeout(() => { shimAbandoned = true; resolve(undefined) }, shimBudgetLeft())
  })
  try {
    return await Promise.race([tryInProcessRoutes(entryPath, eventName, input, harnessWaitMs), cutOff])
  } finally {
    clearTimeout(timer)
    await shimClaimAnswer()
  }
}

async function tryInProcessRoutes(entryPath, eventName, input, harnessWaitMs) {
  if (!entryPath) return undefined
  try {
    const payload = JSON.parse(input)
    const served = await tryServer(entryPath, eventName, input, harnessWaitMs)
    if (served !== undefined) return served
    const hookLibPath = path.join(path.dirname(entryPath), 'token-goat-hook.mjs')
    if (!require('node:fs').existsSync(hookLibPath)) return undefined
    const mod = await import(pathToFileURL(hookLibPath).href)
    // Abandoned means the shim is already answering from its fallback ladder; a worker armed now would fire after that answer.
    if (shimAbandoned) return undefined
    shimArmWatchdog(mod)
    return await mod.relayInProcess(eventName, payload, harnessWaitMs, { afterReply: (work) => { shimAfterAnswer.push(work) } })
  } catch {
    return undefined
  }
}`

/** The `spawnSync` fallback ladder, indented for use inside `main()`'s `if (stdout === undefined)`. Node's `spawnSync` defaults `maxBuffer` to 1 MB; a fenced MCP tool result (see hooks_mcp.ts's unconditional `passOrFence`) has no upper size bound of its own, so without an explicit override a large one gets ENOBUFS-killed, the shim fails open to `{}`, and the fence protecting that untrusted payload never reaches the model. `SHIM_MAX_BUFFER_BYTES` below matches this codebase's existing largest capture ceiling (`MAX_CAPTURE_BYTES` in constants.ts) so this path is bounded by the same number rather than an arbitrary new one. */
export const SHIM_SPAWN_LADDER = `    const res = entryPath
      ? spawnSync(process.execPath, [entryPath, 'hook', eventName], {
          input,
          encoding: 'utf8',
          timeout: shimBudgetLeft(),
          killSignal: 'SIGKILL',
          maxBuffer: SHIM_MAX_BUFFER_BYTES,
        })`

// FORMAT-DERIVED per harness from the hook timeout its docs or install writer names: Claude Code 30 s for UserPromptSubmit and 600 s elsewhere (https://code.claude.com/docs/en/hooks, the timeout field; token-goat writes no timeout on its entries), Codex 600 s (codex_install.ts), Copilot 60 s (HOOK_TIMEOUT_SEC in copilot_cli_install.ts), Grok 5 s default (its hooks doc, cited in grok.ts), Kimi 30 s default (docs/en/customization/hooks.md, cited in kimi.ts), Hermes 15 s, under the 20 s hook timeout install writes (set by C:/tgwt/hermes_probe/probe_report.md, not from a Hermes config or doc read this run), OpenClaw 15 s for before_tool_call (DEFAULT_MODIFYING_HOOK_TIMEOUT_MS_BY_HOOK in src/plugins/hooks.ts of github.com/openclaw/openclaw, main), and none for pi (the extension runner in packages/coding-agent/src/core/extensions/runner.ts of github.com/badlogic/pi-mono awaits a handler with no timer) or opencode (Plugin.trigger in packages/opencode/src/plugin/index.ts of github.com/anomalyco/opencode awaits it the same way), so those two hosts are bounded only by this cap and a hung hook would freeze the agent until it expires. `relay` is the block shared by opencode and OpenClaw, so it takes the smaller of the two. Each cap is the fallback's whole budget, so it sits under the smallest timeout the harness applies to any event token-goat registers, and well over the cold start of a loaded machine. hermes is 15 s, not 20 s, so the shim fails open before Hermes's own 20 s hook timeout kills it.
export const SHIM_FALLBACK_TIMEOUT_MS = { claudecode: 20_000, codex: 45_000, copilot: 45_000, grok: 3_000, hermes: 15_000, kimi: 20_000, pi: 20_000, relay: 10_000 } as const

/** The timeout the install writes into a host's own hook config, for a host whose hook is not run through a shim that carries {@link SHIM_FALLBACK_TIMEOUT_MS}; the watchdog (hook_watchdog.ts) fires under it. Hosts with no entry here (qwen, vscode) have no timeout recorded in this repo. */
export const HOST_HOOK_TIMEOUT_MS = { antigravity: 30_000 } as const

/** End-to-end deadline for SessionStart in the shared Copilot/VS Code shim; ours, not the host's (the generated hook config gives Copilot 60 s), and equal to DEFAULT_BUDGET_MS in native/tg-hook/src/startup_entry.rs. */
export const SHIM_SESSION_START_TIMEOUT_MS = 10_000

/** Test-only seam: the name of the env var that replaces the SessionStart budget in the shim and in the native startup owner (native/tg-hook/src/startup_entry.rs::budget_ms). */
export const SESSION_START_TEST_BUDGET_ENV = 'TG_TEST_SESSION_START_BUDGET_MS'

/** The exit code the native startup owner's deadline thread ends the process with (native/tg-hook/src/startup_owner.rs::execute): it writes nothing first, so the code is all a supervising shim has to tell that stop from a crash. */
export const SESSION_START_OWNER_DEADLINE_EXIT = 124

/** The seam's accepted range in ms; the lower bound is the cleanup reserve, so the smallest budget leaves no time to start the handler. */
export const SESSION_START_TEST_BUDGET_MIN_MS = 1_000
export const SESSION_START_TEST_BUDGET_MAX_MS = 600_000

/** The `const` line each shim declares for {@link SHIM_FALLBACK_TIMEOUT_MS}, so every spawn site in the script reads one name and the number lives only above. */
export function shimFallbackTimeoutConst(
  harness: keyof typeof SHIM_FALLBACK_TIMEOUT_MS,
  scope: 'process' | 'call' = 'process',
): string {
  if (scope === 'call') {
    return `const SHIM_FALLBACK_TIMEOUT_MS = ${SHIM_FALLBACK_TIMEOUT_MS[harness]}
// A host that stays loaded strikes its deadline per call (callHook), never when this module loads.`
  }
  return `const SHIM_FALLBACK_TIMEOUT_MS = ${SHIM_FALLBACK_TIMEOUT_MS[harness]}
// One end-to-end deadline for the whole call: resident server, in-process hook and spawn all draw on it.
const SHIM_DEADLINE_AT = Date.now() + SHIM_FALLBACK_TIMEOUT_MS
// Read by the hook's own bounded loops (the Read pre-hook's permission snapshot) so they give up in time.
process.env.TOKEN_GOAT_HOOK_DEADLINE_AT = String(SHIM_DEADLINE_AT)
function shimBudgetLeft() { return Math.max(1, SHIM_DEADLINE_AT - Date.now()) }
// Set when the deadline cut a route off: its socket may hold the event loop open, so the shim exits itself.
let shimAbandoned = false
// Set by tryServer when a hedged route's named-pipe connect was cancelled before it completed (win32 only): libuv cannot release that socket until the connect finishes (measured: 30 s on Node 26.13.1).
let shimPendingConnect = false
// Stdout's queued writes (the answer) flush before the exit callback runs, and the 'exit' listeners (the after-answer stat) run inside process.exit().
function shimReleaseAbandoned() { if (shimAbandoned || shimPendingConnect) process.stdout.write('', () => process.exit()) }
// Reads stdin to its end, or rejects when the deadline passes first; the caller's catch is its safe answer.
function shimReadInput() {
  return new Promise((resolve, reject) => {
    const chunks = []
    const timer = setTimeout(() => {
      shimAbandoned = true
      reject(new Error('stdin stayed open'))
    }, shimBudgetLeft())
    process.stdin.on('data', (chunk) => chunks.push(chunk))
    process.stdin.on('end', () => { clearTimeout(timer); resolve(Buffer.concat(chunks).toString('utf8')) })
    process.stdin.on('error', (error) => { clearTimeout(timer); reject(error) })
  })
}`
}

/** 32 MiB, matching `MAX_CAPTURE_BYTES` in constants.ts: the largest payload a hook response is allowed to reach without Node's `spawnSync` truncating it via its 1 MB default. */
export const SHIM_MAX_BUFFER_CONST = `const SHIM_MAX_BUFFER_BYTES = 32 * 1024 * 1024`

// A second copy of this logic lives in src/hook_adapters.ts, which the resident hook server runs for a harness-aware (v2) client; tests/native_hook_adapter_equivalence.test.ts drives this installed shim and a server request with the same payloads and fails unless both print the same bytes and exit code.
/** Claude Code only: classifies a hook call the harness can safely background before the in-process/spawn round trip runs, because the handler it would reach either always answers pass or, for a tiny Bash result, answers something almost never. `subagent_stop` always qualifies (subagentStopHandler in agent_receipt.ts returns passOutput() on every branch); `post_tool_use` qualifies for Edit/Write/MultiEdit/NotebookEdit outside the markdown family (postEditHandler in hooks_edit.ts answers with real context only for md/mdx/markdown/rst), and for a Bash result under 200 bytes (postBashHandler in hooks_bash_post.ts emitted on 19 of 10,602 such calls measured -- 0.18%). The Bash branch backgrounds rather than skips: resolvePendingHintsForEvent (hint_stats.ts) is registered on every post_tool_use call and must still run to keep hint-efficacy accounting correct. Printing `{"async":true}` as the first stdout line lets the harness move on immediately instead of waiting out a response it was almost always going to get as `{}`. */
export const SHIM_ASYNC_DETACH = `const ASYNC_DETACH_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit'])
const ASYNC_DETACH_SKIP_EXT_RE = /\\.(md|mdx|markdown|rst)$/i
const ASYNC_DETACH_BASH_MAX_BYTES = 200
// Same key order as OUTPUT_FIRST_TOOL_RESPONSE_KEYS in hooks_common.ts.
const ASYNC_DETACH_BASH_TEXT_KEYS = ['output', 'content', 'text', 'body', 'stdout', 'stderr']
function bashResultByteLength(resp) {
  if (typeof resp === 'string') return Buffer.byteLength(resp, 'utf8')
  if (resp && typeof resp === 'object') {
    if (typeof resp['persistedOutputSize'] === 'number') return resp['persistedOutputSize']
    for (const key of ASYNC_DETACH_BASH_TEXT_KEYS) {
      if (typeof resp[key] === 'string' && resp[key] !== '') return Buffer.byteLength(resp[key], 'utf8')
    }
    return Buffer.byteLength(JSON.stringify(resp), 'utf8')
  }
  return 0
}
// A token-goat read|section|symbol result is never detached, however short: see isAsyncDetachEligible in src/hook_adapters.ts.
const TG_LEDGER_PREFIX_RE = /^(?:(?:cd\\s+(?:"[^"]*"|'[^']*'|\\S+)|export[ \\t]+[A-Za-z_]\\w*=(?:"[^"]*"|'[^']*'|[^\\s"'])*(?:[ \\t]+[A-Za-z_]\\w*=(?:"[^"]*"|'[^']*'|[^\\s"'])*)*)[ \\t]*(?:&&|;|\\r?\\n)\\s*)+/
const TG_LEDGER_READ_RE = /^(?:[A-Za-z_][A-Za-z0-9_]*=\\S+\\s+)*(?:env\\s+(?:(?:(?:-u|--unset)\\s+\\S+|-(?![A-Za-z]*C|-c)\\S*|[A-Za-z_][A-Za-z0-9_]*=\\S+)\\s+)*)?(?:token-goat|tg|node(?:\\.exe)?\\s+["']?(?:\\S*[\\\\/])?token-goat(?:\\.mjs)?["']?)\\s+(?:read|section|symbol)\\b/i
function isLedgerReadCommand(cmd) {
  if (typeof cmd !== 'string') return false
  const body = cmd.trim().replace(/^\\(\\s*/, '')
  return TG_LEDGER_READ_RE.test((body.replace(TG_LEDGER_PREFIX_RE, '') || body).trim())
}
function isAsyncDetachEligible(eventName, input) {
  if (eventName === 'subagent_stop') return true
  if (eventName !== 'post_tool_use') return false
  try {
    const payload = JSON.parse(input)
    const toolName = payload['tool_name']
    if (ASYNC_DETACH_TOOLS.has(toolName)) {
      const toolInput = payload['tool_input'] || {}
      const filePath =
        typeof toolInput['file_path'] === 'string'
          ? toolInput['file_path']
          : typeof toolInput['notebook_path'] === 'string'
            ? toolInput['notebook_path']
            : ''
      return !ASYNC_DETACH_SKIP_EXT_RE.test(filePath)
    }
    if (toolName === 'Bash') return !isLedgerReadCommand((payload['tool_input'] || {})['command']) && bashResultByteLength(payload['tool_response']) < ASYNC_DETACH_BASH_MAX_BYTES
    return false
  } catch {
    return false
  }
}`

// A second copy of this logic lives in src/hook_adapters.ts, which the resident hook server runs for a harness-aware (v2) client; tests/native_hook_adapter_equivalence.test.ts drives this installed shim and a server request with the same payloads and fails unless both print the same bytes and exit code.
/** Claude Code only: a `pre_tool_use` Bash call that is token-goat's own CLI has nothing for the pre-hook pipeline to say -- none of preBashHandlerInner's file-read/build/search extractors match a `token-goat` invocation, so it always falls through to `passOutput()` (measured: 2,899 such calls since Sep 6, 16 emitted anything -- 0.55%, mostly the generic unbalanced-quoting warning, which this bypass forfeits on the rare malformed one in exchange for skipping the bundle import on the other 99.45%). `CD_PREFIX_RE` mirrors `stripCdPrefix` in hooks_bash_commands.ts so a leading `cd ... &&` is stripped the same way before classifying. The chain-operator check is deliberately coarse -- reject on any of `; & | \``, a CR or LF, or `$(` appearing anywhere, not just unquoted, the way `detectFromCommand`'s `hasUnquotedOperator` does -- because a false negative here only costs a missed bypass, while a false positive would skip real handling for a compound command that merely contains a token-goat call among others. */
export const SHIM_OWN_COMMAND_BYPASS = `const TG_CD_PREFIX_RE = /^(?:cd\\s+(?:"[^"]*"|'[^']*'|\\S+)[ \\t]*(?:&&|;|\\r?\\n)\\s*)+/
const TG_OWN_COMMAND_RE = /^(?:[A-Za-z_][A-Za-z0-9_]*=\\S+\\s+)*(?:token-goat(?=\\s|$)|node(?:\\.exe)?\\s+["']?(?:\\S*[\\\\/])?token-goat(?:\\.mjs)?["']?(?=\\s|$))/i
function isOwnTokenGoatCommand(cmd) {
  if (typeof cmd !== 'string' || cmd.trim() === '') return false
  const body = (cmd.replace(TG_CD_PREFIX_RE, '') || cmd).trim()
  if (/[;&|\`\\r\\n]|\\$\\(/.test(body)) return false
  return TG_OWN_COMMAND_RE.test(body)
}`
