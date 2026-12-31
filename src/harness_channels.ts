/** Which harnesses discard which hook event's response. One table, because the question is the same shape at every event -- "does what this hook returns reach the model on this harness" -- and the answer decides between returning the text and queuing it for a later channel. Two copies of that decision, one per event, is how one of them goes stale without anything failing: a hook keeps returning text, the harness keeps throwing it away, and every surface reports a hint emitted. Membership is evidence-backed in both directions and neither direction is safe by default. Adding a harness silently reroutes its output through {@link module:pending_context}; removing one silently discards it. Neither move rests on documentation alone -- see BRIDGES_STATUS in src/bridges_status.ts for the harness-level record of what each event can actually carry. */

import { getHarnessName } from './bridges/registry.js'

/** Harnesses that run the prompt-submit hook but drop whatever it returns. Empty today, and that is a finding rather than an oversight. Copilot CLI was the only member, on the strength of its own hooks reference saying command-hook output "is dropped" (https://docs.github.com/en/copilot/reference/hooks-reference). That documentation is wrong for `additionalContext`: on Copilot CLI 1.0.88, five of five runs of a user-scope command hook that returned `{"additionalContext":"<marker>"}` put the marker in the model request once, after the prompt inside a `<system_reminder>` block (tg-captures C3, wire `C3/wire/*-req-01.json`). The doc's claim about `modifiedPrompt` was not retested and is assumed to still hold; token-goat does not want that field regardless. The set and the reroute below are kept rather than deleted because they are the fallback if a future Copilot release makes the documentation true again. A hint queued by this reroute drains through `post_tool_use`, whose `additionalContext` Copilot 1.0.88 appends to the tool output (tg-captures C1a). Membership stays evidence-backed in both directions -- adding a harness silently reroutes its hints and removing one silently discards them, so neither move should ever rest on documentation alone. See BRIDGES_STATUS for the harness-level record of what each event can actually carry. */
export const PROMPT_SUBMIT_CONTEXT_DROPPED = new Set<string>([])

export function dropsPromptSubmitContext(): boolean {
  return PROMPT_SUBMIT_CONTEXT_DROPPED.has(getHarnessName())
}

/** Harnesses that fire the pre-compact hook but discard whatever it returns. Copilot CLI, Codex CLI and VS Code (1.146 and later, which runs the shared hooks file's preCompact entry and reads no message from it) are the members, and unlike the prompt-submit set above this one is not a documentation claim. Its own `schemas/api.schema.json` (1.0.79 and 1.0.80) declares `preCompact` in the `HookType` enum and has no `postCompact` member at all, and both `preCompact` call sites in app.js are a bare `await this.nativeHookProcessor?.event("preCompact", ...)` whose return value is never assigned to anything. The event fires; the response goes nowhere. That makes it a usable trigger and an unusable channel, which is exactly the shape {@link module:pending_context} exists for: build the manifest when the harness tells us a compaction is starting, queue it, and let the next tool call carry it on a channel that is read. The manifest lands after the compaction rather than before it, so it functions as recovery rather than as instructions to the summarizer -- a strictly weaker delivery than Claude Code's, and the best this harness allows. Codex CLI is the second member, measured rather than read. Codex 0.155.0 does fire PreCompact -- a forced auto-compaction (`-c model_auto_compact_token_limit=6000`) produced six of them, each carrying `trigger: "auto"` -- so the event is real and the response is not. The probe was calibrated rather than left as a bare null, because an absent marker proves nothing on its own: one shim returned the same literal marker from both `pre_compact` and `post_tool_use` in a single run, and the session rollout that recorded two real compactions contained the post-tool marker twice and the pre-compact marker zero times. Same process, same string, same transcript, opposite results. Gemini CLI and Kimi Code are members on the same footing as the hosts above: neither reads a PreCompress or PreCompact answer, so the manifest is queued (not measured on those hosts here; the shape matches the table). Qwen Code is deliberately absent because it reads hookSpecificOutput.additionalContext at PreCompact (see serializeOutput in src/hook_registry.ts). Claude Code is deliberately absent: its PreCompact runner joins every succeeded hook's raw stdout into `newCustomInstructions` and hands that to the summarizing model, which is the strongest channel any harness offers here. See EVENTS_WITH_RAW_STDOUT_CONTEXT in src/hook_registry.ts. */
export const PRE_COMPACT_CONTEXT_DROPPED = new Set<string>(['copilot_cli', 'codex', 'vscode', 'gemini', 'kimi'])

export function dropsPreCompactContext(): boolean {
  return PRE_COMPACT_CONTEXT_DROPPED.has(getHarnessName())
}

/** Harnesses whose stop hook has no non-blocking channel. VS Code is the second member: its Stop and SubagentStop read only `hookSpecificOutput.decision` and `reason` and act on `block` (executeStopHook in extensions/copilot/dist/extension.js, VS Code 1.140.0), and src/bridges/vscode_hooks.ts answers a context there with `{}`, so an advisory written and marked as given would reach no one. Copilot CLI is the first: its hooks reference (read into src/bridges/copilot_cli.ts, agentStop branch) accepts only `{decision, reason}` from agentStop and subagentStop, and silently ignores `additionalContext` there, so an advisory could only be a block, which the Stop advisory never is. */
export const STOP_CONTEXT_DROPPED = new Set<string>(['copilot_cli', 'vscode'])

export function dropsStopContext(): boolean {
  return STOP_CONTEXT_DROPPED.has(getHarnessName())
}

/** Harnesses in {@link PRE_COMPACT_CONTEXT_DROPPED} whose prompt-submit context was shown to reach the model, so the manifest queued at compaction can be delivered on the next prompt instead of waiting for a tool call. A prompt answered without tools makes no tool call, and on those harnesses the manifest used to sit queued until one came. Copilot CLI 1.0.88 is the one measured: tg-captures C3 returned a marker as userPromptSubmitted additionalContext and found it in all 5 runs, inside the user message as a `<system_reminder>` block Copilot adds itself, and tg-captures C7 found a preCompact marker zero times after a manual /compact. Kimi Code is a member on the strength of its UserPromptSubmit hook, which returns context to the model like Claude Code's (not captured on a running Kimi here). Codex is left out: its prompt-submit context has not been captured reaching the model, and a manifest delivered there on faith would be cleared from the queue as delivered while it reached nothing. */
export const PRE_COMPACT_RESUMES_ON_PROMPT = new Set<string>(['copilot_cli', 'kimi'])

export function resumesCompactionOnPrompt(): boolean {
  return PRE_COMPACT_RESUMES_ON_PROMPT.has(getHarnessName()) && !dropsPromptSubmitContext()
}

/** Harnesses whose session-start hook runs under a shim deadline and answers `{}` when it misses, so the output it owed can be queued and delivered on the first tool call instead. Copilot CLI and VS Code run the bounded shim in src/bridges/copilot_session_start.ts; Claude Code and Codex run the hook directly with no deadline to miss. */
export const SESSION_START_MAY_BE_DEFERRED = new Set<string>(['copilot_cli', 'vscode'])

export function sessionStartMayBeDeferred(host: string): boolean {
  return SESSION_START_MAY_BE_DEFERRED.has(host)
}

/** Harnesses whose pre-tool bridge acts only on a deny, an input rewrite or an image-shrink path and has no way to carry a context-only answer to the model: the pi extension's tool_call handler has no context-injection channel, and opencode and OpenClaw translate a pre-tool answer into the same three shapes. A hint returned from a pre-tool hook there reaches no one, so it is logged as a detection and not booked as shown. */
export const PRE_TOOL_CONTEXT_DROPPED = new Set<string>(['opencode', 'openclaw', 'pi'])

/** The token-goat commands that read a slice of a file, a document or a cached output: running one after a refusal that named it is following the refusal. One list for the session audit and the hint follow-through check, so a command a refusal starts to name is credited in both. tests/audit_surgical_commands_shared.test.ts fails for a command that a hook or hint names and neither list holds. */
export const SURGICAL_COMMANDS: readonly string[] = [
  'read', 'section', 'symbol', 'skeleton', 'outline', 'brief', 'bash-output', 'web-output', 'mcp-output', 'config-get', 'skill-section', 'skill-body',
  'skill-compact', 'grep', 'semantic', 'answer', 'refs', 'map', 'image-text', 'image-meta', 'json-query', 'json-outline', 'yaml-query', 'yaml-outline',
  'xml-query', 'xml-outline', 'csv-query', 'csv-profile', 'html-query', 'html-outline', 'zip-list', 'zip-read', 'compact-doc',
  'pdf-meta', 'pdf-outline', 'pdf-extract', 'xlsx-sheets', 'xlsx-head', 'xlsx-query', 'pptx-outline', 'pptx-slide', 'docx-outline', 'docx-tables', 'docx-text',
  'transcript-outline', 'transcript', 'sqlite-tables', 'sqlite-schema', 'sqlite-query', 'changed',
]

/** Commands a hook or hint names that do not read a file slice, so running one is not a substitute for a refused read. */
export const NON_SURGICAL_COMMANDS: readonly string[] = [
  'hint-stats', 'compress', 'hook', 'stats', 'replace', 'write-file', 'install', 'uninstall', 'index', 'bridges', 'hooks', 'doctor', 'config',
  'update', 'recall', 'web-history', 'logfold', 'scope', 'failures', 'resume', 'wait',
]

/** An invocation of one of {@link SURGICAL_COMMANDS} through `token-goat`, `tg` or a `node ...token-goat.mjs` launcher, after a line start or a shell separator. Matches lower-case text only. */
export const SURGICAL_COMMAND_RE = new RegExp(`(?:^|[\\s;&|(])(?:token-goat|tg|node\\s+\\S*token-goat\\.mjs)\\s+(?:${SURGICAL_COMMANDS.join('|')})\\b`)

/** Tool names, lower-cased, that run a shell command across the transcripts and hosts we read: Claude Code's Bash and PowerShell, and the names the other hosts send for their shell tool. Most hosts' names are renamed to Bash on the way in (normalizePayload); PowerShell and a transcript's own spelling are not. */
const SHELL_TOOL_NAMES: ReadonlySet<string> = new Set(['bash', 'powershell', 'shell', 'run_shell_command', 'run_terminal_command', 'shell_command', 'local_shell', 'exec_command'])

export function isShellToolName(name: string | undefined): boolean {
  return name !== undefined && SHELL_TOOL_NAMES.has(name.toLowerCase())
}
