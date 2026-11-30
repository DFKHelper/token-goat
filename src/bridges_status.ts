/** Bridge hook-event parity matrix. `token-goat bridges-status` is read-only introspection: it never invokes a real external harness binary. The matrix below is a hand-maintained, hardcoded snapshot of what each bridge module in `src/bridges/` actually wires, verified by reading each bridge's install writer and hook shim directly (not guessed) -- see each row's `sourceFile` and, for a gap, its `reasons` entry, which quotes or paraphrases the bridge module's own documented explanation where one exists. Columns are `HOOK_EVENTS` (`src/types.ts`) -- the closed set of internal hook event names every bridge shim validates against and every bridge install writer maps its harness-native event names onto. This is the one concrete, verifiable "shared interface" surface `types.ts`'s thin `BridgeConfig` (harness / hookScriptPath / hookSpecificOutput) doesn't itself enumerate. `hermes` and `generic` are deliberately excluded: `hermes` has no install-writer at all (see `bridges/types.ts`'s `HarnessName` docstring -- it's a real detectable identity, but not a bridge module with anything to introspect), and `generic` is the no-signal-matched fallback, not a harness. This file must be kept in sync by hand when a bridge's wiring changes -- there is deliberately no dynamic source-parsing here (that would be fragile against comment drift and wouldn't work against the built bundle, where bridge source comments don't exist). `tests/bridges_status.test.ts` guards against silent drift two ways: for `codex` and `grok` (the two bridges with a self-contained, easily isolated install writer) it actually runs the real installer against a temp `$HOME` and diffs the resulting config's wired events against this file's `implemented` set; for the rest it greps each bridge's own source file for the exact phrase this file's `reasons` entry is paraphrasing, so a docstring rewrite that changes the documented capability set fails the test instead of leaving this file stale. */

import { HOOK_EVENTS, type HookEventName } from './types.js'
import type { HarnessName } from './bridges/types.js'

export { HOOK_EVENTS }

/** One row of the parity matrix: one bridge, which of `HOOK_EVENTS` it wires, and why the rest are missing. */
export interface BridgeCapabilityRow {
  readonly harness: HarnessName
  /** Display label used in text output. */
  readonly label: string
  /** File(s) this row's data was verified against. */
  readonly sourceFile: string
  /** How strongly this row's claims are backed. See {@link BridgeVerification}. */
  readonly verification: BridgeVerification
  /** The specific evidence behind {@link verification}, so the level can be audited rather than taken on trust. */
  readonly verificationNote: string
  /** Subset of `HOOK_EVENTS` this bridge actually wires to a real hook entry. */
  readonly implemented: ReadonlySet<HookEventName>
  /** Short, documented reason for one or more *not*-implemented events -- omitted when no in-code explanation exists. */
  readonly reasons: ReadonlyArray<{ readonly events: readonly HookEventName[]; readonly reason: string }>
}

/** `notification` has zero `registerHook('notification', ...)` call sites anywhere in `src/`, so wiring it on any bridge would currently do nothing: token-goat's own relay has no server-side handler to dispatch to. Shared reason text for the several rows below that cite it. */
const NO_SERVER_HANDLER_REASON =
  "token-goat has no registered server-side handler for this event (zero registerHook('notification', ...) call sites in src/) -- wiring it client-side would currently be a no-op"

/** `stop` has a server-side handler (the unverified-work advisory in src/hooks_stop.ts) and is installed on Claude Code and Codex CLI; Copilot CLI and VS Code run an agentStop entry but their response channels drop the advisory, so both list it as unsupported (see STOP_CONTEXT_DROPPED). A bridge that cites this reason has not had its own stop hook wired or checked. */
const NO_STOP_WIRING_REASON =
  'the stop handler (src/hooks_stop.ts) exists, but this bridge does not install a stop hook and its harness has not been checked for one that accepts a non-blocking message'

/** `post_compact` is Claude Code's own event, confirmed by reading the installed binary: its hook input schema declares `hook_event_name: "PostCompact"` with a `compact_summary` string, and the runner hands a hook the finished summary verbatim. No other harness here has been shown to have an equivalent. Several have something adjacent -- pi emits `session_compact` and opencode `experimental.session.compacting` -- but neither bridge forwards a summary, and the Claude Code forks (grok, qwen, kimi) have not been re-checked against their own hooks docs. Left unwired rather than guessed at, the same standard every other row's gaps are held to. */
const NO_POST_COMPACT_EVENT_REASON =
  "post_compact is a Claude Code event (hook_event_name PostCompact, carrying compact_summary); no equivalent has been confirmed for this harness, so it is left unwired rather than guessed at"

/** Only Copilot CLI and Claude Code are known to route a failed tool result to its own event (Claude Code's PostToolUseFailure was captured on 2.1.281, and that row wires it). Every other harness here either delivers failures on its ordinary post-tool event or is not known to distinguish them at all, and this deliberately asserts the second thing about token-goat rather than the first thing about the harness: what is being stated is that no separate failure event is wired, not that the harness lacks one. Establishing the latter would need the same bundle-level read that was done for Copilot, and it has not been done for these. */
const NO_SEPARATE_FAILURE_EVENT_REASON =
  'post_tool_use_failure exists because Copilot CLI (postToolUseFailure) and Claude Code (PostToolUseFailure) route a failed tool result to a separate event instead of their post-tool one. No separate failure event is wired for this harness, so a failed tool call either arrives on post_tool_use like any other result or is not seen; which of the two has not been checked here'


/** Copilot CLI is the one harness where this has actually been checked rather than left open, so it gets its own reason. Read from the installed Copilot CLI 1.0.79 (`app.js` and `schemas/api.schema.json`): the `HookType` enum lists `preCompact` and has no `postCompact` member at all, and both `preCompact` call sites are a bare `await this.nativeHookProcessor?.event("preCompact", ...)` whose return value is never assigned -- so unlike `notification`, which reads `.additionalContext` off the same runner, nothing there consumes a pre-compaction hook's output either. That is also why copilot keeps the JSON wrapper on `pre_compact` (see EVENTS_WITH_RAW_STDOUT_CONTEXT in src/hook_registry.ts): there is nothing on the other end to read bare text. */
const COPILOT_NO_POST_COMPACT_REASON =
  "Copilot CLI has no post-compaction hook: its HookType enum (schemas/api.schema.json, 1.0.79 and 1.0.80) declares preCompact and no postCompact, and both preCompact call sites in app.js await the hook and never assign its result. Whether the summary is reachable another way is open. app.js does emit session.compaction_complete carrying summaryContent, and the session event writer subscribes to '*' -- but emit() vs emitEphemeral() does NOT gate that writer: dispatchEventHandlers runs outside the ephemeral branch in emitInternal, on('*') early-returns past every filter, and the writer's callback applies no filter of its own before handing the JSON to native recordEventJson. The durable-vs-ephemeral decision is in Rust (api_session_event_writer.rs) and was not readable. Nor is the event uniformly summary-bearing: two of the four emit sites are the branches taken when no summary exists, summaryContent is optional in the schema, and the relay session class emits the same event via emitEphemeral. A manual /compact on 1.0.88 (tg-captures C7 and C7d) fired preCompact, and a marker returned from it reached neither the wire requests nor the model. token-goat therefore queues the session manifest at preCompact and delivers it as the next userPromptSubmitted's additionalContext, which reached the model in 5 of 5 runs on 1.0.88 (tg-captures C3)"

/** subagent_start answers a harness's own subagent-start hook with the spawn briefing, so the briefing reaches the subagent without passing through the parent's history. It is wired only where that hook was shown to put additionalContext into the subagent itself: Copilot CLI 1.0.88 (captured, tg-captures C4a) and VS Code 1.137 (read from its bundle). Everywhere else the briefing keeps riding the spawn tool's prompt through pre_tool_use, which works but leaves a copy in the parent's history. */
const NO_SUBAGENT_START_REASON =
  "subagent_start is wired only where the harness's subagent-start hook was shown to deliver additionalContext into the subagent itself (Copilot CLI 1.0.88, VS Code 1.137); here the spawn briefing still rides the spawn tool's prompt through pre_tool_use"

/** How a bridge row's claims were established -- strictly by evidence recorded *in this repository*, never by recollection that someone once tried it. The distinction is load-bearing rather than decorative. Four features have shipped from here wired, tested, green and inert, and every one was caught by running the real thing -- never by a check written from the same understanding that produced the bug. A row saying `documented` is not an apology: it is the honest statement that its guarantee comes from reading, so the failure mode that reading cannot catch is still open on it. - `dogfooded`: some part of the wired path has been driven against the real harness binary, and the repo records which version and when. - `sourced`: the wire format was read out of the harness's own source or published declarations -- stronger than prose, still not a run. - `documented`: wired from the harness's documentation, with no source read and no run. */
export type BridgeVerification = 'dogfooded' | 'sourced' | 'documented'

/** Ordered strongest-first, for rendering and for the install-time notice. */
export const VERIFICATION_RANK: Record<BridgeVerification, number> = {
  dogfooded: 0,
  sourced: 1,
  documented: 2,
}

/** One-line explanation of each level, shown wherever a level is printed on its own. */
export const VERIFICATION_BLURB: Record<BridgeVerification, string> = {
  dogfooded: 'driven against the real harness binary',
  sourced: "wire format read from the harness's own source or declarations, never driven against it",
  documented: "wired from the harness's documentation only, never driven against it",
}

export const BRIDGE_CAPABILITY_MATRIX: readonly BridgeCapabilityRow[] = [
  {
    harness: 'claudecode',
    label: 'Claude Code',
    sourceFile: 'src/install.ts (HOOK_EVENT_MAP)',
    verification: 'dogfooded',
    verificationNote:
      "The harness this repo is developed and released under; CLAUDE.md requires every CLI/hook change be run against the built binary here before it ships.",
    implemented: new Set(['pre_tool_use', 'post_tool_use', 'post_tool_use_failure', 'pre_compact', 'post_compact', 'user_prompt_submit', 'stop', 'subagent_stop', 'session_start']),
    reasons: [
      { events: ['notification'], reason: NO_SERVER_HANDLER_REASON },
      { events: ['subagent_start'], reason: NO_SUBAGENT_START_REASON },
    ],
  },
  {
    harness: 'codex',
    label: 'Codex CLI',
    sourceFile: 'src/bridges/codex_install.ts (CODEX_HOOK_EVENTS, CODEX_GLOBAL_HOOK_EVENTS)',
    verification: 'dogfooded',
    verificationNote:
      'codex-cli 0.155.0, 2026-09-22: observed running the installed config.toml hooks and delivering real payloads to the shim -- PreToolUse/PostToolUse with tool_name "Bash" and tool_input.command, and PreCompact with trigger "auto" from a forced auto-compaction. A pre-tool deny was honored (the model dropped Get-Content and ran token-goat outline instead) and post-tool additionalContext reached the model; the pre-compact response did not, which is why codex is in PRE_COMPACT_CONTEXT_DROPPED. Two conditions gate the tool events and both fail silently. config.toml must carry the matching [hooks.state] trusted_hash the installer writes, and the matcher must name the tool as it appears on the hook wire -- "Bash" for shell execution, since Codex normalizes its own exec tool into Claude Code\'s vocabulary before matching, while apply_patch stays native. A matcher naming the internal spelling produced a run with eight pre_compact rows and no pre_tool_use or post_tool_use row at all, and that also stranded every queued compaction manifest. Verified end to end after the fix: a forced auto-compaction run recorded eight compactions and twelve manifest deliveries in its own rollout transcript.',
    implemented: new Set(['pre_tool_use', 'post_tool_use', 'pre_compact', 'user_prompt_submit', 'stop', 'subagent_stop']),
    reasons: [
      { events: ['post_tool_use_failure'], reason: NO_SEPARATE_FAILURE_EVENT_REASON },
      { events: ['notification'], reason: NO_SERVER_HANDLER_REASON },
      { events: ['subagent_start'], reason: NO_SUBAGENT_START_REASON },
      {
        events: ['post_compact', 'session_start'],
        reason:
          "Codex CLI 0.155.0 does declare PostCompact and SessionStart -- both appear in the hook-event enum next to PreToolUse and PreCompact, so the earlier claim that it had no session-start equivalent and no post-compact event was wrong. They stay unwired for the reason the rest of this table applies: neither channel has been measured. The post-compact input has no summary field anywhere in the binary's payload key list (session_id, turn_id, agent_id, agent_type, transcript_path, hook_event_name, model, permission_mode, trigger, tool_name, tool_input, tool_use_id), so postCompactHandler would have nothing to count, and whether SessionStart forwards additionalContext has not been run",
      },
    ],
  },
  {
    harness: 'grok',
    label: 'Grok CLI',
    sourceFile: 'src/bridges/grok_install.ts (GROK_HOOK_EVENTS)',
    verification: 'dogfooded',
    verificationNote:
      "grok 0.2.93, 2026-07-09: observed executing the global settings.json hooks config unmodified and setting GROK_SESSION_ID on every hook subprocess (src/bridges/registry.ts, src/hooks_cli.ts).",
    implemented: new Set(['pre_tool_use', 'post_tool_use', 'pre_compact', 'user_prompt_submit', 'subagent_stop']),
    reasons: [
      { events: ['post_tool_use_failure'], reason: NO_SEPARATE_FAILURE_EVENT_REASON },
      { events: ['post_compact'], reason: NO_POST_COMPACT_EVENT_REASON },
      { events: ['notification'], reason: NO_SERVER_HANDLER_REASON },
      { events: ['stop'], reason: NO_STOP_WIRING_REASON },
      { events: ['subagent_start'], reason: NO_SUBAGENT_START_REASON },
      {
        events: ['session_start'],
        reason:
          "GROK_HOOK_EVENTS (this row's explicit `install --grok` writer) mirrors install.ts's HOOK_EVENT_MAP as of the doc verification date -- Grok's real hooks doc has not been re-checked for SessionStart support since, so it is left unwired rather than guessed at (Grok's *default*, non---grok path still rides Claude Code's own settings.json directly and does receive session_start there, same as claudecode)",
      },
    ],
  },
  /** What Copilot CLI's wired events can actually carry, read from the shipping 1.0.80 bundle rather than from its hooks reference page. A row's `implemented` set says an event is wired; it deliberately says nothing about how much of that event's response the harness honors, and for Copilot the difference matters: - `pre_tool_use` deny is real, and the reason text reaches the model. The native string table (runtime.node offset 98057208) carries `permissionDecision`, `permissionDecisionReason`, the default "No reason provided." and the formatter "Denied by preToolUse hook: " as distinct literals, and app.js sets `{textResultForLlm: reason, resultType: "denied"}` per denial and filters that call out of execution. This was previously only an inference drawn from an incident comment; it is now confirmed. The fail-closed "(hook errored)" deny-all strings sit beside these, so that incident was behavior layered on top of a working deny handler, not a substitute for one. - `post_tool_use` honors `modifiedResult`, so compression, injection fencing and image shrink do reach the model: `postToolExecution` (app.js offset 2043150) assigns the returned `toolResultJson` onto the tool result in place. - `post_tool_use` also carries `additionalContext` to the model. The 1.0.80 bundle's JS path has no supplier for it, but on 1.0.88 the native side folds it in: a marker returned there reached the model once, appended to the tool output after `Tool "view" succeeded. Additional guidance from postToolUse hooks:` (tg-captures C1a), and returned beside `modifiedResult` both arrived once, the output replaced and the context appended (C1c). - Failed tool calls never reach `post_tool_use` at all. Copilot routes them to a separate `postToolUseFailure` event, which is handed only a stringified error and honors only `additionalContext`; `modifiedResult` is documented as not honored there. So on Copilot the output of a failed tool call reaches the model unfenced, uncompressed and unshrunk, and no response shape token-goat's shim can emit changes that. Known gap, deliberately recorded. What `additionalContext` does on that event is no longer doc-derived: app.js offset 2043380 reads the native processor's return and, when it carries `additionalContext`, either folds it into `textResultForLlm` (if `appendFailureContextToToolResult` is set) or formats it and pushes `{content, source: "system"}` onto `toolResult.newMessages`. So the channel is real and model-visible -- it just carries advice alongside the failure, never a replacement for it. It is wired now, as its own `post_tool_use_failure` event rather than a reuse of `post_tool_use`: routing failures through the success event would let success-path handlers mark a file as successfully read when the read failed. Because the channel spends tokens instead of saving them, its handler (`src/hooks_tool_failure.ts`) stays silent on a first failure and speaks only on an exact repeat. - `pre_compact` is wired and fires, but nothing it returns can reach the model. Both dispatch sites call it in statement position and drop the result: app.js offset 2467452 (the manual `/compact` path) and offset 2571216 (`case "execute_pre_compact_hook"`). The contrast is what makes this conclusive rather than an absence of evidence -- the same `event()` runner's return IS read for other events, e.g. `notification` at offset 2296123 assigns it and forwards `additionalContext` as a prepended system prompt. The compaction prompt is then built from session history and the user's own focus text, with no hook channel into it. So token-goat's `pre_compact` registration here is observe-only by construction: 1.0.88 confirmed it by run as well as by reading, since a marker returned there as `additionalContext` appeared nowhere in the wire requests, the OTel spans or the model's reply after a manual `/compact` (tg-captures C7 and C7d). The session manifest built there is queued and delivered on the next prompt instead, through `userPromptSubmitted` (see COPILOT_NO_POST_COMPACT_REASON above). */
  {
    harness: 'copilot_cli',
    label: 'Copilot CLI',
    sourceFile: 'src/bridges/copilot_cli_install.ts (COPILOT_CLI_HOOK_EVENTS), src/bridges/copilot_cli.ts (COPILOT_TO_TG_EVENT)',
    verification: 'dogfooded',
    verificationNote:
      "doctor's checkCopilotCli drives the installed shim end to end, and every hook payload field is cross-checked against Copilot's own declarations pinned at 1.0.80 (schemas/copilot_cli.hooks.json). On 1.0.88 the model-visible channels were captured on the wire (tg-captures): postToolUse additionalContext and modifiedResult (C1a, C1b, C1c), preToolUse additionalContext (C2a, C2b), userPromptSubmitted additionalContext in 5 of 5 runs (C3), subagentStart additionalContext at the start of the subagent's own prompt (C4a), and preCompact additionalContext reaching nothing (C7, C7d).",
    implemented: new Set([
      'session_start',
      'pre_tool_use',
      'post_tool_use',
      'pre_compact',
      'subagent_stop',
      'subagent_start',
      'user_prompt_submit',
      'post_tool_use_failure',
    ]),
    reasons: [
      { events: ['post_compact'], reason: COPILOT_NO_POST_COMPACT_REASON },
      {
        events: ['stop'],
        reason:
          'Copilot CLI runs the agentStop entry of its hooks file, but agentStop and subagentStop read only a {decision, reason} answer (copilot_cli.ts), so the unverified-work advisory has no channel and the handler passes there (STOP_CONTEXT_DROPPED)',
      },
      {
        events: ['notification'],
        reason:
          "Copilot CLI has a real 'notification' hook event, but copilot_cli.ts's COPILOT_TO_TG_EVENT deliberately leaves it (and sessionEnd/errorOccurred/permissionRequest) unimplemented rather than guessed at",
      },
    ],
  },
  {
    harness: 'gemini',
    label: 'Gemini CLI',
    sourceFile: 'src/bridges/gemini_install.ts (GEMINI_HOOK_EVENTS)',
    verification: 'sourced',
    verificationNote:
      "Verified against Gemini CLI's published hooks reference (src/bridges/gemini_install.ts); no run against a Gemini binary is recorded here.",
    implemented: new Set(['pre_tool_use', 'post_tool_use', 'pre_compact']),
    reasons: [
      { events: ['post_tool_use_failure'], reason: NO_SEPARATE_FAILURE_EVENT_REASON },
      { events: ['post_compact'], reason: NO_POST_COMPACT_EVENT_REASON },
      {
        events: ['notification', 'stop', 'user_prompt_submit', 'subagent_stop', 'subagent_start', 'session_start'],
        reason: "Gemini CLI's hooks integration only wires BeforeTool/AfterTool/PreCompress (README \"Gemini CLI users\")",
      },
    ],
  },
  {
    harness: 'qwen',
    label: 'Qwen Code',
    sourceFile: 'src/bridges/qwen_install.ts (QWEN_HOOK_EVENTS)',
    verification: 'documented',
    verificationNote:
      "Wired from QwenLM/qwen-code's hooks.md, which src/bridges/qwen_install.ts states was not live-tested against a running install.",
    implemented: new Set(['pre_tool_use', 'post_tool_use', 'pre_compact', 'user_prompt_submit', 'subagent_stop']),
    reasons: [
      { events: ['post_tool_use_failure'], reason: NO_SEPARATE_FAILURE_EVENT_REASON },
      { events: ['post_compact'], reason: NO_POST_COMPACT_EVENT_REASON },
      {
        events: ['notification'],
        reason:
          "Only five Qwen Code events have a token-goat handler; every other real event (Notification, SessionEnd, PostToolUseFailure, StopFailure, SubagentStart, PermissionRequest, TodoCreated, TodoCompleted) is left unimplemented rather than guessed at (qwen_install.ts)",
      },
      { events: ['stop'], reason: NO_STOP_WIRING_REASON },
      { events: ['subagent_start'], reason: NO_SUBAGENT_START_REASON },
      {
        events: ['session_start'],
        reason: 'QWEN_EVENT_ARG has no session-start mapping wired yet -- left unimplemented rather than guessed at',
      },
    ],
  },
  {
    harness: 'vscode',
    label: 'VS Code (Copilot agent)',
    sourceFile: 'src/bridges/vscode_install.ts (vscodeHooksDir), src/bridges/copilot_cli.ts (isVscodePayload), src/bridges/vscode_hooks.ts',
    verification: 'sourced',
    verificationNote:
      "Hook-file parsing, payload keys, tool names and response fields read from the VS Code 1.136.0 bundle (workbench.desktop.main.js, extensions/copilot/dist/extension.js, extensions/copilot/package.json); the installed shim is driven with VS Code-shaped payloads, but no run inside a live VS Code is recorded here.",
    implemented: new Set(['session_start', 'pre_tool_use', 'post_tool_use', 'user_prompt_submit', 'subagent_stop', 'subagent_start']),
    reasons: [
      {
        events: ['pre_compact', 'post_tool_use_failure'],
        reason:
          "VS Code reads the shared Copilot hooks file but maps only sessionStart, sessionEnd, userPromptSubmitted, preToolUse, postToolUse, agentStop, subagentStop and errorOccurred out of it, so the file's preCompact and postToolUseFailure entries never fire there. Re-read in the 1.138.0 bundle, where the github-copilot branch of that table still lists exactly those eight: the compaction manifest is unavailable on this harness rather than merely unwired, and unlike Copilot CLI and Codex there is no queueing fallback, because the trigger itself never arrives",
      },
      { events: ['post_compact'], reason: NO_POST_COMPACT_EVENT_REASON },
      { events: ['notification'], reason: NO_SERVER_HANDLER_REASON },
      {
        events: ['stop'],
        reason:
          'VS Code runs the agentStop entry of the shared hooks file, but its Stop hook reads only a block decision (hookSpecificOutput.decision and reason, executeStopHook in extensions/copilot/dist/extension.js, VS Code 1.140.0) and the unverified-work advisory never blocks, so the handler passes there (STOP_CONTEXT_DROPPED)',
      },
    ],
  },
  {
    harness: 'visualstudio',
    label: 'Visual Studio (Copilot agent)',
    sourceFile: 'src/bridges/visualstudio_install.ts',
    verification: 'documented',
    verificationNote:
      "MCP file locations and the servers key from Microsoft's Visual Studio MCP docs (learn.microsoft.com/en-us/visualstudio/ide/mcp-servers), instructions paths from its Copilot chat context page; no run inside a live Visual Studio is recorded here.",
    implemented: new Set(),
    reasons: [
      {
        events: [...HOOK_EVENTS],
        reason:
          'Visual Studio documents no agent hooks (GitHub lists hooks only for Copilot cloud agent and Copilot CLI), so install --visualstudio writes no hooks file and token-goat works there through its MCP tools and instructions only',
      },
    ],
  },
  {
    harness: 'kimi',
    label: 'Kimi Code CLI',
    sourceFile: 'src/bridges/kimi_install.ts (KIMI_EVENT_ARG), src/bridges/kimi.ts (KIMI_HOOK_SCRIPT)',
    verification: 'sourced',
    verificationNote:
      "Payload keys and response contract read from MoonshotAI/kimi-code's own source (externalHooksRunner/runner.ts, externalHooksService.ts); no run against a Kimi binary is recorded here.",
    implemented: new Set(['pre_tool_use', 'post_tool_use', 'pre_compact', 'user_prompt_submit', 'subagent_stop', 'session_start']),
    reasons: [
      { events: ['post_tool_use_failure'], reason: NO_SEPARATE_FAILURE_EVENT_REASON },
      { events: ['post_compact'], reason: NO_POST_COMPACT_EVENT_REASON },{ events: ['notification'], reason: NO_SERVER_HANDLER_REASON },
      { events: ['stop'], reason: NO_STOP_WIRING_REASON },
      { events: ['subagent_start'], reason: NO_SUBAGENT_START_REASON },
    ],
  },
  {
    harness: 'hermes',
    label: 'Hermes Agent',
    sourceFile: 'src/bridges/hermes_install.ts, src/bridges/hermes_hooks.ts (HERMES_EVENT_TO_TG), src/bridges/hermes.ts (HERMES_HOOK_SCRIPT)',
    verification: 'documented',
    verificationNote:
      "Event names and the tool-name mapping are transcribed from the comments in src/bridges/hermes_hooks.ts, which cite Hermes's shell_hooks.py; that upstream source was not re-read for this row, and no run against a Hermes binary is recorded here.",
    implemented: new Set(['pre_tool_use', 'post_tool_use', 'user_prompt_submit']),
    reasons: [
      {
        events: ['post_tool_use_failure', 'post_compact', 'pre_compact', 'notification', 'stop', 'subagent_start', 'subagent_stop', 'session_start'],
        reason: 'Hermes shell hooks map only pre_tool_call and pre_llm_call (HERMES_EVENT_TO_TG in src/bridges/hermes_hooks.ts), so no other token-goat event has a Hermes hook to wire',
      },
    ],
  },
  {
    harness: 'antigravity',
    label: 'Antigravity CLI (agy)',
    sourceFile: 'src/bridges/antigravity_install.ts (ANTIGRAVITY_HOOK_EVENTS), src/bridges/antigravity_hooks.ts, src/hooks_cli.ts (antigravityToCanonicalWire)',
    verification: 'documented',
    verificationNote:
      "PreToolUse/PostToolUse payload and response fields from atamel.dev's \"Where agy hooks\" (2026-07-16). The plugin layout and the Windows command form were driven against agy 1.2.11 (a plugin hook fired with the plugin directory as its working directory), but a tool event was not: agy's quota refused the model call, so no PreToolUse payload has been captured.",
    implemented: new Set(['pre_tool_use', 'post_tool_use']),
    reasons: [
      { events: ['post_tool_use_failure'], reason: NO_SEPARATE_FAILURE_EVENT_REASON },
      { events: ['post_compact'], reason: NO_POST_COMPACT_EVENT_REASON },
      { events: ['notification'], reason: NO_SERVER_HANDLER_REASON },
      { events: ['stop'], reason: NO_STOP_WIRING_REASON },
      { events: ['subagent_start'], reason: NO_SUBAGENT_START_REASON },
      {
        events: ['pre_compact', 'session_start', 'subagent_stop'],
        reason: 'agy documents PreToolUse, PostToolUse, PreInvocation, PostInvocation and Stop only: no compaction, session-start or subagent event exists to wire',
      },
      {
        events: ['user_prompt_submit'],
        reason:
          "agy's nearest event is PreInvocation, which fires before each model call rather than once per prompt, and its payload has not been captured; left unwired rather than guessed at",
      },
    ],
  },
  {
    harness: 'opencode',
    label: 'opencode',
    sourceFile: 'src/bridges/opencode.ts',
    verification: 'sourced',
    verificationNote:
      "Tool ids, parameter keys and handler behavior read directly from opencode's own source (src/bridges/opencode.ts); no run against a running gateway is recorded here.",
    implemented: new Set(['pre_tool_use', 'post_tool_use', 'pre_compact']),
    reasons: [
      { events: ['post_tool_use_failure'], reason: NO_SEPARATE_FAILURE_EVENT_REASON },
      { events: ['post_compact'], reason: NO_POST_COMPACT_EVENT_REASON },
      {
        events: ['notification', 'stop', 'user_prompt_submit', 'subagent_stop', 'subagent_start', 'session_start'],
        reason:
          "opencode's plugin API only exposes three relevant hooks -- tool.execute.before, tool.execute.after, experimental.session.compacting (opencode.ts module docstring, verified against opencode's real source)",
      },
    ],
  },
  {
    harness: 'openclaw',
    label: 'OpenClaw',
    sourceFile: 'src/bridges/openclaw.ts',
    verification: 'sourced',
    verificationNote:
      "Verified against the live plugin docs and OpenClaw's aristotle-agent/types.ts; the bridge's own note lists what stays unverified without a live instance (built-in tool names, session id).",
    implemented: new Set(['pre_tool_use', 'post_tool_use', 'pre_compact']),
    reasons: [
      { events: ['post_tool_use_failure'], reason: NO_SEPARATE_FAILURE_EVENT_REASON },
      { events: ['post_compact'], reason: NO_POST_COMPACT_EVENT_REASON },
      {
        events: ['notification', 'stop', 'user_prompt_submit', 'subagent_stop', 'subagent_start', 'session_start'],
        reason:
          "OpenClaw's in-process plugin API only exposes before_tool_call/after_tool_call/before_compaction as api.on() handlers relevant here",
      },
    ],
  },
  {
    harness: 'pi',
    label: 'pi (pi-coding-agent)',
    sourceFile: 'src/bridges/pi.ts',
    verification: 'sourced',
    verificationNote:
      "Response shape verified against pi's own TextContent/ImageContent types (src/bridges/pi.ts); no run against a pi binary is recorded here.",
    implemented: new Set(['pre_tool_use', 'post_tool_use', 'pre_compact']),
    reasons: [
      { events: ['post_tool_use_failure'], reason: NO_SEPARATE_FAILURE_EVENT_REASON },
      { events: ['post_compact'], reason: NO_POST_COMPACT_EVENT_REASON },
      {
        events: ['notification', 'stop', 'user_prompt_submit', 'subagent_stop', 'subagent_start', 'session_start'],
        reason:
          "pi's extension API subscribes to session_start/tool_call/tool_result/session_before_compact/session_compact, of which only tool_call/tool_result/session_before_compact map onto real HOOK_EVENTS names (pre_tool_use/post_tool_use/pre_compact) -- pi's own session_start event is never forwarded to token-goat's callHook()",
      },
    ],
  },
]

/** JSON-serializable shape of one matrix row, used by `--json` output. */
export interface BridgeCapabilityRowJson {
  readonly harness: HarnessName
  readonly label: string
  readonly sourceFile: string
  readonly verification: BridgeVerification
  readonly verificationNote: string
  readonly events: Readonly<Record<HookEventName, boolean>>
  readonly reasons: Readonly<Record<string, string>>
}

/** Convert the static matrix into a plain-object shape safe for `JSON.stringify`. */
export function bridgesStatusToJson(matrix: readonly BridgeCapabilityRow[] = BRIDGE_CAPABILITY_MATRIX): BridgeCapabilityRowJson[] {
  return matrix.map((row) => {
    const events = {} as Record<HookEventName, boolean>
    for (const event of HOOK_EVENTS) {
      events[event] = row.implemented.has(event)
    }
    const reasons: Record<string, string> = {}
    for (const { events: missingEvents, reason } of row.reasons) {
      for (const event of missingEvents) {
        reasons[event] = reason
      }
    }
    return {
      harness: row.harness,
      label: row.label,
      sourceFile: row.sourceFile,
      verification: row.verification,
      verificationNote: row.verificationNote,
      events,
      reasons,
    }
  })
}

/** Render the matrix as a fixed-width text table (one row per bridge, one column per `HOOK_EVENTS` entry), followed by a documented-gap legend. */
export function formatBridgesStatus(matrix: readonly BridgeCapabilityRow[] = BRIDGE_CAPABILITY_MATRIX): string {
  const lines: string[] = []
  lines.push('# Bridge hook-event parity matrix')
  lines.push('')
  lines.push('Columns: ' + HOOK_EVENTS.join(', ') + ' (source: HOOK_EVENTS in src/types.ts)')
  lines.push('Read-only static analysis of src/bridges/*_install.ts and *.ts -- never invokes a real harness binary.')
  lines.push('')

  const harnessWidth = Math.max(...matrix.map((r) => r.harness.length), 'harness'.length)
  const verifyWidth = Math.max(...matrix.map((r) => r.verification.length), 'verified'.length)
  const header = ['harness'.padEnd(harnessWidth), ...HOOK_EVENTS.map((e) => e), 'score', 'verified'.padEnd(verifyWidth)].join('  ')
  lines.push(header)

  for (const row of matrix) {
    const cells = HOOK_EVENTS.map((event) => {
      const cell = row.implemented.has(event) ? 'yes' : 'no'
      return cell.padEnd(event.length)
    })
    const score = `${row.implemented.size}/${HOOK_EVENTS.length}`
    lines.push([row.harness.padEnd(harnessWidth), ...cells, score, row.verification.padEnd(verifyWidth)].join('  '))
  }

  // A score column on its own invites reading every row as equally established. It is not: the score says which events are *wired*, and wiring is exactly what has shipped inert before. This section says how each row's claim was actually established, so a reader can tell a bridge that has been run from one that has only been read about.
  lines.push('')
  lines.push('## How each row was established')
  for (const level of Object.keys(VERIFICATION_RANK) as BridgeVerification[]) {
    lines.push(`- ${level}: ${VERIFICATION_BLURB[level]}`)
  }
  lines.push('')
  for (const row of [...matrix].sort((a, b) => VERIFICATION_RANK[a.verification] - VERIFICATION_RANK[b.verification])) {
    lines.push(`- ${row.harness} (${row.verification}): ${row.verificationNote}`)
  }

  const gapRows = matrix.filter((r) => r.reasons.length > 0)
  if (gapRows.length > 0) {
    lines.push('')
    lines.push('## Documented gaps')
    for (const row of gapRows) {
      for (const { events, reason } of row.reasons) {
        lines.push(`- ${row.harness}: ${events.join(', ')} -- ${reason}`)
      }
    }
  }

  return lines.join('\n')
}

/** The one-line caveat to print when a bridge is installed, or `null` for a bridge that has been driven against its real harness. Installing a bridge currently prints a path and nothing else, which reads as a guarantee the project cannot make for most of them: nine of the ten bridges have never been run against the harness they target, and the failure that produces is silent by construction -- hooks fire, exit clean, and change nothing. Saying so at the moment of install is the only point where the person who could notice is actually looking. */
export function installVerificationNotice(harness: HarnessName): string | null {
  const row = BRIDGE_CAPABILITY_MATRIX.find((r) => r.harness === harness)
  if (row === undefined || row.verification === 'dogfooded') return null
  return `NOTE: the ${row.label} bridge is ${row.verification} -- ${VERIFICATION_BLURB[row.verification]}. If a token-goat feature seems to do nothing here, run \`token-goat doctor\` (its "Tool names" check reports what ${row.label} actually sent) and please open an issue. Details: token-goat bridges-status.`
}
