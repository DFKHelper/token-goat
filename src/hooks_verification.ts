/** The eager half of the verification bookkeeping: a keyword gate and the registrations. The code behind them (verification_state.ts, hooks_stop.ts) loads on first use, because the hook entry parses every eager byte on each tool call and only a test, lint, typecheck or build command, a failed call, or a stop needs it. */

import { registerHook, type HookEvent } from './hook_registry.js'
import type { HookOutput } from './types.js'
import { resolveBashCall, unwrapCompressCommand } from './hooks_bash_commands.js'
import { peekBashStartCwd } from './session.js'
import { getCwd, getToolInput, getToolName, passOutput } from './hooks_common.js'

/** Every test, lint, typecheck and build command verification_state.ts accepts carries one of these words (a script check by its file name or `--self-test`), so a command without one can skip the load. A superset on purpose: tests/hooks_stop.test.ts pins that it never misses a command isVerificationCommand accepts. */
const VERIFICATION_WORD = /test|jest|lint|check|build|compile|verify|tsc|ruff|clippy|mypy|pyright|\bvet\b|validat/i

/** True when `command` might be a verification command; a cheap test for the hot path, never a verdict. */
export function mayBeVerificationCommand(command: string): boolean {
  return VERIFICATION_WORD.test(command)
}

registerHook('stop', async (event) => (await import('./hooks_stop.js')).stopHandler(event), { advisory: true })

/** Records a failed Bash check. Registered below just before the failed-call handler: a non-pass answer from that one (the repeated-failure notice) ends the run, so this must come first, and sharing the file is what fixes the order. hooks_tool_failure.ts is imported here only inside a handler, so this module never imports it statically. */
export async function noteFailedVerificationHandler(event: HookEvent): Promise<HookOutput> {
  const executed = getToolInput(event)['command']
  // A command the pre-hook rewrote into a `token-goat compress` wrapper arrives as that wrapper; the check is the command inside it.
  const command = typeof executed === 'string' ? (unwrapCompressCommand(executed) ?? executed) : null
  // The tools the pass path registers for (Bash and PowerShell), so a failed run there supersedes an older pass too.
  const tool = getToolName(event)?.toLowerCase()
  if ((tool === 'bash' || tool === 'powershell') && command !== null && mayBeVerificationCommand(command)) {
    const [failure, verification] = await Promise.all([import('./hooks_tool_failure.js'), import('./verification_state.js')])
    const errorText = failure.extractFailureText(event.raw)
    const interrupted = event.raw['is_interrupt'] === true
    if (errorText !== '') {
      // The directory the command ran in: its own leading `cd` applied to where the call started, which the pre hook held under this call's id (left held here, the failed-call handler after this one consumes it).
      const toolUseId = event.raw['tool_use_id']
      const startCwd = (typeof toolUseId === 'string' && toolUseId !== '' ? peekBashStartCwd(toolUseId) : null) ?? getCwd(event) ?? null
      verification.noteFailedVerificationRun(command, errorText, interrupted, startCwd ?? undefined, Date.now(), resolveBashCall(command, startCwd, tool === 'powershell' || (process.platform === 'win32' && (event.raw['_tg_harness'] === 'codex' || event.raw['_tg_harness'] === 'copilot_cli'))).runDir ?? undefined)
    }
  }
  return passOutput()
}

// Registered ahead of the failed-call handler: one that answers with advice ends the run before a later handler is reached. Each loads src/hooks_tool_failure.ts on the first failed call, since the hook entry parses every eager byte (tests/guards/dist_chunks_deduped.test.ts).
const shellWriteAfterFailure = async (event: HookEvent): Promise<HookOutput> => (await import('./hooks_tool_failure.js')).shellWriteAfterFailureHandler(event)
registerHook('post_tool_use_failure', shellWriteAfterFailure, { toolName: 'Bash', advisory: true })
registerHook('post_tool_use_failure', shellWriteAfterFailure, { toolName: 'PowerShell', advisory: true })
registerHook('post_tool_use_failure', noteFailedVerificationHandler, { advisory: true })
registerHook('post_tool_use_failure', async (event) => (await import('./hooks_tool_failure.js')).postToolUseFailureWithExtras(event))
