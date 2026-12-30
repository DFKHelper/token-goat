/** Schema-aware compression packs for two specific MCP servers, layered on top of {@link mcp_compress.ts}'s generic structural pass. The generic pass in `mcp_compress.ts` is deliberately blind: it table-ifies any homogeneous JSON array without knowing anything about what produced it. That is the right default for an unbounded set of MCP servers, but real GitHub API JSON and real browser-automation payloads both carry large, well-known sets of boilerplate fields (`_links`, `node_id`, `avatar_url`, `requestHeaders`, `stackTrace`, ...) that are almost never useful to a model driving an MCP tool, and stripping them first exposes far more constant-across-rows columns for the generic pass's header-hoisting to catch. These packs strip that known boilerplate, then hand the smaller, schema-cleaned JSON back to {@link compressMcpResult} for the actual table-ification -- reusing its logic rather than re-implementing it. Fails closed per pack: a tool name that does not match a pack's server prefix, or a body that is not JSON / does not match the pack's expected shape, returns `null` immediately so {@link hooks_mcp.ts}'s `postMcpHandler` falls through to the plain generic pass exactly as it does today for every other MCP server. */

import { BROWSER_TOOL_RE } from './browser_screenshot_shrink.js'
import { compressMcpResult, parseRoundTrippingJson } from './mcp_compress.js'
import { replaceTags } from './languages/common.js'

/** Mirrors `mcp_compress.ts`'s private `MIN_SAVINGS_RATIO` (0.15). Kept as a separate constant rather than importing it: that file is shipped and intentionally left untouched by this feature, and the two thresholds are meant to move together only by convention, not by a shared binding. */
const PACK_MIN_SAVINGS_RATIO = 0.15

/** Recursively strip keys matched by `shouldStrip` from every object in `value`, leaving arrays and primitives otherwise intact. */
function deepStrip(value: unknown, shouldStrip: (key: string) => boolean): unknown {
  if (Array.isArray(value)) return value.map((v) => deepStrip(v, shouldStrip))
  if (value === null || typeof value !== 'object') return value
  const out: Record<string, unknown> = {}
  for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
    if (shouldStrip(key)) continue
    out[key] = deepStrip(val, shouldStrip)
  }
  return out
}

/** Runs a stripped JSON value back through the generic table-ifying pass, and falls back to the stripped-but-untabled JSON when the pass declines (e.g. the top-level shape is a single object, not a homogeneous array) but the stripping alone still clears the savings bar. Returns `null` when neither step saves enough to be worth showing. */
function finishWithGenericPass(originalText: string, stripped: unknown): string | null {
  const strippedText = JSON.stringify(stripped)
  const tabled = compressMcpResult(strippedText)
  if (tabled !== null) return tabled
  if (strippedText.length <= originalText.length * (1 - PACK_MIN_SAVINGS_RATIO)) return strippedText
  return null
}

// --- GitHub pack -----------------------------------------------------------

/** Matches `mcp__plugin_github_github__*` (the GitHub MCP server's tool naming convention used throughout this codebase's own tests, e.g. `mcp__plugin_github_github__search_issues`) as well as any other MCP bridge whose server segment contains "github", so a differently-prefixed install of the same server (e.g. a raw `mcp__github__*`) is still covered. */
const GITHUB_TOOL_RE = /^mcp__[a-z0-9_-]*github[a-z0-9_-]*__/i

/** Exact-match boilerplate keys found throughout GitHub REST/GraphQL JSON that carry no information a model would act on: `_links` (a whole subtree of self/git/html hyperlink objects), `node_id` (GraphQL global ID, never referenced by the REST-shaped MCP tools), `gravatar_id` (long-deprecated, always empty in practice), and `site_admin` (GitHub-staff flag on user objects, irrelevant outside GitHub's own admin tooling). */
const GITHUB_STRIP_EXACT_KEYS = new Set(['_links', 'node_id', 'gravatar_id', 'site_admin'])

/** GitHub's API attaches a `*_url` field for nearly every relation a resource has (`followers_url`, `events_url`, `gists_url`, `avatar_url`, `html_url`, `comments_url`, `commits_url`, `statuses_url`, `issue_url`, `labels_url`, ...) -- dozens of predictable hyperlink fields per user/repo/issue/PR object, none of which an MCP-calling model can act on (it cannot browse to `html_url`; it calls another tool instead). Stripping by suffix, rather than enumerating every one of GitHub's known `*_url` fields by hand, generalizes to fields GitHub adds later. `download_url`, `git_url`, `clone_url`, and `ssh_url` are exempted: those are the actual resource pointers a coding agent needs (raw file content location, clone endpoints), not decorative hyperlinks. */
const GITHUB_URL_SUFFIX_EXCEPTIONS = new Set(['download_url', 'git_url', 'clone_url', 'ssh_url'])

function githubShouldStrip(key: string): boolean {
  if (GITHUB_STRIP_EXACT_KEYS.has(key)) return true
  return key.endsWith('_url') && !GITHUB_URL_SUFFIX_EXCEPTIONS.has(key)
}

/** Compress a GitHub MCP tool result. Returns `null` when *toolName* is not a GitHub-server tool, *resultText* is not JSON, or the stripped result still does not clear the savings bar -- in every such case the caller falls through to the generic pass unchanged. */
export function compressGithubMcpResult(toolName: string, resultText: string): string | null {
  if (!GITHUB_TOOL_RE.test(toolName)) return null
  let parsed: unknown
  try {
    parsed = parseRoundTrippingJson(resultText)
  } catch {
    return null
  }
  const stripped = deepStrip(parsed, githubShouldStrip)
  return finishWithGenericPass(resultText, stripped)
}

// --- Atlassian (Jira / Confluence) pack ---------------------------------------

/** Matches Atlassian tool names: Jira and Confluence tools. Covers both mcp__ prefix and un-prefixed names like: - mcp__atlassian_mcp_jira_search, mcp__atlassian_mcp_confluence_get_page_children - mcp__jira__search, mcp__confluence__get_page, etc. */
const ATLASSIAN_TOOL_RE = /(?:jira|confluence|atlassian)/i

/** Redundant boilerplate keys in Jira and Confluence JSON responses that add massive byte overhead without providing actionable context to the model: - avatarUrls: 4 avatar resolutions (16x16, 24x24, 32x32, 48x48) per user, status, priority, and issue type - iconUrl / iconUrls / avatarUrl: redundant icon links - self: REST API endpoint URLs repeated on every entity, user, project, status, transition, version - expand: schema expansion flag strings - schema / operations / editmeta: Jira form metadata and UI actions - names: dictionary mapping field IDs to human names embedded in search responses - _links / _expandable / extensions: Confluence HAL hypermedia boilerplate - timeZone: repeated user metadata - accountType / active / self: user metadata noise - votes / watches: metadata counters when redundant */
const ATLASSIAN_STRIP_EXACT_KEYS: ReadonlySet<string> = new Set([
  'avatarUrls',
  'avatarUrl',
  'iconUrl',
  'iconUrls',
  'self',
  'expand',
  'schema',
  'operations',
  'editmeta',
  'names',
  '_links',
  '_expandable',
  'extensions',
  'timeZone',
  'accountType',
  'avatarId',
  'votes',
  'watches',
  'renderedFields',
])

function atlassianShouldStrip(key: string): boolean {
  return ATLASSIAN_STRIP_EXACT_KEYS.has(key)
}

function adfText(value: unknown, depth = 0): string | null {
  if (depth > 30) {
    if (value === null || value === undefined) return null
    if (typeof value === 'string') return value
    if (typeof value === 'object') {
      const obj = value as Record<string, unknown>
      if (typeof obj['text'] === 'string') return obj['text']
      try {
        return JSON.stringify(value)
      } catch {
        return '[nested content]'
      }
    }
    return String(value)
  }
  if (Array.isArray(value)) {
    const parts = value.map((v) => adfText(v, depth + 1)).filter((part): part is string => part !== null)
    return parts.length > 0 ? parts.join('') : null
  }
  if (value === null || typeof value !== 'object') return null
  const node = value as Record<string, unknown>
  if (typeof node['type'] !== 'string') return null

  // Special-case text and line breaks immediately
  if (node['type'] === 'text') {
    const text = typeof node['text'] === 'string' ? node['text'] : ''
    const marks = Array.isArray(node['marks']) ? node['marks'] : []
    const linkMark = marks.find((m): m is Record<string, unknown> => m !== null && typeof m === 'object' && m['type'] === 'link')
    const href = (linkMark?.['attrs'] as Record<string, unknown> | undefined)?.['href']
    if (typeof href === 'string' && href.length > 0 && text.length > 0) {
      return `[${text}](${href})`
    }
    return text
  }
  if (node['type'] === 'hardBreak') return '\n'

  const attrs = node['attrs'] as Record<string, unknown> | undefined

  switch (node['type']) {
    case 'doc':
    case 'listItem':
      return adfText(node['content'], depth + 1) ?? ''
    case 'paragraph': {
      const children = adfText(node['content'], depth + 1) ?? ''
      return children ? `${children}\n\n` : ''
    }
    case 'heading': {
      const level = typeof attrs?.['level'] === 'number'
        ? Math.max(1, Math.min(6, attrs['level'] as number))
        : 2
      const children = adfText(node['content'], depth + 1) ?? ''
      return `${'#'.repeat(level)} ${children}\n\n`
    }
    case 'bulletList':
    case 'orderedList': {
      const items = Array.isArray(node['content']) ? node['content'] : []
      return items.map((item, index) => {
        const itemText = adfText(item, depth + 1)?.trim() ?? ''
        const prefix = node['type'] === 'orderedList' ? `${index + 1}. ` : '- '
        return itemText ? `${prefix}${itemText}\n` : ''
      }).join('')
    }
    case 'codeBlock': {
      const children = adfText(node['content'], depth + 1) ?? ''
      return `\`\`\`\n${children}\n\`\`\`\n\n`
    }
    case 'blockquote': {
      const children = adfText(node['content'], depth + 1) ?? ''
      if (!children.trim()) return ''
      return children
        .trim()
        .split('\n')
        .map((line) => `> ${line}`)
        .join('\n') + '\n\n'
    }
    case 'panel': {
      const panelType = typeof attrs?.['panelType'] === 'string' ? `[${attrs['panelType'].toUpperCase()}] ` : ''
      const children = adfText(node['content'], depth + 1) ?? ''
      return children.trim() ? `${panelType}${children.trim()}\n\n` : ''
    }
    case 'table': {
      const rows = Array.isArray(node['content']) ? node['content'] : []
      const renderedRows = rows
        .map((r) => adfText(r, depth + 1)?.trim())
        .filter((r): r is string => Boolean(r))
      return renderedRows.length > 0 ? `${renderedRows.join('\n')}\n\n` : ''
    }
    case 'tableRow': {
      const cells = Array.isArray(node['content']) ? node['content'] : []
      const renderedCells = cells
        .map((c) => adfText(c, depth + 1)?.trim().replace(/\r?\n+/g, ' ') ?? '')
      return `| ${renderedCells.join(' | ')} |`
    }
    case 'tableHeader':
    case 'tableCell':
      return adfText(node['content'], depth + 1) ?? ''
    case 'taskList': {
      const items = Array.isArray(node['content']) ? node['content'] : []
      return items.map((item) => {
        const rendered = adfText(item, depth + 1)?.trim() ?? ''
        return rendered ? `${rendered}\n` : ''
      }).join('')
    }
    case 'taskItem': {
      const state = typeof attrs?.['state'] === 'string' ? attrs['state'].toUpperCase() : 'TODO'
      const check = state === 'DONE' || state === 'COMPLETED' ? '[x]' : '[ ]'
      const children = adfText(node['content'], depth + 1)?.trim() ?? ''
      return children ? `- ${check} ${children}` : ''
    }
    case 'mention': {
      if (typeof attrs?.['text'] === 'string') return attrs['text']
      if (typeof attrs?.['id'] === 'string') return `@${attrs['id']}`
      return ''
    }
    case 'date': {
      if (typeof attrs?.['timestamp'] === 'string' || typeof attrs?.['timestamp'] === 'number') {
        const raw = attrs['timestamp']
        const num = typeof raw === 'number' ? raw : Number(raw)
        if (!Number.isNaN(num)) {
          const d = new Date(num)
          if (!Number.isNaN(d.getTime())) {
            return d.toISOString().split('T')[0] ?? String(raw)
          }
        }
        return String(raw)
      }
      return ''
    }
    case 'status': {
      if (typeof attrs?.['text'] === 'string') return `[${attrs['text']}]`
      return ''
    }
    case 'emoji': {
      if (typeof attrs?.['shortName'] === 'string') return attrs['shortName']
      if (typeof attrs?.['text'] === 'string') return attrs['text']
      return ''
    }
    case 'inlineCard':
    case 'blockCard': {
      if (typeof attrs?.['url'] === 'string') return attrs['url']
      if (typeof attrs?.['text'] === 'string') return attrs['text']
      return ''
    }
    default: {
      // Fallback for unknown node types: never drop unknown nodes that contain nested content, text, or attrs
      if (typeof node['text'] === 'string' && node['text'].length > 0) return node['text']
      if (node['content'] !== undefined) {
        const renderedContent = adfText(node['content'], depth + 1)
        if (renderedContent !== null && renderedContent.length > 0) return renderedContent
      }
      if (typeof attrs?.['text'] === 'string' && attrs['text'].length > 0) return attrs['text']
      if (typeof attrs?.['url'] === 'string' && attrs['url'].length > 0) return attrs['url']
      if (typeof attrs?.['title'] === 'string' && attrs['title'].length > 0) return attrs['title']
      if (typeof attrs?.['label'] === 'string' && attrs['label'].length > 0) return attrs['label']
      if (typeof attrs?.['id'] === 'string' && attrs['id'].length > 0) return `@${attrs['id']}`
      if (typeof attrs?.['timestamp'] === 'string' || typeof attrs?.['timestamp'] === 'number') {
        return String(attrs['timestamp'])
      }
      if (attrs !== undefined && Object.keys(attrs).length > 0) {
        try {
          return JSON.stringify(attrs)
        } catch {
          // ignore stringify errors
        }
      }
      return null
    }
  }
}

/** A finder for the first `mark` at or after a position. Asked for rising positions, it keeps its last answer, so openers that share one end mark do not each scan to it, and an end mark absent from the rest of the text is looked for once. */
function nextMarkFinder(text: string, mark: string): (from: number) => number {
  let at = -2
  return (from) => {
    if (at === -1) return -1
    if (at < from) at = text.indexOf(mark, from)
    return at
  }
}

/** The placeholder prefix for protected CDATA: `___TG_CDATA_`, with an `X` more than the longest `X` run any `___TG_CDATAX..X_` in `value` already has, so no text of the page can read as a placeholder. */
function cdataPlaceholderPrefix(value: string): string {
  let longest = -1
  for (const m of value.matchAll(/___TG_CDATA(X*)(?=_)/g)) longest = Math.max(longest, (m[1] as string).length)
  return `___TG_CDATA${'X'.repeat(longest + 1)}_`
}

/** Takes each CDATA payload out of `value` for a placeholder, so literal <, >, & inside it survive the later steps. A payload that never ends ends the search: no later one can end either. */
function protectCdata(value: string): { text: string; payloads: string[]; prefix: string } {
  const payloads: string[] = []
  const open = /<!\[CDATA\[/gi
  let prefix = ''
  let out = ''
  let pos = 0
  for (let m = open.exec(value); m !== null; m = open.exec(value)) {
    const end = value.indexOf(']]>', open.lastIndex)
    if (end === -1) break
    if (payloads.length === 0) prefix = cdataPlaceholderPrefix(value)
    out += `${value.slice(pos, m.index)}${prefix}${payloads.length}___`
    payloads.push(value.slice(open.lastIndex, end))
    pos = end + 3
    open.lastIndex = pos
  }
  return { text: payloads.length === 0 ? value : out + value.slice(pos), payloads, prefix }
}

/** Puts each protected payload back verbatim, in one pass over the text; a callback keeps $& and $$ in a payload literal, and a payload is never scanned again for placeholders. */
function restoreCdata(text: string, payloads: string[], prefix: string): string {
  if (payloads.length === 0) return text
  return text.replace(new RegExp(`${prefix}(\\d+)___`, 'g'), (match, index: string) => payloads[Number(index)] ?? match)
}

/** Drops the spaces and tabs before each newline; `/[ \t]+\n/` rescans a long space run once per start in it when no newline follows. */
function trimLineEnds(text: string): string {
  const parts = text.split('\n')
  for (let i = 0; i < parts.length - 1; i++) {
    const part = parts[i] as string
    let end = part.length
    while (end > 0 && (part.charCodeAt(end - 1) === 32 || part.charCodeAt(end - 1) === 9)) end--
    parts[i] = end === part.length ? part : part.slice(0, end)
  }
  return parts.join('\n')
}

/** Cuts every `<script ...>...</script>` and `<style ...>...</style>` out of `text`. An opening with no `>` after it ends the search, and a kind with no end tag after one opening has none after a later one. */
function stripScriptStyle(text: string): string {
  const open = /<(script|style)\b/gi
  const closers: Record<string, RegExp> = { script: /<\/script\s*>/gi, style: /<\/style\s*>/gi }
  const noEnd = new Set<string>()
  const gtAfter = nextMarkFinder(text, '>')
  let out = ''
  let pos = 0
  for (let m = open.exec(text); m !== null; m = open.exec(text)) {
    const name = (m[1] as string).toLowerCase()
    if (noEnd.has(name)) continue
    const gt = gtAfter(open.lastIndex)
    if (gt === -1) break
    const closer = closers[name] as RegExp
    closer.lastIndex = gt + 1
    if (closer.exec(text) === null) {
      noEnd.add(name)
      continue
    }
    out += text.slice(pos, m.index)
    pos = closer.lastIndex
    open.lastIndex = pos
  }
  return pos === 0 ? text : out + text.slice(pos)
}

/** Reads the readable attribute of a Confluence `ri:` reference, in the order content title, file name, value, user name, space key. */
function riReferenceText(attrsStr: string): string {
  const extractAttr = (name: string): string | undefined => {
    const re = new RegExp(`\\bri:${name}=(?:"([^"]*)"|'([^']*)')`, 'i')
    const m = re.exec(attrsStr)
    return m ? (m[1] ?? m[2]) : undefined
  }
  const val = extractAttr('content-title') ?? extractAttr('filename') ?? extractAttr('value') ?? extractAttr('username') ?? extractAttr('space-key')
  return val !== undefined && val.length > 0 ? ` [${val}] ` : ' '
}

/** Replaces each `<ri:name ...>` reference with its readable attribute. With no `>` after an opening, none after it can end, so the search stops. */
function replaceRiReferences(text: string): string {
  const open = /<ri:[a-z0-9_-]+\b/gi
  const gtAfter = nextMarkFinder(text, '>')
  let out = ''
  let pos = 0
  for (let m = open.exec(text); m !== null; m = open.exec(text)) {
    const gt = gtAfter(open.lastIndex)
    if (gt === -1) break
    out += text.slice(pos, m.index) + riReferenceText(text.slice(open.lastIndex, gt))
    pos = gt + 1
    open.lastIndex = pos
  }
  return pos === 0 ? text : out + text.slice(pos)
}

// One anchor with a quoted href, tried at one opening with the sticky flag.
const ANCHOR_AT_RE = /<a\b[^>]*\bhref=(?:"([^"]*)"|'([^']*)')[^>]*>([\s\S]*?)<\/a>/iy

/** Turns `<a href="url">text</a>` into `[text](url)`. An opening that fails to match fails every opening before the same `>` too (their candidates are a subset), and no opening after the last `</a>` can match, so each stretch of text is read once. */
function replaceAnchors(text: string): string {
  let lastClose = -1
  for (const c of text.matchAll(/<\/a>/gi)) lastClose = c.index
  if (lastClose === -1) return text
  const open = /<a\b/gi
  const gtAfter = nextMarkFinder(text, '>')
  let out = ''
  let pos = 0
  for (let m = open.exec(text); m !== null; m = open.exec(text)) {
    if (m.index > lastClose) break
    const gt = gtAfter(open.lastIndex)
    if (gt === -1) break
    ANCHOR_AT_RE.lastIndex = m.index
    const found = ANCHOR_AT_RE.exec(text)
    if (found === null) {
      open.lastIndex = gt
      continue
    }
    const href = found[1] ?? found[2] ?? ''
    const cleanText = replaceTags(found[3] as string, '').trim()
    out += text.slice(pos, m.index) + (cleanText.length > 0 ? ` [${cleanText}](${href}) ` : ` ${href} `)
    pos = m.index + found[0].length
    open.lastIndex = pos
  }
  return pos === 0 ? text : out + text.slice(pos)
}

export function stripConfluenceHtml(value: string): string {
  const { text: protectedText, payloads, prefix } = protectCdata(value)
  let text = stripScriptStyle(protectedText)
  text = replaceRiReferences(text)
  text = replaceAnchors(text)
  // Strip remaining HTML tags
  text = replaceTags(text, ' ')
    .replace(/&nbsp;|&#160;/gi, ' ')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&amp;/gi, '&')
  text = trimLineEnds(text)
    .replace(/[ \t]{2,}/g, ' ')
    .trim()

  return restoreCdata(text, payloads, prefix)
}

function simplifyAtlassian(value: unknown, parentKey?: string): unknown {
  const text = adfText(value)
  if (text !== null) return text.trim()
  if (Array.isArray(value)) return value.map((item) => simplifyAtlassian(item, parentKey))
  if (value === null || typeof value !== 'object') {
    if (typeof value === 'string' && parentKey === 'storage.value') return stripConfluenceHtml(value)
    if (typeof value === 'string' && parentKey === 'view.value') return stripConfluenceHtml(value)
    return value
  }
  const out: Record<string, unknown> = {}
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    const context = (parentKey === 'storage' || parentKey === 'view') && key === 'value'
      ? `${parentKey}.value`
      : key
    out[key] = simplifyAtlassian(child, context)
  }
  return out
}

/** Compress an Atlassian (Jira / Confluence) MCP tool result. Returns `null` when toolName is not an Atlassian-server tool, resultText is not JSON, or the stripped result does not clear the savings bar -- in every such case the caller falls through to the generic pass unchanged. */
export function compressAtlassianMcpResult(toolName: string, resultText: string): string | null {
  if (!ATLASSIAN_TOOL_RE.test(toolName)) return null
  let parsed: unknown
  try {
    parsed = parseRoundTrippingJson(resultText)
  } catch {
    return null
  }
  const stripped = deepStrip(simplifyAtlassian(parsed), atlassianShouldStrip)
  return finishWithGenericPass(resultText, stripped)
}

// --- Browser automation pack -------------------------------------------------

/** Matches the browser-automation MCP server naming conventions actually referenced elsewhere in this codebase (`src/hooks_screenshot.ts`, `src/mcp_cache.ts`, and this repo's own test fixtures): Anthropic's `claude-in-chrome` extension (`mcp__claude-in-chrome__*`), Google's `chrome-devtools-mcp` (`mcp__chrome-devtools-mcp_chrome-devtools__*` / `mcp__plugin_chrome-devtools-mcp_chrome-devtools__*`), and Microsoft's `@playwright/mcp` (`mcp__plugin_playwright_playwright__*`). Exported so `hooks_browser_image.ts` reuses this exact pattern instead of a second copy. */
export { BROWSER_TOOL_RE }

/** Matches the method segment for both servers' console-message list tools: `read_console_messages` (claude-in-chrome) and `list_console_messages` (chrome-devtools-mcp). */
const BROWSER_CONSOLE_METHOD_RE = /(?:^|_)(?:read|list)_console_messages$/i

/** Matches the method segment for both servers' network-request list tools: `read_network_requests` (claude-in-chrome) and `list_network_requests` (chrome-devtools-mcp). */
const BROWSER_NETWORK_METHOD_RE = /(?:^|_)(?:read|list)_network_requests$/i

/** Console-message entries (Chrome DevTools Protocol `Runtime.consoleAPICalled` / `Log.entryAdded` shape, which both servers surface close to verbatim) carry a `stackTrace` -- an array of call frames each with its own `functionName`/`scriptId`/`url`/`lineNumber`/`columnNumber` -- that exists for source-mapping a browser DevTools UI, not for an agent reading a one-line log message. Everything else (`type`/`level`, `text`, `url`, `lineNumber`, `timestamp`, `source`, `args`) is the actual message content and is kept. */
const BROWSER_CONSOLE_STRIP_KEYS = new Set(['stackTrace'])

/** Network-request entries carry several large, high-entropy-but-low-signal blocks: `requestHeaders`/`responseHeaders`/`headers` (dozens of standard HTTP headers per request, rarely inspected), `timing` (a dozen+ numeric sub-phase timestamps), `initiator` (a full JS call-stack for what fired the request), and `securityDetails`/`securityState`/`remoteAddress`/ `serverIPAddress`/`connectionId` (TLS/connection plumbing). `url`, `method`, `status`, `statusText`, `resourceType`/`type`, `mimeType`, `size`/`encodedDataLength`, `failed`, `fromCache`, and the request's own id (`reqid`/`requestId`, needed for a follow-up `get_network_request` call) are the fields an agent actually reasons about and are kept. */
const BROWSER_NETWORK_STRIP_KEYS = new Set([
  'requestHeaders',
  'responseHeaders',
  'headers',
  'timing',
  'initiator',
  'securityDetails',
  'securityState',
  'remoteAddress',
  'serverIPAddress',
  'connectionId',
  'requestCookies',
  'responseCookies',
  'cookies',
])

/** Matches the method segment for both servers' accessibility-tree snapshot tools: `take_snapshot` (chrome-devtools-mcp), `read_page` (claude-in-chrome), and `snapshot`/`page_snapshot` (playwright and other naming variants). */
const BROWSER_SNAPSHOT_METHOD_RE = /(?:^|_)(?:take_snapshot|read_page|page_snapshot|snapshot)$/i

/** Maximum length of a snapshot node's accessible-name text before it gets truncated. Half of {@link file://./tool_filters/helpers.ts}'s `FALLBACK_MAX_LINE_CHARS` (400) -- that constant caps a whole raw output *line*, while this caps a single quoted *field* embedded within one such line, so it should clear well under the full-line budget on its own. Interactive-element names (buttons, links, form labels -- e.g. "Submit", "Email address") are almost always far under this, so truncation only fires on genuinely prose-heavy `StaticText`/`paragraph`-role nodes, never on the identifiers a caller needs to click/fill/hover an element. */
const SNAPSHOT_NAME_MAX_CHARS = 200

/** Matches one accessibility-tree node line from a `take_snapshot`/`read_page` result, per the reference chrome-devtools-mcp `SnapshotFormatter`: `{2*depth spaces}uid={id} {role} "{name}" attr1="value1" attr2 ...`. Captures: (1) leading indentation, (2) the `uid=` token including its id, (3) the role token, (4) the quoted name's inner text, (5) everything after the closing quote (further attributes), verbatim. A line that doesn't match this shape (unexpected tool version, verbose-mode extra fields, a blank/header line) is left completely untouched by the caller -- this regex only identifies lines safe to touch, it never itself decides to drop or alter content. */
const SNAPSHOT_NODE_LINE_RE = /^( *)(uid=\S+) (\S+) "((?:[^"\\]|\\.)*)"(.*)$/

/** Truncate one snapshot node line's accessible-name field when it exceeds {@link SNAPSHOT_NAME_MAX_CHARS}, leaving indentation, `uid=`, role, and any trailing attributes byte-identical. Lines that don't match the expected shape pass through unchanged -- fail-open per line, matching this file's fail-closed-per-pack convention at the whole-result level. */
function truncateSnapshotLine(line: string): string {
  const m = SNAPSHOT_NODE_LINE_RE.exec(line)
  if (!m) return line
  const [, indent, uid, role, name, rest] = m
  if (name === undefined) return line
  if (name.length <= SNAPSHOT_NAME_MAX_CHARS) return line
  const elided = name.length - SNAPSHOT_NAME_MAX_CHARS
  return `${indent}${uid} ${role} "${name.slice(0, SNAPSHOT_NAME_MAX_CHARS)}  … [${elided} chars elided]"${rest}`
}

/** Compress an accessibility-tree snapshot result by truncating only the long prose text carried in each line's quoted accessible-name field. Operates on the raw text directly (not via JSON.parse/deepStrip like the other packs here) because the snapshot payload's outer JSON usually wraps a single large indentation-formatted text blob, not a homogeneous array `finishWithGenericPass`'s table-ifying pass can do anything useful with. */
function compressSnapshotText(resultText: string): string | null {
  const compressed = resultText.split('\n').map(truncateSnapshotLine).join('\n')
  if (compressed.length >= resultText.length) return null
  if (compressed.length > resultText.length * (1 - PACK_MIN_SAVINGS_RATIO)) return null
  return compressed
}

/** Compress a browser-automation MCP tool result (console-message list, network-request list, or accessibility-tree snapshot). Returns `null` when *toolName* is not a recognized browser-automation server tool, its method matches none of the known shapes, *resultText* is not JSON (for the console/network shapes) or does not clear the savings bar -- in every such case the caller falls through to the generic pass unchanged. */
export function compressBrowserMcpResult(toolName: string, resultText: string): string | null {
  if (!BROWSER_TOOL_RE.test(toolName)) return null
  const method = toolName.split('__').pop() || ''

  if (BROWSER_SNAPSHOT_METHOD_RE.test(method)) {
    try {
      return compressSnapshotText(resultText)
    } catch {
      return null
    }
  }

  let shouldStrip: ((key: string) => boolean) | null = null
  if (BROWSER_CONSOLE_METHOD_RE.test(method)) shouldStrip = (key) => BROWSER_CONSOLE_STRIP_KEYS.has(key)
  else if (BROWSER_NETWORK_METHOD_RE.test(method)) shouldStrip = (key) => BROWSER_NETWORK_STRIP_KEYS.has(key)
  if (!shouldStrip) return null

  let parsed: unknown
  try {
    parsed = parseRoundTrippingJson(resultText)
  } catch {
    return null
  }
  const stripped = deepStrip(parsed, shouldStrip)
  return finishWithGenericPass(resultText, stripped)
}

// --- Google Workspace pack (Gmail / Drive) ------------------------------------

/** Matches Gmail and Google Drive MCP tools, e.g. `mcp__claude_ai_Gmail__get_thread`, `mcp__claude_ai_Google_Drive__read_file_content`. */
const GWORKSPACE_TOOL_RE = /^mcp__.*(?:gmail|drive).*__/i

/** Exact-match keys carrying a redundant HTML/raw-MIME rendering of content that also has a plaintext sibling field (Gmail message bodies), or a raw MIME payload never useful once the plaintext body is present. Both camelCase and snake_case variants are listed since this MCP server's exact wire-format casing for these fields is unconfirmed -- an unmatched variant is simply never stripped (fails closed per key, not per pack). */
const GWORKSPACE_STRIP_EXACT_KEYS = new Set(['raw', 'payload'])

/** HTML bodies are dropped by {@link trimGmailBodies} only when the same message carries a plain-text body. */
const GWORKSPACE_HTML_BODY_KEYS = new Set(['htmlBody', 'html_body'])

/** Plain-text body keys; a message holding one of these is the only case where its HTML body is dropped. */
const GWORKSPACE_PLAIN_BODY_KEYS = new Set(['plaintextBody', 'plaintext_body'])

/** Body-text-bearing keys eligible for quoted-reply-chain trimming (Gmail messages only, never Drive `content`). */
const GWORKSPACE_BODY_KEYS = new Set(['plaintextBody', 'plaintext_body', 'body'])

/** Attachment fields worth keeping once an entry's binary payload is summarized away. */
const GWORKSPACE_ATTACHMENT_KEEP_KEYS = new Set(['id', 'filename', 'name', 'mimeType', 'mime_type', 'size', 'inline'])

/** Matches a line opening a quoted-reply chain: a `>`-quoted line (any line starting with `>`, not just a bare `>` on its own -- real quoted lines almost always carry quoted text after the marker, e.g. `> Thanks, sounds good.`), a standard "On ... wrote:" header, or an Outlook-style "-----Original Message-----" separator. Only the latter two require a full-line match ($) -- the `>` branch intentionally has no trailing anchor so it still matches when quoted content follows on the same line. */
const QUOTED_REPLY_LINE_RE = /^(?:>|On .{0,120} wrote:$|-{2,}\s*Original Message\s*-{2,}$)/i

/** Matches a bare `From:` header line, the opener of an embedded forwarded-message header block. Not sufficient on its own -- an ordinary sentence can start with "From:", and a single coincidental sibling like a stray "To:" line is still not conclusive -- so this only counts when followed within a few lines by at least {@link FORWARD_HEADER_CLUSTER_MIN_MATCHES} sibling headers (see {@link FORWARD_HEADER_CLUSTER_RE}). */
const FORWARD_HEADER_FROM_RE = /^From:\s/i

/** Matches a `Sent:`/`Date:`/`To:`/`Subject:` header line -- the sibling headers that, together with a `From:` line, mark a genuine embedded forwarded-message header block rather than a coincidental sentence starting with "From:". */
const FORWARD_HEADER_CLUSTER_RE = /^(?:Sent|Date|To|Subject):\s/i

/** How many lines after a candidate `From:` line to look for sibling headers before giving up on it being a forwarded-message block. */
const FORWARD_HEADER_CLUSTER_LOOKAHEAD = 3

/** Minimum number of distinct sibling header lines (`Sent:`/`Date:`/`To:`/`Subject:`) required within the lookahead window for a `From:` line to count as a real forwarded-message header block. A single sibling (e.g. a lone "To:" line) is too easy to hit by coincidence in ordinary prose; real forward blocks always carry at least two. */
const FORWARD_HEADER_CLUSTER_MIN_MATCHES = 2

/** Finds the character offset of the first line that opens a quoted-reply chain (see {@link QUOTED_REPLY_LINE_RE}) or a genuine forwarded-message header block (a `From:` line followed within a few lines by at least two `Sent:`/`Date:`/`To:`/`Subject:` siblings). Returns -1 when neither is found. */
function findQuotedReplyOffset(text: string): number {
  const lines = text.split('\n')
  let offset = 0
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? ''
    // A CRLF-formatted body (routine for real email, and untouched by this pack anywhere else) leaves a trailing '\r' on every line after split('\n'). JS regex '$' without the 'm' flag matches only the true end of the string -- it has no special exception for a trailing character the way some other regex engines treat a trailing '\n' -- so the "On ... wrote:" and "-----Original Message-----" branches of QUOTED_REPLY_LINE_RE, and every '$'-anchored sibling-header line in FORWARD_HEADER_CLUSTER_RE, silently never matched a CRLF body: the whole quoted-reply/forwarded-history trim this function exists for was a no-op for any thread using CRLF line endings. Stripping the trailing '\r' before each regex test (offset math below still uses the untouched `line`, so reconstructed offsets stay correct) fixes this without weakening the '>' branch, which has no '$' anchor and was never affected.
    const lineForMatch = line.endsWith('\r') ? line.slice(0, -1) : line
    if (QUOTED_REPLY_LINE_RE.test(lineForMatch)) return offset
    if (FORWARD_HEADER_FROM_RE.test(lineForMatch)) {
      let siblingMatches = 0
      for (let j = i + 1; j < lines.length && j <= i + FORWARD_HEADER_CLUSTER_LOOKAHEAD; j++) {
        const sibling = lines[j] ?? ''
        const siblingForMatch = sibling.endsWith('\r') ? sibling.slice(0, -1) : sibling
        if (FORWARD_HEADER_CLUSTER_RE.test(siblingForMatch)) siblingMatches++
      }
      if (siblingMatches >= FORWARD_HEADER_CLUSTER_MIN_MATCHES) return offset
    }
    offset += line.length + 1 // +1 for the '\n' consumed by split
  }
  return -1
}

/** Marker left where a quoted-reply chain that runs to the end of a Gmail plaintext body was cut. */
const QUOTED_REPLY_MARKER = '[quoted reply trimmed]'

/** True when every non-blank line from a quoted-reply marker to the end of the body is quoted text or a forwarded-header line. */
function isQuotedTail(tail: string): boolean {
  const lines = tail.split('\n').map((raw) => (raw.endsWith('\r') ? raw.slice(0, -1) : raw))
  const first = lines.find((line) => line.trim() !== '') ?? ''
  if (FORWARD_HEADER_FROM_RE.test(first)) return true
  return lines.every((line) => line.trim() === '' || line.startsWith('>') || QUOTED_REPLY_LINE_RE.test(line) || FORWARD_HEADER_FROM_RE.test(line) || FORWARD_HEADER_CLUSTER_RE.test(line))
}

/** A line that opens a forwarded message: Gmail's `---------- Forwarded message ---------`, Apple Mail's `Begin forwarded message:`, or a `Subject:` header that starts `Fw:`/`Fwd:`. Unlike a reply's quote, the text below it is in no earlier mail of the thread, so it is the only copy. */
const FORWARDED_MESSAGE_LINE_RE = /^(?:-{2,}\s*Forwarded message\s*-{2,}|Begin forwarded message:|Subject:\s*(?:fwd?|fw):)/i

/** True when the last non-blank line before the quote offset, or the header block that starts at it, says the text below is a forwarded mail. */
function isForwardedMail(text: string, offset: number): boolean {
  const head = text.slice(0, offset).split('\n').map((l) => l.trim()).filter((l) => l !== '')
  const before = head[head.length - 1] ?? ''
  if (FORWARDED_MESSAGE_LINE_RE.test(before)) return true
  return text.slice(offset).split('\n', FORWARD_HEADER_CLUSTER_LOOKAHEAD + 1).some((l) => FORWARDED_MESSAGE_LINE_RE.test(l.trim()))
}

/** Trims a Gmail plaintext body at its quoted-reply chain, but only when that chain runs to the end of the body and is not a forwarded mail, whose text exists nowhere else; a reply written between or below quotes is kept whole. Returns the input unchanged when no marker is found or text follows it. */
function trimQuotedReply(text: string): string {
  const offset = findQuotedReplyOffset(text)
  if (offset < 0 || isForwardedMail(text, offset) || !isQuotedTail(text.slice(offset))) return text
  return `${text.slice(0, offset).trimEnd()}\n${QUOTED_REPLY_MARKER}`
}

/** Recursively applies {@link trimQuotedReply} to string values under {@link GWORKSPACE_BODY_KEYS}, leaving every other key (notably Drive's `content`) untouched. */
function trimGmailBodies(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(trimGmailBodies)
  if (value === null || typeof value !== 'object') return value
  const entries = Object.entries(value as Record<string, unknown>)
  const hasPlainText = entries.some(([key, val]) => GWORKSPACE_PLAIN_BODY_KEYS.has(key) && typeof val === 'string' && val.trim() !== '')
  const out: Record<string, unknown> = {}
  for (const [key, val] of entries) {
    if (hasPlainText && GWORKSPACE_HTML_BODY_KEYS.has(key)) continue
    out[key] = GWORKSPACE_BODY_KEYS.has(key) && typeof val === 'string' ? trimQuotedReply(val) : trimGmailBodies(val)
  }
  return out
}

/** Recursively replaces each element of any `attachments` array with an allowlisted subset (name/size/mime type, no binary payload), leaving every other key -- notably Drive's top-level `content` -- untouched. */
function summarizeAttachments(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(summarizeAttachments)
  if (value === null || typeof value !== 'object') return value
  const out: Record<string, unknown> = {}
  for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
    if (key === 'attachments' && Array.isArray(val)) {
      out[key] = val.map((att) => {
        if (att === null || typeof att !== 'object') return att
        const kept: Record<string, unknown> = {}
        for (const [k, v] of Object.entries(att as Record<string, unknown>)) {
          if (GWORKSPACE_ATTACHMENT_KEEP_KEYS.has(k)) kept[k] = v
        }
        return kept
      })
    } else {
      out[key] = summarizeAttachments(val)
    }
  }
  return out
}

/** Compress a Gmail or Google Drive MCP tool result. Returns `null` when *toolName* is not a Gmail/Drive-server tool, *resultText* is not JSON, or the transformed result still does not clear the savings bar. */
export function compressGWorkspaceMcpResult(toolName: string, resultText: string): string | null {
  if (!GWORKSPACE_TOOL_RE.test(toolName)) return null
  let parsed: unknown
  try {
    parsed = parseRoundTrippingJson(resultText)
  } catch {
    return null
  }
  const stripped = deepStrip(parsed, (key) => GWORKSPACE_STRIP_EXACT_KEYS.has(key))
  const trimmed = trimGmailBodies(stripped)
  const summarized = summarizeAttachments(trimmed)
  return finishWithGenericPass(resultText, summarized)
}

// --- Inline base64 data-URL stripping -----------------------------------------

/** Matches `data:<mime>/<subtype>;base64,<payload>` blobs. Not server-specific: any MCP server can embed a screenshot or other binary asset this way (browser-automation accessibility snapshots are the common case, but the shape isn't unique to them), so this runs ahead of the per-server packs below rather than being folded into one of them. */
const DATA_URL_BASE64_RE = /data:([a-zA-Z0-9.+-]+\/[a-zA-Z0-9.+-]+);base64,([A-Za-z0-9+/=]+)/g

/** Payloads shorter than this are left alone; not worth the placeholder overhead. */
const MIN_BASE64_PAYLOAD_LEN = 100

/** Replace base64 data-URL payloads above {@link MIN_BASE64_PAYLOAD_LEN} with a short placeholder that preserves the mime type and original byte count, so the model can still see an image was present without paying to have its unreadable bytes billed as text. Uses a replacer *function*, not a replacement string: `String.replace` interprets `$&`/`$1`/`$$` in a replacement *string* even for a plain-text search, and base64 payloads / surrounding attribute text can legitimately contain `$`. A function's return value is inserted verbatim. Returns `null` (not the unmodified text) when nothing qualified, matching the fails-closed-per-pack contract the other functions in this file use. */
function stripBase64DataUrls(resultText: string): string | null {
  let changed = false
  const out = resultText.replace(DATA_URL_BASE64_RE, (match, mime: string, payload: string) => {
    if (payload.length < MIN_BASE64_PAYLOAD_LEN) return match
    changed = true
    return `data:${mime};base64,<stripped ${payload.length} bytes>`
  })
  return changed ? out : null
}

// --- Dispatch ----------------------------------------------------------------

/** Try each per-server pack in turn, returning the first non-null result. {@link hooks_mcp.ts}'s `postMcpHandler` calls this before the generic pass; a `null` here means neither pack matched or paid off, and the caller should fall through to {@link compressMcpResult} on the untransformed text. Base64 data-URL stripping runs first and unconditionally (see {@link stripBase64DataUrls}), on the raw text, before any pack tries to `JSON.parse` it -- so a stripped payload is what every downstream pack (and the generic pass, if no pack matches) actually sees. */
export function compressMcpResultWithPacks(toolName: string, resultText: string): string | null {
  const base64Stripped = stripBase64DataUrls(resultText)
  const text = base64Stripped ?? resultText
  return (
    compressGithubMcpResult(toolName, text) ??
    compressAtlassianMcpResult(toolName, text) ??
    compressBrowserMcpResult(toolName, text) ??
    compressGWorkspaceMcpResult(toolName, text) ??
    base64Stripped
  )
}
