/** Harness payload normalization: translate harness-specific tool payloads to token-goat's canonical internal shape before dispatch. Ports the payload-normalization slice of Python's hooks_cli.py. Response denormalization and hook dispatch now live in relay.ts / hook_registry.ts. */
import * as path from 'node:path'

import { hermesCanonicalPayload } from './bridges/hermes_hooks.js'
import { canonicalizeCopilotMcpToolName } from './copilot_mcp_names.js'
import { COPILOT_CLI_TOOL_NAME_MAP } from './copilot_tool_names.js'
import { ownGet } from './own_lookup.js'

// All three levels are wired to console.error (stderr), never console.log/console.debug (stdout): `token-goat hook <event>` treats its own stdout as the wire protocol Claude Code parses byte-for-byte as JSON, so any diagnostic output landing on stdout corrupts the response. console.warn/console.error already default to stderr in Node, but console.debug defaults to *stdout* (the same stream as console.log) -- using it here silently prepended a debug line in front of the JSON response the moment this code path actually ran with a payload missing tool_name (see relay.ts's `relay()`: a payload that fails to parse as JSON now degrades to an empty object rather than aborting the whole hook call, so this branch became reachable for real where it previously wasn't).
const _LOG = {
  warn: (msg: string, ...args: unknown[]) => console.warn(`[hooks_cli] ${msg}`, ...args),
  debug: (msg: string, ...args: unknown[]) => console.error(`[hooks_cli] ${msg}`, ...args),
  error: (msg: string, err?: unknown, ...args: unknown[]) =>
    console.error(`[hooks_cli] ${msg}`, ...(err ? [err] : []), ...args),
}

/** Harness identifier: the Claude Code harness variant token-goat is running under. Determines payload/response shape translation. */
export type Harness = 'claude' | 'codex' | 'copilot_cli' | 'gemini' | 'grok' | 'hermes' | 'kimi' | 'qwen' | 'vscode' | 'antigravity'

/** Hook payload: unstructured dict from harness stdin. The raw shape is harness-specific (camelCase in Claude, snake_case in Codex/Gemini). normalize_payload translates to internal PascalCase shape before dispatch. */
export type HookPayload = Record<string, unknown>

/** Canonical tool names recognized and handled by token-goat. */
export const CANONICAL_TG_TOOLS = [
  'Bash',
  'BashOutput',
  'Read',
  'Write',
  'Edit',
  'WebFetch',
  'WebSearch',
  'Grep',
  'Glob',
  'Skill',
  'NotebookEdit',
  'ExitPlanMode',
] as const

import { foldToolName } from './tool_name_fold.js'
export { foldToolName }

/** Normalizes an inbound tool name against a harness map and canonical tool names case-insensitively and separator-insensitively. */
export function normalizeToolNameWithMap(toolName: string, nameMap?: Record<string, string>): string {
  if (!toolName || typeof toolName !== 'string') return toolName

  const stripped = toolName.includes(':') ? toolName.split(':').pop()! : toolName

  // 1. Exact match in nameMap. ownGet, not `in` plus a bare index: both walk the prototype chain, so a tool named after an Object.prototype member resolved to that member and returned a function from a function typed `: string`. See src/own_lookup.ts.
  if (nameMap) {
    const exact = ownGet(nameMap, toolName) ?? ownGet(nameMap, stripped)
    if (exact !== undefined) return exact
  }

  const lower = toolName.toLowerCase()
  const lowerStripped = stripped.toLowerCase()
  const folded = foldToolName(toolName)
  const foldedStripped = foldToolName(stripped)

  // 2. Case-insensitive or folded match in nameMap keys
  if (nameMap) {
    for (const [k, v] of Object.entries(nameMap)) {
      const kLower = k.toLowerCase()
      const kFolded = foldToolName(k)
      if (kLower === lower || kLower === lowerStripped || kFolded === folded || kFolded === foldedStripped) {
        return v
      }
    }
    // 3. Name matches a mapped value directly (case-insensitive / folded)
    for (const v of Object.values(nameMap)) {
      const vLower = v.toLowerCase()
      const vFolded = foldToolName(v)
      if (vLower === lower || vLower === lowerStripped || vFolded === folded || vFolded === foldedStripped) {
        return v
      }
    }
  }

  // 4. Matches any canonical token-goat tool name (case-insensitive / folded, e.g. web_search -> WebSearch, skill -> Skill)
  for (const canonical of CANONICAL_TG_TOOLS) {
    const cLower = canonical.toLowerCase()
    const cFolded = foldToolName(canonical)
    if (cLower === lower || cLower === lowerStripped || cFolded === folded || cFolded === foldedStripped) {
      return canonical
    }
  }

  return toolName
}

export { COPILOT_CLI_TOOL_NAME_MAP }

/** Copilot CLI tool_input key -> internal key, per remapped tool. */
export const COPILOT_CLI_INPUT_KEY_MAP: Record<string, Record<string, string>> = {
  Read: { path: 'file_path' },
  // CAPTURE: the real Copilot CLI `create` arguments {path, file_text} in a session log (events.jsonl, tool.execution_start, toolName "create"); the `edit` entry below is FORMAT-DERIVED from the tool description in a Copilot CLI 1.0.88 session log.
  Write: { path: 'file_path', file_text: 'content' },
  Edit: { path: 'file_path', old_str: 'old_string', new_str: 'new_string' },
  BashOutput: { shellId: 'bash_id' },
}

/** Codex tool name → internal PascalCase tool name. Codex uses lowercase/snake_case; token-goat handlers expect PascalCase. */
const CODEX_TOOL_NAME_MAP: Record<string, string> = {
  bash: 'Bash',
  // CAPTURE, codex-cli 0.155.0, 2026-09-22: a shell call reaches the hook wire already named 'Bash', and its internal spelling is 'exec'. 'shell' and 'bash' are kept for an older Codex or a fork; neither has been seen on a real payload, both came from this repo's own guidance text, and that text was wrong. See CODEX_MATCHERS in bridges/codex_install.ts.
  exec: 'Bash',
  shell: 'Bash',
  edit_file: 'Edit',
  edit: 'Edit',
  apply_patch: 'Edit',
  write_file: 'Write',
  search_files: 'Grep',
  grep: 'Grep',
  list_files: 'Glob',
  glob: 'Glob',
  web_search: 'WebFetch',
  // Codex's only wired image-viewing tool (CODEX_MATCHERS in codex_install.ts wires it alongside the shell spellings, in one matcher that covers image reads and shell execution together, mirroring Claude Code's Read handling) -- without this entry, tool_name stayed the literal 'view_image', which matches neither preReadHandler's nor image_shrink.ts's preReadImageHandler's toolName: 'Read' filter, so every Codex image view silently skipped image shrinking and read-session tracking entirely.
  view_image: 'Read',
}

/** Gemini tool name → internal PascalCase tool name. Gemini uses snake_case; token-goat uses PascalCase. */
export const GEMINI_TOOL_NAME_MAP: Record<string, string> = {
  run_shell_command: 'Bash',
  read_file: 'Read',
  read_many_files: 'Read',
  // Deliberately 'Read', not 'Glob', even though list_directory enumerates a directory the way a Glob call does: Grok's equivalent list_dir maps to 'Glob' instead, but Grok's GROK_INPUT_KEY_MAP never remaps a 'pattern' key for it either, so on Grok this call is inert (preGlobHandler/globSignature require a non-empty toolInput['pattern'], which a plain directory listing never sends). Gemini's Read mapping, by contrast, is confirmed live: preReadHandler's node_modules deny fires on a list_directory call targeting node_modules (dogfooded in commit f1fc02de), which Glob's handler has no equivalent check for. Read was the considered choice, not an oversight; kept even though the two harnesses disagree.
  list_directory: 'Read',
  write_file: 'Write',
  replace: 'Edit',
  glob: 'Glob',
  grep_search: 'Grep',
  // 'search_file_content' was GREP_TOOL_NAME's value before gemini-cli renamed it to 'grep_search' (confirmed against gemini-cli's current base-declarations.ts, which now defines GREP_TOOL_NAME = 'grep_search'; some of gemini-cli's own docs pages still lag the rename). Kept as a backward-compat entry for older installed gemini-cli versions that still emit the pre-rename name -- not dead/hallucinated, just legacy.
  search_file_content: 'Grep',
  // Gemini's real web-search tool is registered as 'google_web_search' (WEB_SEARCH_TOOL_NAME in gemini-cli's tool-names.ts) -- 'web_search' is not a tool name Gemini CLI ever emits, so the old entry here silently never matched a real invocation. Previously mapped to 'WebFetch' as a workaround for GEMINI_PRE_TOOLS/POST_TOOLS (gemini_install.ts) excluding 'WebSearch' -- that made the hook fire under the installer's matcher, but hooks_fetch.ts's preFetchHandler/postFetchHandler require a `url` tool-input key, which a search call never sends (it sends `query`), so every google_web_search call silently no-op'd through WebFetch's handler: no URL policy check ever applied to it (it has no URL to check) and no search-result dedup ever ran. Now mapped to the dedicated 'WebSearch' handler (hooks_websearch.ts), which reads `query` directly; the installer gate above was extended to include 'WebSearch' so the hook stays wired.
  google_web_search: 'WebSearch',
  web_fetch: 'WebFetch',
}

/** Gemini tool_input key → internal key, per remapped tool. Only keys that differ between Gemini and token-goat need to appear here. */
const GEMINI_INPUT_KEY_MAP: Record<string, Record<string, string>> = {
  // Gemini's real write_file/replace tool schemas already use 'file_path' (and replace's 'old_string'/'new_string') verbatim -- identical to token-goat's own canonical keys (see getFilePath() in hooks_common.ts, which reads event.toolInput['file_path']) -- confirmed against gemini-cli's own EditToolParams/WriteFileToolParams interfaces. No remap is needed for Write/Edit; the previous entries here actively renamed a key that was already correct (file_path -> path), which would have silently corrupted the path argument on every real Gemini Write/Edit call. 'Read' covers THREE distinct raw Gemini tools (see GEMINI_TOOL_NAME_MAP above), and they do NOT share one schema: read_file already uses 'file_path' verbatim, no remap needed; list_directory uses 'dir_path' (confirmed against gemini-cli's LSToolParams) -- remapped to 'file_path' below, exactly mirroring Grep's existing dir_path->path fix; read_many_files uses 'include' (confirmed against gemini-cli's ReadManyFilesParams), an ARRAY of glob patterns, not a single file path -- there is no single string to remap it to, so it is deliberately left unmapped. getFilePath() (hooks_common.ts) will return undefined for this call, and preReadHandler/postReadHandler already fall back to passOutput() on an undefined path (see preReadHandler's `if (filePath === undefined) return passOutput()`), so a real read_many_files call still succeeds normally; it just doesn't get session-dedup tracking or read-count hints. Accepted limitation, not a bug to force-fit. gemini-cli at commit ac24fd27e4d6ad7c41c78f72d1d1efbe411c2615 sends read_file's path as 'absolute_path'; main (1fe22af5f800d8c3024e9968d35bb75bd09e6b79) sends 'file_path', so both are read.
  Read: { dir_path: 'file_path', absolute_path: 'file_path' },
  // Grep's real tool (grep_search) calls its target-directory argument 'dir_path', which preReadHandler's Grep fallback (event.toolInput['path']) doesn't recognize, so that one remains remapped.
  Grep: { dir_path: 'path' },
}

/** Grok CLI tool name -> internal PascalCase tool name. Confirmed empirically (2026-07-09) against grok 0.2.93: `grok inspect` reports "claude" as a supported Harness Compatibility target, and grok genuinely executes the *global* `~/.claude/settings.json` hooks config (not any project-local .claude/settings.json -- a project-scoped settings.json never fired; `grok inspect` reported "Project: (none)" even with one present in the working directory). Verified by patching a diagnostic hook alongside the real `token-goat hook pre_tool_use` / `token-goat hook post_tool_use` commands already registered there and inspecting the literal stdin JSON grok sent for each of Read/Write/Edit/ Bash/Grep/list-directory tool calls. */
const GROK_TOOL_NAME_MAP: Record<string, string> = {
  read_file: 'Read',
  write: 'Write',
  search_replace: 'Edit',
  run_terminal_command: 'Bash',
  // The grok 0.2.93 binary registers its shell tool as `tool.run_terminal_cmd` (tracing-id table in ~/.grok/bin/agent.exe) and its newer embedded hooks doc's PreToolUse example sends `"toolName": "run_terminal_cmd"`, while the older embedded doc revision and a 2026-07-09 live capture on the same version both show `run_terminal_command`. Which spelling arrives is profile/version dependent, so BOTH are mapped: an unmatched extra entry is a harmless no-op, a missing one silently kills every Bash hook (compression, wrap, hints) on that profile.
  run_terminal_cmd: 'Bash',
  grep: 'Grep',
  list_dir: 'Glob',
  // `glob` is a distinct registered grok tool (tool.glob in the 0.2.93 binary's tracing-id table), separate from list_dir; unmapped it arrived as lowercase 'glob' and matched no handler.
  glob: 'Glob',
  // web_fetch/web_search were entirely absent from this map, so grok's URL fetches bypassed token-goat's WebFetch pipeline (URL-policy deny included) and its searches bypassed the WebSearch dedup/compression. Verified against the 0.2.93 binary: tool.web_fetch / tool.web_search registered ids, grok_build WebFetchInput's field described as "The URL to fetch content from" (i.e. `url`), grok_build WebSearchInput's fields query/citations/allowed_domains -- all matching the keys hooks_fetch.ts / hooks_websearch.ts already read, so a name map alone revives both.
  web_fetch: 'WebFetch',
  web_search: 'WebSearch',
  // The Hashline prompt profile registers hashline_read/hashline_edit/hashline_grep (tool.hashline_* in the binary; grok's own hook alias table pairs them with Read/Edit/Grep). Their input key shapes were not individually verified: if one differs, the mapped handler degrades to the same no-op as an unmapped name, never a wrong rewrite. The *_concise twins are the GrokBuildConcise profile's registrations of the same three core tools.
  hashline_read: 'Read',
  hashline_edit: 'Edit',
  hashline_grep: 'Grep',
  read_file_concise: 'Read',
  search_replace_concise: 'Edit',
  run_terminal_cmd_concise: 'Bash',
}

/** Grok tool_input key -> internal key, per remapped tool. Confirmed alongside GROK_TOOL_NAME_MAP above: write/search_replace/ run_terminal_command/grep already send token-goat's own canonical argument key names verbatim (file_path/content, file_path/old_string/ new_string, command, pattern/path) -- only read_file's `target_file` needs remapping to `file_path` (getFilePath() in hooks_common.ts). list_dir's `target_directory` is left unmapped: unlike Grep, no handler in this codebase currently reads Glob's tool_input by key at all, so there is nothing for a remap to fix yet. */
const GROK_INPUT_KEY_MAP: Record<string, Record<string, string>> = {
  Read: { target_file: 'file_path' },
}

/** Kimi Code tool name -> internal PascalCase tool name. Kimi's built-in tool vocabulary (`docs/en/reference/tools.md` in MoonshotAI/kimi-code) already matches token-goat's canonical names for `Read`, `Write`, `Edit`, `Grep`, `Glob`, `Bash`, and `WebSearch`, so those need no entry here. Only the two that differ are mapped: Kimi calls its URL fetcher `FetchURL` (Claude Code's `WebFetch`) and its image/video reader `ReadMediaFile` (Claude Code reads media through `Read`). Kimi's `Agent` tool is deliberately left unmapped: it is the sub-agent spawner, not Claude Code's generic `Task`, and no handler in this codebase filters on it. */
const KIMI_TOOL_NAME_MAP: Record<string, string> = {
  FetchURL: 'WebFetch',
  ReadMediaFile: 'Read',
}

/** Kimi tool_input key -> internal key, per remapped tool. Kimi's v2 tools name their path argument `path`, not Claude Code's `file_path` (`ReadInputSchema` in `packages/agent-core-v2/src/agent/tools/os/read/readTool.ts` reads `args.path`; `packages/acp-server/src/events-map.ts` states "v2 tools use `path`"). getFilePath() in hooks_common.ts reads `file_path`, so Read/Write/ Edit/ReadMediaFile need that rename or every path-scoped handler silently sees no path at all. Grep and Glob already send `pattern`/`path`, the keys their handlers read, and Bash already sends `command`, so none is remapped. */
// FORMAT-DERIVED: the host-changelog audit of MoonshotAI/kimi-code (report bug 2: its hook payload cuts the result at 2,000 characters); not re-read from source in this run.
const KIMI_TOOL_OUTPUT_CUT_CHARS = 2000

const KIMI_INPUT_KEY_MAP: Record<string, Record<string, string>> = {
  // line_offset/n_lines are Kimi's Read paging arguments (ReadInputSchema in MoonshotAI/kimi-code packages/agent-core-v2/src/agent/tools/os/read/read.ts: `path`, `line_offset` "the line number to start reading from", `n_lines` "the number of lines to read"). Unmapped, every ranged Kimi read looked unbounded to hooks_read.ts's estimateRequestedSlice and was gated on the whole file's size -- a small slice of a big file could draw the large-file deny meant for full reads. line_offset's 1-indexed positive form matches Read's own offset semantics exactly; its negative tail-read form has no token-goat equivalent and is clamped to 1 by estimateRequestedSlice's `offset >= 1` guard, degrading to a window of the right SIZE (which is all the gate consumes). ReadMediaFile shares this map via its Read rename and carries only `path`, so the extra entries never touch it.
  Read: { path: 'file_path', line_offset: 'offset', n_lines: 'limit' },
  Write: { path: 'file_path' },
  Edit: { path: 'file_path' },
}

/** Qwen Code runtime tool id → internal PascalCase tool name. Qwen Code's hook payloads carry the CANONICAL runtime tool id in `tool_name` (coreToolScheduler.ts passes `canonicalToolName(request.name)` into firePreToolUseHook/firePostToolUseHook, and toolHookTriggers.ts serializes it verbatim), never the PascalCase display name. Ids from QwenLM/qwen-code's own packages/core/src/tools/tool-names.ts (ToolNames plus the ToolNamesMigration legacy aliases, which canonicalToolName resolves before the hook fires -- the legacy spellings are mapped here anyway in case an older Qwen Code build serializes them unresolved; an extra entry is a harmless no-op). Before this map existed, `token-goat install --qwen` wired hooks that FIRED on every tool call (the settings entry uses a catch-all matcher) but never DID anything: `--harness qwen` fell through harnessForNormalization() (src/relay.ts) to 'claude', no rename happened, and a tool_name of `read_file`/`run_shell_command`/... matched no registered handler. Every tool-scoped mechanism -- re-read denial, image shrink, bash compression, post-edit indexing, WebFetch policy, search dedup -- was silently dead on Qwen while the passive events (pre_compact manifest, user_prompt_submit hints) kept working, which is exactly what made the gap invisible. Unmapped on purpose: `agent` (and its `task` legacy alias) -- token-goat's Agent handlers read `prompt`/`subagent_type`, and qwen's agent tool input shape was not verified this pass; `read_many_files` uses an `include` glob array (same reason the Gemini map leaves it alone); everything else in ToolNames (todo_write, save_memory, lsp, cron_*, team_*, ...) has no token-goat equivalent. */
const QWEN_TOOL_NAME_MAP: Record<string, string> = {
  read_file: 'Read',
  write_file: 'Write',
  edit: 'Edit',
  replace: 'Edit',
  notebook_edit: 'NotebookEdit',
  run_shell_command: 'Bash',
  grep_search: 'Grep',
  search_file_content: 'Grep',
  glob: 'Glob',
  web_fetch: 'WebFetch',
  web_search: 'WebSearch',
  // Same deliberate 'Read' choice as Gemini's list_directory entry above (see its comment): node_modules deny fires, Grok's rival 'Glob' mapping is inert for the equivalent tool anyway.
  list_directory: 'Read',
}

/** Qwen Code's tool_input keys are already token-goat's own canonical names for every mapped tool except list_directory -- verified against qwen-code's own param interfaces: read_file `file_path`/`offset`/`limit` (read-file.ts), edit `file_path`/`old_string`/`new_string` (edit.ts), run_shell_command `command` (shell.ts ShellToolParams), grep_search `pattern`/`path` (grep.ts), web_fetch `url` (web-fetch.ts), web_search `query` (web-search.ts), notebook_edit `notebook_path` (notebook-edit.ts; getFilePath() reads notebook_path natively). list_directory's target is `path` (ls.ts LSToolParams -- NOT the `dir_path` its Gemini CLI ancestor uses), remapped so getFilePath() sees it. read_file carries no `path` key, so sharing the Read entry is safe. */
const QWEN_INPUT_KEY_MAP: Record<string, Record<string, string>> = {
  Read: { path: 'file_path' },
}

/** VS Code (the built-in Copilot agent, 1.136+) model-facing tool name -> internal PascalCase tool name. VS Code's agent hooks send `tool_name: toolCall.name`, the name the model called, not the `copilot_*` id its package.json registers. Every name below was read out of the VS Code bundle rather than guessed: the ToolName enum in resources/app/extensions/copilot/dist/extension.js (1.136.0: `ReadFile="read_file"`, `ViewImage="view_image"`, `ListDirectory="list_dir"`, `CreateFile="create_file"`, `ReplaceString="replace_string_in_file"`, `EditFile="insert_edit_into_file"`, `EditNotebook="edit_notebook_file"`, plus `grep_search` and `file_search`; 1.137.0: `MultiReplaceString="multi_replace_string_in_file"`, `ApplyPatch="apply_patch"`, `FetchWebPage="fetch_webpage"`, `CoreRunSubagent="runSubagent"`, `CoreGetTerminalOutput="get_terminal_output"`), and `run_in_terminal`, `runSubagent` and `get_terminal_output` from resources/app/out/vs/workbench/workbench.desktop.main.js. Without this map VS Code's hooks fired and did nothing, the same failure Qwen had: `read_file` matched no registered handler, so re-read denial, image shrinking, Bash wrapping and post-edit indexing were all silently dead. The three tools whose input does not name one path or one URL (`multi_replace_string_in_file`, `apply_patch`, `fetch_webpage`) get their canonical keys from {@link VSCODE_DERIVED_INPUT}, which reads the files or URLs out of the structure they send. `get_terminal_output` is mapped so the tool name and its `bash_id` are right, but it saves nothing on VS Code today: postBashOutputHandler's only output is a result rewrite, and VS Code's PostToolUse has no field that replaces a tool result, so emitRewrite passes there. `semantic_search`, `create_directory` and the rest have no token-goat equivalent. `list_dir` is `Read`, the same considered choice as Gemini's and Qwen's directory listers (see GEMINI_TOOL_NAME_MAP). */
export const VSCODE_TOOL_NAME_MAP: Record<string, string> = {
  read_file: 'Read',
  view_image: 'Read',
  list_dir: 'Read',
  grep_search: 'Grep',
  file_search: 'Glob',
  create_file: 'Write',
  replace_string_in_file: 'Edit',
  insert_edit_into_file: 'Edit',
  edit_notebook_file: 'NotebookEdit',
  run_in_terminal: 'Bash',
  multi_replace_string_in_file: 'MultiEdit',
  apply_patch: 'Edit',
  fetch_webpage: 'WebFetch',
  runSubagent: 'Task',
  get_terminal_output: 'BashOutput',
}

/** VS Code tool_input key -> internal key, keyed by the VS Code tool name (not the mapped one). Keyed by the VS Code name because two tools that share a mapped name disagree on their keys (`read_file` sends `filePath`, `list_dir` sends `path`), and the reverse direction in {@link vscodeNativeToolInput} has to know which one it is undoing. Input schemas are from the `languageModelTools` entries in resources/app/extensions/copilot/package.json (VS Code 1.136.0): copilot_readFile `{filePath, startLine, endLine}`, copilot_viewImage `{filePath}`, copilot_listDirectory `{path}`, copilot_findTextInFiles `{query, isRegexp, includePattern, maxResults, includeIgnoredFiles}`, copilot_findFiles `{query, maxResults}`, copilot_createFile `{filePath, content}`, copilot_replaceString `{filePath, oldString, newString}`, copilot_insertEdit `{explanation, filePath, code}`, copilot_editNotebook `{filePath, cellId, newCode, language, editType}`; and (VS Code 1.137.0) copilot_multiReplaceString `{explanation, replacements[{filePath, oldString, newString}]}`, copilot_applyPatch `{input, explanation}`, copilot_fetchWebPage `{urls[], query}`. From the workbench bundle: run_in_terminal `{command, explanation, goal, mode}`, runSubagent `{prompt, description, agentName, model}`, get_terminal_output `{id}`. `command` is already the key hooks_bash.ts reads, so run_in_terminal needs no rename, and runSubagent's `prompt` and `description` are already Task's. Its `agentName` is deliberately not renamed to `subagent_type`: it names a VS Code chat agent, not a Claude Code agent definition. read_file's `startLine`/`endLine` (1-based, end inclusive) are left alone: readRequestedSliceWindow in hooks_read.ts reads that exact pair already. */
export const VSCODE_INPUT_KEY_MAP: Record<string, Record<string, string>> = {
  read_file: { filePath: 'file_path' },
  view_image: { filePath: 'file_path' },
  list_dir: { path: 'file_path' },
  grep_search: { query: 'pattern', includePattern: 'glob' },
  file_search: { query: 'pattern' },
  create_file: { filePath: 'file_path' },
  replace_string_in_file: { filePath: 'file_path', oldString: 'old_string', newString: 'new_string' },
  insert_edit_into_file: { filePath: 'file_path' },
  edit_notebook_file: { filePath: 'notebook_path' },
  run_in_terminal: {},
  multi_replace_string_in_file: {},
  apply_patch: {},
  fetch_webpage: {},
  runSubagent: {},
  get_terminal_output: { id: 'bash_id' },
}

/** Add `file_path` beside `file_paths` only when there is exactly one, so a handler that reads a single path never picks an arbitrary one of several. */
function derivedPaths(paths: readonly string[]): Record<string, unknown> {
  const unique = [...new Set(paths)]
  if (unique.length === 0) return {}
  return unique.length === 1 ? { file_paths: unique, file_path: unique[0] } : { file_paths: unique }
}

/** The V4A header prefixes apply_patch's own parser declares in VS Code 1.137.0's extension.js (`EQ="*** Add File: "`, `j1="*** Delete File: "`, `IQ="*** Update File: "`, `lXe="*** Move to: "`). */
const PATCH_PATH_HEADERS = ['*** Add File: ', '*** Delete File: ', '*** Update File: ', '*** Move to: '] as const

/** Every file an apply_patch patch adds, deletes, updates or moves to, in order of first mention. A header counts only at the start of a line: every hunk line starts with a space, `+`, `-` or `@@`, so file content that quotes a header cannot pass for one. A moved file's old path is kept too, since its index rows have to go. */
export function patchFilePaths(patch: string): string[] {
  const paths: string[] = []
  for (const line of patch.split(/\r?\n/)) {
    const header = PATCH_PATH_HEADERS.find((h) => line.startsWith(h))
    if (header === undefined) continue
    const target = line.slice(header.length).trim()
    if (target !== '') paths.push(target)
  }
  return paths
}

const PATCH_TEXT_KEYS = ['input', 'patch', 'command'] as const

/** `input` with the files a patch names added as `file_paths`, read from the first of `keys` that holds a string. Input that already names a file, holds no patch text or is no object comes back unchanged, so a malformed patch queues nothing and breaks nothing. */
function withPatchPaths(input: unknown, keys: readonly string[]): unknown {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return input
  const record = input as Record<string, unknown>
  if (record['file_path'] !== undefined || record['file_paths'] !== undefined || record['path'] !== undefined) return input
  const key = keys.find((k) => typeof record[k] === 'string')
  return key === undefined ? input : { ...record, ...derivedPaths(patchFilePaths(record[key] as string)) }
}

/** Canonical keys read out of the structure a VS Code tool sends, for the tools whose input a key rename cannot express. Each entry returns keys to ADD beside the native ones, never to replace them, and {@link vscodeNativeToolInput} removes exactly those keys again. multi_replace_string_in_file names its files inside `replacements[]` and apply_patch inside the patch text, so the post-edit handler, which enqueues edited files for reindexing, gets them as `file_paths`. fetch_webpage takes `urls[]`: `url` is filled only when exactly one was asked for, because a call with several `urls` is keyed by its whole set (the set key in hooks_fetch.ts), not by one URL, while the policy check there reads every entry of `urls`. Its `query` is WebFetch's `prompt`. */
export const VSCODE_DERIVED_INPUT: Record<string, (input: Record<string, unknown>) => Record<string, unknown>> = {
  multi_replace_string_in_file: (input) => {
    const replacements = Array.isArray(input['replacements']) ? (input['replacements'] as unknown[]) : []
    const paths: string[] = []
    for (const r of replacements) {
      const filePath = r !== null && typeof r === 'object' ? (r as Record<string, unknown>)['filePath'] : undefined
      if (typeof filePath === 'string' && filePath !== '') paths.push(filePath)
    }
    return derivedPaths(paths)
  },
  apply_patch: (input) => (typeof input['input'] === 'string' ? derivedPaths(patchFilePaths(input['input'])) : {}),
  fetch_webpage: (input) => {
    const out: Record<string, unknown> = {}
    const urls = Array.isArray(input['urls']) ? (input['urls'] as unknown[]) : []
    if (urls.length === 1 && typeof urls[0] === 'string' && urls[0] !== '') out['url'] = urls[0]
    if (typeof input['query'] === 'string') out['prompt'] = input['query']
    return out
  },
}

/** The keys each {@link VSCODE_DERIVED_INPUT} entry can add, which the reverse mapping strips so a rewritten input still validates against the tool's own schema. */
const VSCODE_DERIVED_KEYS: Record<string, readonly string[]> = {
  multi_replace_string_in_file: ['file_paths', 'file_path'],
  apply_patch: ['file_paths', 'file_path'],
  fetch_webpage: ['url', 'prompt'],
}

/** Payload key normalizePayload stores the original VS Code tool name under, so the response side can undo the key rename. */
export const VSCODE_TOOL_NAME_KEY = '_tg_vscode_tool_name'

/** Rename canonical keys in a rewritten tool input back to the VS Code tool's own keys. VS Code replaces the tool input wholesale with a hook's `updatedInput` and then validates it against the tool's schema, discarding it on failure ("Discarding updatedInput for tool ...: schema validation failed" in extension.js). A rewrite built on the canonical input would carry `file_path` where view_image requires `filePath`, so every rewrite is mapped back through the inverse of that tool's {@link VSCODE_INPUT_KEY_MAP} entry before it is emitted. */
export function vscodeNativeToolInput(vscodeToolName: string, canonicalInput: Record<string, unknown>): Record<string, unknown> {
  const inverse: Record<string, string> = {}
  for (const [nativeKey, canonicalKey] of Object.entries(ownGet(VSCODE_INPUT_KEY_MAP, vscodeToolName) ?? {})) {
    inverse[canonicalKey] = nativeKey
  }
  const native = remapInputKeys(canonicalInput, inverse)
  for (const key of ownGet(VSCODE_DERIVED_KEYS, vscodeToolName) ?? []) delete native[key]
  return native
}

/** Antigravity CLI (agy 1.2.11) tool name -> internal PascalCase tool name. The model-facing names and their argument keys are CAPTURE: read out of the transcript of a real agy run on 2026-09-29 (view_file `{AbsolutePath, StartLine, EndLine}`, list_dir `{DirectoryPath}`, run_command `{CommandLine, Cwd, WaitMsBeforeAsync}`, grep_search `{Query, SearchPath, CaseInsensitive, IsRegex, MatchPerLine, Includes}`, find_by_name `{Pattern, SearchDirectory, MaxDepth}`, replace_file_content `{TargetFile, TargetContent, ReplacementContent, StartLine, EndLine, AllowMultiple}`, write_to_file `{TargetFile, CodeContent, Overwrite}`, search_web `{query}`). The agy binary also names its steps with a second vocabulary (list_directory, find, file_change), and the hook payload's `toolCall.name` could not be captured live (the account's quota ran out first), so those spellings are accepted too; their argument keys are assumed to match the model-facing tool's. `list_dir` is `Read`, the same considered choice as Gemini's, Qwen's and VS Code's directory listers. read_url_content has no token-goat equivalent. */
export const ANTIGRAVITY_TOOL_NAME_MAP: Record<string, string> = {
  view_file: 'Read',
  list_dir: 'Read',
  list_directory: 'Read',
  run_command: 'Bash',
  grep_search: 'Grep',
  find_by_name: 'Glob',
  find: 'Glob',
  replace_file_content: 'Edit',
  multi_replace_file_content: 'Edit',
  file_change: 'Edit',
  write_to_file: 'Write',
  search_web: 'WebSearch',
}

const AGY_EDIT_KEYS = { TargetFile: 'file_path', TargetContent: 'old_string', ReplacementContent: 'new_string' }

/** Antigravity tool_input key -> internal key, keyed by the Antigravity tool name for the same reason as {@link VSCODE_INPUT_KEY_MAP}: the reverse direction in {@link antigravityNativeToolInput} has to know which tool it is undoing. view_file's `StartLine`/`EndLine` become the `startLine`/`endLine` pair readRequestedSliceWindow already reads, so a ranged view is not mistaken for a whole-file read. */
export const ANTIGRAVITY_INPUT_KEY_MAP: Record<string, Record<string, string>> = {
  view_file: { AbsolutePath: 'file_path', StartLine: 'startLine', EndLine: 'endLine' },
  list_dir: { DirectoryPath: 'file_path' },
  list_directory: { DirectoryPath: 'file_path' },
  run_command: { CommandLine: 'command' },
  grep_search: { Query: 'pattern', SearchPath: 'path' },
  find_by_name: { Pattern: 'pattern', SearchDirectory: 'path' },
  find: { Pattern: 'pattern', SearchDirectory: 'path' },
  replace_file_content: AGY_EDIT_KEYS,
  multi_replace_file_content: AGY_EDIT_KEYS,
  file_change: AGY_EDIT_KEYS,
  write_to_file: { TargetFile: 'file_path', CodeContent: 'content' },
  search_web: {},
}

/** Payload key normalizePayload stores the original Antigravity tool name under, so the response side can undo the key rename. */
export const ANTIGRAVITY_TOOL_NAME_KEY = '_tg_antigravity_tool_name'

/** Rename canonical keys in a rewritten tool input back to the Antigravity tool's own keys. agy merges a PreToolUse hook's `overwrite` object into the tool call's arguments, so a rewrite carrying `command` would leave `CommandLine` untouched beside it. */
export function antigravityNativeToolInput(agyToolName: string, canonicalInput: Record<string, unknown>): Record<string, unknown> {
  const inverse: Record<string, string> = {}
  for (const [nativeKey, canonicalKey] of Object.entries(ownGet(ANTIGRAVITY_INPUT_KEY_MAP, agyToolName) ?? {})) {
    inverse[canonicalKey] = nativeKey
  }
  return remapInputKeys(canonicalInput, inverse)
}

/** Translate Antigravity's hook payload into the snake_case shape the rest of normalizePayload expects. FORMAT-DERIVED from agy's own hooks guide (~/.gemini/antigravity-cli/builtin/skills/agy-customizations/docs/hooks.md, agy 1.2.11): PreToolUse sends `{toolCall: {name, args}, stepIdx, conversationId, workspacePaths, transcriptPath, artifactDirectoryPath, modelName}` and PostToolUse adds `result` and `error`. rtk's integration (rtk-ai/rtk PR #2093) also saw a flat `{tool_name, tool_input}` shape, which passes through untouched because every key is copied only when its snake_case form is absent. The hook process runs in the directory holding hooks.json, not the workspace (CAPTURE, 2026-09-29), so `workspacePaths[0]` fills `cwd`; otherwise every getCwd consumer would fall back to ~/.gemini/config. `transcriptPath` is deliberately not mapped to `transcript_path`: agy's transcript is not Claude Code's JSONL, and the prompt-size reader would misread it. */
function antigravityToCanonicalWire(obj: Record<string, unknown>): Record<string, unknown> {
  const wire = { ...obj }
  const call = wire['toolCall']
  if (call !== null && typeof call === 'object' && !Array.isArray(call)) {
    const { name, args } = call as Record<string, unknown>
    if (typeof name === 'string' && wire['tool_name'] === undefined) wire['tool_name'] = name
    if (args !== null && typeof args === 'object' && !Array.isArray(args) && wire['tool_input'] === undefined) wire['tool_input'] = args
  }
  if (typeof wire['conversationId'] === 'string' && wire['session_id'] === undefined) wire['session_id'] = wire['conversationId']
  const workspaces = wire['workspacePaths']
  const callArgs = wire['tool_input']
  const callCwd = wire['tool_name'] === 'run_command' && callArgs !== null && typeof callArgs === 'object' ? (callArgs as Record<string, unknown>)['Cwd'] : undefined
  if (typeof callCwd === 'string' && callCwd !== '') wire['cwd'] = callCwd
  if (wire['cwd'] === undefined && Array.isArray(workspaces) && typeof workspaces[0] === 'string' && workspaces[0] !== '') wire['cwd'] = workspaces[0]
  if (wire['tool_response'] === undefined && typeof wire['result'] === 'string') {
    wire['tool_response'] = typeof wire['error'] === 'string' && wire['error'] !== '' ? { output: wire['result'], error: wire['error'] } : { output: wire['result'] }
  }
  return wire
}

/** Translate grok's camelCase wire keys (toolName/toolInput/sessionId) to the snake_case shape the rest of normalizePayload expects, and unwrap post_tool_use's tagged `toolResult` object into the `tool_response` shape extractBashOutput/extractReadOutput (hooks_bash_post.ts/hooks_read_post.ts) already know how to read (a string, or an object with an 'output'/'content'/ 'text'/'body' string key). Unlike Codex/Gemini, grok's entire wire payload is camelCase, not just its tool-name vocabulary -- `toolName`/`toolInput`/ `sessionId`, never `tool_name`/`tool_input`/`session_id` -- confirmed via the same live capture as GROK_TOOL_NAME_MAP above. run_terminal_command's `toolResult` carries a ready-made `output_for_prompt` string plus a real `exit_code` number, both pulled through directly; other tools' toolResult keys are dynamic and PascalCase (`Content`/`FileContent`/`EditsApplied`, confirmed for list_dir/read_file/search_replace respectively). Rather than hard-code every one of those (and go stale the next time grok renames a field, exactly as happened to Gemini's grep_search rename above), the first string-valued field other than 'type' is used as a best-effort 'content' value. */
/** Rename `tool_input`'s keys per `keyMap` (unmapped keys pass through unchanged). Shared by the grok and gemini branches of {@link normalizePayload}, which both remap select keys the same way once a tool name has matched. */
function remapInputKeys(input: Record<string, unknown>, keyMap: Record<string, string>): Record<string, unknown> {
  const newInput: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(input)) {
    newInput[ownGet(keyMap, k) || k] = v
  }
  return newInput
}

// Shared by the grok/gemini/kimi normalizePayload branches: all three rename tool_name via a per-harness map, then remap tool_input's keys via a second per-harness map.
//
// The input-key map is keyed off the EFFECTIVE tool name -- the renamed one when nameMap has an entry, otherwise the name the harness sent verbatim. Keying it off the rename alone would skip the case Kimi depends on: a tool whose name already matches token-goat's canonical spelling (`Read`) but whose path argument does not (`path`, not `file_path`). Callers whose harness never sends a canonical name are unaffected -- grok and gemini both send snake_case, so an unmapped name can never collide with their PascalCase input-key-map entries.
//
// `toolName` is guaranteed a non-empty string by normalizePayload's guard above, so assigning tool_name unconditionally is identical to assigning it only on a rename.
function remapToolName(
  obj: Record<string, unknown>,
  toolName: string,
  nameMap: Record<string, string>,
  inputKeyMap: Record<string, Record<string, string>>,
): Record<string, unknown> {
  const mapped = normalizeToolNameWithMap(toolName, nameMap)
  const result = { ...obj }
  result['tool_name'] = mapped
  const rawInput = obj['tool_input']
  const keyMap = ownGet(inputKeyMap, mapped) ?? ownGet(inputKeyMap, toolName)
  if (keyMap && typeof rawInput === 'object' && rawInput !== null && !Array.isArray(rawInput)) {
    result['tool_input'] = remapInputKeys(rawInput as Record<string, unknown>, keyMap)
  }
  return result
}

// The folder a shell call runs in, named by the host in `tool_input[field]`: an absolute one is the event folder, a relative one is resolved against the session folder, and an absent, empty or non-string one leaves the session folder.
function withShellCallFolder(result: Record<string, unknown>, field: string): Record<string, unknown> {
  if (result['tool_name'] !== 'Bash') return result
  const input = result['tool_input']
  const named = typeof input === 'object' && input !== null && !Array.isArray(input) ? (input as Record<string, unknown>)[field] : undefined
  if (typeof named !== 'string' || named.trim() === '') return result
  const session = result['cwd']
  const absolute = named.charAt(0) === '/' || /^[A-Za-z]:/.test(named)
  result['cwd'] = absolute ? named : path.resolve(typeof session === 'string' && session !== '' ? session : process.cwd(), named)
  return result
}

function grokToCanonicalWire(obj: Record<string, unknown>): Record<string, unknown> {
  const wire = { ...obj }
  if (typeof wire['toolName'] === 'string' && wire['tool_name'] === undefined) {
    wire['tool_name'] = wire['toolName']
  }
  if (
    typeof wire['toolInput'] === 'object' &&
    wire['toolInput'] !== null &&
    !Array.isArray(wire['toolInput']) &&
    wire['tool_input'] === undefined
  ) {
    wire['tool_input'] = wire['toolInput']
  }
  if (typeof wire['sessionId'] === 'string' && wire['session_id'] === undefined) {
    wire['session_id'] = wire['sessionId']
  }

  const toolResult = wire['toolResult']
  if (toolResult !== null && typeof toolResult === 'object' && !Array.isArray(toolResult)) {
    const tr = toolResult as Record<string, unknown>
    if (typeof tr['output_for_prompt'] === 'string') {
      wire['tool_response'] = { content: tr['output_for_prompt'], exit_code: tr['exit_code'] }
    } else {
      const firstString = Object.entries(tr).find(([k, v]) => k !== 'type' && typeof v === 'string')
      if (firstString) {
        wire['tool_response'] = { content: firstString[1] }
      }
    }
  }

  return wire
}

/** Alias a gemini-family post-tool `tool_response.llmContent` onto `output`, in place. Gemini CLI's AfterTool payload carries the tool result as `tool_response: {llmContent, returnDisplay, error?}` -- stated verbatim in google-gemini/gemini-cli's own `docs/hooks/reference.md` (fetched 2026-08-27, lines 122-123: "`tool_response`: (`object`) The result containing `llmContent`, `returnDisplay`, and optional `error`."). Qwen Code, a fork of that CLI, builds the identical shape (coreToolScheduler.ts, serialized verbatim by toolHookTriggers.ts). Neither `llmContent` nor `returnDisplay` appears in OUTPUT_FIRST_TOOL_RESPONSE_KEYS or BODY_FIRST_TOOL_RESPONSE_KEYS (hooks_common.ts), so every post handler that measures, caches, redacts or compresses a tool result read an empty string on both harnesses and silently did nothing. `output` is the first key both lists read, and it is added ALONGSIDE the originals rather than renaming them, the same safe direction as every other inbound key fix in this file. `llmContent` is a PartListUnion upstream; only the plain-string case is representable here, so a non-string value (an image part array, for instance) falls through untouched rather than being coerced into an invented string. An existing `output` key always wins, so a harness that ever does send one keeps it. */
function aliasLlmContentToOutput(result: Record<string, unknown>): void {
  const toolResponse = result['tool_response']
  if (toolResponse === null || typeof toolResponse !== 'object' || Array.isArray(toolResponse)) return
  const responseRecord = toolResponse as Record<string, unknown>
  if (typeof responseRecord['llmContent'] === 'string' && responseRecord['output'] === undefined) {
    result['tool_response'] = { ...responseRecord, output: responseRecord['llmContent'] }
  }
}

// Copilot CLI sends camelCase toolName with no tool_name; only claude and copilot_cli map it.
function copilotCamelToolName(obj: Record<string, unknown>, harness: Harness): Record<string, unknown> {
  const camel = obj['toolName']
  if (obj['tool_name'] !== undefined || (harness !== 'claude' && harness !== 'copilot_cli')) return obj
  if (typeof camel !== 'string' || !camel.trim()) return obj
  const builtIn = normalizeToolNameWithMap(camel, COPILOT_CLI_TOOL_NAME_MAP)
  // Only a name the built-in map did not resolve may read the MCP cache.
  return { ...obj, tool_name: builtIn !== camel ? builtIn : canonicalizeCopilotMcpToolName(camel) }
}

/** Translate harness-specific payload to internal format. Codex sends snake_case tool names; Claude uses PascalCase. Gemini sends snake_case tool names and may use functionCallId instead of toolUseId. Grok sends an entirely camelCase wire payload with its own tool-name vocabulary. Returns an empty dict on validation failures (non-dict, empty, missing tool_name) so handlers degrade gracefully. */
export function normalizePayload(payload: unknown, harness: Harness = 'claude'): HookPayload {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    _LOG.warn('normalizePayload: payload is not a dict; received %s', typeof payload)
    return {}
  }

  const rawObj = payload as Record<string, unknown>
  const converted = harness === 'grok' ? grokToCanonicalWire(rawObj) : harness === 'antigravity' ? antigravityToCanonicalWire(rawObj) : rawObj
  const obj = copilotCamelToolName(converted, harness)
  const toolName = obj['tool_name']
  if (typeof toolName !== 'string' || !toolName.trim()) {
    _LOG.debug('normalizePayload: tool_name missing or invalid; received %s', toolName)
    return {}
  }

  if (harness === 'grok') {
    const result = remapToolName(obj, toolName, GROK_TOOL_NAME_MAP, GROK_INPUT_KEY_MAP)
    result['_tg_harness'] = harness
    return result
  }

  if (harness === 'codex') {
    const mapped = normalizeToolNameWithMap(toolName, CODEX_TOOL_NAME_MAP)
    const result = { ...obj }
    if (mapped) {
      result['tool_name'] = mapped
    }
    // Codex hands an apply_patch hook only `{"command": <the patch>}` (codex-rs core/src/tools/handlers/apply_patch.rs builds both the pre and post tool_input that way), so the files it touches exist only in the patch headers. Lift them out, relative as Codex wrote them: getFilePaths resolves them against the payload cwd, the directory Codex applied the patch in.
    const rawInput = obj['tool_input']
    const patch = toolName === 'apply_patch' && typeof rawInput === 'object' && rawInput !== null && !Array.isArray(rawInput) ? (rawInput as Record<string, unknown>)['command'] : undefined
    if (typeof patch === 'string') {
      result['tool_input'] = { ...(rawInput as Record<string, unknown>), ...derivedPaths(patchFilePaths(patch)) }
    }
    result['_tg_harness'] = harness
    return result
  }

  // Copilot CLI's shim (src/bridges/copilot_cli.ts) already remaps the built-ins it knows (bash/powershell->Bash, view->Read, ...) and forwards everything else verbatim. Remap via COPILOT_CLI_TOOL_NAME_MAP case-insensitively, and canonicalise MCP tools to `mcp__<server>__<tool>` so handlers behind all tool names work consistently.
  if (harness === 'copilot_cli') {
    const result = remapToolName(obj, toolName, COPILOT_CLI_TOOL_NAME_MAP, COPILOT_CLI_INPUT_KEY_MAP)
    result['tool_name'] = canonicalizeCopilotMcpToolName(result['tool_name'] as string)
    // An apply_patch names its files only inside the patch text, which the shim keeps under `input`; the other Edit shapes name a `path`.
    if (result['tool_name'] === 'Edit') result['tool_input'] = withPatchPaths(result['tool_input'], PATCH_TEXT_KEYS)
    result['_tg_harness'] = harness
    return result
  }

  if (harness === 'vscode') {
    const mapped = normalizeToolNameWithMap(toolName, VSCODE_TOOL_NAME_MAP)
    const result = { ...obj }
    result['tool_name'] = mapped
    const keyMap = ownGet(VSCODE_INPUT_KEY_MAP, toolName) ?? ownGet(VSCODE_INPUT_KEY_MAP, mapped)
    const rawInput = obj['tool_input']
    if (keyMap && typeof rawInput === 'object' && rawInput !== null && !Array.isArray(rawInput)) {
      const renamed = remapInputKeys(rawInput as Record<string, unknown>, keyMap)
      const derive = ownGet(VSCODE_DERIVED_INPUT, toolName)
      result['tool_input'] = derive === undefined ? renamed : { ...renamed, ...derive(rawInput as Record<string, unknown>) }
    }
    result[VSCODE_TOOL_NAME_KEY] = toolName
    result['_tg_harness'] = harness
    // No cwd fallback here, deliberately. VS Code sends a cwd when a workspace folder is open: it resolves the hook's cwd to that folder and the payload carries it. With no folder open it resolves none, omits the key, and spawns the hook in the HOME directory -- so process.cwd() at this point IS $HOME. Filling the key from it would convert "the harness told us nothing" into "the harness told us $HOME", and vscode_path_gate.ts would then treat the entire home directory as the workspace and let a pre-approval hook open anything inside it. Leaving the key absent is what lets vscodePathAllowed's `workspace === undefined` branch fail closed. Nothing loses a working directory by this: every getCwd consumer already supplies its own default (hooks_read.ts process.cwd(), hooks_bash.ts null). An earlier version of this comment claimed the payload carried no cwd at all, which was read off the extension source rather than a real run.
    return result
  }

  if (harness === 'antigravity') {
    const mapped = normalizeToolNameWithMap(toolName, ANTIGRAVITY_TOOL_NAME_MAP)
    const result = { ...obj }
    result['tool_name'] = mapped
    const keyMap = ownGet(ANTIGRAVITY_INPUT_KEY_MAP, toolName)
    const rawInput = obj['tool_input']
    if (keyMap && typeof rawInput === 'object' && rawInput !== null && !Array.isArray(rawInput)) {
      result['tool_input'] = remapInputKeys(rawInput as Record<string, unknown>, keyMap)
    }
    result[ANTIGRAVITY_TOOL_NAME_KEY] = toolName
    result['_tg_harness'] = harness
    return result
  }

  if (harness === 'hermes') {
    const canonical = hermesCanonicalPayload(obj)
    // Hermes's patch tool in mode "patch" sends the patch text and no `path`.
    if (canonical['tool_name'] === 'Edit') canonical['tool_input'] = withPatchPaths(canonical['tool_input'], PATCH_TEXT_KEYS)
    return withShellCallFolder(canonical, 'workdir')
  }

  if (harness === 'kimi') {
    const result = remapToolName(obj, toolName, KIMI_TOOL_NAME_MAP, KIMI_INPUT_KEY_MAP)
    // Kimi's PostToolUse result arrives under `tool_output`, and Kimi cuts it at 2,000 characters: a shorter one is whole, so it is the tool_response; a longer one is a cut copy and stays out, so no cache holds it as the full output.
    const shown = result['tool_output']
    if (result['tool_response'] === undefined && typeof shown === 'string' && shown.length < KIMI_TOOL_OUTPUT_CUT_CHARS) result['tool_response'] = shown
    result['_tg_harness'] = harness
    return withShellCallFolder(result, 'cwd')
  }

  if (harness === 'qwen') {
    const result = remapToolName(obj, toolName, QWEN_TOOL_NAME_MAP, QWEN_INPUT_KEY_MAP)
    // Qwen's PostToolUse tool_response is `{llmContent, returnDisplay}` (coreToolScheduler.ts builds it, toolHookTriggers.ts serializes it verbatim), a shape it inherits from its Gemini CLI ancestor -- see aliasLlmContentToOutput above for the full citation and for why `output` is added alongside rather than renamed.
    aliasLlmContentToOutput(result)
    result['_tg_harness'] = harness
    return withShellCallFolder(result, 'directory')
  }

  if (harness === 'gemini') {
    const result = remapToolName(obj, toolName, GEMINI_TOOL_NAME_MAP, GEMINI_INPUT_KEY_MAP)
    if ('functionCallId' in result && !('toolUseId' in result)) {
      result['toolUseId'] = result['functionCallId']
      delete result['functionCallId']
    }
    // Gemini's own AfterTool payload puts the result under tool_response.llmContent, which is in neither shared key list -- the same gap loop 53 fixed on Qwen, and Qwen inherited it from here. See aliasLlmContentToOutput above for the docs citation.
    aliasLlmContentToOutput(result)
    result['_tg_harness'] = harness
    return withShellCallFolder(result, 'dir_path')
  }

  const result = { ...obj }
  const normalizedCanonical = normalizeToolNameWithMap(toolName)
  if (normalizedCanonical !== toolName) {
    result['tool_name'] = normalizedCanonical
  }
  result['_tg_harness'] = harness
  return result
}
