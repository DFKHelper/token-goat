/** Wire shapes and discriminated unions shared across token-goat modules. This file is a pure type/constant leaf: it must not import from any other local module so every layer above can depend on it without cycles. */

/** Result of a hook handler. A discriminated union on `hookType` so every switch site is exhaustively checked by the compiler. Adding a new variant forces every consumer to handle it (or fail to compile). - `deny`    — block the tool call and surface `message` to the agent. - `context` — let the call proceed but inject `context` as extra context. - `rewriteInput` — let the call proceed but replace the tool input wholesale with `updatedInput` (a `PreToolUse` rewrite). Used by the bash-compression hook to transparently wrap a command in `token-goat compress`; the object replaces the entire `tool_input`, so it must carry every original field. - `rewriteOutput` — the tool already ran; replace the result text the model sees with `updatedOutput` (a `PostToolUse` rewrite, wire field `updatedToolOutput`). Per https://code.claude.com/docs/en/hooks: MCP-tool support has existed since before v2.1.121; support for built-in tools (Bash, Read, Edit, ...) was added in v2.1.121. What the docs do not say, and what made this field silently dead for built-in tools, is that the VALUE must match the tool's own output schema: `updatedOutput` is a string, but only a tool whose result is itself a string (MCP) accepts one. For an object-shaped result the harness rejects the rewrite outright and keeps the original. Measured on the recorded session corpus: 412 of 412 built-in-tool emissions rejected, 0 accepted, on every version present; 13 MCP rewrites accepted. `serializeOutput` (hook_registry.ts) therefore clones the original `tool_response` and replaces only its text-bearing field. A string is not the only accepted MCP shape, though, and reading the above as if it were is what kept image and audio blocks getting dropped: an ARRAY of MCP content blocks is accepted verbatim for an MCP tool (see `tests/fixtures/mcp_bare_array_payloads.ts`, where `updatedToolOutput: [{type:'text',...}]` reached the model unchanged). `updatedBlocks` carries that shape: when set, it is emitted in place of the string for Claude Code, so a rewrite of a mixed text+image result can put the rewritten words in a text block and still hand back the picture. Other harnesses read `updatedOutput` into a text block themselves and never see it. Only `postMcpHandler` sets it -- a blanket rebuild in `serializeOutput` would restore the original image blocks behind `postBrowserImageHandler`, whose whole job is to replace them with shrunk ones. token-goat emits this for MCP tools (`hooks_mcp.ts`'s `postMcpHandler`, unconditional aside from the `TOKEN_GOAT_MCP_COMPRESS=0` opt-out) and for WebFetch (`hooks_fetch.ts`'s `postFetchHandler`, the injection-scan fence). - `pass`    — no-op; let the call proceed unchanged. */
export type HookOutput =
  | { readonly hookType: 'deny'; readonly message: string }
  | {
      readonly hookType: 'context'
      readonly context: string
      /** The file path(s) this hint points at, supplied by the builder rather than regex-scraped back out of `context` by hint_stats.ts's extractPathCorrelator -- see that function's doc comment for the failure mode this field exists to end. Measurement only: relay.ts rebuilds the context output without it before anything reaches a harness, so it can never reach the model. Empty/absent means "this builder has no path to give", which is not the same as "no path could be found" and is treated as unobservable rather than as a failed hint (see logHintEmission). */
      readonly correlators?: readonly string[]
      /** Words for the user, never the model: Claude Code's top-level `systemMessage`. claude.exe 2.1.284's hook runner turns it into a `hook_system_message` attachment, shown as "<hook> says: ..." and skipped when the conversation is sent to the API, so it costs no tokens. Other harnesses have no such channel and drop it. */
      readonly notice?: string
    }
  | {
      readonly hookType: 'rewriteInput'
      readonly updatedInput: Record<string, unknown>
      /** Whether Claude Code may be told `permissionDecision: "allow"`: true only when rewrite_permission.ts proved the ORIGINAL call would run without a prompt anyway. Claude Code checks its rules against `updatedInput`, so an unconditional allow skipped the user's prompt for any rewritten call; false leaves the rewritten call to the normal permission flow. */
      readonly approve: boolean
    }
  | {
      readonly hookType: 'rewriteOutput'
      readonly updatedOutput: string
      readonly updatedBlocks?: readonly Record<string, unknown>[]
      /** Words of token-goat's own to deliver beside the rewritten result rather than inside it: PostToolUse `additionalContext`, which Claude Code shows as its own message next to the result: claude.exe 2.1.281's PostToolUse runner yields `updatedToolOutput` and then, independently, a `hook_additional_context` message from the same hook result, so the two travel together. For a rewrite whose body cannot carry them, because the harness numbers that body by position and every line of ours in it would push the file's lines down a number (see `harnessNumbersReadContent`). Other harnesses read only `updatedOutput`, which is why the one producer sets this only on the Claude Code Read envelope. */
      readonly context?: string
    }
  | { readonly hookType: 'pass'; readonly notice?: string }

/** Hook event names token-goat reacts to. This is a subset of the full Claude Code / Codex hook surface; expand as later layers add handlers. Declared `as const` so `HookEventName` is the exact literal union rather than `string`. */
export const HOOK_EVENTS = [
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
] as const

export type HookEventName = (typeof HOOK_EVENTS)[number]

/** Result of spawning git via `runGit`. */
export interface GitResult {
  readonly stdout: string
  readonly stderr: string
  readonly exitCode: number
  /** True only when git was started and killed for running past `timeoutMs` (exit -1 with Node's ETIMEDOUT). Exit -1 without it means git never ran or its output overflowed: git missing, a working directory that is gone, a permission failure. */
  readonly timedOut?: boolean
  /** Set only when git was started and then killed by this signal (exit -1, no `timedOut`): the run finished, so it is unknown, not a git that never ran. */
  readonly signal?: string
  /** True unless git exited by itself with an exit code. A git that did not exit by itself is unfinished: a spawn error (ENOENT or any other, including a git that never started), an abort before the spawn, a child `error` event, a run ended for running past its bound (`timedOut`), for output past the buffer (ENOBUFS in `stderr`), by an abort, or by a signal, and an exit with neither a code nor a signal. Every caller that would otherwise read the result as a definite answer (a refusal, an empty list, a missing ref, "no changes") tests this first and takes its unknown branch instead. A clean exit 1 is an answer, not an unfinished run. runGit and runGitAsync set it; a result built by hand must set it too. */
  readonly unfinished: boolean
}

/** How long a git call may run when its caller names no bound. A ceiling for one-shot calls, not a budget: the slowest call measured in this codebase's own commands was 1530 ms (`log --oneline -n 2000` in a 12,645-file repository on a loaded machine), so 30 s is about twenty times that. Residents (hook server, worker, MCP server) pass tighter explicit values; this default exists so a call that forgets one can never hang a process for good. */
export const GIT_DEFAULT_TIMEOUT_MS = 30_000

/** The opt-out of runGit's default timeout: pass it as `timeoutMs` to run git with no limit. Unbounded is never casual, so it is a named export and a guard lists every file that uses it. */
export const GIT_UNBOUNDED: unique symbol = Symbol('git-unbounded')

/** Options accepted by `runGit`. */
export interface RunGitOptions {
  readonly cwd?: string
  /** Kill the git process if it runs longer than this (ms). Omit it and `GIT_DEFAULT_TIMEOUT_MS` applies, so no call is unbounded by accident; a value that is not a positive number (0, negative, NaN) reads as omitted. Advisory callers that must never stall a hook (hooks_session.ts's hint-computation git calls) and every call made from a resident process (hook server, worker, MCP server) name a tighter value. `GIT_UNBOUNDED` is the only way to run without a limit, and tests/guards/git_calls_are_bounded.test.ts allowlists the files that may name it. A killed git returns exit -1 with `timedOut: true`: callers must read that as "unknown", never as "absent". */
  readonly timeoutMs?: number | typeof GIT_UNBOUNDED
  /** Text written to git's stdin, for a subcommand that reads a batch of queries (`cat-file --batch-check`) so one spawn answers them all. */
  readonly input?: string
  /** Variables set for this one git child, merged over the inherited environment and the pathspec switches, never replacing them; used for a setting an older git ignores where a global option would be rejected. */
  readonly env?: Readonly<Record<string, string>>
}

/** Options accepted by `runGitAsync`: those of `runGit` (its `env` is not applied by the async runner) plus a signal whose abort ends the git process tree and settles the call with exit -1. */
export interface RunGitAsyncOptions extends Omit<RunGitOptions, 'env'> {
  readonly signal?: AbortSignal
}
