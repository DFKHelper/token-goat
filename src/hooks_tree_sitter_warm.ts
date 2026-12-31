/** For a shell call that dumps one source file: loads the tree-sitter parse chunk before hooks_bash_post.ts folds the dump, because that fold runs sync and cannot wait for an import. The test is a superset of the fold's own gate (a pure file read of a tree-sitter language, under either shell), so a dump the fold would parse always finds the chunk loaded, and any other call pays nothing. */
import { setCallFolder, withCallFolder } from './bash_extractors.js'
import type { HookEvent } from './hook_registry.js'
import { getCwd } from './hooks_common.js'
import { extractCommand, pureFileReadPath, resolveBashCall } from './hooks_bash_commands.js'
import { TREE_SITTER_LANGUAGES } from './language_specs.js'
import { detectLanguage } from './parser_types.js'
import { clearTreeSitterNeeded, loadTreeSitterFold } from './tree_sitter_fold.js'

/** Whether the command is a pure read of a file whose language tree-sitter parses, spelled for either shell; `startCwd` is the call's working folder, which decides whether a relative path is a temp file. */
export function readsTreeSitterSource(reported: string, startCwd: string | null = null): boolean {
  return withCallFolder(() => {
    for (const pwsh of [false, true]) {
      const { cmd, runDir } = resolveBashCall(reported, startCwd, pwsh)
      setCallFolder(runDir)
      const file = pureFileReadPath(cmd, pwsh ? 'ps' : 'posix') ?? pureFileReadPath(cmd)
      if (file !== null && TREE_SITTER_LANGUAGES.includes(detectLanguage(file))) return true
    }
    return false
  })
}

/** Called by postBashHandler itself before it folds, never registered as a handler: the bundle puts the fold slot and postBashHandler in one chunk that evaluates before this module, so a separate registration ran after postBashHandler and the fold met unloaded code. */
export async function warmTreeSitterForShellRead(event: HookEvent): Promise<void> {
  clearTreeSitterNeeded()
  const reported = extractCommand(event)
  if (reported !== undefined && readsTreeSitterSource(reported, getCwd(event) ?? null)) await loadTreeSitterFold()
}
