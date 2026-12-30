/** `post_tool_use` for a shell call that dumps one source file: loads the tree-sitter parse chunk before hooks_bash_post.ts folds the dump, because that fold runs sync and cannot wait for an import. The test is a superset of the fold's own gate (a pure file read of a tree-sitter language, under either shell), so a dump the fold would parse always finds the chunk loaded, and any other call pays nothing. Advisory, and it answers nothing. */
import { registerHook, type HookEvent } from './hook_registry.js'
import { extractCommand, pureFileReadPath, resolveBashCall } from './hooks_bash_commands.js'
import { passOutput } from './hooks_common.js'
import { TREE_SITTER_LANGUAGES } from './language_specs.js'
import { detectLanguage } from './parser_types.js'
import { clearTreeSitterNeeded, loadTreeSitterFold } from './tree_sitter_fold.js'
import type { HookOutput } from './types.js'

/** Whether the command is a pure read of a file whose language tree-sitter parses, spelled for either shell. */
export function readsTreeSitterSource(reported: string): boolean {
  for (const pwsh of [false, true]) {
    const { cmd } = resolveBashCall(reported, null, pwsh)
    const file = pureFileReadPath(cmd, pwsh ? 'ps' : 'posix') ?? pureFileReadPath(cmd)
    if (file !== null && TREE_SITTER_LANGUAGES.includes(detectLanguage(file))) return true
  }
  return false
}

export async function warmTreeSitterForShellRead(event: HookEvent): Promise<HookOutput> {
  clearTreeSitterNeeded()
  const reported = extractCommand(event)
  if (reported !== undefined && readsTreeSitterSource(reported)) await loadTreeSitterFold()
  return passOutput()
}

registerHook('post_tool_use', warmTreeSitterForShellRead, { toolName: 'Bash', advisory: true, followsMatcher: true })
registerHook('post_tool_use', warmTreeSitterForShellRead, { toolName: 'PowerShell', advisory: true, followsMatcher: true })
