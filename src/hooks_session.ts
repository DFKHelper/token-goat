import type { HookEvent } from './hook_registry.js';
import { registerHook, sessionStateKey } from './hook_registry.js';
import type { HookOutput } from './types.js';
import crypto from 'node:crypto';
import { passOutput, contextOutput, getCwd } from './hooks_common.js';
import { readBranchWithoutSpawn } from './git_hint.js';
import { branchNeedsTelling } from './session_store.js';
import { runGit } from './util.js';
import { loadConfig } from './config.js';
import { checkSkillVersionDrift } from './skill_version_drift.js';
import { markHintShown, recordScheduledPrompt, wasHintShown } from './session.js';
import { peekPendingContext, peekPendingContextWith, queuePendingContext } from './pending_context.js';
import { dropsPreCompactContext, dropsPromptSubmitContext, resumesCompactionOnPrompt, sessionStartMayBeDeferred } from './harness_channels.js';
import { getHarnessName } from './bridges/registry.js';
import { carriedOwedSessionStart, carryOwedSessionStart, claimOwedSessionStart, markOwedSessionStartDelivered, offerOwedSessionStart, readSessionStartRecord, releaseOwedSessionStart, sessionStartOwed } from './session_start_owed.js';
import { sessionStartOutput } from './hooks_session_start.js';
import { recordStat } from './stats.js';
import {
  accumulateResidentLines,
  lineMayCarryResidentSignal,
  readTranscriptTail,
  repeatedSkillBodyHint,
  summarizeResidentContext,
  taskListPruneHint,
} from './resident_context.js';

/** On the first tool call of a session on a harness whose session-start hook can miss its shim deadline, carry the output that hook owed to the handler below, which delivers it. The text is held in memory against the event object, never queued: a queued text is visible to a call that lost the claim, which peeked it before the winner's relay cleared it, and both emitted the reminder. relay.ts queues it only if the emitted output turns out not to carry it (an advisory result can lose to another handler's). Read the marker, claim, and only then compute. No hint gate sits in front: hints persist in the session blob, so a gate keyed on the session would hide every later missed start of the same key and would stop a released claim from being retried. The claim file is the once-only gate across processes; the shim removes it, and the settle marker, at each new start. The claim is an exclusive create, so of two concurrent first calls one delivers, and a call that lost the claim computes nothing. A subagent is skipped outright, because it never ran a session start of its own and the parent's entry is not its to take. Advisory like the handler around it: a throw is swallowed. */
async function deliverOwedSessionStart(event: HookEvent): Promise<void> {
  try {
    if (event.agentId !== undefined || !sessionStartMayBeDeferred(getHarnessName())) return;
    const now = Date.now();
    if (!sessionStartOwed(readSessionStartRecord(event), now) || !claimOwedSessionStart(event, now)) return;
    try {
      const owed = await sessionStartOutput(event, { skipRecovery: true });
      if (owed.hookType === 'context') carryOwedSessionStart(event, owed.context);
    } catch (error) {
      // A failure after taking the claim would lose the text for good; give it back so a later hook process retries.
      releaseOwedSessionStart(event);
      throw error;
    }
    // Delivered from here on: the settle marker still reads owed, so only a claim stamped delivered keeps a later call from taking it for a dead holder's.
    markOwedSessionStartDelivered(event, now);
    recordStat('session_start_deferred', 0, 0);
  } catch {
    // Advisory: a failed deferral costs the owed text, never the tool call.
  }
}

/** Deliver anything the prompt-submit hook queued, on the first tool call that follows. Advisory and tool-agnostic: it adds context and never decides a tool's fate. It peeks rather than consumes, and relay.ts clears the queue once the emitted output is confirmed to carry the text -- which is what makes this a no-op for every later call in the turn (the text a claim winner carries is added to what is queued for its own call only), and what keeps the text queued on the calls where an advisory result loses to another handler's. See pending_context.ts. The gate names every producer that writes to the queue, not just the one this handler was built for, and a deferred session start is one: on VS Code neither drop set applies, so without it the owed text would be queued and never peeked. Gating on the prompt-submit set alone was correct while that set was the only writer; once pre_compact began queuing on a harness that discards its own response, an empty prompt-submit set would have stranded every queued manifest on disk -- nothing failing, and the hint still counted as emitted. */
async function pendingContextHandler(event: HookEvent): Promise<HookOutput> {
  try {
    if (event.sessionId) await deliverOwedSessionStart(event);
    if (!event.sessionId || (!dropsPromptSubmitContext() && !dropsPreCompactContext() && !sessionStartMayBeDeferred(getHarnessName()))) return passOutput();
    const carried = carriedOwedSessionStart(event);
    if (carried !== undefined) {
      const offered = peekPendingContextWith(sessionStateKey(event), carried);
      offerOwedSessionStart(event, offered);
      return contextOutput(offered);
    }
    const pending = peekPendingContext(sessionStateKey(event));
    return pending === null ? passOutput() : contextOutput(pending);
  } catch {
    return passOutput();
  }
}

const EMBEDDED_SKILL_CONTEXT_RE = /^\s*<skill-context\b/i;
const CONTINUATION_PROMPT_RE = /^(?:continue|resume|next|go on)$/i;
const SCHEDULED_PROMPT_RE = /^\[Scheduled prompt #(\d+)\]/i;
const SCHEDULED_PROMPT_PRESSURE_THRESHOLDS = new Set([25, 100, 250]);

const TASK_NOTIFICATION_ID_RE = /^<task-notification>[\s\S]{0,2000}?<task-id>([A-Za-z0-9_-]{6,64})<\/task-id>/;

/** The warning parked for the background agent a task-notification prompt reports, taken once, or null. */
async function takeBackgroundAgentWarning(sessionId: string, prompt: string): Promise<string | null> {
  if (!prompt.startsWith('<task-notification>')) return null;
  const id = TASK_NOTIFICATION_ID_RE.exec(prompt)?.[1];
  if (id === undefined) return null;
  const warning = (await import('./agent_receipt.js')).takeAgentReceipt(sessionId, '', id);
  if (warning !== null) recordStat('agent_receipt', 0, 0, undefined, 'agent');
  return warning;
}

function promptFingerprint(prompt: string): string {
  return crypto.createHash('sha256').update(prompt).digest('hex').slice(0, 16);
}

/** Hints about context the harness injected and no hook ever saw: an oversized task list, and a skill body that slash expansion has sent more than once. See resident_context.ts. Both are one-shot per session, and that is also what bounds the cost: once each hint has fired there is nothing left to look for, so the scan stops running entirely. Until then it reads a capped window from the end of the transcript and, before parsing anything, drops the ~98% of lines that cannot carry either signal. Advisory by construction. A task list may hold items owned by other agents, so the hint names TaskUpdate and stops there; token-goat never edits a task itself. */
function residentContextHints(event: HookEvent): string[] {
  const transcriptPath = event.raw['transcript_path'];
  if (typeof transcriptPath !== 'string' || transcriptPath === '') return [];

  const taskKey = `resident-task-list:${event.sessionId}`;
  const skillKey = `resident-skill-body:${event.sessionId}`;
  const wantTask = !wasHintShown(taskKey);
  const wantSkill = !wasHintShown(skillKey);
  if (!wantTask && !wantSkill) return [];

  const lines = readTranscriptTail(transcriptPath).filter(lineMayCarryResidentSignal);
  if (lines.length === 0) return [];
  const summary = summarizeResidentContext(accumulateResidentLines(lines));

  const hints: string[] = [];
  if (wantTask) {
    const hint = taskListPruneHint(summary.latestTaskList);
    if (hint !== null) {
      markHintShown(taskKey);
      hints.push(hint);
    }
  }
  if (wantSkill) {
    const hint = repeatedSkillBodyHint(summary.repeatedSkillBodies);
    if (hint !== null) {
      markHintShown(skillKey);
      hints.push(hint);
    }
  }
  if (hints.length > 0) recordStat('session_hint', 0, 0);
  return hints;
}

async function userPromptSubmitHandler(event: HookEvent): Promise<HookOutput> {
  try {
    const rawPrompt = (event.raw['prompt'] as string) || '';

    if (!event.sessionId) {
      return passOutput();
    }

    const parts: string[] = [];
    const prompt = rawPrompt.trim();

    if (EMBEDDED_SKILL_CONTEXT_RE.test(prompt)) {
      const key = `embedded-skill:${event.sessionId}:${promptFingerprint(prompt)}`;
      if (wasHintShown(key)) {
        parts.push('This identical embedded skill payload was already provided in this session; treat it as loaded and do not re-read its full body.');
      } else {
        markHintShown(key);
      }
    }

    if (CONTINUATION_PROMPT_RE.test(prompt)) {
      const key = `continuation-checkpoint:${event.sessionId}`;
      if (!wasHintShown(key)) {
        markHintShown(key);
        parts.push('Before a long continuation loop, checkpoint the current goal and evidence; start a fresh session when earlier context is no longer needed.');
      }
    }

    const scheduledPrompt = SCHEDULED_PROMPT_RE.exec(prompt);
    if (scheduledPrompt !== null) {
      const occurrence = recordScheduledPrompt(event.sessionId);
      if (SCHEDULED_PROMPT_PRESSURE_THRESHOLDS.has(occurrence)) {
        const key = `scheduled-prompt-pressure:${event.sessionId}:${occurrence}`;
        if (!wasHintShown(key)) {
          markHintShown(key);
          parts.push(`This is scheduled prompt delivery #${occurrence} (schedule #${scheduledPrompt[1]}). Checkpoint the current objective and start a fresh session before continuing if earlier context is no longer needed; this cannot reclaim tokens already injected.`);
        }
      }
    }

    // The branch-hint git subprocess is only worth its cost for a substantive prompt -- skip it (and the getCwd/runGit call it implies) for a trivial one like "ok"/"yes"/"continue". This gate must NOT also skip checkSkillVersionDrift below: that check is cheap (no subprocess) and its own "on each user turn" contract must hold even on a short turn -- a session whose next few prompts happen to be short ("continue", "next") previously never learned about a mid-session upgrade at all, since the drift check sat after this same early return.
    if (prompt.length >= 8) {
      const cwd = getCwd(event);
      if (cwd) {
        try {
          // HEAD is read from disk first: a spawn cannot answer inside the hint budget on a slow machine. Only an unreadable HEAD asks git, and a git that is killed there gives no hint rather than a wrong one.
          let branch = readBranchWithoutSpawn(cwd);
          if (branch === null) {
            const result = runGit(['rev-parse', '--abbrev-ref', 'HEAD'], { cwd, timeoutMs: loadConfig().hints.git_hint_max_ms });
            branch = result.exitCode === 0 ? result.stdout.trim() : '';
          }
          // Named when it differs from the one last told or a compaction came since: the model holds it otherwise, and a line on every prompt is context spent for nothing.
          if (branch && branchNeedsTelling(sessionStateKey(event), branch)) {
            parts.push(`branch: ${branch}`);
          }
        } catch {
          // Swallow errors
        }
      }
    }

    // One-shot "token-goat was upgraded since you loaded this skill" nudge -- see skill_version_drift.ts. Deliberately not folded into `parts`/the bracketed summary above: it is a standalone, occasional line, not another terse `key: value` fragment.
    const driftNudge = await checkSkillVersionDrift(event.sessionId);

    // Standalone sentences, so they join driftNudge on their own lines rather than the bracketed `key: value` summary.
    const residentHints = residentContextHints(event);

    // The manifest queued when the harness compacted, on a harness whose preCompact answer reaches nothing but whose prompt answer does (see resumesCompactionOnPrompt). Peeked, not taken: relay.ts clears the queue once the serialized output carries it, which is what makes this one-shot. First, because it says what happened before anything below it applies.
    const resumed = resumesCompactionOnPrompt() ? peekPendingContext(sessionStateKey(event)) : null;

    // A background agent's report arrives as a prompt that opens with a task-notification tag, long after the Agent call that parked its warning returned; only that opening counts, so a typed prompt that quotes the tag takes nothing. Hosts that send no such prompt skip this.
    const agentWarning = await takeBackgroundAgentWarning(event.sessionId, prompt);

    if (parts.length === 0 && !driftNudge && residentHints.length === 0 && resumed === null && agentWarning === null) {
      return passOutput();
    }

    const lines: string[] = [];
    if (resumed !== null) {
      lines.push(resumed);
    }
    if (agentWarning !== null) {
      lines.push(agentWarning);
    }
    if (parts.length > 0) {
      lines.push('[' + parts.join(' | ') + ']');
    }
    if (driftNudge) {
      lines.push(driftNudge);
    }
    for (const hint of residentHints) {
      lines.push(hint);
    }
    const text = lines.join('\n');

    // On a harness that discards this event's response, returning the text would deliver nothing. Queue it for the next tool call, where there IS a channel that reaches the model.
    if (dropsPromptSubmitContext()) {
      queuePendingContext(sessionStateKey(event), text);
      return passOutput();
    }
    return contextOutput(text);
  } catch {
    return passOutput();
  }
}

// Matches claims that the changes were committed/pushed — a legitimate explanation for an empty `git status --porcelain` output, so its presence must suppress the hallucination warning rather than trigger it.
const CLAIMED_COMMIT_VERBS_RE = /\b(commit(?:ted|s|ting)?|push(?:ed|es|ing)?)\b/i;

// True when the message claims a commit or push, which explains a clean working tree.
function claimsCommittedChange(message: string): boolean {
  return CLAIMED_COMMIT_VERBS_RE.test(message);
}

registerHook('user_prompt_submit', userPromptSubmitHandler);
// followsMatcher: this handler filters no tool, but it must not force the catch-all matcher. On Claude Code it is a no-op anyway, and on Copilot CLI -- the harness it exists for -- the installed matcher plays no part, since that shim receives every postToolUse event regardless. So accepting the event's existing narrowed matcher costs the delivery nothing and keeps every other harness from paying a hook spawn on tool calls no handler wants.
registerHook('post_tool_use', pendingContextHandler, { advisory: true, followsMatcher: true });

export { claimsCommittedChange, pendingContextHandler, userPromptSubmitHandler };
