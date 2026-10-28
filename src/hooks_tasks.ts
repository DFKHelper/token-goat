/** Task-list recording hook: stores the model's TaskCreate/TaskUpdate/TaskList results in the session so the pre-compact manifest can list what is still open. */

import { registerHook, type HookEvent } from './hook_registry.js'
import type { HookOutput } from './types.js'
import { getToolInput, getToolName, passOutput } from './hooks_common.js'
import { recordTaskToolCall } from './task_list.js'

/** Record one task-tool call. Never rewrites the tool result; a payload this cannot read is passed through unrecorded. */
export function postTaskToolHandler(event: HookEvent): HookOutput {
  try {
    recordTaskToolCall({ toolName: getToolName(event), toolInput: getToolInput(event), toolResponse: event.raw['tool_response'] })
  } catch {
    // Recording is best-effort: a malformed payload must never disturb the tool call.
  }
  return passOutput()
}

registerHook('post_tool_use', postTaskToolHandler, { toolName: 'TaskCreate' })
registerHook('post_tool_use', postTaskToolHandler, { toolName: 'TaskUpdate' })
registerHook('post_tool_use', postTaskToolHandler, { toolName: 'TaskList' })
