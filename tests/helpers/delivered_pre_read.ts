import type { HookEvent } from '../../src/hook_registry.js'
import { getReadTarget } from '../../src/hooks_common.js'
import { preReadHandler as realPreReadHandler } from '../../src/hooks_read.js'
import { confirmFileReadDelivered } from '../../src/session.js'
import type { HookOutput } from '../../src/types.js'

/** The Read pre-hook, then the host's PostToolUse for a Read it let through: a refusal booked nothing, and a Read that passed is delivered, as it is on a host that ran the tool. A test of the declined case calls the real handler instead. */
export function preReadHandler(event: HookEvent): HookOutput {
  const output = realPreReadHandler(event)
  if ((event.toolName === 'Read' || event.toolName === 'view') && output.hookType !== 'deny') {
    const target = getReadTarget(event)
    if (target !== undefined) confirmFileReadDelivered(target)
  }
  return output
}
