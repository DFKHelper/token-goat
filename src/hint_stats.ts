/** Efficacy tracking + auto-suppression for token-goat's discretionary hint hooks (`token-goat hint-stats`). ## What counts as a "hint" here A hint is a *discretionary* nudge: a hook noticed the agent doing something wasteful (re-reading a file, cat-ing a whole source file, re-running an already-cached command, ...) and suggested a cheaper alternative via a `context` {@link HookOutput} (see contextOutput in hooks_common.ts). This module deliberately does NOT track every `context` output in the codebase -- only the ones wired through {@link applyHintTracking} below, which are exactly the ones this feature's Step-2 discovery pass found to be conditional, behavior-triggered nudges: - `bash_redirect`  (hooks_bash.ts, preBashHandler) -- "you used an expensive/bypassing shell read pattern (cat/tail/head/sed/python open/node readFileSync/PowerShell Get-Content/find/grep chains/rg symbol search/...), use a token-goat surgical command (or fd) instead." - `bash_recall`    (hooks_bash.ts, preBashHandler) -- "this exact command/URL/output is already cached this session, reuse it via `token-goat bash-output <id>` instead of re-running it." - `read_reread_dedup` (hooks_read.ts, preReadHandler) -- "this file (or an overlapping line range) was already read this session (or by another session/agent), don't re-read it in full." - `read_structural_nav` (hooks_read.ts preReadHandler + hooks_read_post.ts postReadHandler) -- "this file is large / has many lines, use `token-goat skeleton`/`outline`/`section` for structural navigation instead of a future full re-read." - `edit_reread_suggest` (hooks_edit.ts, postEditHandler) -- "you just edited this doc file, re-read one section via `token-goat section` instead of the whole file." - `read_batch` / `search_brake` (call_streak.ts) -- "these reads went out one turn at a time, send independent ones together" and "these searches all found nothing, search by meaning instead". Scored by call_streak.ts itself; see SELF_SCORED_HINT_CATEGORIES. - `grep_dedup_hint` / `glob_dedup_hint` (hooks_common.ts's makeDedupHintHandlers) -- "this identical search already ran". Counted and costed, never scored; see HINT_CATEGORIES. Deliberately EXCLUDED, with the reason each is not a discretionary nudge: - hooks_compact.ts's `preCompactHandler` (pre_compact manifest) -- unconditional: it fires on every single pre_compact event with no "wasteful behavior" trigger, and IS the hook's entire job (feeding session continuity into compaction). Treating it as suppressible "hint efficacy" would risk auto-suppressing session continuity itself, which is a correctness regression, not a token-savings tradeoff -- an entirely different risk class from the other categories above. - hooks_session.ts's `userPromptSubmitHandler` (branch/summary context) -- same reason: unconditional informational context, not a "you did X, try Y instead" nudge. - image_shrink.ts's `preReadImageHandler` -- returns a `context` output, but the content IS the (already-shrunk) image payload substituting for the original read, not a suggestion to do something differently next time. Suppressing it would mean serving the full-size image instead, which is a regression, not a "was this tip useful" question. - hooks_mcp.ts's MCP output compression -- returns `rewriteOutput`, not `context`; the tool call already happened and this only changes what the model sees of a result already produced, not a suggestion about what to do differently. - hooks_agent_spawn.ts's subagent briefing -- returns `rewriteInput` (it rewrites the Agent tool's own prompt before the call), not a `context` hint. ## Honest signal design (see also the module's own emission/detection code below) Every one of the five correlator-scored categories gets a REAL automatic "acted on" signal, not a fabricated one: each hint's own text is mined (via {@link extractPathCorrelator} or the bash-output-id regex in `classifyBashHint`) for the *specific* file path or cache id the hint pointed at. A pending row is only created when that extraction succeeds. The subsequent `post_tool_use` advisory handler at the bottom of this file then checks, for every tool call in the same session for up to {@link ACTED_ON_WINDOW} further tool calls, whether a Bash command was run that both mentions `token-goat` and mentions that exact correlator -- i.e. did the agent actually follow the specific pointer this hint gave, not just "did some unrelated token-goat command happen to run afterward." This is a real, session-scoped, hook-dispatch-order-based correlation, not guesswork. It is still a PROXY for causation, not proof: a match means the agent ran the suggested command shortly after the hint, but cannot prove the hint caused that (the agent might have been about to do it anyway). This is disclosed here and in the CLI output rather than asserted as certainty. When no correlator is supplied or can be extracted (a small minority of branches with no path/id in their message, e.g. the "collapse grep|grep" or "unbalanced shell quoting, use Write tool" hints), the emission is logged as resolved immediately and marked `observable = 0`: no later command can match a pointer the row does not carry, so no verdict about it was ever observed. Efficacy skips those rows in both numerator and denominator rather than booking a verdict for them. It used to book one, and which way depended on the category's polarity -- a redirect hint booked 0 because the substitute it named was never seen, a suppression hint booked 1 because the re-read it warned against was never seen either. Both readings are defensible and both are inventions, and mixing an invention into a measured rate is what held `bash_redirect` at a reported 0.86% when its observed figure was 1.15%: 174 of its 698 rows carried no pointer at all. `token-goat hint-stats --mark-effective/--mark-ineffective <category>` exists as a human override/supplement for exactly this gap; it is tracked as a SEPARATE counter (hint_manual_marks) and never blended into the automatic acted_on/emitted percentage, so the two signals are never silently conflated. ## "model" vs. harness The spec for this feature asked for a `(category, model, sessionId)` suppression key. This codebase's {@link HookEvent} (hook_registry.ts) carries no LLM model identifier anywhere -- Claude Code's hook payload does not expose which model is running, and no other bridge in src/bridges does either (verified: no `model` field exists on HookEvent, its `raw` payload, or in any bridge normalizer). Rather than fabricate a model dimension, this module uses {@link getHarnessName} (bridges/registry.ts) -- the harness/CLI driving the session (Claude Code, Codex, Gemini, ...) -- as the closest real, already-existing analog. This is called out explicitly here and in the CLI/README so "harness" is never mistaken for "LLM model." ## Suppression persistence `shouldSuppress` is re-evaluated by querying hint_emissions on every call (hook invocations are short-lived CLI processes with no shared memory -- see db.ts's WAL/busy_timeout doc comment -- so there is no in-process cache to hold a "suppressed this session" flag across calls). Suppression is scoped to `(category, harness)`, not further split by session, because the underlying data store is the one shared cross-session/cross-process `global.db` and a single session rarely emits `min_sample_size` occurrences of one category on its own. In practice this means: once a category's cumulative (category, harness) efficacy is confidently under the bar (see {@link suppressesAt}), it stays suppressed for every session using that harness until `token-goat hint-stats --reset` is run -- a deliberate, disclosed deviation from a literal "resets every session" reading, chosen because nothing in this codebase's hook-process model could implement true per-session-only suppression honestly. ## Probe recovery (`hints.backoff_thresholds`) A suppressed category would otherwise stay suppressed forever: {@link logHintEmission} is only ever reached on the NOT-suppressed branch of {@link applyHintTracking}, so a fully suppressed category can never accumulate the fresh acted-on signal that would lift its upper bound back over the bar. `hints.backoff_thresholds` (an ascending list of occasion counts, e.g. `[1, 3, 10, 30]`) fixes this with a classic backoff-retry schedule: while a category stays suppressed, {@link isProbeOccasion} counts consecutive suppressed occasions since suppression began (persisted durably in the `hint_suppression_probes` table -- see db.ts's schema comment -- because hook invocations are short-lived processes with no shared in-memory counter, same reasoning as `shouldSuppress` above). At the 1st, 3rd, 10th, 30th, ... matching occasion, the hint is let through as a genuine "probe": shown to the caller AND logged via `logHintEmission` like any normal emission, so a real acted-on signal can move `categoryStats` on the very next `shouldSuppress` check. A probe occasion does NOT reset the streak counter by itself -- only a category actually exiting suppression (the top-level `shouldSuppress` check returning `false` again) does, via {@link applyHintTracking}'s not-suppressed branch. This is a deliberate reading of "count occasions since last shown": if a probe firing reset the counter to 0 every time, the very next suppressed occasion would immediately re-match the smallest configured threshold (1, by default), turning probing into "show it every single time" and making the 3rd/10th/30th thresholds unreachable -- an anchored-at-suppression-onset counter is the only reading under which all four configured thresholds do anything. An empty `backoff_thresholds` (`[]`) means no probes at all -- suppression is permanent until a manual `--reset`, matching this array's pre-existing round-trip-tested "empty means off" default-empty-list semantics in config.ts. */

import { getDb, pauseTelemetryAfterBusy, SCHEMA_VERSION, telemetryWritesPaused } from './db.js'
import { globalDbPath } from './constants.js'
import { getHarnessName } from './bridges/registry.js'
import { PRE_TOOL_CONTEXT_DROPPED, isShellToolName } from './harness_channels.js'
import { loadConfig } from './config.js'
import type { HintStatsConfig } from './config_types.js'
import { registerHook, sessionStateKey, type HookEvent } from './hook_registry.js'
import { passOutput } from './hooks_common.js'
import { HOOK_PROBE_ENV } from './stats.js'
import type { HookOutput } from './types.js'
import { normalizePathForwardSlash } from './util.js'

export const HINT_CATEGORIES = [
  'bash_redirect',
  'bash_recall',
  'read_reread_dedup',
  'read_structural_nav',
  'edit_reread_suggest',
  // call_streak.ts: serial read-only calls that could have gone out in one message, and consecutive searches that found nothing. Both are scored by that module itself (see SELF_SCORED_HINT_CATEGORIES).
  'read_batch',
  'search_brake',
  // The Grep/Glob dedup notes from hooks_common.ts's makeDedupHintHandlers. Logged with no correlator, so they count as spend and emissions but never as a verdict: the note is attached to the re-run it describes, so no later call can show whether it was heeded.
  'grep_dedup_hint',
  'glob_dedup_hint',
  // recovery_pairs.ts: a failed Bash command that an earlier session learned a fix for. Logged with no correlator: the fix may be run in many spellings, so the pair store scores it (helped and hurt) rather than a pointer match.
  'recovery_pair',
  // edit_near_miss.ts: a failed Edit whose old_string differs from the file only by whitespace, punctuation or indentation. Logged with no correlator: the corrected edit may be retyped in any spelling, so it counts as spend and emissions but never a verdict.
  'edit_near_miss',
  // path_miss.ts: a tool call named a path that does not exist and an existing path is plausibly the one meant. Logged with no correlator: the corrected call may name the path in any spelling, so it counts as spend and emissions but never a verdict.
  'path_miss',
  // edit_callers_tests.ts (upcoming): after an edit, the callers and tests of the edited symbol, emitted through showHintOnce so it repeats only when they change.
  'edit_callers_tests',
  // duplicate_function.ts (upcoming): after an edit, a warning that the new function duplicates an existing one, emitted through showHintOnce so it repeats only when the duplicate changes.
  'duplicate_function',
  // hooks_tool_failure.ts: a failed call whose exact error this session already advised on. Logged with no correlator, so it counts as spend and emissions but never a verdict.
  'repeat_failure',
  // call_streak.ts: a second look in a row at one log file, pointing at token-goat wait. Uncorrelated.
  'wait_poll',
] as const

export type HintCategory = (typeof HINT_CATEGORIES)[number]

export function isHintCategory(value: string): value is HintCategory {
  return (HINT_CATEGORIES as readonly string[]).includes(value)
}

// Wording revision per category: bump a category's number when its hint text changes, so its verdict is earned by the new wording alone. Rows stamped with any other number (including the 0 that pre-v18 rows carry) are excluded from categoryStats.
export const HINT_TEXT_REVISIONS: Readonly<Record<HintCategory, number>> = {
  bash_redirect: 1,
  bash_recall: 1,
  read_reread_dedup: 1,
  read_structural_nav: 1,
  edit_reread_suggest: 1,
  read_batch: 1,
  search_brake: 1,
  grep_dedup_hint: 1,
  glob_dedup_hint: 1,
  recovery_pair: 1,
  edit_near_miss: 1,
  path_miss: 1,
  edit_callers_tests: 1,
  duplicate_function: 1,
  repeat_failure: 1,
  wait_poll: 1,
}

// How many subsequent tool-use events (any tool) a pending hint stays eligible for auto-detected credit before it's given up on as "not acted on." 5 is deliberately small: the categories tracked here are all "do the narrower thing right now instead" nudges, so a genuine follow-through should show up within the immediate next couple of tool calls, not dozens of turns later where crediting it to this specific hint would stop being credible.
const ACTED_ON_WINDOW = 5

interface Classification {
  category: HintCategory
  correlator: string | null
}

/** FALLBACK ONLY, for hint builders that do not yet pass their own path via HookOutput's `correlators` field. Best-effort extraction of the specific file path a hint's text points at, so the acted-on check can require the SAME path to reappear in a later command rather than crediting any unrelated token-goat invocation. Matches a Windows drive-letter path or a POSIX/relative path run of non-whitespace/non-quote characters; trims trailing punctuation a hint's own sentence structure might have appended (a period, closing backtick/quote, etc.). Why it is a fallback and not the mechanism: scraping a path back out of already-rendered prose cannot tell a path from any other slash-bearing English. The third alternative below is a bare `/`, so the words "For a whole function/class" in this codebase's own sed-range hint yielded the correlator `/class`, and a relative `src/hooks_read.ts` yielded `/hooks_read.ts` (nothing in the pattern matches the `src` before the slash). Measured against the author's global ledger on 2026-09-20: of 697 `bash_redirect` emissions, 245 carried `/class`, 174 carried no correlator at all, and only 153 carried a path a later command could plausibly repeat -- so 78% of the category was scored `acted_on = 0` by construction and the published 0.9% efficacy figure was not a measurement of anything. A builder knows its own path; prose does not. */
// Literal `::<placeholder>` suffixes this codebase's own hint text templates splice onto a real path (e.g. hooks_edit.ts's `... + '::HeadingName"` ...`, hooks_read.ts's `::SectionName`, `::<field>`, `::Symbol`) so a human reads them as "put a heading/symbol name here" -- not real values. An agent that actually follows the hint substitutes its own concrete heading or symbol, so the command it runs shares the path but never this exact placeholder text, and isActedOn's `command.includes(correlator)` check can then never match: acted_on is permanently 0 for every hint text that embeds one of these, silently pinning the category's efficacy at 0% until it crosses shouldSuppress's threshold and gets auto-suppressed despite perfect real-world follow-through. `::compilerOptions` is deliberately excluded -- that one names a real, specific tsconfig field in its hint text, not a fill-in-the-blank. `Heading`, `sectionName`, and `table_name` (hooks_bash.ts's extractNodeFileRead/markdown-heading-grep hints) were missing here for the same reason until this fix -- adding a new hint template with a fresh `::<Placeholder>` string is exactly the failure mode this set exists to catch, so grep the codebase for `::[A-Za-z][A-Za-z0-9_]*["'`]` in hint text before assuming it's covered.
const KNOWN_CORRELATOR_PLACEHOLDERS = new Set([
  'Heading',
  'HeadingName',
  'SectionHeading',
  'SectionName',
  'sectionName',
  'Symbol',
  'SymbolName',
  'table_name',
  'name',
])

/** A single hint emission can cover several files: hooks_bash.ts's sed/awk line-range branch joins one hint per file into one `contextOutput`, so one row in `hint_emissions` stands for two or three paths. The chosen representation is the SET, not a primary path -- picking the first would score a genuine follow-through on the second file as a failure, which is the same false-negative class this whole change exists to remove -- stored newline-separated in the existing TEXT column (no schema change; a real path can never contain a newline). {@link isActedOn} and {@link isDefiance} therefore match on ANY member: running the surgical command for any one of the named files is follow-through, and re-reading any one of them whole is defiance. */
function joinCorrelators(correlators: readonly string[]): string | null {
  const kept = correlators.filter((c) => c !== '' && !c.includes('\n'))
  return kept.length === 0 ? null : [...new Set(kept)].join('\n')
}

/** Split a stored correlator back into the set {@link joinCorrelators} wrote. A pre-existing single-value row has no newline and comes back as a one-element set, so every row written before this field existed keeps its exact old matching behavior. */
function splitCorrelators(correlator: string): string[] {
  return correlator.split('\n').filter((c) => c !== '')
}

export function extractPathCorrelator(text: string): string | null {
  const m = /(?:[A-Za-z]:[\\/]|\.{1,2}\/|\/)[^\s"'`]+/.exec(text)
  if (m === null) return null
  const cleaned = m[0].replace(/[`"'.,;:)]+$/, '')
  const sepIdx = cleaned.indexOf('::')
  if (sepIdx === -1) return cleaned
  const suffix = cleaned.slice(sepIdx + 2)
  if (/^<[^<>]*>$/.test(suffix) || KNOWN_CORRELATOR_PLACEHOLDERS.has(suffix)) {
    return cleaned.slice(0, sepIdx)
  }
  return cleaned
}

/** Classifier for hooks_bash.ts's preBashHandler hints. */
export function classifyBashHint(text: string): Classification {
  // The `--file "<path>"` form (used by the tasks-output and Python-transcript hints) must be matched before the bare-id form below: `[A-Za-z0-9_.-]+` includes `-`, so it would otherwise capture the literal flag token `--file` itself as the correlator, and isActedOn's `command.includes(correlator)` would then credit ANY later `bash-output --file <anything>` call as having followed this hint, regardless of which file it actually points at.
  const fileMatch = /token-goat bash-output --file "([^"]+)"/.exec(text)
  if (fileMatch?.[1] !== undefined) {
    return { category: 'bash_recall', correlator: fileMatch[1] }
  }
  const idMatch = /token-goat bash-output ([A-Za-z0-9_.-]+)/.exec(text)
  if (idMatch?.[1] !== undefined) {
    return { category: 'bash_recall', correlator: idMatch[1] }
  }
  return { category: 'bash_redirect', correlator: extractPathCorrelator(text) }
}

/** Classifier for the Read hook's hints: hooks_read.ts's preReadHandler and hooks_read_post.ts's postReadHandler. */
export function classifyReadHint(text: string): Classification {
  const category: HintCategory = /already read|already been read/i.test(text) ? 'read_reread_dedup' : 'read_structural_nav'
  return { category, correlator: extractPathCorrelator(text) }
}

/** Classifier for hooks_edit.ts's postEditHandler hint. */
export function classifyEditHint(text: string): Classification {
  return { category: 'edit_reread_suggest', correlator: extractPathCorrelator(text) }
}

/** Classifier for a hint whose category is fixed by its producer and whose text names no path to correlate on. */
export function uncorrelatedHint(category: HintCategory): (text: string) => Classification {
  return () => ({ category, correlator: null })
}

/** Categories whose acted-on verdict comes from the module that emitted them ({@link settleSelfScoredHints}) rather than from a later Bash command naming a correlator: what they ask for is a pattern of calls, which no single command can show. Their rows are observable whatever their correlator, which holds the emitting agent's {@link sessionStateKey} rather than a pointer, and {@link resolvePendingHintsForEvent} leaves them alone. */
const SELF_SCORED_HINT_CATEGORIES: ReadonlySet<HintCategory> = new Set<HintCategory>(['read_batch', 'search_brake'])

/** Settle every pending emission of a self-scored category this agent logged with the verdict its emitter observed. Claude Code subagents share their parent's session_id, so the rows are matched on the agent key their emitter logged as the correlator too: one agent's verdict never resolves another's row. `null` closes the rows as unobservable: no verdict was seen, so hint-stats leaves them out of efficacy. */
export function settleSelfScoredHints(category: HintCategory, event: HookEvent, actedOn: boolean | null): void {
  try {
    getDb(globalDbPath())
      .prepare(`UPDATE hint_emissions SET acted_on = ?, observable = ?, resolved = 1 WHERE category = ? AND session_id = ? AND correlator IS ? AND resolved = 0`)
      .run(actedOn === true ? 1 : 0, actedOn === null ? 0 : 1, category, event.sessionId, sessionStateKey(event))
  } catch {
    // Fail-soft, same contract as logHintEmission.
  }
}

/** Whether `occasion` (a 1-based count of consecutive suppressed occasions since a category last had a hint actually shown) is a scheduled probe point under `thresholds`. `thresholds` need not arrive pre-sorted or pre-filtered -- non-positive entries are dropped and the rest sorted ascending before matching, since `hints.backoff_thresholds` is user-settable via `config set` with no ordering guarantee. An empty (or all-non-positive) list never probes, preserving the documented "no probes, suppression is permanent" behavior for `backoff_thresholds: []`. Once `occasion` exceeds the largest configured threshold, it probes every multiple of that largest threshold thereafter (e.g. every 30th occasion beyond an initial `[1, 3, 10, 30]` schedule). */
export function isProbeOccasion(occasion: number, thresholds: readonly number[]): boolean {
  const sorted = [...new Set(thresholds.filter((t) => t > 0))].sort((a, b) => a - b)
  if (sorted.length === 0) return false
  if (sorted.includes(occasion)) return true
  const last = sorted[sorted.length - 1]!
  return occasion > last && occasion % last === 0
}

/** Increment and return the durable `(category, harness)` suppressed-occasion streak backing {@link isProbeOccasion} -- see hint_suppression_probes' schema comment in db.ts and this module's "Probe recovery" doc-comment section for why this counter exists and how it's scoped. Fail-soft like every other hook-path DB write here: a failure returns 0, which {@link isProbeOccasion} never treats as a probe match for any non-empty threshold list, so a transient DB error degrades to "stay suppressed" rather than accidentally probing. */
function bumpSuppressionStreak(category: HintCategory): number {
  try {
    const db = getDb(globalDbPath())
    const harness = getHarnessName()
    db.prepare(
      `INSERT INTO hint_suppression_probes (category, harness, streak) VALUES (@category, @harness, 1)
       ON CONFLICT(category, harness) DO UPDATE SET streak = streak + 1`,
    ).run({ category, harness })
    const row = db.prepare(`SELECT streak FROM hint_suppression_probes WHERE category = ? AND harness = ?`).get(category, harness) as
      | { streak: number }
      | undefined
    return row?.streak ?? 0
  } catch {
    return 0
  }
}

/** Reset the streak counter for `(category, harness)` back to 0 -- called whenever a category is NOT currently suppressed, so a later suppression episode's backoff schedule starts fresh from occasion 1. A no-op (not an error) when no row exists yet for this category/harness. */
function resetSuppressionStreak(category: HintCategory): void {
  try {
    const db = getDb(globalDbPath())
    db.prepare(`UPDATE hint_suppression_probes SET streak = 0 WHERE category = ? AND harness = ?`).run(category, getHarnessName())
  } catch {
    // Fail-soft, same contract as logHintEmission.
  }
}

/** Wrap a hook handler's already-computed {@link HookOutput}: non-`context` outputs pass through untouched (deny/pass/rewrite* are not hints in this module's sense -- see the module doc comment). A `context` output is classified via `classify`, checked against {@link shouldSuppress}. When suppressed, this occasion's streak is bumped and checked against `hints.backoff_thresholds` via {@link isProbeOccasion}: a matching occasion is let through and logged as a genuine probe (see the module doc comment's "Probe recovery" section); any other suppressed occasion is swapped for a silent `passOutput()`, same as before probing existed. When not suppressed, the streak is reset (a fresh suppression episode later starts its backoff schedule over from occasion 1) and the emission is logged via {@link logHintEmission} as always. Called from each instrumented hook file's thin public wrapper (e.g. hooks_bash.ts's `preBashHandler` calling into the renamed `preBashHandlerInner`) rather than from inside the ~30-branch handler bodies themselves, so none of those branches' own logic needed touching -- every `context` output they can possibly produce is intercepted at the one return boundary. */
export function applyHintTracking(event: HookEvent, output: HookOutput, classify: (text: string) => Classification): HookOutput {
  if (output.hookType !== 'context') return output
  // A diagnostic's own hook call (doctor's preToolUse check) is not one an agent saw, so it counts toward no hint's emission, suppression or backoff, and on a machine nothing was indexed on it creates no ledger.
  if (process.env[HOOK_PROBE_ENV] === '1') return output
  const classified = classify(output.context)
  const { category } = classified
  // A builder that supplied its own correlators wins outright over classify's regex scrape, including when it supplied an empty list: an empty list is the builder saying "this hint names no file", which is a truthful null, where the scrape on that same text returns whatever path-shaped run of characters the prose happens to contain. See extractPathCorrelator's doc comment for the measured damage the scrape did.
  const correlator = output.correlators === undefined ? classified.correlator : joinCorrelators(output.correlators)
  // A pre_tool_use-emitted hint (bash_redirect/bash_recall from preBashHandler, read_structural_nav/read_reread_dedup from preReadHandler) is always followed, in a guaranteed-next, separate `token-goat hook post_tool_use` process invocation, by resolvePendingHintsForEvent processing that SAME tool call's own post_tool_use event before any genuinely later tool call can occur -- consuming one calls_remaining unit against the very command the hint was warning about, not a "further" call. A post_tool_use-emitted hint (edit_reread_suggest from postEditHandler, or any hint from postReadHandler) does not have this problem: resolvePendingHintsForEvent is registered before those handlers (hint_stats.ts is pulled in transitively by hooks_read.ts, the first hook module relay.ts imports), so it runs earlier in the same runHook pass and never sees a row that handler hasn't inserted yet. Compensate only for the pre_tool_use case so both paths get the documented ACTED_ON_WINDOW worth of genuinely subsequent chances.
  const compensateSelfResolve = event.eventName === 'pre_tool_use'
  if (compensateSelfResolve && PRE_TOOL_CONTEXT_DROPPED.has(getHarnessName())) {
    // The host throws a context-only pre-tool answer away, so the agent never saw this hint: a detection, not an emission.
    logSuppressedDetection(category, event.sessionId, correlator)
    return passOutput()
  }
  if (shouldSuppress(category, event.sessionId)) {
    const occasion = bumpSuppressionStreak(category)
    const thresholds = loadConfig().hints.backoff_thresholds
    if (!isProbeOccasion(occasion, thresholds)) {
      logSuppressedDetection(category, event.sessionId, correlator)
      return passOutput()
    }
    // Probe occasion: let it through and log it exactly like a normal (non-suppressed) emission -- see the module doc comment for why the streak is deliberately NOT reset here.
    logHintEmission(category, event.sessionId, correlator, compensateSelfResolve, output.context.length, toolUseIdOf(event), event.agentId ?? null)
    return output
  }
  resetSuppressionStreak(category)
  logHintEmission(category, event.sessionId, correlator, compensateSelfResolve, output.context.length, toolUseIdOf(event), event.agentId ?? null)
  return output
}

/** Record a detection the agent never saw: auto-suppressed, or declined by a hint's own net-benefit gate. Until this existed, a suppressed detection left no trace at all, so the ledger could not tell a category that had been muted into silence from one that had simply stopped triggering -- and those call for opposite actions. The row is written zero-byte (nothing was shown, so nothing was spent), `displayed = 0`, `observable = 0` (no verdict was available about a hint nobody read) and already resolved, so it never occupies a slot in the pending-resolution scan. It carries its correlator anyway: what a suppressed category keeps firing on is the first thing worth knowing when deciding whether to fix it or retire it. Retention is hint_emissions' own 180-day window -- pruneHintEmissions (stats.ts) deletes on emitted_at with no other predicate, so these rows age out with the rest rather than accumulating the way an unpruned counter table would. */
export function logSuppressedDetection(category: HintCategory, sessionId: string, correlator: string | null): void {
  try {
    getDb(globalDbPath())
      .prepare(
        `INSERT INTO hint_emissions (category, session_id, harness, correlator, emitted_at, resolved, acted_on, calls_remaining, bytes_emitted, observable, displayed, text_revision)
         VALUES (@category, @sessionId, @harness, @correlator, @emittedAt, 1, 0, 0, 0, 0, 0, @textRevision)`,
      )
      .run({ category, sessionId, harness: getHarnessName(), correlator, emittedAt: Date.now(), textRevision: HINT_TEXT_REVISIONS[category] })
  } catch {
    // Fail-soft, same contract as logHintEmission: a tracking failure must never change what the hook returns.
  }
}

/** Fail-soft: never throws, matching every other hook-path DB write in this codebase (see recall_index.ts's indexRecallEntry doc comment). `bytesEmitted` is the hint text's own length (the real cost of injecting it into context) -- left `null` (never defaulted to 0) when the caller has no figure to give, so a legacy/untracked emission stays honestly distinguishable from a genuine zero-byte spend; see hint_emissions.bytes_emitted's schema comment in db.ts. */
export function logHintEmission(category: HintCategory, sessionId: string, correlator: string | null, compensateSelfResolve = false, bytesEmitted: number | null = null, toolCallId: string | null = null, agentKey: string | null = null): void {
  try {
    const db = getDb(globalDbPath())
    // A self-scored category waits for its emitter's verdict instead of a correlator.
    const observable = correlator !== null || SELF_SCORED_HINT_CATEGORIES.has(category)
    const resolved = observable ? 0 : 1
    // A row with no correlator names nothing a later command could match, so no verdict about it is ever observed. It used to be booked as a failure here, except in a suppression category where it was booked as a success instead -- two opposite fabrications, both averaged into a measured rate. It is now marked unobservable and left at acted_on=0, which the efficacy queries skip entirely rather than read; see the hint_emissions.observable schema comment in db.ts.
    const window = ACTED_ON_WINDOW + (compensateSelfResolve ? 1 : 0)
    db.prepare(
      `INSERT INTO hint_emissions (category, session_id, harness, correlator, emitted_at, resolved, acted_on, calls_remaining, bytes_emitted, observable, text_revision, tool_call_id, agent_key)
       VALUES (@category, @sessionId, @harness, @correlator, @emittedAt, @resolved, 0, @callsRemaining, @bytesEmitted, @observable, @textRevision, @toolCallId, @agentKey)`,
    ).run({
      category,
      sessionId,
      harness: getHarnessName(),
      correlator,
      emittedAt: Date.now(),
      resolved,
      callsRemaining: observable ? window : 0,
      bytesEmitted,
      observable: observable ? 1 : 0,
      textRevision: HINT_TEXT_REVISIONS[category],
      toolCallId,
      agentKey,
    })
  } catch {
    // Fail-soft: a hint-tracking failure must never block the hint (or the tool call) it accompanies.
  }
}

// Matches "token-goat" only when it appears as a standalone command/argument token (bounded by start-of-string, whitespace, or a shell operator on the left and whitespace/end-of-string on the right) -- NOT when it's merely a path segment, e.g. `cat C:/Projects/token-goat/src/foo.ts`. This project's own working directory is literally named "token-goat", so a naive `.includes('token-goat')` would be trivially satisfied by any command whose target path lies inside this repo, defeating the whole point of checking that the CLI was actually invoked.
const TOKEN_GOAT_INVOCATION_RE = /(?:^|[\s;&|])(?:token-goat|tg)(?=[\s]|$)/

/** True when `command` contains `correlator` as a whole path/id token, not merely as a prefix or suffix of a longer, unrelated one (e.g. correlator `foo.ts` must not match `foo.tsx`, id `ab12` must not match `ab1234`, and correlator `1234abcd` must not match `x1234abcd`) -- mirrors the boundary check other prefix/suffix-matching code in this codebase (e.g. read_commands.ts's endsWithPathBoundary / coverage_query.ts's endsWithPathBoundaryLocal, and skill_cache.ts's session-fragment guard) already applies. Requires the character immediately before AND after every match to be absent or not a path/id-continuation character (alphanumeric, `_`, `.`, `-`) -- a correlator extracted from a hint's own text always starts and ends at such a boundary there, but that says nothing about whether a later, unrelated command happens to embed the same substring glued onto a longer token, so both sides of every match in `command` must be checked independently. */
function commandMentionsCorrelator(command: string, correlator: string): boolean {
  let idx = command.indexOf(correlator)
  while (idx !== -1) {
    const before = idx > 0 ? command[idx - 1] : undefined
    const after = command[idx + correlator.length]
    const beforeOk = before === undefined || !/[A-Za-z0-9_.-]/.test(before)
    const afterOk = after === undefined || !/[A-Za-z0-9_.-]/.test(after)
    if (beforeOk && afterOk) return true
    idx = command.indexOf(correlator, idx + 1)
  }
  return false
}

/** Categories whose hint asks the agent NOT to do something ("you already read this file, recall it instead of re-reading"). Compliance with one of these is an *absence*: the agent reads nothing and moves on, so there is no command to observe. The redirect categories are the opposite -- they name a cheaper command to run instead, and running it is the observable proof. Measuring these with the same presence test made them structurally unable to score: every row resolved `acted_on = 0` no matter how well the hint worked, efficacy sat at exactly 0%, and `shouldSuppress` muted the category for good once `min_sample_size` rows had accrued. So the hints that save the most -- the ones that stop a whole re-read -- were the first to turn themselves off, on evidence that could not exist. Polarity is therefore inverted for these: assume compliance, and count only observed defiance against them. */
const SUPPRESSION_HINT_CATEGORIES: ReadonlySet<HintCategory> = new Set<HintCategory>([
  'read_reread_dedup',
  'edit_reread_suggest',
  'read_structural_nav',
])

/** True when this category's hint asks for an absence rather than a substitute command. */
export function isSuppressionCategory(category: HintCategory): boolean {
  return SUPPRESSION_HINT_CATEGORIES.has(category)
}

/** Tool-input keys that name the file a non-Bash read/edit tool is about, across harnesses. */
const EVENT_PATH_KEYS = ['file_path', 'filePath', 'notebook_path', 'path'] as const

/** The text of this event that a correlator can be looked for in: the Bash command, or the file path a Read/Edit-shaped tool was pointed at. A suppression hint is defied by a plain `Read` just as much as by a `cat`, so both shapes have to be visible here. */
function eventTargetText(event: HookEvent): string {
  if (isShellToolName(event.toolName)) {
    const c = event.toolInput['command']
    return typeof c === 'string' ? c : ''
  }
  for (const key of EVENT_PATH_KEYS) {
    const v = event.toolInput[key]
    if (typeof v === 'string' && v !== '') return v
  }
  return ''
}

/** Fold every drive-letter path token inside a shell command with normalizePathForwardSlash, so `cat C:/x` and `cat C:\x` both read as `c:/x`. */
function foldPathTokens(command: string): string {
  // A quoted path folds whole, spaces included; a bare one still ends at the first space.
  return command.replace(/(["'])([A-Za-z]:[\\/][^"'\r\n]*)\1|(^|[\s'"=(])([A-Za-z]:[\\/][^\s'"]*)/g, (_m, quote: string | undefined, quoted: string | undefined, pre: string | undefined, bare: string | undefined) => {
    if (quote !== undefined) return quote + normalizePathForwardSlash(quoted ?? '') + quote
    return (pre ?? '') + normalizePathForwardSlash(bare ?? '')
  })
}

/** The Claude Code tool_use_id on this event, or null; Copilot CLI and the other hosts send none. */
function toolUseIdOf(event: HookEvent): string | null {
  const id = event.raw['tool_use_id']
  return typeof id === 'string' && id !== '' ? id : null
}

/** True when this event re-reads the very path a suppression hint just said was already in hand, by a route that costs the full file. Only a Read or a Bash command counts: an Edit or Write of that path is not a re-read. Both sides go through normalizePathForwardSlash, so `C:\x` from the host and `c:/x` stored by the hint match. A token-goat invocation is excluded: taking the surgical route is following the hint, not defying it. */
function isDefiance(event: HookEvent, correlator: string): boolean {
  const shell = isShellToolName(event.toolName)
  if (event.toolName !== 'Read' && !shell) return false
  const target = shell ? foldPathTokens(eventTargetText(event)) : normalizePathForwardSlash(eventTargetText(event))
  if (target === '') return false
  if (TOKEN_GOAT_INVOCATION_RE.test(target)) return false
  return splitCorrelators(correlator).some((c) => commandMentionsCorrelator(target, normalizePathForwardSlash(c)))
}

/** True when a subsequent Bash `command` honestly demonstrates the agent followed this specific hint's pointer: it invokes token-goat AND mentions any one of the correlators the hint carried (see {@link joinCorrelators} for why a row can carry several). */
function isActedOn(category: HintCategory, correlator: string, command: string): boolean {
  if (!TOKEN_GOAT_INVOCATION_RE.test(command)) return false
  const anyMatch = splitCorrelators(correlator).some((c) => commandMentionsCorrelator(command, c))
  if (category === 'bash_recall') return command.includes('bash-output') && anyMatch
  return anyMatch
}

/** Advance every unresolved pending hint for this session by one tool-use event: mark `acted_on` when this event's Bash command demonstrates follow-through (see {@link isActedOn}), otherwise decrement its remaining window and resolve it (still not acted on) once that window is exhausted. Every tool call token-goat observes consumes one unit of window for every pending row, not just Bash calls, since the window models "how soon after the hint," not "how many Bash calls specifically." */
export function resolvePendingHintsForEvent(event: HookEvent): void {
  if (telemetryWritesPaused()) return
  try {
    const db = getDb(globalDbPath())
    const command = isShellToolName(event.toolName) && typeof event.toolInput['command'] === 'string' ? event.toolInput['command'] : ''
    const toolUseId = toolUseIdOf(event)
    const pending = db
      .prepare(`SELECT id, category, correlator, calls_remaining, tool_call_id, agent_key FROM hint_emissions WHERE session_id = ? AND resolved = 0`)
      .all(event.sessionId) as Array<{ id: number; category: string; correlator: string | null; calls_remaining: number; tool_call_id: string | null; agent_key: string | null }>

    for (const row of pending) {
      if ((row.agent_key ?? null) !== (event.agentId ?? null)) continue
      if (isHintCategory(row.category) && SELF_SCORED_HINT_CATEGORIES.has(row.category)) continue
      if (!isHintCategory(row.category) || row.correlator === null) {
        // Nothing observable to wait for: no later command can match a pointer this row does not carry. Recorded as unobservable rather than given a manufactured verdict in either direction -- this branch used to book a failure, or a success in a suppression category, and efficacy averaged both. See hint_emissions.observable's schema comment in db.ts.
        db.prepare(`UPDATE hint_emissions SET acted_on = 0, resolved = 1, observable = 0 WHERE id = ?`).run(row.id)
        continue
      }
      if (isSuppressionCategory(row.category)) {
        // Inverted polarity: a re-read of the named path is the only thing that counts against this hint. Anything else -- including the window simply running out because the agent read nothing -- is the compliance the hint asked for. A row with a tool_call_id matches only its own post event, so a refused call (no post event) leaves its next re-read counted; an id-less row (Copilot CLI) still at its pre-emitted window has seen no event yet, so this is its own post event.
        const ownPostEvent = row.tool_call_id !== null && toolUseId !== null ? toolUseId === row.tool_call_id : row.calls_remaining === ACTED_ON_WINDOW + 1
        if (!ownPostEvent && isDefiance(event, row.correlator)) {
          db.prepare(`UPDATE hint_emissions SET acted_on = 0, resolved = 1 WHERE id = ?`).run(row.id)
          continue
        }
        if (command !== '' && isActedOn(row.category, row.correlator, command)) {
          db.prepare(`UPDATE hint_emissions SET acted_on = 1, resolved = 1 WHERE id = ?`).run(row.id)
          continue
        }
        const left = row.calls_remaining - 1
        if (left <= 0) {
          db.prepare(`UPDATE hint_emissions SET acted_on = 1, resolved = 1 WHERE id = ?`).run(row.id)
        } else {
          db.prepare(`UPDATE hint_emissions SET calls_remaining = ? WHERE id = ?`).run(left, row.id)
        }
        continue
      }
      if (command !== '' && isActedOn(row.category, row.correlator, command)) {
        db.prepare(`UPDATE hint_emissions SET acted_on = 1, resolved = 1 WHERE id = ?`).run(row.id)
        continue
      }
      const remaining = row.calls_remaining - 1
      if (remaining <= 0) {
        db.prepare(`UPDATE hint_emissions SET resolved = 1 WHERE id = ?`).run(row.id)
      } else {
        db.prepare(`UPDATE hint_emissions SET calls_remaining = ? WHERE id = ?`).run(remaining, row.id)
      }
    }
  } catch (e) {
    // Fail-soft, same contract as logHintEmission.
    pauseTelemetryAfterBusy(e)
  }
}

// Advisory (never short-circuits another handler — see hook_registry.ts's Registration.advisory doc comment) and unfiltered by toolName so every observed tool call gets a chance to resolve pending hints, not just Bash calls (a Read/Edit/Grep/etc. call still consumes one unit of window even though it can never itself satisfy isActedOn's Bash-command check).
//
// followsMatcher: this is the one handler that would otherwise force PostToolUse to a catch-all matcher, making every unrelated tool call spawn a whole hook process (~90% of which is Node startup plus bundle evaluation) purely to tick a counter. Accepting the installed matcher means the window counts tool calls token-goat *observes* rather than every tool call in the session — roughly 15% fewer in practice, so a pending hint survives slightly longer in wall-clock terms. That is within ACTED_ON_WINDOW's own stated tolerance (5 is a deliberately rough "the immediate next couple of tool calls"), and it cannot change which hints are creditable: only a Bash call ever satisfies isActedOn, and Bash is always in the matcher.
registerHook(
  'post_tool_use',
  (event) => {
    resolvePendingHintsForEvent(event)
    return passOutput()
  },
  { advisory: true, followsMatcher: true },
)

export interface CategoryEfficacy {
  category: HintCategory
  emitted: number
  actedOn: number
  efficacyPct: number | null
  /** Count of this category's emissions that were shown and can be scored but have no verdict yet: the window of {@link ACTED_ON_WINDOW} tool calls is still open, or the session ended before it closed and nothing ever will. Excluded from `emitted`, `actedOn` and `efficacyPct`, and so from the suppression gate, because counting a row with no verdict as a failure is booking one -- and for a suppression category it would book defiance. Still included in `bytesEmitted`, since the hint was shown. */
  pending: number
  /** Count of this category's emissions that carried no correlator, so nothing a later command could do would ever have matched them. Excluded from `emitted`, `actedOn` and `efficacyPct` -- they are the rows no verdict was ever observed for -- but still included in `bytesEmitted`, because an unobservable hint spent its bytes all the same. Surfaced so a category whose efficacy rests on a small observable slice of a large emission count cannot look the same as one that was fully measured. */
  unobservable: number
  /** Count of this category's detections that were never shown to the agent -- auto-suppressed, or declined by a hint's own net-benefit gate. Zero-byte by construction, so absent from every other count here. Surfaced because a muted category and a category that has stopped triggering print identically otherwise, and they call for opposite actions: one is a throttle to review, the other is a hint whose trigger has gone away. */
  detected: number
  suppressed: boolean
  /** True only when this category is suppressed *and* `hints.backoff_thresholds` is empty, so no probe occasion will ever let it through again and the suppression can only be lifted by a manual `token-goat hint-stats --reset`. False when the category is not suppressed, and also when it is suppressed but probes are configured, where suppression is a self-healing throttle rather than an off switch. Those two states are operationally opposite and used to render identically; see the config comment on `backoff_thresholds` for why `[]` is a supported value. */
  suppressionPermanent: boolean
  /** Manual "effective" votes, or null when `hint_manual_marks` could not be read: unknown, never a zero that looks like nobody voted. {@link manualMarksUnknownReason} says why. */
  manualEffective: number | null
  manualIneffective: number | null
  /** Why the two manual vote counts above are null, or null when they were read. */
  manualMarksUnknownReason: string | null
  /** Sum of bytes_emitted across this category's tracked (non-legacy) emissions -- `null` when none of its emissions carry a spend figure (either zero emissions, or every one predates spend tracking; see `legacyEmissions`), never a fake 0. */
  bytesEmitted: number | null
  /** Count of this category's emissions with no bytes_emitted figure recorded -- pre-migration rows (see hint_emissions.bytes_emitted's schema comment in db.ts) plus any emission a caller logged without one. */
  legacyEmissions: number
  /** The host these counts cover, or null when the rows were scoped to one session instead of a host. */
  harness: string | null
}

interface EmissionRow {
  emitted: number
  actedOn: number | null
  pending: number
  unobservable: number
  detected: number
  bytesEmitted: number | null
  legacyEmissions: number | null
}

// With `sessionId`, the harness filter gives way to the session one: a session id already names one harness's session, and the harness this CLI process detects need not be the one that ran it, so keeping both would report a real session as all zeros.
export function categoryStats(category: HintCategory, sessionId?: string): EmissionRow {
  const db = getDb(globalDbPath())
  // limit: a connection whose open lost the write lock keeps the older schema until a later open upgrades the file, and its hint_emissions has no displayed/observable/text_revision yet, so it reports no emissions. revisit-when: the lock-stopped open finishes its migrations on that connection.
  if (Number(db.pragma('user_version', { simple: true })) < SCHEMA_VERSION) return { ...NO_EMISSION_ROW }
  const scope = sessionId === undefined ? 'harness = ?' : 'session_id = ?'
  // Four populations, deliberately not pooled. `emitted` is what was shown, could be scored, AND has been: it is the only honest denominator for efficacy, because including a row nothing could ever have satisfied, or one whose verdict is not in yet, would divide a real numerator by partly-imaginary rows. `pending` was shown and can be scored but has not been: its window is still open, or the session ended before the window closed and nothing will ever close it. Counted as a failure, it muted `bash_redirect` on a real ledger at 1 in 11 (9.1%) when its scored rows stood at 1 in 6 (16.7%), five of the eleven having been left pending by a session that died mid-window; a suppression category would book the same rows as defiance. `unobservable` was shown but carried no pointer -- it spent bytes and earned no verdict. `detected` was never shown at all (suppressed, or declined by a net-benefit gate) and spent nothing. bytesEmitted and legacyEmissions span every row, which is correct in each case: the pending and unobservable rows really did cost the agent, and the never-displayed ones are zero-byte, so none of them distorts the spend figure. COALESCE on the counts that stay `number`: SUM over no rows is NULL where the COUNT(*) this replaced was 0, and an aggregate query always returns its row, so the `?? default` below would not have caught it.
  const row = db
    .prepare(
      `SELECT COALESCE(SUM(CASE WHEN displayed = 1 AND observable = 1 AND resolved = 1 THEN 1 ELSE 0 END), 0) AS emitted,
              SUM(CASE WHEN displayed = 1 AND observable = 1 AND resolved = 1 THEN acted_on ELSE 0 END) AS actedOn,
              COALESCE(SUM(CASE WHEN displayed = 1 AND observable = 1 AND resolved = 0 THEN 1 ELSE 0 END), 0) AS pending,
              COALESCE(SUM(CASE WHEN displayed = 1 AND observable = 0 THEN 1 ELSE 0 END), 0) AS unobservable,
              COALESCE(SUM(CASE WHEN displayed = 0 THEN 1 ELSE 0 END), 0) AS detected,
              SUM(bytes_emitted) AS bytesEmitted,
              SUM(CASE WHEN bytes_emitted IS NULL THEN 1 ELSE 0 END) AS legacyEmissions
       FROM hint_emissions WHERE category = ? AND text_revision = ? AND ${scope}`,
    )
    .get(category, HINT_TEXT_REVISIONS[category], sessionId ?? getHarnessName()) as EmissionRow | undefined
  return row ?? { ...NO_EMISSION_ROW }
}

const NO_EMISSION_ROW: EmissionRow = { emitted: 0, actedOn: 0, pending: 0, unobservable: 0, detected: 0, bytesEmitted: null, legacyEmissions: 0 }

/** True once (category, current harness) has at least `hint_stats.min_sample_size` emissions AND {@link suppressesAt} finds the category confidently on the wrong side of the bar its own polarity is measured against — see the module doc comment's "Suppression persistence" section for why this is not literally scoped to only the current `sessionId` despite accepting it as a parameter (kept for interface honesty/future use and because it is the natural key this feature was specified against). Two bars, because the two kinds of category measure different quantities. A normal hint names a substitute command, so `acted_on` counts uptake and the question is whether uptake is confidently below `suppress_threshold_pct`. A suppression category asks for an absence and is booked compliance-first (see {@link SUPPRESSION_HINT_CATEGORIES}), so `100 - efficacy` is its observed defiance rate and the question is whether that rate is confidently above `defiance_threshold_pct`. The defaults are exact complements (15 / 85), so the two branches agree on every verdict until an operator deliberately separates them; they are separate keys because an uptake rate and a defiance rate have unrelated base rates and one number cannot be well-calibrated for both. */
export function shouldSuppress(category: HintCategory, _sessionId: string): boolean {
  try {
    const { emitted, actedOn } = categoryStats(category)
    return suppressesAt(emitted, actedOn ?? 0, loadConfig().hint_stats, isSuppressionCategory(category))
  } catch {
    return false
  }
}

/** The suppression rule itself, on counts alone: `emitted` scored emissions, `actedOn` of them followed (complied with, when `inverted`). A category is muted only once the upper end of the 95% Wilson interval on its follow rate sits under the bar, so the ledger has to be confident the rate is low, not merely have drawn a low one. Comparing the raw rate after `min_sample_size` (5) draws muted a category whose real uptake was 20%, above the 15% bar, 43% of the time over 200 detections; the interval rule does so 0.4% of the time, and a hint nobody follows is still muted after 22 showings (scripts/eval-hints.ts prints both). For an inverted category the bar is the complement of `defiance_threshold_pct`: the defiance rate's lower bound over that threshold is the compliance rate's upper bound under its complement, because the interval is symmetric. Kept apart from shouldSuppress so scripts/eval-hints.ts measures this arithmetic rather than a copy of it. */
export function suppressesAt(emitted: number, actedOn: number, cfg: Pick<HintStatsConfig, 'min_sample_size' | 'suppress_threshold_pct' | 'defiance_threshold_pct'>, inverted: boolean): boolean {
  if (emitted < cfg.min_sample_size) return false
  const barPct = inverted ? 100 - cfg.defiance_threshold_pct : cfg.suppress_threshold_pct
  return 100 * wilsonInterval(actedOn, emitted).hi < barPct
}

/** The 95% Wilson score interval (z = 1.96) for `k` successes in `n` trials, as fractions. Unlike the normal approximation it stays inside [0, 1] and does not collapse to a point at k = 0, which is exactly the case the suppression gate meets first. The ends are pinned at k = 0 and k = n, where the formula is exactly 0 or 1 but floating point can land a hair inside. */
export function wilsonInterval(k: number, n: number, z = 1.96): { lo: number; hi: number } {
  if (n <= 0) return { lo: 0, hi: 1 }
  const phat = k / n
  const z2 = z * z
  const denom = 1 + z2 / n
  const centre = phat + z2 / (2 * n)
  const margin = z * Math.sqrt((phat * (1 - phat)) / n + z2 / (4 * n * n))
  return { lo: k <= 0 ? 0 : Math.max(0, (centre - margin) / denom), hi: k >= n ? 1 : Math.min(1, (centre + margin) / denom) }
}

/** True when a specific hint emission's own quantified byte savings meet `hints.min_session_hint_savings_bytes`. Unlike {@link shouldSuppress} (a cross-session, per-category historical-efficacy signal backed by `hint_emissions`), this is a cheap, local, per-call floor: "is THIS hint's savings big enough to be worth the friction of showing it, right now" — no persistence, no sampling, just the one number the caller already computed. Callers that already derive a concrete bytesSaved figure immediately before emitting a `context` hint should gate on this the same way they gate on {@link shouldSuppress} results — swap the hint for a silent `passOutput()` (or let the underlying command run normally) when it returns false. */
export function meetsSavingsFloor(bytesSaved: number, floor: number = loadConfig().hints.min_session_hint_savings_bytes): boolean {
  return bytesSaved >= floor
}

export interface HintStatsTotals {
  /** All-time bytes saved across every hint kind (see stats.ts's KIND_TO_SOURCE) already recorded via the pre-existing `stats` ledger -- unaffected by this feature, just read here. This is a much larger population than `spentBytes`: it covers every hint-emitting call site across the whole codebase, while `hint_emissions` (the source of `spentBytes`) only tracks emissions from the categories in {@link HINT_CATEGORIES}. The two are NOT comparable and must never be subtracted from one another -- see the regression note on {@link getHintStatsTotals}. */
  savedBytes: number | null
  /** Why `savedBytes` is null: the stats totals could not be read in full. Absent when it was read. */
  savedUnknownReason?: string
  /** All-time sum of hint_emissions.bytes_emitted across every category and harness -- `null` when nothing has been tracked yet (an empty store or a store made up entirely of legacy emissions; see `legacyEmissions`), never a fake 0. */
  spentBytes: number | null
  /** All-time count of emissions with no bytes_emitted figure, across every category and harness -- non-zero here means `spentBytes` is computed from a subset of real emissions, not the full history. */
  legacyEmissions: number
}


/** Clear every tracked emission, manual mark, and probe-recovery streak — `token-goat hint-stats --reset`. */
export function resetHintStats(): void {
  const db = getDb(globalDbPath())
  db.exec('DELETE FROM hint_emissions')
  db.exec('DELETE FROM hint_manual_marks')
  db.exec('DELETE FROM hint_suppression_probes')
}

function bumpManualMark(category: HintCategory, column: 'effective_count' | 'ineffective_count'): void {
  const db = getDb(globalDbPath())
  db.prepare(
    `INSERT INTO hint_manual_marks (category, effective_count, ineffective_count) VALUES (?, 0, 0)
     ON CONFLICT(category) DO NOTHING`,
  ).run(category)
  db.prepare(`UPDATE hint_manual_marks SET ${column} = ${column} + 1 WHERE category = ?`).run(category)
}

/** Record a human's vote that `category`'s hints are worth keeping — supplements (never blends into) the automatic acted_on/emitted signal; see the module doc comment. */
export function markCategoryEffective(category: HintCategory): void {
  bumpManualMark(category, 'effective_count')
}

/** Record a human's vote that `category`'s hints are not worth keeping. */
export function markCategoryIneffective(category: HintCategory): void {
  bumpManualMark(category, 'ineffective_count')
}
