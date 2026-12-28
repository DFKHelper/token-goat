/** Copilot CLI hook shim. GitHub Copilot CLI's hook config (`.github/hooks/*.json` project-scope, or `~/.copilot/hooks/*.json` user-scope -- confirmed against https://docs.github.com/en/copilot/reference/hooks-reference and https://docs.github.com/en/copilot/how-tos/copilot-cli/customize-copilot/use-hooks) points each event at an external command. Unlike Codex, Copilot's own event names (`preToolUse`, `postToolUse`, `preCompact`, `agentStop`, `subagentStop`, `sessionStart`, ...) and response schema (`permissionDecision`/`permissionDecisionReason`/`modifiedArgs` for `preToolUse`; `modifiedResult`/`additionalContext` for `postToolUse`) are genuinely different from Claude Code's `hookSpecificOutput`-nested shape, so this shim does real translation rather than Codex's mostly-pass-through strip-and-relabel. Also unlike Codex, no ambient env var documenting "this subprocess is running under Copilot CLI" turned up in either doc above or in a broader search (`COPILOT_HOME`/`COPILOT_MODEL`/`COPILOT_SUBAGENT_MAX_CONCURRENT` are all user-configurable overrides, not signals Copilot sets automatically) -- see the note in src/bridges/registry.ts. So, exactly like PI_EXTENSION_SCRIPT (src/bridges/pi.ts), this shim sets `TOKEN_GOAT_HARNESS_OVERRIDE=copilot_cli` itself before invoking `token-goat hook`, instead of relying on a guessed detection branch. Copilot's real built-in tool names -- confirmed via `@github/copilot-sdk` type definitions and multiple real GitHub issue payload dumps, superseding an earlier docs-based guess (`shell`/`write`/`read`/`url`) that didn't hold up in practice (`write` in particular was never a real `toolName` value at all, only a Copilot permission-pattern keyword) -- are `view`, `grep` (alias `rg`), `glob`, `bash`, `powershell`, `read_bash`, `stop_bash`, `list_bash` (and the `read_powershell`/`stop_powershell`/`list_powershell` twins the PowerShell shell config uses), `edit`, `create`, `web_fetch`, `task`, `ask_user`, `memory`, and MCP-server tool invocations (named `<server-name>-<tool-name>`). The ones with a clear token-goat equivalent are remapped (bash/powershell->Bash, read_bash/read_powershell->BashOutput, view->Read, create->Write, edit->Edit, web_fetch->WebFetch, grep->Grep, glob->Glob); `task`, `ask_user`, `memory`, the stop/list shell tools, and MCP tool calls are forwarded with their original name unchanged, which is safe because token-goat's dispatch loop simply no-ops for tool names none of its handlers are registered for. The bash tool's `toolArgs` command key is confirmed literally `command` (GitHub's own hooks-reference example: `"toolArgs": "{\"command\":\"rm -rf dist\", \"description\":\"Clean build\"}"`), matching what hooks_bash.ts reads (`event.toolInput['command']`), so no remap is needed there. Other tools' `toolArgs` key names beyond the view/edit/create `path` remap and the read_bash/read_powershell `shellId` remap below were not individually enumerated, so `toolArgs` is otherwise forwarded to token-goat verbatim (no key renaming) and any `modifiedArgs` token-goat returns is likewise passed back verbatim. `postToolUse`'s payload also carries `toolResult`, confirmed (same hooks-reference doc above) as an object -- `{ resultType: 'success', textResultForLlm: string }` -- not a bare string. `textResultForLlm` is extracted into `canonical.tool_response` so token-goat's post-read/post-bash stat handlers (which measure `tool_response`) see real content instead of nothing. `view`/`edit`/`create`'s file-path argument arrives under the key `path`, not the `file_path` key every token-goat handler that resolves a path reads (getFilePath in hooks_common.ts; the only handler any of these three tools reach -- postEditHandler for edit/create, preReadHandler/preReadImageHandler for view -- and none of them read any other argument key, so `old_string`/`new_string`/`content`-style remapping is not needed here). Left unremapped, getFilePath() always returns undefined for these three tools and no Read/Edit/Write is ever recorded -- token-goat stats and re-read hints silently never engage for Copilot CLI sessions. This resolves the `toolArgs` key question the block above previously flagged as unconfirmed. Image shrinking rides token-goat's pre_tool_use additionalContext, which reaches the model on this harness (see translate()'s preToolUse branch for the evidence) but must not carry a shrink payload: that payload is a base64 data URL, and forwarding it as text would cost more than the image it replaced. It is delivered here the same way pi and OpenClaw do it: materializeShrunkImage decodes the payload's data URL to a temp file and translate() returns `{modifiedArgs: {...originalArgs, path: <shrunk copy>}}` for a `view` call. Verified against the shipping 1.0.80 bundle that this channel really is honored for any tool: the native hook-response schema string table parses `modifiedArgs` (runtime.node offset 101619638), and app.js applies `s.argMutations` tool-agnostically (offset ~2041790) via ESr (offset 2032225), which REPLACES the tool call's `function.arguments` wholesale with the returned JSON -- which is exactly why the shrink rewrite spreads the full original toolArgs and swaps only `path`, in Copilot's own key, rather than returning a bare path object. */
import { SHIM_RESOLVE_ENTRY, shimFailOpen } from './shim_fail_open.js'
import { COPILOT_CLI_TOOL_NAME_MAP } from '../copilot_tool_names.js'
import { ownGet } from '../own_lookup.js'
import { foldToolName } from '../tool_name_fold.js'
import { COPILOT_SESSION_START_HELPERS } from './copilot_session_start.js'
import { SHIM_AFTER_ANSWER, SHIM_MAX_BUFFER_CONST, SHIM_WATCHDOG, shimFallbackTimeoutConst } from './shim_common.js'
import { SHIM_TRY_SERVER } from './shim_try_server.js'
import { MATERIALIZE_SHRUNK_IMAGE_JS } from './shrink_block.js'

// A second copy of this logic lives in src/hook_adapters.ts, which the resident hook server runs for a harness-aware (v2) client; tests/native_hook_adapter_equivalence.test.ts drives this installed shim and a server request with the same payloads and fails unless both print the same bytes and exit code.
export const COPILOT_CLI_HOOK_SCRIPT = `#!/usr/bin/env node
// token-goat Copilot CLI hook shim. Translates Copilot's hook event names and
// request/response schema to/from token-goat's internal hook protocol.
'use strict'
${SHIM_MAX_BUFFER_CONST}
const { spawnSync } = require('node:child_process')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { pathToFileURL } = require('node:url')

${SHIM_RESOLVE_ENTRY}

${shimFailOpen(`(['agentStop', 'subagentStop'].includes(process.argv[2]) ? '{"decision":"allow"}' : '{}')`)}

// How long the fallback spawn of the real hook may run before the shim answers an empty fail-open '{}' for it. The hook entries token-goat installs give Copilot 60 s (HOOK_TIMEOUT_SEC in copilot_cli_install.ts); the number is SHIM_FALLBACK_TIMEOUT_MS.copilot in shim_common.ts, and a hook Copilot kills fails open the same way, so a cap of a few seconds only discarded the verdict of a cold start that was merely slow (bundle load, DB open, a loaded machine). Kept under that 60 s so the shim, not Copilot, ends a hook that really is stuck.
${shimFallbackTimeoutConst('copilot')}
${COPILOT_SESSION_START_HELPERS}

// Copilot event name -> token-goat internal HookEventName (src/types.ts's
// HOOK_EVENTS). Only these nine have a token-goat handler; every other real
// Copilot event (sessionEnd, errorOccurred, notification, permissionRequest)
// is left unimplemented rather than guessed at, and falls through to the
// default no-op below. subagentStart answers with the spawn briefing as
// additionalContext, which Copilot CLI 1.0.88 prepends to the subagent's own
// prompt (capture C4a), so the briefing no longer rides a rewrite of the
// parent's task call and stays out of the parent's history.
// postToolUseFailure is the newest of the eight and the only one whose channel
// costs tokens instead of saving them: it fires instead of postToolUse when a
// tool result is a failure, and accepts only additionalContext back --
// modifiedResult and suppressOutput are not honored there, so a failed result
// still cannot be fenced, compressed or shrunk. It is wired anyway because
// additionalContext demonstrably reaches the model (see the postToolUseFailure
// branch in translate() for the bundle offset), and hooks_tool_failure.ts
// spends that channel only on an exact repeat failure, where staying silent
// costs a whole wasted retry.
// 'sessionStart' was previously a permanent no-op on the stated grounds that
// token-goat has no internal session_start handler. That was simply wrong --
// hooks_session_start.ts has long emitted the command-routing reminder that
// every other harness receives -- and the no-op was the reason Copilot CLI
// sessions alone never got told token-goat exists. It is wired now: verified
// against Copilot CLI 1.0.77 that a hooks.json sessionStart entry returning
// {additionalContext} does reach the model. The github/copilot-cli#2142
// fire-and-forget bug that would have made this dead wiring was fixed in a
// pre-release months before that version, and its companion multi-extension
// hook-overwrite bug never applied here: it hit runtime *extension* hooks,
// while this config-file hooks.json path goes through Copilot's own merge.
const COPILOT_TO_TG_EVENT = {
  sessionStart: 'session_start',
  preToolUse: 'pre_tool_use',
  postToolUse: 'post_tool_use',
  preCompact: 'pre_compact',
  agentStop: 'stop',
  subagentStop: 'subagent_stop',
  userPromptSubmitted: 'user_prompt_submit',
  postToolUseFailure: 'post_tool_use_failure',
  subagentStart: 'subagent_start',
}

// Keys only VS Code reads. VS Code 1.137 parses this same hooks file and
// accepts a key either from its camelCase Copilot table, which has no
// subagentStart, or when the key is already its own PascalCase hook type
// (workbench.desktop.main.js: iut(key) ?? eut(key)). So VS Code's subagent
// hook needs the key spelled SubagentStart. A Copilot CLI payload arriving on
// one of these keys is answered with nothing, so a Copilot build that also
// honored the PascalCase spelling could not brief a subagent twice.
const VSCODE_ONLY_TO_TG_EVENT = {
  SessionStart: 'session_start',
  SubagentStart: 'subagent_start',
}

// Copilot built-in tool name -> token-goat internal tool name. Confirmed via
// @github/copilot-sdk type definitions and multiple real GitHub issue payload
// dumps -- supersedes an earlier docs-based guess (shell/read/write/url) that
// didn't hold up in practice; 'write' in particular was never a real
// toolName value, only a Copilot permission-pattern keyword. 'powershell'
// maps to the same 'Bash' handler as 'bash' since both are shell-command
// execution from token-goat's perspective (mirrors how hooks_bash.ts's own
// filters already treat powershell-wrapped commands as part of the Bash
// pipeline, not a separate tool). 'task', 'ask_user', 'memory', and
// MCP-server tool invocations (<server-name>-<tool-name>) have no
// token-goat equivalent and are passed through unmapped (safe no-op for
// handlers that don't recognize the name).
// 'read_bash'/'read_powershell' are the background-shell output pollers, and
// they are the exact shape of Claude Code's BashOutput: Copilot's shell tool
// is async, so a long-running command is started once and then re-read over
// and over within one turn, each read returning the accumulated output again.
// hooks_bashoutput.ts already collapses that into a delta (or a short
// "unchanged" marker) for Claude Code, and now does the same here. Both the
// names and the argument key were read out of the shipping 1.0.80 bundle
// rather than guessed: the builtin tool-name table in
// prebuilds/win32-x64/runtime.node lists read_bash/stop_bash/list_bash and
// read_powershell/stop_powershell/list_powershell, and the poller's own input
// schema in app.js is {shellId, delay} -- so the shell id needs the
// POLL_ID_ARG_KEY remap below to reach postBashOutputHandler, which reads
// 'bash_id'. read_shell/stop_shell/list_shells, which an earlier static sweep
// of the same binary suggested were the real names, are internal Rust
// identifiers (tool_read_shell_prepare_input, tool_list_shells_descriptor,
// PreparedStopShellInput, and the serde field names of the shell config
// struct), never wire tool names, so they are deliberately absent here.
// stop_bash/list_bash and their powershell twins stay unmapped because
// token-goat has no KillShell-equivalent handler for them to reach; a mapping
// would be pure decoration.
// 'bash'/'powershell' stay exactly as they were. The same sweep suggested the
// executor had been renamed to write_bash/write_powershell and that this
// mapping was dead, and that is not what the bundle says: app.js resolves the
// executor as shellConfig?.shellToolName ?? "bash" (with "powershell" as the
// Windows default of the same config), and its command lives under 'command'
// exactly as hooks_bash.ts expects. write_bash/write_powershell are real tool
// names, but they are a different tool -- their schema is {shellId, input,
// delay} and the bundle files them under the subtype "write_shell", i.e. send
// stdin to an already-running shell, not run a command. Mapping them to Bash
// would label a stdin write as a shell execution, so they are left unmapped.
// 'task', 'read_agent' and 'memory'-family tools are likewise left alone:
// task's result is assembled in the native addon and its shape is unknown,
// read_agent is an incremental poll that postAgentHandler is not written for,
// and the real tool names behind memory were never confirmed. Each would put
// a handler that rewrites model-visible output in front of a payload shape
// nobody has seen, which is worse than leaving the compression on the table.
// Own properties only, for every map in this shim -- see the event map in main() for why a
// bare lookup on a plain object literal is not a gate. A tool named 'constructor' resolved to
// a Function, which JSON.stringify drops, so the forwarded payload carried no tool_name and
// every hook keyed on one no-opped; '__proto__' forwarded a whole prototype instead. The key
// is third-party text: Copilot namespaces MCP tools as server:tool and the stripped half is
// whatever that server called its tool.
function ownGet(map, key) {
  return typeof key === 'string' && Object.prototype.hasOwnProperty.call(map, key) ? map[key] : undefined
}

const TOOL_TO_TG = {
  bash: 'Bash',
  powershell: 'Bash',
  read_bash: 'BashOutput',
  read_powershell: 'BashOutput',
  view: 'Read',
  create: 'Write',
  edit: 'Edit',
  apply_patch: 'Edit',
  web_fetch: 'WebFetch',
  web_search: 'WebSearch',
  grep: 'Grep',
  glob: 'Glob',
  skill: 'Skill',
  exit_plan_mode: 'ExitPlanMode',
}

function foldToolName(name) {
  return typeof name === 'string' ? name.toLowerCase().replace(/[_-]/g, '') : ''
}

const FOLDED_TOOL_TO_TG = {}
for (const [k, v] of Object.entries(TOOL_TO_TG)) {
  FOLDED_TOOL_TO_TG[foldToolName(k)] = v
}
// Also register folded entries for canonical TG tool names directly (e.g. WebSearch -> websearch)
for (const v of Object.values(TOOL_TO_TG)) {
  FOLDED_TOOL_TO_TG[foldToolName(v)] = v
}

function resolveCanonicalToolName(name) {
  if (!name || typeof name !== 'string') return name
  const direct = ownGet(TOOL_TO_TG, name)
  if (direct !== undefined) return direct
  const stripped = name.indexOf(':') !== -1 ? name.split(':').pop() : name
  const strippedDirect = ownGet(TOOL_TO_TG, stripped)
  if (strippedDirect !== undefined) return strippedDirect
  const folded = foldToolName(name)
  const foldedStripped = foldToolName(stripped)
  return ownGet(FOLDED_TOOL_TO_TG, folded) || ownGet(FOLDED_TOOL_TO_TG, foldedStripped) || name
}

// Confirmed via github/copilot-cli#3349 (open, unresolved as of writing): some
// real Copilot CLI invocations send toolArgs as a JSON-*encoded string*
// rather than a parsed object, contradicting the documented schema. Left
// unhandled, canonical.tool_input would become a raw string and every
// downstream event.toolInput[key] lookup in token-goat's handlers would
// silently return undefined -- the deny/dedup mechanism would no-op with no
// error surfaced. Parse it defensively; on a non-string, absent, or
// unparsable value, fall back to {} rather than throwing (this shim's
// convention throughout is fail-open, never crash on a malformed payload).
function parseMaybeJsonObject(value) {
  if (value && typeof value === 'object') return value
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value)
      if (parsed && typeof parsed === 'object') return parsed
    } catch {
      // fall through to {}
    }
  }
  return {}
}

// view/edit/create send the file path under 'path'; every token-goat handler these
// three tools reach only ever looks for 'file_path' (getFilePath in hooks_common.ts).
// Keyed by the ORIGINAL Copilot tool name (before TOOL_TO_TG renames it) since that's
// the name toolArgs' shape is keyed to, not token-goat's internal tool name.
const FILE_PATH_ARG_KEY = {
  view: 'path',
  edit: 'path',
  create: 'path',
}

// read_bash/read_powershell send the background shell's id under 'shellId' (confirmed
// against the poller's input schema in the shipping 1.0.80 app.js: {shellId, delay});
// postBashOutputHandler reads 'bash_id'. Without this the tool-name mapping above would
// be inert -- the handler bails on a missing bash_id and every poll would keep costing
// the full accumulated output. Same keying convention as FILE_PATH_ARG_KEY: the ORIGINAL
// Copilot tool name, since that is what the argument shape belongs to.
const POLL_ID_ARG_KEY = {
  read_bash: 'shellId',
  read_powershell: 'shellId',
}

// Copilot spawns a brand-new process for every single hook invocation (no long-lived plugin
// process the way OpenClaw's is -- OPENCLAW_HOOK_SCRIPT's own \`copilot-\${process.pid}-\${Date.now()}\`
// fallback is safe there specifically because that process lives for the whole session, so the
// pid stays constant across calls). If Copilot ever omits \`sessionId\` from a payload, falling
// back to \`process.pid\` here would mint a DIFFERENT id on every single call for what's really
// the same session, since process.pid varies per invocation -- breaking token-goat's
// session-based dedup/state ledger, which never accumulates across calls as a result. Derive a
// stable id instead from the one thing that's actually constant across calls for the same
// session: the working directory Copilot reports. Copilot CLI's command hooks send it as \`cwd\`:
// every payload 1.0.88 sent in the tg-captures run carried \`cwd\` and none carried
// \`workingDirectory\` (tests/fixtures/copilot_cli_1_0_88/). The SDK's BaseHookInput in
// copilot-sdk/types.d.ts declares the same value as \`workingDirectory\`, so both names are read,
// that one first. Were neither read, the fallback id would come from process.cwd() and
// \`canonical.cwd\` below would be undefined; tests/harness_schema_manifest.test.ts drives the
// captured payload from a different directory to catch exactly that.
function stableFallbackSessionId(cwd) {
  const key = typeof cwd === 'string' && cwd ? cwd : process.cwd()
  const hash = require('node:crypto').createHash('sha256').update(key).digest('hex').slice(0, 16)
  return 'copilot-' + hash
}

function remapToolInput(copilotToolName, input) {
  if (!input || typeof input !== 'object') return input
  let out = input
  // Add the canonical key alongside the original rather than renaming it, so nothing that
  // might read the original 'path'/'shellId' key elsewhere (e.g. a future handler) loses it.
  const stripped = typeof copilotToolName === 'string' && copilotToolName.indexOf(':') !== -1
    ? copilotToolName.split(':').pop()
    : copilotToolName
  const folded = foldToolName(stripped)
  const pathKey = ownGet(FILE_PATH_ARG_KEY, copilotToolName) || ownGet(FILE_PATH_ARG_KEY, stripped) || (folded === 'view' || folded === 'edit' || folded === 'create' ? 'path' : undefined)
  if (pathKey !== undefined && pathKey in out) {
    out = Object.assign({}, out, { file_path: out[pathKey] })
  }
  const idKey = ownGet(POLL_ID_ARG_KEY, copilotToolName) || ownGet(POLL_ID_ARG_KEY, stripped) || (folded === 'readbash' || folded === 'readpowershell' ? 'shellId' : undefined)
  if (idKey !== undefined && idKey in out) {
    out = Object.assign({}, out, { bash_id: out[idKey] })
  }
  if (Array.isArray(out.view_range) && out.view_range.length >= 1) {
    const rawStart = Number(out.view_range[0])
    if (Number.isFinite(rawStart) && rawStart >= 1) {
      const mapped = { offset: Math.floor(rawStart) }
      if (out.view_range.length >= 2) {
        const rawEnd = Number(out.view_range[1])
        if (Number.isFinite(rawEnd) && rawEnd >= rawStart) {
          mapped.limit = Math.floor(rawEnd - rawStart + 1)
        }
      }
      out = Object.assign({}, out, mapped)
    }
  }
  if ('old_str' in out && !('old_string' in out)) {
    out = Object.assign({}, out, { old_string: out.old_str })
  }
  if ('new_str' in out && !('new_string' in out)) {
    out = Object.assign({}, out, { new_string: out.new_str })
  }
  return out
}

${SHIM_TRY_SERVER}

// Attempts the resident server (tryServer above), then the in-process hook call: import()s dist/token-goat-hook.mjs (a sibling of
// the baked token-goat entry path, built with zero load-time side effects -- unlike
// the CLI entry, which runs the full argv-parsing CLI as a side effect of being
// loaded) and calls its exported relayInProcess() directly, avoiding a second node
// process spawn entirely. Returns undefined (triggering the spawnSync fallback below)
// when entryPath is absent, the sibling file doesn't exist (an older install predating
// this file), or anything else goes wrong -- this must never throw.
${SHIM_WATCHDOG}
${SHIM_AFTER_ANSWER}

async function tryInProcess(entryPath, tgEvent, canonical, harness) {
  let timer
  const cutOff = new Promise((resolve) => {
    timer = setTimeout(() => { shimAbandoned = true; resolve(undefined) }, shimBudgetLeft())
  })
  try {
    return await Promise.race([tryInProcessRoutes(entryPath, tgEvent, canonical, harness), cutOff])
  } finally {
    clearTimeout(timer)
    await shimClaimAnswer()
  }
}

async function tryInProcessRoutes(entryPath, tgEvent, canonical, harness) {
  if (!entryPath) return undefined
  try {
    // Set before either path: the resident server runs the call under this process's environment.
    process.env.TOKEN_GOAT_HARNESS_OVERRIDE = harness
    // Which hooks directory VS Code loaded this shim from is the only thing separating a
    // user-scope copy from a project-scope one -- the two files are byte-identical and so are
    // their payloads. vscode_duplicate.ts needs it to stand the redundant copy down.
    if (harness === 'vscode') process.env.TOKEN_GOAT_VSCODE_HOOKS_DIR = __dirname
    // Whether this hooks file wires subagentStart decides where a subagent's spawn briefing goes
    // (hooks_agent_spawn.ts subagentStartWired), and only this directory says which file that is.
    else process.env.TOKEN_GOAT_COPILOT_HOOKS_DIR = __dirname
    const served = await tryServer(entryPath, tgEvent, canonical)
    if (served !== undefined) return served
    const hookLibPath = path.join(path.dirname(entryPath), 'token-goat-hook.mjs')
    if (!require('node:fs').existsSync(hookLibPath)) return undefined
    const mod = await import(pathToFileURL(hookLibPath).href)
    // Abandoned means the shim is already answering from its fallback ladder; a worker armed now would fire after that answer.
    if (shimAbandoned) return undefined
    shimArmWatchdog(mod)
    return await mod.relayInProcess(tgEvent, canonical, undefined, { afterReply: (work) => { shimAfterAnswer.push(work) } })
  } catch {
    return undefined
  }
}

// VS Code's built-in agent reads this same hooks file (~/.copilot/hooks and .github/hooks are both
// on its hook-source list) and runs these same entries, but it sends Claude Code's payload shape:
// hook_event_name, session_id, tool_name, tool_input, tool_response. Copilot CLI's payload never
// carries hook_event_name and always names its tool in toolName, so that pair tells them apart.
// The payload goes to token-goat as-is under the vscode harness, which does its own tool-name
// mapping and writes a response VS Code reads directly, so nothing here translates it.
function isVscodePayload(payload) {
  return payload !== null && typeof payload === 'object' && typeof payload.hook_event_name === 'string' && payload.toolName === undefined
}

async function relayVscode(entryPath, tgEvent, payload) {
  // VS Code omits session_id when the chat has no session resource yet; key the state on the workspace instead, the same fallback the Copilot path uses.
  const input = typeof payload.session_id === 'string' && payload.session_id !== ''
    ? payload
    : Object.assign({}, payload, { session_id: stableFallbackSessionId(process.cwd()) })
  let stdout = await tryInProcess(entryPath, tgEvent, input, 'vscode')
  if (stdout === undefined) {
    // tgEvent is a value of the closed COPILOT_TO_TG_EVENT map (gated in main) and the harness is a literal, so nothing caller-controlled reaches the shell string below.
    const spawnOpts = {
      input: JSON.stringify(input),
      encoding: 'utf8',
      windowsHide: true,
      timeout: shimBudgetLeft(),
      killSignal: 'SIGKILL',
      maxBuffer: SHIM_MAX_BUFFER_BYTES,
      env: Object.assign({}, process.env, { TOKEN_GOAT_HARNESS_OVERRIDE: 'vscode', TOKEN_GOAT_VSCODE_HOOKS_DIR: __dirname }),
    }
    const res = entryPath
      ? spawnSync(process.execPath, [entryPath, 'hook', tgEvent, '--harness', 'vscode'], spawnOpts)
      : spawnSync('token-goat hook ' + tgEvent + ' --harness vscode', Object.assign({ shell: true }, spawnOpts))
    if (res.status !== 0 || !res.stdout) return '{}'
    stdout = res.stdout
  }
  try {
    const parsed = JSON.parse(stdout)
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? JSON.stringify(parsed) : '{}'
  } catch {
    return '{}'
  }
}

async function main() {
  const startedAt = Math.floor(require('node:perf_hooks').performance.timeOrigin)
  const copilotEvent = process.argv[2] || ''

  // ownGet, not a bare lookup: the map is a plain object literal, so eight keys it never declares ('constructor', 'toString', '__proto__' and the rest of Object.prototype) come back truthy and sail past the check below. tgEvent is then a Function, and 'token-goat hook ' + tgEvent is concatenated into a shell command string by the fallback at the bottom of this shim. No member of Object.prototype stringifies with a shell metacharacter, so this was a failed spawn rather than a second command -- but argv reaching a shell string through a gate that reads like it stops it is the shape worth closing, not the payload that happened to be harmless. The four shims built on shim_common.ts validate against a closed Set, which has no equivalent hole.
  const vscodeOnly = ownGet(VSCODE_ONLY_TO_TG_EVENT, copilotEvent)
  const tgEvent = ownGet(COPILOT_TO_TG_EVENT, copilotEvent) || vscodeOnly
  if (!tgEvent) {
    process.stdout.write('{}')
    return
  }

  let sessionStartDeadline
  if (tgEvent === 'session_start') {
    const inherited = process.argv[4]
    const epoch = inherited === undefined ? startedAt + sessionStartBudgetMs()
      : inherited.startsWith('--session-start-deadline=') ? Number(inherited.slice('--session-start-deadline='.length)) : NaN
    if (!Number.isSafeInteger(epoch) || epoch <= 0 || epoch > startedAt + sessionStartBudgetMs()) {
      failOpenSessionStart('invalid inherited startup deadline')
      return
    }
    sessionStartDeadline = epoch
  }
  // A self-test probe proves the wiring without the owner: it drains its input and answers the safe object, with no budget and nothing on stderr.
  if (sessionStartDeadline !== undefined && process.env.TOKEN_GOAT_HOOK_PROBE === '1') {
    process.stdin.resume()
    process.stdin.on('error', () => {})
    // main() settles only after the answer is written: the release that follows it may end the process.
    await new Promise((resolve) => process.stdin.on('end', () => process.stdout.write('{}', resolve)))
    return
  }
  let raw = ''
  if (sessionStartDeadline !== undefined) {
    try {
      raw = await readBoundedHookInput(sessionStartDeadline - Date.now(), SESSION_START_MAX_INPUT_BYTES)
    } catch (error) {
      failOpenSessionStart(error && error.message ? error.message : 'input could not be read')
      return
    }
  } else {
    try {
      raw = await readBoundedHookInput(shimBudgetLeft(), COPILOT_HOOK_MAX_INPUT_BYTES)
    } catch {
      process.stdout.write('{}')
      return
    }
  }

  let payload
  try {
    payload = JSON.parse(raw)
  } catch {
    if (sessionStartDeadline !== undefined) failOpenSessionStart('input contained malformed JSON')
    else process.stdout.write('{}')
    return
  }

  if (isVscodePayload(payload)) {
    if (sessionStartDeadline === undefined) {
      process.stdout.write(await relayVscode(process.argv[3], tgEvent, payload))
    } else {
      try {
        const input = typeof payload.session_id === 'string' && payload.session_id !== ''
          ? payload
          : Object.assign({}, payload, { session_id: stableFallbackSessionId(process.cwd()) })
        process.stdout.write(await runBoundedSessionStart(process.argv[3], tgEvent, input, 'vscode', sessionStartDeadline))
      } catch (error) {
        failOpenSessionStart(error && error.message ? error.message : 'hook helper failed')
      }
    }
    return
  }
  if (vscodeOnly) {
    process.stdout.write('{}')
    return
  }

  const toolName = payload && payload.toolName
  const canonical = {
    session_id:
      (payload && payload.sessionId) ||
      stableFallbackSessionId(payload && (payload.workingDirectory || payload.cwd)),
    cwd: payload && (payload.workingDirectory || payload.cwd),
  }

  // Subagent correlation and W3C Trace Context propagation from Copilot CLI payloads
  const agentId = payload && (payload.agent_id || payload.agentId)
  if (typeof agentId === 'string' && agentId !== '') {
    canonical.agent_id = agentId
  }
  const traceparent = payload && (payload.traceparent || payload.traceParent)
  if (typeof traceparent === 'string' && traceparent !== '') {
    canonical.traceparent = traceparent
  }
  const tracestate = payload && (payload.tracestate || payload.traceState)
  if (typeof tracestate === 'string' && tracestate !== '') {
    canonical.tracestate = tracestate
  }

  // userPromptSubmitted only: Copilot declares \`prompt\` required on UserPromptSubmittedHookInput.
  // hooks_session.ts's userPromptSubmitHandler reads it as \`event.raw['prompt']\` and gates every
  // branch it has on the text, so without this it saw '' on every Copilot prompt and the
  // embedded-skill dedup hint could never fire. Same shape as the postToolUseFailure \`error\`
  // drop: a required field the canonical builder simply did not list.
  if (typeof (payload && payload.prompt) === 'string' && payload.prompt !== '') {
    canonical.prompt = payload.prompt
  }
  // subagentStop only: the subagent's final answer arrives as response (Copilot CLI 1.0.88,
  // tg-captures C4a-013). Forwarded under Claude Code's name for the same text,
  // last_assistant_message, which both subagent_stop handlers read. Unforwarded, they saw ''.
  if (typeof (payload && payload.response) === 'string' && payload.response !== '') {
    canonical.last_assistant_message = payload.response
  }
  // Copilot CLI's number of milliseconds: the key vscode_duplicate.ts tells one event from the next by.
  const stamp = payload && payload.timestamp
  if ((typeof stamp === 'number' && Number.isFinite(stamp)) || (typeof stamp === 'string' && stamp !== '')) {
    canonical.timestamp = stamp
  }
  let originalToolArgs = {}
  if (toolName) {
    originalToolArgs = parseMaybeJsonObject(payload && payload.toolArgs)
    // An apply_patch can send its patch as a bare string, which is no JSON object: keep it under input, the key token-goat reads the patch from.
    if (typeof payload.toolArgs === 'string' && Object.keys(originalToolArgs).length === 0 && foldToolName(toolName) === 'applypatch') {
      originalToolArgs = { input: payload.toolArgs }
    }
    canonical.tool_name = resolveCanonicalToolName(toolName)
    canonical.tool_input = remapToolInput(toolName, originalToolArgs)
  }

  // postToolUse only: confirmed via https://docs.github.com/en/copilot/reference/hooks-reference
  // that Copilot's toolResult is an object ({resultType, textResultForLlm}), not a bare string
  // or array. Without this, token-goat's tool_response consumers (hooks_read.ts's
  // extractReadOutput, hooks_bash.ts's extractBashOutput, etc. -- all of which check for a
  // string or an object keyed by output/content/text/body) never see any content, so
  // post-read/post-bash stats stay empty no matter how many tool calls happen. Extract the
  // LLM-facing text directly rather than forwarding the raw object, since textResultForLlm
  // isn't one of those recognized object keys.
  // postToolUseFailure only: Copilot's PostToolUseFailureHookInput (copilot-sdk/types.d.ts:1042)
  // carries {toolName, toolArgs, error} and no toolResult at all -- the failure text lives in
  // \`error\`, a plain string. Without forwarding it, hooks_tool_failure.ts's extractFailureText
  // finds nothing to key on and the repeat-failure brake returns pass on every single call: wired,
  // green, and doing nothing. Found by driving the installed shim rather than by a test, because
  // the handler's own tests hand it a raw payload that already has the field.
  if (typeof (payload && payload.error) === 'string' && payload.error !== '') {
    canonical.error = payload.error
  }

  const rawResult = payload && payload.toolResult
  if (rawResult && typeof rawResult === 'object') {
    const tr = rawResult
    // text_result_for_llm: Copilot's docs also describe a "VS Code compatible" snake_case
    // wire format (tool_result.text_result_for_llm) alongside the camelCase one above; try
    // both rather than assuming only the camelCase shape ever reaches this shim.
    const text = typeof tr.textResultForLlm === 'string' ? tr.textResultForLlm : tr.text_result_for_llm
    if (typeof text === 'string') canonical.tool_response = text
  }

  // process.argv[3], when present, is the absolute path to the token-goat CLI entry that ran
  // \`token-goat install --copilot\` (baked in by hookCommandFor in copilot_cli_install.ts).
  // Invoking it directly via process.execPath sidesteps PATH/cmd.exe resolution for this
  // inner call too -- confirmed live-production root cause of an *intermittent* (not the
  // original, already-fixed github/copilot-cli#4001) "(hook errored)" deny-all: even once the
  // outer command launches via its own baked process.execPath, this inner call still shelled
  // out to a bare \`token-goat\`, which depends on the npm global bin being on whatever PATH
  // Copilot spawns this hook subprocess with. Falls back to the old PATH-based shell:true
  // invocation when argv[3] is absent (an older cached hook config still pointing at a
  // freshly-reinstalled shim, or a direct dev/test invocation), so this is a pure hardening,
  // never a behavior break for configs installed before this fix. An args array (not a
  // template string) is safe here specifically because entryPath and tgEvent never touch a
  // shell -- no DEP0190 concern, unlike the shell:true fallback below.
  const entryPath = process.argv[3]
  // SessionStart bypasses the resident server and in-process path: only a child-process deadline can interrupt synchronous handler or SQLite work. TOKEN_GOAT_HOOK_SERVER=0 below also prevents that child from leaving a server process behind.
  let stdout
  if (sessionStartDeadline !== undefined) {
    try {
      stdout = await runBoundedSessionStart(entryPath, tgEvent, canonical, 'copilot_cli', sessionStartDeadline)
    } catch (error) {
      failOpenSessionStart(error && error.message ? error.message : 'hook helper failed')
      return
    }
  } else {
    // Other events retain the in-process fast path and existing fallback behavior.
    stdout = await tryInProcess(entryPath, tgEvent, canonical, 'copilot_cli')
  }
  if (stdout === undefined) {
    const res = entryPath
      ? spawnSync(process.execPath, [entryPath, 'hook', tgEvent], {
          input: JSON.stringify(canonical),
          encoding: 'utf8',
          windowsHide: true,
          timeout: shimBudgetLeft(),
          killSignal: 'SIGKILL',
          maxBuffer: SHIM_MAX_BUFFER_BYTES,
          env: Object.assign({}, process.env, { TOKEN_GOAT_HARNESS_OVERRIDE: 'copilot_cli', TOKEN_GOAT_COPILOT_HOOKS_DIR: __dirname }),
        })
      : spawnSync('token-goat hook ' + tgEvent, {
          input: JSON.stringify(canonical),
          encoding: 'utf8',
          shell: true,
          windowsHide: true,
          timeout: shimBudgetLeft(),
          killSignal: 'SIGKILL',
          maxBuffer: SHIM_MAX_BUFFER_BYTES,
          env: Object.assign({}, process.env, { TOKEN_GOAT_HARNESS_OVERRIDE: 'copilot_cli', TOKEN_GOAT_COPILOT_HOOKS_DIR: __dirname }),
        })
    if (res.status !== 0 || !res.stdout) {
      process.stdout.write('{}')
      return
    }
    stdout = res.stdout
  }

  let resp
  try {
    resp = JSON.parse(stdout)
  } catch {
    process.stdout.write('{}')
    return
  }

  process.stdout.write(JSON.stringify(translate(copilotEvent, resp, toolName, originalToolArgs, rawResult)))
}

${MATERIALIZE_SHRUNK_IMAGE_JS}

// A rewritten result keeps every field of Copilot's original toolResult (an image part, a field this shim does not know) and replaces only the text.
function rewriteToolResult(original, text) {
  const out = Object.assign({ resultType: 'success' }, original && typeof original === 'object' ? original : {})
  out.textResultForLlm = text
  if (typeof out.text_result_for_llm === 'string') out.text_result_for_llm = text
  return out
}

function translate(copilotEvent, resp, toolName, originalToolArgs, originalToolResult) {
  if (copilotEvent === 'preToolUse') {
    const hso = resp && resp.hookSpecificOutput
    const denied = resp && (resp.decision === 'block' || (hso && hso.permissionDecision === 'deny'))
    if (denied) {
      const reason =
        (resp && resp.reason) || (hso && hso.permissionDecisionReason) || 'blocked by token-goat'
      return { permissionDecision: 'deny', permissionDecisionReason: reason }
    }
    const context = extractContext(resp)
    // A shrink payload is a base64 data URL, not prose. It rides the same additionalContext field every other pre-tool hint does, so the two have to be told apart before either is forwarded: handing the model a data URL would cost far more context than the image it was shrunk from ever did. It is only ever materialized to a temp file the read argument is pointed at.
    const shrinkPayload = typeof context === 'string' && context.indexOf('data:image/') !== -1
    const out = {}
    const updated = hso && hso.updatedInput
    if (updated && typeof updated === 'object') {
      out.modifiedArgs = updated
    } else if (shrinkPayload && (toolName === 'view' || foldToolName(toolName) === 'view')) {
      // modifiedArgs REPLACES the tool call's args wholesale (ESr in the 1.0.80 bundle, see this module's header docblock), so the full original toolArgs are spread and only Copilot's own path key is swapped.
      const shrunkPath = materializeShrunkImage(context)
      if (shrunkPath) out.modifiedArgs = Object.assign({}, originalToolArgs, { path: shrunkPath })
    }
    // Every pre-tool hint token-goat emits -- read-dedup nudges, the bash surgical-read advisories, the write-path notices -- used to stop here, on the stated grounds that Copilot's preToolUse output schema has no additionalContext field. It has one, and has had one for every version this bridge was ever checked against: copilot-sdk/types.d.ts declares additionalContext as an optional string on PreToolUseHookOutput in 1.0.80, 1.0.82, 1.0.86, 1.0.87 and 1.0.88 alike, and the 1.0.88 native runtime (prebuilds/win32-x64/runtime.node) carries it in the preToolUse response key list beside the three keys already known to work -- permissionDecision, permissionDecisionReason, modifiedArgs, additionalContext, in that order, immediately before "preToolUse hook timed out; allowing the tool call to proceed". The same binary carries an aggregation limit message naming the field generically ("Ignoring additionalContext returned by a ... hook because aggregating it would exceed the ... byte limit"), which is the mechanism 1.0.88's own release note calls combining contributions within a limit. Forwarded alongside modifiedArgs rather than instead of it: the schema accepts both, and a rewritten argument is no reason to drop the sentence explaining it.
    if (context && !shrinkPayload) out.additionalContext = context
    return out
  }

  if (copilotEvent === 'postToolUse') {
    // Each field carries one thing. modifiedResult replaces the tool output, so it is sent only for a real rewrite (compression, fencing, image shrink). additionalContext carries the hint: Copilot CLI 1.0.88 appends it to the tool output itself, under the heading Tool "<name>" succeeded. Additional guidance from postToolUse hooks:, followed by the text, once (captured on the wire, tg-captures C1a; with a modifiedResult alongside, C1c, each arrives once). This branch used to also fold the hint into modifiedResult, on a 1.0.80 reading that additionalContext was dropped here, so on 1.0.88 the model got every post-tool hint twice.
    const hso = resp && resp.hookSpecificOutput
    const updatedToolOutput = hso && hso.updatedToolOutput
    const context = extractContext(resp)
    const out = {}
    if (typeof updatedToolOutput === 'string') out.modifiedResult = rewriteToolResult(originalToolResult, updatedToolOutput)
    if (context) out.additionalContext = context
    return out
  }

  if (copilotEvent === 'postToolUseFailure') {
    // The failed-tool twin of postToolUse, and the only response field it accepts is
    // additionalContext: the shipped copilot-sdk/types.d.ts says "modifiedResult or suppressOutput
    // are not honored for failure hooks", so nothing here can fence, compress or shrink the failed
    // output -- that gap is real and stays open. What is NOT open, and was the reason this event
    // went unwired for so long, is whether additionalContext reaches the model at all. It does:
    // app.js 1.0.80 at offset 2043380 either folds it into textResultForLlm (when
    // appendFailureContextToToolResult is set) or has the native
    // hookAppendPostToolUseFailureContext push {content, source:'system'} onto
    // toolResult.newMessages. That is the exact opposite of postToolUse, whose additionalContext
    // the JS side drops on the floor, so neither event's behaviour generalises to the other.
    //
    // Because this channel spends tokens rather than saving them, the handler behind it
    // (hooks_tool_failure.ts) is silent on a first failure and speaks only on an exact repeat.
    const context = extractContext(resp)
    if (context) return { additionalContext: context }
    return {}
  }

  if (copilotEvent === 'sessionStart' || copilotEvent === 'subagentStart') {
    // Neither event has a tool result to modify, so only additionalContext applies. sessionStart's
    // is the one channel that reaches the model before it picks its first read tool, so the routing
    // reminder lands there. subagentStart's is prepended to the subagent's own prompt (Copilot CLI
    // 1.0.88, capture C4a), which is where the spawn briefing belongs.
    const context = extractContext(resp)
    if (context) return { additionalContext: context }
    return {}
  }

  if (copilotEvent === 'agentStop' || copilotEvent === 'subagentStop') {
    // Confirmed against the hooks reference doc: the only accepted response
    // shape for these two events is {decision, reason} -- additionalContext
    // is not part of their schema and Copilot silently ignores it there.
    // token-goat's internal 'stop'/'subagent_stop' handlers never return a
    // real deny today (subagentStopHandler only ever logs and passes), but a
    // future deny is mapped through here rather than silently dropped.
    if (resp && resp.decision === 'block') {
      const reason = (resp && resp.reason) || 'blocked by token-goat'
      return { decision: 'block', reason: reason }
    }
    // subagentStop also takes modifiedResponse, which replaces the subagent's answer in the
    // parent's task result and in the model request built from it (Copilot CLI 1.0.88,
    // tg-captures C4a: the marker a hook returned there was all the parent's model saw).
    const stopHso = resp && resp.hookSpecificOutput
    const modifiedResponse = stopHso && stopHso.updatedToolOutput
    if (copilotEvent === 'subagentStop' && typeof modifiedResponse === 'string') {
      return { modifiedResponse: modifiedResponse }
    }
    return { decision: 'allow' }
  }

  if (copilotEvent === 'userPromptSubmitted') {
    // Copilot's own hooks reference says command-hook output here "is dropped, including
    // modifiedPrompt", and this branch used to believe it and return nothing. That is wrong for
    // additionalContext on 1.0.80, established by experiment rather than by reading: a config-file
    // command hook (at <cwd>/.github/hooks/, the project scope -- the user scope ~/.copilot/hooks/
    // was never exercised) returned {"additionalContext":"<marker>"} and the marker turned up
    // verbatim inside the session's user.message.transformedContent, wrapped in a
    // <system_reminder> block. What settles that it reached the model rather than only the on-disk
    // record is the billing: the provider's returned usage charged ~140 input tokens for a turn
    // whose raw content field is 35 bytes, so the marker's bytes were paid for whichever field
    // carried them. (The weaker argument first offered for this -- that transformedContent carries
    // an envelope the content field lacks, 29 B vs 195 B -- was measured on the control turn that
    // had no marker in it, and proves nothing about the marker.) That the model sees it is the
    // whole point: hook.start/hook.end records also persist and reach nothing.
    //
    // On 1.0.80 that was demonstrated once: of two turns, one delivered the marker and one fired
    // a hook that never ran the script. On 1.0.88 it held 5 times in 5 clean runs (tg-captures
    // C3): each wire request carried the context once, in the user message itself, as the prompt,
    // a blank line, and the context inside a <system_reminder> block.
    //
    // modifiedPrompt is NOT claimed to work and is not wanted: rewriting a user's prompt is far
    // more invasive than anything token-goat does, so only additionalContext is forwarded.
    //
    // This is also where the compaction manifest reaches the model. Copilot has no postCompact
    // hook and does not read preCompact's answer (below), so token-goat queues the manifest at
    // preCompact and the prompt handler puts it first in this answer on the next prompt
    // (PRE_COMPACT_RESUMES_ON_PROMPT in ../harness_channels.ts; tests/copilot_compaction_resume.test.ts
    // drives the captured C7 payloads through this shim). Whether the summary is recoverable from
    // events.jsonl is still not settled; see COPILOT_NO_POST_COMPACT_REASON in ../bridges_status.ts.
    const context = extractContext(resp)
    if (context) return { additionalContext: context }
    return {}
  }

  // preCompact is the genuine notification-only case. The hooks reference marks it "No --
  // notification only", both preCompact call sites in app.js (1.0.79, re-checked in 1.0.80) await
  // the hook and never assign its result, and on 1.0.88 a marker returned here as
  // additionalContext appeared zero times in the wire requests, the OTel spans and the model's
  // reply after a manual /compact (tg-captures C7 and C7d). The payload is {sessionId, timestamp,
  // cwd, transcriptPath, trigger, customInstructions}. There is no field to aim at here.
  return {}
}

function extractContext(resp) {
  const hso = resp && resp.hookSpecificOutput
  if (hso && typeof hso.additionalContext === 'string') return hso.additionalContext
  if (resp && typeof resp.systemMessage === 'string') return resp.systemMessage
  return undefined
}

// Hard outer safety net, on top of main()'s own per-step try/catch fallbacks
// (JSON.parse, readFileSync, spawnSync): a hook error must never itself cause
// Copilot's fail-closed "(hook errored)" behavior, which denies EVERY tool
// call unconditionally (the exact live-production failure mode behind
// github/copilot-cli#4001). Any uncaught exception anywhere in this script --
// including one a future code path adds that the existing per-step guards
// don't anticipate -- still guarantees stdout gets valid JSON and the
// process exits 0. process.exitCode is set explicitly and unconditionally at
// the very end of every path so nothing upstream (e.g. an unhandled-rejection
// warning in some Node versions nudging exit-code inference) can flip it.
main()
  .catch(() => {
    try {
      process.stdout.write('{}')
    } catch {
      // stdout itself is broken; nothing more can be done here.
    }
  })
  .finally(() => {
    process.exitCode = 0
    shimReleaseAbandoned()
  })
`

export { foldToolName }

const TOOL_TO_TG_MAPPING = COPILOT_CLI_TOOL_NAME_MAP

const FOLDED_MAPPING: Record<string, string> = {}
for (const [k, v] of Object.entries(TOOL_TO_TG_MAPPING)) {
  FOLDED_MAPPING[foldToolName(k)] = v
  FOLDED_MAPPING[foldToolName(v)] = v
}

/** Resolves any case or separator variant of a Copilot CLI tool name to its canonical token-goat name. */
export function resolveCanonicalToolName(name: string): string {
  if (!name || typeof name !== 'string') return name
  const direct = ownGet(TOOL_TO_TG_MAPPING, name)
  if (direct !== undefined) return direct
  const folded = foldToolName(name)
  return ownGet(FOLDED_MAPPING, folded) || name
}

/** Translates a Copilot hook payload into canonical token-goat form for testing / verification. */
export function translateCopilotPayload(raw: { event?: string; tool_name?: string; tool_input?: Record<string, unknown> }): { tool_name: string; tool_input: Record<string, unknown> } {
  const toolName = resolveCanonicalToolName(raw.tool_name || '')
  const input = { ...(raw.tool_input || {}) }
  const folded = foldToolName(raw.tool_name || '')
  if (folded === 'view' || folded === 'edit' || folded === 'create') {
    if ('path' in input && !('file_path' in input)) {
      input['file_path'] = input['path']
    }
  }
  if (folded === 'readbash' || folded === 'readpowershell') {
    // `bash_id`, the key `getBashId` in hooks_bashoutput.ts reads and the key the shim's own `normalizeToolInput` writes. This wrote `id`, so the helper that exists to verify the shim's translation certified a key nothing consumes.
    if ('shellId' in input && !('bash_id' in input)) {
      input['bash_id'] = input['shellId']
    }
  }
  return { tool_name: toolName, tool_input: input }
}
