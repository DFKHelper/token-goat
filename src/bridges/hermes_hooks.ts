/** Hermes Agent wire translation (Hermes v0.23.5). Hermes runs a shell hook per event with the payload as JSON on stdin. Its answer is the exit code and stdout: exit 2 blocks a pre_tool_call and reads block JSON from stdout first (`{"action":"block","message":...}`), then stderr; stdout `{"action":"modify","args":{...}}` shallow-merges new tool arguments. A shell hook has no channel for a hint or a rewritten result, so those answers are dropped; a rewritten tool result reaches the model only through the plugin's transform_tool_result (hermes_plugin.ts). Source: C:/tgwt/hermes_probe/probe_report.md sections (c), (e); section (b) is superseded by its a4 runs (replacement observed, upstream model_tools.py:908 applies the first str return). The shell shim in hermes.ts repeats this logic in JS. */

/** Hermes event name -> token-goat hook event for the shell hooks. pre_llm_call's context is answered as {"context": text} (shell_hooks.py _parse_pre_llm_call). post_tool_call is not wired here: the token-goat plugin (hermes_plugin.ts) owns post_tool_use alone, so each post side effect runs once per tool call. */
export const HERMES_EVENT_TO_TG = new Map<string, string>([
  ['pre_tool_call', 'pre_tool_use'],
  ['pre_llm_call', 'user_prompt_submit'],
])

/** Hermes tool name -> token-goat canonical tool name. read_file, terminal and patch are CAPTURE; the rest are FORMAT-DERIVED. */
const HERMES_TOOL_NAME_MAP = new Map<string, string>([
  ['read_file', 'Read'],
  ['terminal', 'Bash'],
  ['patch', 'Edit'],
  ['write_file', 'Write'],
  ['search_files', 'Grep'],
  ['web_extract', 'WebFetch'],
])

/** Hermes tool_input key -> token-goat key, per tool. Keys not listed pass through unchanged. */
const HERMES_INPUT_KEY_MAP = new Map<string, Map<string, string>>([
  ['read_file', new Map([['path', 'file_path']])],
  ['patch', new Map([['path', 'file_path']])],
  ['write_file', new Map([['path', 'file_path']])],
  ['search_files', new Map([['file_glob', 'glob']])],
])

/** Hermes web_extract takes up to 5 urls; a one-URL call is also sent as `url`, and a longer list is keyed by its whole set. */
const WEB_EXTRACT_MAX_URLS = 5

/** One answer for Hermes: the exit code, and stdout (a block JSON line when exit is 2). */
export interface HermesAnswer {
  exit: number
  stdout: string
}

const NO_ANSWER = (): HermesAnswer => ({ exit: 0, stdout: '' })

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parseObject(text: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(text)
    return isRecord(parsed) ? parsed : undefined
  } catch {
    return undefined
  }
}

function renameKeys(input: Record<string, unknown>, keyMap: Map<string, string> | undefined): Record<string, unknown> {
  return Object.fromEntries(Object.entries(input).map(([key, value]) => [keyMap?.get(key) ?? key, value]))
}

/** A pre_llm_call payload keeps its user message under extra.user_message; token-goat's user_prompt_submit reads it as `prompt`. Relay normalization runs only for tool events, so the adapter adds the key before the relay. Any other input is returned unchanged. */
export function hermesPromptInput(input: string): string {
  const parsed = parseObject(input)
  const extra = parsed?.['extra']
  if (parsed?.['hook_event_name'] !== 'pre_llm_call' || !isRecord(extra) || typeof extra['user_message'] !== 'string') return input
  return JSON.stringify({ ...parsed, prompt: extra['user_message'] })
}

/** The Hermes tool name in a hook payload, or undefined when the payload does not parse or names none. */
export function hermesToolName(input: string): string | undefined {
  const tool = parseObject(input)?.['tool_name']
  return typeof tool === 'string' ? tool : undefined
}

/** Rewrite a Hermes payload's tool name and input keys into token-goat's canonical shape, marking the harness. Hermes sends the tool result as extra.result; it becomes tool_response so the post handlers see it. */
export function hermesCanonicalPayload(obj: Record<string, unknown>): Record<string, unknown> {
  const hermesTool = typeof obj['tool_name'] === 'string' ? obj['tool_name'] : ''
  const result: Record<string, unknown> = {
    ...obj,
    tool_name: HERMES_TOOL_NAME_MAP.get(hermesTool) ?? hermesTool,
    _tg_harness: 'hermes',
  }
  const extra = obj['extra']
  if (isRecord(extra) && extra['result'] !== undefined && result['tool_response'] === undefined) {
    // A Hermes tool result is a JSON object string or plain text; the post handlers read tool_response, so a JSON object is that object and any other result is wrapped as output.
    const toolResult = extra['result']
    result['tool_response'] = typeof toolResult === 'string' ? (parseObject(toolResult) ?? { output: toolResult }) : toolResult
  }
  const rawInput = obj['tool_input']
  if (isRecord(rawInput)) {
    const renamed = renameKeys(rawInput, HERMES_INPUT_KEY_MAP.get(hermesTool))
    if (hermesTool === 'web_extract' && Array.isArray(renamed['urls'])) {
      const urls = renamed['urls'].slice(0, WEB_EXTRACT_MAX_URLS)
      result['tool_input'] = urls.length === 1 ? { ...renamed, urls, url: urls[0] } : { ...renamed, urls }
    } else {
      result['tool_input'] = renamed
    }
  }
  return result
}

/** Translate one token-goat response (Claude Code shaped) into Hermes's answer for `event`. A pre_tool_use deny becomes exit 2 with a block JSON line on stdout, a rewrite becomes a modify directive; a user_prompt_submit context becomes {"context": text} (the pre_llm_call answer). Anything else is silence. */
export function hermesTranslate(event: string, hermesTool: string | undefined, stdout: string): HermesAnswer {
  const parsed = parseObject(stdout)
  if (!parsed) return NO_ANSWER()
  const hso: Record<string, unknown> = isRecord(parsed['hookSpecificOutput']) ? parsed['hookSpecificOutput'] : {}
  if (event === 'user_prompt_submit') {
    const context = hso['additionalContext']
    return typeof context === 'string' && context.trim() !== '' ? { exit: 0, stdout: JSON.stringify({ context }) } : NO_ANSWER()
  }
  if (event !== 'pre_tool_use') return NO_ANSWER()
  const reason =
    parsed['decision'] === 'block' ? parsed['reason'] : hso['permissionDecision'] === 'deny' ? hso['permissionDecisionReason'] : undefined
  if (typeof reason === 'string' && reason !== '') return { exit: 2, stdout: JSON.stringify({ action: 'block', message: reason }) }
  const updated = hso['updatedInput']
  if (isRecord(updated)) {
    const back = new Map(Array.from(HERMES_INPUT_KEY_MAP.get(hermesTool ?? '') ?? [], ([from, to]): [string, string] => [to, from]))
    const args = renameKeys(updated, back)
    return { exit: 0, stdout: JSON.stringify({ action: 'modify', args }) }
  }
  return NO_ANSWER()
}
