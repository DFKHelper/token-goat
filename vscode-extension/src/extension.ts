import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import * as vscode from 'vscode'
import { assertSafeArgSegment, resolveNodeExecutable, resolveTokenGoatEntrypoint, runGitDiff, runTokenGoat } from './launcher'
import { formatSavingsBar, parseStatsJson, type StatsJson } from './savings'

// Workspace Trust is the only barrier stopping a hostile repo's file/symbol content from reaching token-goat's argv (see package.json's untrustedWorkspaces capability, which keeps the extension from activating at all in an untrusted workspace) — this is the belt-and-suspenders check for any call site that still consumes workspace-derived input after that gate.
function requireTrustedWorkspace(action: string): void {
  if (!vscode.workspace.isTrusted) {
    throw new Error(`${action} is disabled in an untrusted workspace.`)
  }
}

function throwIfCancelled(signal?: AbortSignal): void {
  if (!signal?.aborted) return
  const error = new Error('The operation was cancelled.')
  error.name = 'AbortError'
  throw error
}

function runTokenGoatCancellable(args: string[], projectRoot: string | undefined, signal?: AbortSignal): Promise<string> {
  if (signal) return runTokenGoat(args, projectRoot, { signal })
  return projectRoot === undefined ? runTokenGoat(args) : runTokenGoat(args, projectRoot)
}

function runGitDiffCancellable(repoPath: string, signal?: AbortSignal): Promise<string> {
  return signal ? runGitDiff(repoPath, { signal }) : runGitDiff(repoPath)
}

const RESERVED_WINDOWS_NAME = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i

/** The name the temporary file gets: the source file's base name made safe, so the CLI's rules that mask by file name (dotenv values among them) apply; `payload<extension>` when there is no source name. Path parts, characters Windows refuses, trailing dots and spaces and reserved device names are removed, so the file stays in its private folder on every platform. */
export function temporaryFileName(sourceName: string | undefined, extension: string): string {
  const base = (sourceName ?? '').split(/[\\/]/).pop() ?? ''
  let name = Array.from(base, (c) => (c.charCodeAt(0) < 32 || '<>:"|?*'.includes(c) ? '_' : c)).join('').replace(/[. ]+$/, '')
  if (name === '') return `payload${extension}`
  if (RESERVED_WINDOWS_NAME.test(name)) name = `_${name}`
  if (name.length > 100) name = name.slice(0, 80) + path.extname(name).slice(0, 20)
  return name
}

async function withTemporaryText<T>(
  text: string,
  extension: string,
  action: (file: string) => Promise<T>,
  signal?: AbortSignal,
  sourceName?: string,
): Promise<T> {
  throwIfCancelled(signal)
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'token-goat-vscode-'))
  const file = path.join(directory, temporaryFileName(sourceName, extension))
  try {
    throwIfCancelled(signal)
    if (signal) await fs.writeFile(file, text, { encoding: 'utf8', signal })
    else await fs.writeFile(file, text, 'utf8')
    throwIfCancelled(signal)
    return await action(file)
  } finally {
    await fs.rm(directory, { recursive: true, force: true })
  }
}

// Tickets and logs carry emails, phone numbers, ID numbers, and card numbers. Strip them before compression so they never reach the chat input.
type PiiRewrite = (match: string, mark: string) => { text: string; count: number }

/** The Luhn sum of a string of digits, the check every card number carries. */
function luhnValid(digits: string): boolean {
  let sum = 0
  for (let i = 0; i < digits.length; i++) {
    let n = digits.charCodeAt(digits.length - 1 - i) - 48
    if (i % 2 === 1) {
      n *= 2
      if (n > 9) n -= 9
    }
    sum += n
  }
  return sum % 10 === 0
}

/** A card number: 13 to 19 digits, a first digit of 3 to 6 (Amex, Diners, JCB, Visa, Mastercard, Discover, UnionPay, Maestro) or a first four digits of 2200 to 2204 (Mir) or 2221 to 2720 (Mastercard 2-series), and a valid Luhn sum. */
function isCardNumber(digits: string): boolean {
  if (digits.length < 13 || digits.length > 19) return false
  const first = digits.charCodeAt(0) - 48
  const prefix4 = Number(digits.slice(0, 4))
  const prefixed = (first >= 3 && first <= 6) || (prefix4 >= 2200 && prefix4 <= 2204) || (prefix4 >= 2221 && prefix4 <= 2720)
  return prefixed && luhnValid(digits)
}

/** Replace each card number inside a run of digit groups joined by single spaces or dashes, and leave the rest of the run (a date beside the card, a time in milliseconds) as written. Tried from each group on, longest first, so a card that follows a date is still found. */
const removeCardNumbers: PiiRewrite = (run, mark) => {
  const groups = [...run.matchAll(/\d+/g)]
  let out = ''
  let cursor = 0
  let count = 0
  for (let i = 0; i < groups.length;) {
    let digits = ''
    let last = -1
    for (let j = i; j < groups.length; j++) {
      digits += groups[j][0]
      if (digits.length > 19) break
      if (isCardNumber(digits)) last = j
    }
    if (last < 0) {
      i++
      continue
    }
    out += run.slice(cursor, groups[i].index) + mark
    cursor = groups[last].index + groups[last][0].length
    count++
    i = last + 1
  }
  return { text: out + run.slice(cursor), count }
}

const PII_PATTERNS: Array<[RegExp, string, PiiRewrite?]> = [
  // Every part bounded, and the dot separator kept out of the label class it sits between. The unbounded form -- `[A-Za-z0-9.-]+\.` -- lets the label run and the separator match the same character, so a long dash or dot run that never completes an address is re-tried from every position: measured quadratic, 32,000 characters of `a-` costing 1.35 s against 8 ms here, on an extension host that has nothing else to do while it waits. The label and TLD lengths are the addressing limits themselves (63-character labels), so nothing real is lost. Both ends are guarded so a run longer than a bound cannot match a piece of itself. Without the leading guard, a local part past its limit matched only its last 64 characters and the rest shipped intact, immediately left of the marker saying the address had been removed -- worse than no match at all, because it reads as done. The local part is then allowed well past the 64 characters addressing permits, so that an over-long one is redacted rather than skipped: what is bounded here is the scan, and a run that long is not an address whichever way it goes.
  [/(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]{1,255}@(?:[A-Za-z0-9-]{1,63}\.){1,8}[A-Za-z]{2,24}(?![A-Za-z])/g, 'email'],
  [/\b\d{3}-\d{2}-\d{4}\b/g, 'id-number'],
  // Runs of digit groups; removeCardNumbers decides which of them is a card number.
  [/\d+(?:[ -]\d+)*/g, 'card-number', removeCardNumbers],
  [/(?<!\d)(?:\+?1[ .-]?)?\(?\d{3}\)?[ .-]\d{3}[ .-]\d{4}(?!\d)/g, 'phone'],
  // A bracketed area code with no separator after it, and an international number written as a plus and 10 to 15 digits.
  [/(?<!\d)\(\d{3}\)[ .-]?\d{3}[ .-]?\d{4}(?!\d)/g, 'phone'],
  [/(?<![\w+])\+\d{10,15}(?!\d)/g, 'phone'],
]

/** The scrubbed text and how many items came out of it, returned together. A module-level counter written by one call and read by another is only correct while exactly one compression is in flight. Two selections compressed at once both await a decoder check and a subprocess, so the second overwrites the first's count and the user is told the wrong number of items was removed from the wrong text. The count belongs to the call that produced it. */
export interface ScrubResult {
  text: string
  redactions: number
}

export function scrubPii(text: string): ScrubResult {
  if (!vscode.workspace.getConfiguration('token-goat').get<boolean>('scrubPii', true)) return { text, redactions: 0 }
  let redactions = 0
  let out = text
  for (const [pattern, label, rewrite] of PII_PATTERNS) {
    const mark = `[${label} removed]`
    out = out.replace(pattern, (match) => {
      if (rewrite) {
        const rewritten = rewrite(match, mark)
        redactions += rewritten.count
        return rewritten.text
      }
      redactions++
      return mark
    })
  }
  return { text: out, redactions }
}

/** Wrap a compressed payload in a fenced block so the chat model sees where the payload ends and the surrounding instruction begins. Every composer prepends a sentence of its own ("Use this local token-goat compressed selection when useful:") and `openChat` appends a decoding hint, so unfenced the payload runs straight into prose on both sides and the model has to guess the boundary. The `recovery: token-goat retrieve <id>` line stays inside the fence untouched, which is the line copilot-instructions.md tells the model to key on. The fence is sized to the payload's own longest backtick run rather than hard-coded to three. Today nothing inside it can contain a backtick -- `compress-text` emits fixed headers plus, at most, a `deflate-raw-base64url` body, and base64url's alphabet has no backtick in it (when compression is not a net win the body is withheld entirely rather than passed through raw). The composers' own prose stays outside the fence. So this is defensive, not currently load-bearing: the failure it prevents is silent -- a fence closed early by its own content truncates the payload with no error anywhere -- and the payload format is not frozen, so paying two lines to make the fence self-sizing is cheaper than depending on that alphabet staying backtick-free. */
export function fencePayload(payload: string): string {
  // Scanned rather than spread: `Math.max(0, ...runs)` passes one argument per backtick run, and a selection of ~125,000 separated backticks is enough to RangeError on the argument count -- the same limit the PDF extractor avoids by pushing items one at a time. A selection is user text, so this is reachable by pasting, not only by malice.
  let longestRun = 0
  for (const m of payload.matchAll(/`+/g)) {
    if (m[0].length > longestRun) longestRun = m[0].length
  }
  const fence = '`'.repeat(Math.max(3, longestRun + 1))
  return `${fence}\n${payload}\n${fence}`
}

/** The most text one compression takes, in bytes: `compress-text --file` refuses a larger file, and the whole command fails with it. */
export const MAX_SEND_BYTES = 524288

/** The most text that goes into the message as text when packing would not pay: about 8,000 tokens, past which the id form (`token-goat retrieve <id>`) is kept. */
export const MAX_INLINE_TEXT_BYTES = 32768

/** The first part of `text` that fits `limit` bytes of UTF-8, cut before a character, never inside one, and how many bytes were left out. */
export function fitToSendLimit(text: string, limit = MAX_SEND_BYTES): { text: string; keptBytes: number; leftOutBytes: number } {
  const bytes = Buffer.from(text, 'utf8')
  if (bytes.length <= limit) return { text, keptBytes: bytes.length, leftOutBytes: 0 }
  let end = limit
  while (end > 0 && (bytes[end] & 0xc0) === 0x80) end--
  return { text: bytes.subarray(0, end).toString('utf8'), keptBytes: end, leftOutBytes: bytes.length - end }
}

// Single compression path for all text payloads: scrub, fit the size limit, compress, report. `sourceName` is the file the text came from, so the temporary file carries its name.
export async function compressText(text: string, extension: string, signal?: AbortSignal, sourceName?: string): Promise<string> {
  throwIfCancelled(signal)
  const scrubbed = scrubPii(text)
  const { redactions } = scrubbed
  const fitted = fitToSendLimit(scrubbed.text)
  const notice = fitted.leftOutBytes > 0
    ? `\nOnly the first ${fitted.keptBytes} of ${fitted.keptBytes + fitted.leftOutBytes} bytes were sent; the last ${fitted.leftOutBytes} bytes were left out, because at most ${MAX_SEND_BYTES} bytes are compressed at once.`
    : ''
  // Fenced on both branches. Without the decoder there is no compressed payload to wrap, but the text still lands in a chat message between two sentences the composer wrote -- unfenced it runs into both, and the model is left to guess where the quoted material starts and stops. The redaction notice is owed on this branch too: the user is told what was removed on the strength of it happening, not of the compressor having been available to do it.
  const decoder = await ensureDecoderSetup(signal)
  throwIfCancelled(signal)
  if (!decoder) {
    // The masking of secrets by value and by file name happens only inside the tool, so the text sent here is the text the tool stored, never the scrubbed text before masking; with no tool, nothing goes out.
    let masked: string
    try {
      const reply = await packWithTool(fitted.text, extension, signal, sourceName)
      const id = packedId(reply)
      if (!id) throw new Error('its reply named no stored text.')
      masked = await runTokenGoatCancellable(['retrieve', id], undefined, signal)
    } catch (error) {
      throwIfCancelled(signal)
      throw new Error(`token-goat could not mask the text, so nothing was sent: ${error instanceof Error ? error.message : String(error)} Install or update it with \`npm install -g token-goat\`, then try again.`, { cause: error })
    }
    throwIfCancelled(signal)
    reportRedactions(redactions)
    return fencePayload(masked) + notice
  }
  const payload = await packWithTool(fitted.text, extension, signal, sourceName)
  throwIfCancelled(signal)
  showStats(payload)
  reportRedactions(redactions)
  // Packing that would not pay prints only its header lines, which would cost the model a turn on `retrieve_text`; a short text goes into the message as the tool stored it (masked), and any failure keeps the id form.
  const id = /^payload:/m.test(payload) || Buffer.byteLength(fitted.text) > MAX_INLINE_TEXT_BYTES ? undefined : packedId(payload)
  if (id) {
    try {
      const stored = await runTokenGoatCancellable(['retrieve', id], undefined, signal)
      throwIfCancelled(signal)
      if (stored.trim().length > 0) return fencePayload(stored) + notice
    } catch {
      throwIfCancelled(signal)
    }
  }
  return fencePayload(payload) + notice
}

function packWithTool(text: string, extension: string, signal?: AbortSignal, sourceName?: string): Promise<string> {
  return withTemporaryText(text, extension, (file) => runTokenGoatCancellable(['compress-text', '--file', file], undefined, signal), signal, sourceName)
}

/** The id a `compress-text` reply names, in the form `retrieve` takes. */
function packedId(reply: string): string | undefined {
  return /^id: ([A-Za-z0-9_-]+)\r?$/m.exec(reply)?.[1]
}

/** Tell the user what scrubPii took out: once with the explanation, and after that in the status bar. */
function reportRedactions(lastRedactions: number): void {
  if (lastRedactions > 0) {
    if (savingsContext && !savingsContext.globalState.get<boolean>('piiNoticeShown', false)) {
      void savingsContext.globalState.update('piiNoticeShown', true)
      void vscode.window.showInformationMessage(
        `token-goat removed ${lastRedactions} personal-data item(s) (emails, phone/ID/card numbers) before this reached chat. It does this every time — turn it off in Settings if you need raw text.`,
        'Keep it on', 'Turn it off',
      ).then((choice) => {
        if (choice === 'Turn it off') {
          void vscode.workspace.getConfiguration('token-goat').update('scrubPii', false, vscode.ConfigurationTarget.Global)
        }
      })
    } else {
      void vscode.window.setStatusBarMessage(`token-goat: removed ${lastRedactions} personal-data item(s) before sending`, 6000)
    }
  }
}

async function openChat(query: string): Promise<void> {
  const hint = await ensureDecoderSetup()
    ? '\n\n(This message contains token-goat-compressed text. Decode it with the recovery command in the payload.)'
    : ''
  // isPartialQuery puts the text in the box and sends nothing; without it VS Code submits at once. Agent mode is the only one that can call the decoder tool; a VS Code that does not know the field ignores it.
  await vscode.commands.executeCommand('workbench.action.chat.open', { query: query + hint, isPartialQuery: true, mode: 'agent' })
}

// The payload is only readable by the chat model when the workspace has token-goat's MCP decoder (token-goat install --vscode). Check once per session and offer to set it up instead of leaving the user staring at a base64 blob.
let decoderChecked = false
let decoderAvailable = false

// True once `activate` has registered this extension as VS Code's provider of the token-goat MCP server, which is what lets ensureDecoderSetup skip the whole install-and-reload prompt.
let mcpProviderRegistered = false

/** Ship the decoder as an extension-provided MCP server instead of asking the user to run `token-goat install --vscode`, reload the window, and start the server by hand. VS Code owns the lifecycle from here, starting the server on demand when the chat model calls `retrieve_text`. `process.execPath` is the editor's own Node, which is what lets the resolved JS entrypoint be launched directly -- no shell and no `.cmd` shim, the same way `runTokenGoat` already launches it, and for the same reason (a `.cmd` target is routed through cmd.exe even with `shell: false`). `ELECTRON_RUN_AS_NODE` is not optional here. In an extension host `process.execPath` is the Electron binary VS Code itself runs as, so without it the "command" relaunches the editor instead of running the CLI and the decoder never starts. `runTokenGoat` sets the same variable for the same reason. It is passed alone rather than spread over `process.env` because these two call sites differ: `execFile`'s `env` replaces the child environment wholesale, while VS Code merges this one over the extension host's own environment. Split out of `activate` so it is reachable from a test: nothing else in `activate` is. */
export function registerMcpDecoderProvider(context: vscode.ExtensionContext): void {
  context.subscriptions.push(
    vscode.lm.registerMcpServerDefinitionProvider('token-goat', {
      provideMcpServerDefinitions: async () => [
        new vscode.McpStdioServerDefinition('token-goat', await resolveNodeExecutable(), [await resolveTokenGoatEntrypoint(), 'mcp-serve'], {
          ELECTRON_RUN_AS_NODE: '1',
        }),
      ],
    }),
  )
  mcpProviderRegistered = true
}

// Exposed for tests only: resets the module-level once-per-session cache so a test can call ensureDecoderSetup more than once without an activate()/new extension host.
export function resetDecoderCheckedForTests(): void {
  decoderChecked = false
  decoderAvailable = false
}

// Exposed for tests only: clears the provider-registered flag so a case can exercise the fallback prompt after another case has registered the provider.
export function resetMcpProviderRegisteredForTests(): void {
  mcpProviderRegistered = false
}

// Commander's own wording for a command the installed CLI doesn't know about. The extension (marketplace) and the CLI (npm) ship and update independently, so a user can easily have an older global token-goat with no `mcp-status` command yet -- this is not a genuine failure of the check itself, just a version mismatch between the two halves of the install.
function isUnknownMcpStatusCommandError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error)
  return /unknown command ['"]mcp-status['"]/i.test(message)
}

export async function ensureDecoderSetup(signal?: AbortSignal): Promise<boolean> {
  throwIfCancelled(signal)
  if (decoderChecked) return decoderAvailable
  decoderChecked = true
  // Registering the MCP server definition makes the decoder exist by construction: VS Code starts the server from that definition on demand, so there is no mcp.json to write, no window reload, and nothing for the user to set up. Everything below this line exists only to arrange what registration already guarantees, so asking the user to run `install --vscode` here would be asking them to fix a problem they do not have.
  if (mcpProviderRegistered) return decoderAvailable = true
  const folder = vscode.workspace.workspaceFolders?.[0]
  // Shell out to `mcp-status` rather than reading mcp.json here directly: a user-scope install (the default since 9c220be7) has no workspace .vscode/mcp.json at all, so reading only that file made this prompt fire every session for a correctly-installed user. The CLI's vscodeDecoderConfigured is the single source of truth the installer itself writes against, so this can never drift from what "installed" actually means -- and it works with no folder open, since a user-scope install is workspace-independent.
  try {
    const args = folder ? ['mcp-status', '--vscode', '--project'] : ['mcp-status', '--vscode']
    const stdout = signal
      ? await runTokenGoat(args, folder?.uri.fsPath, { signal })
      : await runTokenGoat(args, folder?.uri.fsPath)
    throwIfCancelled(signal)
    const status = JSON.parse(stdout) as { configured: boolean }
    if (status.configured) return decoderAvailable = true
  } catch (error) {
    if (signal?.aborted) {
      decoderChecked = false
      throw error
    }
    if (isUnknownMcpStatusCommandError(error)) {
      // Deliberately no fallback to reading mcp.json directly here: that was the exact per-scope-assumption bug `mcp-status` replaced (9c220be7 / 71bf3fea), so resurrecting it as a "just in case" path would reintroduce the same drift for a stale CLI, which is precisely when the version information from that old logic is least trustworthy. Telling the user to update the one thing that's actually out of date is both simpler and correct.
      void vscode.window.showWarningMessage(
        'token-goat: the installed CLI is older than this extension and does not support the decoder check yet. Run `npm install -g token-goat` to update, then reload the window.',
      )
      return false
    }
    reportError(error)
    return false
  }
  const choice = await vscode.window.showWarningMessage(
    'token-goat compressed this for chat, but no decoder is set up — chat will show an unreadable blob. Set it up now? (runs: token-goat install --vscode)',
    'Set up now', 'Not now',
  )
  if (signal?.aborted) {
    decoderChecked = false
    throwIfCancelled(signal)
  }
  if (choice !== 'Set up now') return false
  try {
    requireTrustedWorkspace('Installing the token-goat decoder')
    if (signal) await runTokenGoat(['install', '--vscode'], folder?.uri.fsPath, { signal })
    else await runTokenGoat(['install', '--vscode'], folder?.uri.fsPath)
    throwIfCancelled(signal)
    void vscode.window.showInformationMessage('token-goat decoder installed. Two steps left: reload the window (Ctrl+Shift+P → Developer: Reload Window), then start the server when VS Code asks — or via Ctrl+Shift+P → "MCP: List Servers" → token-goat → Start. Compressed payloads also need Agent mode in chat.')
  } catch (error) {
    if (signal?.aborted) {
      decoderChecked = false
      throw error
    }
    reportError(error)
  }
  return false
}

// Tokens-saved status bar: rendered straight from the local ledger (`token-goat stats --json`), which already covers every source (reads, hints, bash, images, compression), not just the compress-text operations this extension itself triggers.
let savingsBar: vscode.StatusBarItem | undefined
let savingsContext: vscode.ExtensionContext | undefined
let lastSavingsRefresh = 0
let lastParsedStats: StatsJson | null = null
export const SAVINGS_REFRESH_MIN_INTERVAL_MS = 30 * 1000
export const SAVINGS_REFRESH_INTERVAL_MS = 30 * 1000
let savingsRefreshTimer: ReturnType<typeof setInterval> | undefined
let refreshDebounceTimer: ReturnType<typeof setTimeout> | undefined
let isRefreshing = false
let windowFocused = true

// An unfocused window runs no stats command; regaining focus refreshes once (the 30-second throttle still applies).
export function onWindowFocusChanged(focused: boolean): void {
  windowFocused = focused
  if (focused) void refreshSavingsBar()
}

export function setSavingsBarForTests(bar?: vscode.StatusBarItem): void {
  savingsBar = bar
}

export function resetSavingsRefreshStateForTests(): void {
  lastSavingsRefresh = 0
  lastParsedStats = null
  previousTokensSaved = null
  isRefreshing = false
  windowFocused = true
  if (refreshDebounceTimer) {
    clearTimeout(refreshDebounceTimer)
    refreshDebounceTimer = undefined
  }
  if (savingsRefreshTimer) {
    clearInterval(savingsRefreshTimer)
    savingsRefreshTimer = undefined
  }
  if (animationTimer) {
    clearTimeout(animationTimer)
    animationTimer = undefined
  }
}

export function scheduleRefresh(): void {
  if (refreshDebounceTimer) return
  const now = Date.now()
  const elapsed = now - lastSavingsRefresh
  const delay = Math.max(0, SAVINGS_REFRESH_MIN_INTERVAL_MS - elapsed)
  refreshDebounceTimer = setTimeout(() => {
    refreshDebounceTimer = undefined
    void refreshSavingsBar()
  }, Math.max(delay, 500))
}

let previousTokensSaved: number | null = null
let animationTimer: ReturnType<typeof setTimeout> | undefined

function triggerSavingsBumpAnimation(delta: number, stats: StatsJson): void {
  if (!savingsBar) return
  if (animationTimer) clearTimeout(animationTimer)

  const days = stats.window_days
  const magnitude = stats.total_tokens_saved.toLocaleString()
  const deltaStr = delta.toLocaleString()

  // Frame 1: Green highlight with up-arrow and delta
  savingsBar.color = new vscode.ThemeColor('charts.green')
  savingsBar.text = `🐐 $(arrow-up) +${deltaStr} tokens saved! (${magnitude})`

  // Frame 2: Transition to green up-arrow with current total
  animationTimer = setTimeout(() => {
    if (!savingsBar) return
    savingsBar.color = new vscode.ThemeColor('charts.green')
    savingsBar.text = `🐐 $(arrow-up) ${magnitude} tokens saved (${days}d)`

    // Frame 3: Settle back to standard status bar text and default color
    animationTimer = setTimeout(() => {
      if (!savingsBar) return
      savingsBar.color = undefined
      const rendered = formatSavingsBar(stats)
      savingsBar.text = rendered.text
      savingsBar.tooltip = rendered.tooltip
      animationTimer = undefined
    }, 1500)
  }, 1800)
}

// Throttled: strictly limited to at most once per 30 seconds to prevent background process churn and extension host freezing.
export async function refreshSavingsBar(): Promise<void> {
  if (!savingsBar || isRefreshing || !windowFocused) return
  const now = Date.now()
  if (now - lastSavingsRefresh < SAVINGS_REFRESH_MIN_INTERVAL_MS) return
  isRefreshing = true
  lastSavingsRefresh = now
  let stats: StatsJson | null = null
  try {
    stats = parseStatsJson(await runTokenGoat(['stats', '--json']))
  } catch {
    // stats already null from its initializer above; nothing to reset.
  } finally {
    isRefreshing = false
  }
  lastParsedStats = stats
  const rendered = formatSavingsBar(stats)
  savingsBar.tooltip = rendered.tooltip

  if (stats && previousTokensSaved !== null && stats.total_tokens_saved > previousTokensSaved) {
    const delta = stats.total_tokens_saved - previousTokensSaved
    previousTokensSaved = stats.total_tokens_saved
    triggerSavingsBumpAnimation(delta, stats)
  } else {
    if (stats) previousTokensSaved = stats.total_tokens_saved
    if (!animationTimer) {
      savingsBar.text = rendered.text
    }
  }
}

// The terminal this extension created for the stats command; the one the user has focused is never typed into.
let ownTerminal: vscode.Terminal | undefined

export function resetOwnTerminalForTests(): void {
  ownTerminal = undefined
}

export async function displaySavingsStatus(): Promise<void> {
  await refreshSavingsBar()
  const rendered = formatSavingsBar(lastParsedStats)
  const choice = await vscode.window.showInformationMessage(
    rendered.tooltip,
    'Run `token-goat stats --full` in Terminal',
  )
  if (choice) {
    // A closed terminal is never reused: its exit status is set once it has ended.
    if (!ownTerminal || ownTerminal.exitStatus !== undefined) ownTerminal = vscode.window.createTerminal('token-goat')
    const terminal = ownTerminal
    terminal.show()
    terminal.sendText('token-goat stats --full')
  }
}

function contextRadius(): number {
  return vscode.workspace.getConfiguration('token-goat').get<number>('contextLines', 25)
}

// compress-text prints original_bytes/compact_bytes/tokens_saved headers (tokens_saved can be negative when the encoding swap costs more than it saves); surface that real figure, not a bytes÷4 guess.
function showStats(payload: string): void {
  scheduleRefresh()
  if (!vscode.workspace.getConfiguration('token-goat').get<boolean>('showStats', true)) return
  const original = /^original_bytes: (\d+)$/m.exec(payload)
  const compact = /^compact_bytes: (\d+)$/m.exec(payload)
  const tokensSaved = /^tokens_saved: (-?\d+)$/m.exec(payload)
  if (!original || !compact || !tokensSaved) return
  const tokens = Number(tokensSaved[1])
  const label = tokens < 0 ? `${Math.abs(tokens)} tokens lost` : `${tokens} tokens saved`
  void vscode.window.setStatusBarMessage(
    `token-goat: ${original[1]} → ${compact[1]} bytes (${label})`, 5000,
  )
}

async function compressSelectionPayload(signal?: AbortSignal): Promise<string> {
  throwIfCancelled(signal)
  const editor = vscode.window.activeTextEditor
  if (!editor) throw new Error('No active editor is open.')
  const text = editor.document.getText(editor.selection)
  if (!text) throw new Error('Select text before sending a compressed payload.')
  return compressText(text, '.txt', signal, sourceNameOf(editor.document))
}

/** The file name a document's text came from, for the temporary file's name; nothing for an untitled document. */
function sourceNameOf(document: vscode.TextDocument): string | undefined {
  return document.isUntitled ? undefined : document.uri.fsPath
}

/** The document and selection a command acts on, taken once at its start so a later switch of the active editor cannot change what is sent. */
interface EditorView {
  readonly document: vscode.TextDocument
  readonly selection: vscode.Selection
}

async function compressSurgicalPayload(signal?: AbortSignal, view?: EditorView): Promise<string> {
  throwIfCancelled(signal)
  const editor = view ?? vscode.window.activeTextEditor
  if (!editor) throw new Error('No active file is open.')
  const radius = contextRadius()
  const line = editor.selection.active.line
  const start = Math.max(0, line - radius)
  const end = Math.min(editor.document.lineCount, line + radius + 1)
  const sourceName = editor.document.isUntitled ? 'untitled document' : path.basename(editor.document.uri.fsPath)
  const excerpt = editor.document.getText(new vscode.Range(start, 0, end, 0))
  const payload = await compressText(excerpt, '.txt', signal, sourceNameOf(editor.document))
  throwIfCancelled(signal)
  return `Surgical ${start + 1}-${end} line excerpt from ${sourceName}:\n${payload}`
}

// Resolve the symbol under the cursor via the token-goat index (`scope "file:line"` prints "name\tkind\tfile:start-end", innermost first), then pull its full body. Falls back to the cursor-window excerpt when the project is not indexed or the cursor sits outside any symbol.
export async function compressSymbolPayload(signal?: AbortSignal): Promise<string> {
  throwIfCancelled(signal)
  requireTrustedWorkspace('Sending a symbol')
  const editor = vscode.window.activeTextEditor
  if (!editor || editor.document.isUntitled) throw new Error('Open a saved file to send the symbol at the cursor.')
  const workspace = vscode.workspace.getWorkspaceFolder(editor.document.uri)
  if (!workspace) throw new Error('The file is not inside the workspace folder.')
  const relative = path.relative(workspace.uri.fsPath, editor.document.uri.fsPath)
  assertSafeArgSegment(relative, 'The file path')
  const view: EditorView = { document: editor.document, selection: editor.selection }
  // The index holds the saved copy, so a document with unsaved edits is sent as it stands on screen.
  if (editor.document.isDirty) return compressSurgicalPayload(signal, view)
  const line = view.selection.active.line + 1
  let scope: string
  try {
    scope = await runTokenGoatCancellable(['scope', `${relative}:${line}`], workspace.uri.fsPath, signal)
  } catch (error) {
    if (signal?.aborted) throw error
    return compressSurgicalPayload(signal, view)
  }
  throwIfCancelled(signal)
  const first = scope.split('\n')[0]?.split('\t')
  if (!first || first.length < 3) return compressSurgicalPayload(signal, view)
  const [name, kind, location] = first
  assertSafeArgSegment(name, 'The symbol name')
  const startLine = /:(\d+)-\d+$/.exec(location)?.[1]
  const spec = startLine ? `${relative}::${name}@${startLine}` : `${relative}::${name}`
  const body = await runTokenGoatCancellable(['read', spec], workspace.uri.fsPath, signal)
  throwIfCancelled(signal)
  const payload = await compressText(body, '.txt', signal, relative)
  throwIfCancelled(signal)
  return `Symbol ${name} (${kind}) from ${path.basename(relative)}:\n${payload}`
}

// The most text one command reads from a file on disk: a larger file is left out and named to the user, never read whole into memory.
const MAX_TEXT_FILE_BYTES = 16 * 1024 * 1024

class FileTooLargeError extends Error {
  constructor(file: string, readonly size: number, limit: number) {
    super(`${path.basename(file)} is ${size} bytes, over the ${limit} byte limit, so it was not read.`)
    this.name = 'FileTooLargeError'
  }
}

/** The text of a regular file no larger than `limit` bytes, checked on the opened handle before any of it is read; throws FileTooLargeError past the limit, also for a file that grew while it was read. */
async function readBoundedText(file: string, limit: number, signal?: AbortSignal): Promise<string> {
  throwIfCancelled(signal)
  const handle = await fs.open(file, 'r')
  try {
    const st = await handle.stat()
    if (!st.isFile()) throw new Error(`${path.basename(file)} is not a regular file.`)
    if (st.size > limit) throw new FileTooLargeError(file, st.size, limit)
    const buffer = Buffer.alloc(st.size + 1)
    let total = 0
    while (total < buffer.length) {
      const { bytesRead } = await handle.read(buffer, total, buffer.length - total, total)
      if (bytesRead === 0) break
      total += bytesRead
    }
    if (total > st.size) throw new FileTooLargeError(file, total, st.size)
    throwIfCancelled(signal)
    return decodeText(buffer.subarray(0, total))
  } finally {
    await handle.close()
  }
}

/** File bytes as text, by the byte-order mark: UTF-16 little or big endian and UTF-8 with a mark are decoded and the mark dropped; anything else is read as UTF-8. Read as UTF-8 regardless, a UTF-16 log is NUL-separated and no scrubbing pattern matches across the gaps. */
export function decodeText(bytes: Buffer): string {
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) return bytes.toString('utf16le', 2)
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    const swapped = Buffer.from(bytes.subarray(2, 2 + ((bytes.length - 2) & ~1)))
    swapped.swap16()
    return swapped.toString('utf16le')
  }
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) return bytes.toString('utf8', 3)
  return bytes.toString('utf8')
}

function samePath(a: string, b: string): boolean {
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b
}

/** The whole address, not only the path: a comparison view of a file shares its path with the working copy but not its scheme or query. A part a document does not carry is the file scheme and empty. */
function sameUri(a: vscode.Uri, b: vscode.Uri): boolean {
  return (a.scheme ?? 'file') === (b.scheme ?? 'file') && (a.authority ?? '') === (b.authority ?? '') && samePath(a.fsPath, b.fsPath) && (a.query ?? '') === (b.query ?? '') && (a.fragment ?? '') === (b.fragment ?? '')
}

export async function compressFilePayload(target?: vscode.Uri, signal?: AbortSignal): Promise<string> {
  throwIfCancelled(signal)
  const editor = vscode.window.activeTextEditor
  // A file open in an editor is sent as it stands on screen, unsaved edits included, with or without a target; the disk copy is read only when no editor holds it.
  const open = target
    ? [editor?.document, ...vscode.workspace.textDocuments].find((d) => d !== undefined && !d.isUntitled && sameUri(d.uri, target))
    : editor?.document
  if (open) {
    const sourceName = open.isUntitled ? 'untitled document' : path.basename(open.uri.fsPath)
    const payload = await compressText(open.getText(), path.extname(sourceName) || '.txt', signal, sourceNameOf(open))
    return `Whole file ${sourceName}:\n${payload}`
  }
  const file = target?.fsPath
  if (!file) throw new Error('No file is open or selected.')
  const text = await readBoundedText(file, MAX_TEXT_FILE_BYTES, signal)
  const payload = await compressText(text, path.extname(file) || '.txt', signal, file)
  return `Whole file ${path.basename(file)}:\n${payload}`
}

async function compressClipboardPayload(signal?: AbortSignal): Promise<string> {
  throwIfCancelled(signal)
  const text = await vscode.env.clipboard.readText()
  throwIfCancelled(signal)
  if (!text.trim()) throw new Error('The clipboard has no text. Copy the ticket, log, or message first.')
  const payload = await compressText(text, '.txt', signal)
  return `Compressed clipboard contents (${text.length} characters):\n${payload}`
}

// Keep signal lines (errors, failures, warnings, exceptions) plus two lines of surrounding context so a multi-megabyte log becomes its actionable core.
const LOG_SIGNAL = /error|fail|exception|warn|critical|fatal|denied|timeout|refused|unauthorized/i

function extractLogSignal(text: string): string {
  const lines = text.split('\n')
  const kept = new Set<number>()
  lines.forEach((line, i) => {
    if (!LOG_SIGNAL.test(line)) return
    for (let j = Math.max(0, i - 2); j <= Math.min(lines.length - 1, i + 2); j++) kept.add(j)
  })
  if (kept.size === 0) return text
  const sorted = [...kept].sort((a, b) => a - b)
  const out: string[] = []
  let previous = -2
  for (const i of sorted) {
    if (i > previous + 1 && out.length > 0) out.push('...')
    out.push(lines[i])
    previous = i
  }
  return out.join('\n')
}

export async function compressErrorsPayload(target?: vscode.Uri, signal?: AbortSignal): Promise<string> {
  throwIfCancelled(signal)
  const active = vscode.window.activeTextEditor?.document
  // The document on screen is sent as it stands, as Send File does: an untitled tab and a comparison view have no file on disk that matches them. A named file is sent from its open editor only when that holds unsaved edits.
  const open = target
    ? [active, ...vscode.workspace.textDocuments].find((d) => d !== undefined && !d.isUntitled && d.isDirty && sameUri(d.uri, target))
    : active
  const file = target?.fsPath ?? (open && !open.isUntitled ? open.uri.fsPath : undefined)
  if (!file && !open) throw new Error('Open a log file, or right-click one in the Explorer.')
  const text = open ? open.getText() : await readBoundedText(file as string, MAX_TEXT_FILE_BYTES, signal)
  const extracted = extractLogSignal(text)
  const payload = await compressText(extracted, '.log', signal, file)
  return `Errors and warnings from ${file ? path.basename(file) : 'untitled document'} (${text.length} → ${extracted.length} characters before compression):\n${payload}`
}

export async function zipListPayload(target?: vscode.Uri, signal?: AbortSignal): Promise<string> {
  requireTrustedWorkspace('Listing an archive')
  const file = target?.fsPath ?? vscode.window.activeTextEditor?.document.uri.fsPath
  if (!file) throw new Error('Right-click a .zip/.vsix/.nupkg file in the Explorer first.')
  // Entry names carry the same addresses and ids as any other text, so the listing is scrubbed and fenced like it.
  const payload = await compressText(await runTokenGoat(['zip-list', file]), '.txt', signal)
  return `Contents of ${path.basename(file)} (listed without extracting):\n${payload}`
}

// Ticket attachments arrive as PDFs and Word documents; extract their text with the CLI's document readers, then compress like any other payload.
async function compressDocumentPayload(target?: vscode.Uri): Promise<string> {
  requireTrustedWorkspace('Extracting a document')
  const file = target?.fsPath ?? vscode.window.activeTextEditor?.document.uri.fsPath
  if (!file) throw new Error('Right-click a .pdf or .docx file in the Explorer first.')
  const ext = path.extname(file).toLowerCase()
  const reader = ext === '.pdf' ? 'pdf-extract' : ext === '.docx' ? 'docx-text' : undefined
  if (!reader) throw new Error(`Cannot extract text from a '${ext}' file — use .pdf or .docx.`)
  const text = await runTokenGoat([reader, file])
  if (!text.trim()) throw new Error(`No extractable text found in ${path.basename(file)} (a scanned image-only PDF has no text layer).`)
  const payload = await compressText(text, '.txt')
  return `Text extracted from ${path.basename(file)}:\n${payload}`
}

// Right-click a folder of exported tickets/documents and ask one question across all of them. Capped at 20 text-like files so a stray folder pick can't launch a hundred CLI invocations.
const BATCHABLE = /\.(txt|log|md|csv|json|ya?ml|xml|html?|eml)$/i
const BATCH_LIMIT = 20

export async function analyzeFolderPayload(target?: vscode.Uri): Promise<string> {
  if (!target) throw new Error('Right-click a folder in the Explorer first.')
  const batchable = (await fs.readdir(target.fsPath, { withFileTypes: true }))
    .filter((entry) => entry.isFile() && BATCHABLE.test(entry.name))
  const names = batchable.slice(0, BATCH_LIMIT)
  const pastLimit = batchable.length - names.length
  if (names.length === 0) throw new Error('That folder has no readable text files (.txt, .log, .csv, .md, …).')
  const parts: string[] = []
  const leftOut: string[] = []
  // What is sent is bounded by what the compressor takes at once, so a file that no longer fits is named and left out whole, and the smaller ones after it still go.
  let remaining = MAX_SEND_BYTES
  for (const entry of names) {
    const header = `=== ${entry.name} ===\n`
    const room = remaining - Buffer.byteLength(header) - 2
    try {
      if (room < 0) throw new FileTooLargeError(path.join(target.fsPath, entry.name), (await fs.stat(path.join(target.fsPath, entry.name))).size, 0)
      const text = await readBoundedText(path.join(target.fsPath, entry.name), Math.min(MAX_TEXT_FILE_BYTES, room))
      remaining -= Buffer.byteLength(header) + Buffer.byteLength(text) + 2
      parts.push(`${header}${text}`)
    } catch (error) {
      if (!(error instanceof FileTooLargeError)) throw error
      leftOut.push(`${entry.name} (${error.size} bytes; at most ${MAX_SEND_BYTES} bytes are sent in all)`)
    }
  }
  const batchNotice = pastLimit > 0 ? `\n${pastLimit} more text ${pastLimit === 1 ? 'file was' : 'files were'} not sent, because at most ${BATCH_LIMIT} files are sent at once.` : ''
  const notice = (leftOut.length > 0 ? `\nLeft out because of their size: ${leftOut.join(', ')}.` : '') + batchNotice
  if (leftOut.length > 0) void vscode.window.showWarningMessage(`token-goat left out ${leftOut.length} file(s) that are too large to send: ${leftOut.join(', ')}.`)
  if (parts.length === 0) throw new Error(`Every text file in that folder is too large to send.${notice}`)
  const payload = await compressText(parts.join('\n\n'), '.txt')
  return `These are ${parts.length} documents from the folder "${path.basename(target.fsPath)}".${notice} What are the top recurring issues or themes across them?\n${payload}`
}

// Canned plain-language prompts: the source is the selection if one exists, otherwise the clipboard (tickets usually arrive via copy-paste), otherwise the active file.
const PLAIN_STYLE = 'Rules for your answer: use short sentences; no jargon or acronyms without a one-line plain-English explanation; put the single most important point first; numbered steps for anything the person must do; under 150 words unless the content truly needs more.'

const CANNED_PROMPTS: Record<string, string> = {
  summarize: `Summarize this for a non-technical reader. ${PLAIN_STYLE} Start with one sentence answering "what is this about and does it need me to do something?"`,
  reply: `Draft a polite reply to the person who wrote this. ${PLAIN_STYLE} The reply should sound like a helpful human, not a form letter.`,
  actions: `List what needs to be done and who should do it. ${PLAIN_STYLE} Format: a numbered list, one action per line, each starting with a verb.`,
  explain: `Explain this in plain language, whatever it is — an error, a changelog entry, a message, documentation. If the text describes a problem someone is hitting, include "What to do" (numbered steps, easiest first) and "If that doesn't work" (one line). If it does not describe a problem, just explain what it says and what it means for the reader — do not invent a problem, do not add steps, and do not remark on what kind of text it is. ${PLAIN_STYLE}`,
  kb: `Turn this resolved ticket into a short knowledge-base article. ${PLAIN_STYLE} Sections: "The problem", "Why it happened", "How to fix it" (numbered steps), "How to avoid it next time".`,
  friendlier: `Rewrite my text below so it sounds warm and friendly while keeping every fact. ${PLAIN_STYLE}`,
  shorter: `Rewrite my text below as short as possible while keeping the key facts. ${PLAIN_STYLE}`,
  formal: `Rewrite my text below in a formal, professional tone. Keep it clear — formal does not mean long sentences or big words.`,
}

export async function cannedPromptPayload(kind: keyof typeof CANNED_PROMPTS, signal?: AbortSignal): Promise<string> {
  throwIfCancelled(signal)
  const editor = vscode.window.activeTextEditor
  const selection = editor && !editor.selection.isEmpty ? editor.document.getText(editor.selection) : ''
  const clipboardText = selection ? '' : await vscode.env.clipboard.readText()
  // Blank clipboard text counts as none, so the open file is used.
  const clipboard = clipboardText.trim() ? clipboardText : ''
  throwIfCancelled(signal)
  const fileText = selection || clipboard ? '' : editor && !editor.document.isUntitled ? editor.document.getText() : ''
  const text = selection || clipboard || fileText
  if (!text.trim()) throw new Error('Select some text, copy it to the clipboard, or open a file first.')
  const source = selection ? 'the selected text' : clipboard ? 'the clipboard' : 'the open file'
  const payload = await compressText(text, '.txt', signal, !clipboard && editor ? sourceNameOf(editor.document) : undefined)
  return `${CANNED_PROMPTS[kind]}\nCompressed source (${source}):\n${payload}`
}

export async function compressDiffPayload(signal?: AbortSignal): Promise<string> {
  throwIfCancelled(signal)
  requireTrustedWorkspace('Sending a git diff')
  // The folder of the file on screen, so a second root folder is diffed when its file is open; the first folder when no editor is open or its file is in none.
  const editorUri = vscode.window.activeTextEditor?.document.uri
  const workspace = (editorUri ? vscode.workspace.getWorkspaceFolder(editorUri) : undefined) ?? vscode.workspace.workspaceFolders?.[0]
  if (!workspace) throw new Error('Open a workspace folder to send its git diff.')
  const diff = await runGitDiffCancellable(workspace.uri.fsPath, signal)
  throwIfCancelled(signal)
  if (!diff.trim()) throw new Error('The working tree has no changes against HEAD.')
  const payload = await compressText(diff, '.diff', signal)
  return `Compressed git diff of ${workspace.name} against HEAD:\n${payload}`
}

async function sendSelection(): Promise<void> {
  const payload = await compressSelectionPayload()
  await openChat(`Use this local token-goat compressed selection when useful:\n${payload}`)
}

async function sendSurgicalRead(): Promise<void> {
  await openChat(await compressSurgicalPayload())
}

async function sendSymbol(): Promise<void> {
  await openChat(await compressSymbolPayload())
}

async function sendFile(target?: vscode.Uri): Promise<void> {
  await openChat(await compressFilePayload(target))
}

async function sendDiff(): Promise<void> {
  await openChat(await compressDiffPayload())
}

async function sendClipboard(): Promise<void> {
  await openChat(await compressClipboardPayload())
}

async function sendErrors(target?: vscode.Uri): Promise<void> {
  await openChat(await compressErrorsPayload(target))
}

async function sendZipList(target?: vscode.Uri): Promise<void> {
  await openChat(await zipListPayload(target))
}

async function sendDocument(target?: vscode.Uri): Promise<void> {
  await openChat(await compressDocumentPayload(target))
}

async function sendFolderAnalysis(target?: vscode.Uri): Promise<void> {
  await openChat(await analyzeFolderPayload(target))
}

async function sendCanned(kind: keyof typeof CANNED_PROMPTS): Promise<void> {
  await openChat(await cannedPromptPayload(kind))
}

function reportError(error: unknown): void {
  const message = error instanceof Error ? error.message : String(error)
  void vscode.window.showErrorMessage(`token-goat: ${message}`)
}

export function activate(context: vscode.ExtensionContext): void {
  savingsContext = context
  savingsBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100)
  savingsBar.text = formatSavingsBar(null).text
  savingsBar.tooltip = formatSavingsBar(null).tooltip
  savingsBar.command = 'token-goat.showStats'
  savingsBar.show()
  windowFocused = vscode.window.state?.focused !== false
  void refreshSavingsBar()
  const focusWatch = vscode.window.onDidChangeWindowState?.((state) => onWindowFocusChanged(state.focused))
  if (focusWatch) context.subscriptions.push(focusWatch)
  savingsRefreshTimer = setInterval(() => void refreshSavingsBar(), SAVINGS_REFRESH_INTERVAL_MS)

  context.subscriptions.push(
    savingsBar,
    vscode.commands.registerCommand('token-goat.showStats', () => displaySavingsStatus().catch(reportError)),
    vscode.commands.registerCommand('token-goat.sendSelection', () => sendSelection().catch(reportError)),
    vscode.commands.registerCommand('token-goat.sendSurgicalRead', () => sendSurgicalRead().catch(reportError)),
    vscode.commands.registerCommand('token-goat.sendSymbol', () => sendSymbol().catch(reportError)),
    vscode.commands.registerCommand('token-goat.sendFile', (target?: vscode.Uri) => sendFile(target).catch(reportError)),
    vscode.commands.registerCommand('token-goat.sendDiff', () => sendDiff().catch(reportError)),
    vscode.commands.registerCommand('token-goat.sendClipboard', () => sendClipboard().catch(reportError)),
    vscode.commands.registerCommand('token-goat.sendErrors', (target?: vscode.Uri) => sendErrors(target).catch(reportError)),
    vscode.commands.registerCommand('token-goat.sendZipList', (target?: vscode.Uri) => sendZipList(target).catch(reportError)),
    vscode.commands.registerCommand('token-goat.askSummarize', () => sendCanned('summarize').catch(reportError)),
    vscode.commands.registerCommand('token-goat.askReply', () => sendCanned('reply').catch(reportError)),
    vscode.commands.registerCommand('token-goat.askActions', () => sendCanned('actions').catch(reportError)),
    vscode.commands.registerCommand('token-goat.askExplain', () => sendCanned('explain').catch(reportError)),
    vscode.commands.registerCommand('token-goat.askKb', () => sendCanned('kb').catch(reportError)),
    vscode.commands.registerCommand('token-goat.askFriendlier', () => sendCanned('friendlier').catch(reportError)),
    vscode.commands.registerCommand('token-goat.askShorter', () => sendCanned('shorter').catch(reportError)),
    vscode.commands.registerCommand('token-goat.askFormal', () => sendCanned('formal').catch(reportError)),
    vscode.commands.registerCommand('token-goat.sendDocument', (target?: vscode.Uri) => sendDocument(target).catch(reportError)),
    vscode.commands.registerCommand('token-goat.sendFolderAnalysis', (target?: vscode.Uri) => sendFolderAnalysis(target).catch(reportError)),
  )

  registerMcpDecoderProvider(context)

  const participant = vscode.chat.createChatParticipant('token-goat-vscode.tokenGoat', async (request, _ctx, stream, token) => {
    const controller = new AbortController()
    const cancellation = token.onCancellationRequested(() => controller.abort())
    const signal = controller.signal
    try {
      if (token.isCancellationRequested) return
      await ensureDecoderSetup(signal)
      throwIfCancelled(signal)
      if (request.command) stream.progress('Compressing…')
      const markdown = (content: string): void => {
        if (token.isCancellationRequested || signal.aborted) return
        stream.markdown(content)
      }
      // The message goes in the chat box with what was typed after the command, unsent. It starts with the payload and never names this participant, so pressing Enter cannot reach this handler again.
      const reply = async (content: string): Promise<void> => {
        throwIfCancelled(signal)
        await openChat(request.prompt ? `${content}\n\n${request.prompt}` : content)
        markdown('The compressed message is in the chat box. Press Enter to send it.')
      }
      if (request.command === 'selection') {
        await reply(`Use this local token-goat compressed selection when useful:\n${await compressSelectionPayload(signal)}`)
      } else if (request.command === 'context') {
        await reply(await compressSurgicalPayload(signal))
      } else if (request.command === 'symbol') {
        await reply(await compressSymbolPayload(signal))
      } else if (request.command === 'file') {
        await reply(await compressFilePayload(undefined, signal))
      } else if (request.command === 'diff') {
        await reply(await compressDiffPayload(signal))
      } else if (request.command === 'paste') {
        await reply(await compressClipboardPayload(signal))
      } else if (request.command === 'errors') {
        await reply(await compressErrorsPayload(undefined, signal))
      } else if (request.command && request.command in CANNED_PROMPTS) {
        await reply(await cannedPromptPayload(request.command, signal))
      } else {
        markdown(
          'Ask me to shrink something before it goes into chat. Subcommands: ' +
          '`/paste` (whatever you copied — a ticket, an email, an error message), ' +
          '`/errors` (just the errors and warnings from the open log file), ' +
          '`/summarize`, `/reply`, `/actions`, `/explain` (plain-language answers about selected/copied text), ' +
          '`/kb` (resolved ticket → knowledge-base article), ' +
          '`/friendlier`, `/shorter`, `/formal` (tone rewrites for text you wrote), ' +
          'plus developer commands `/selection`, `/context`, `/symbol`, `/file`, `/diff`. ' +
          'Everything is compressed first, so long tickets and logs cost fewer chat tokens.'
        )
      }
    } catch (error) {
      if (!token.isCancellationRequested && !signal.aborted) {
        stream.markdown(`token-goat: ${error instanceof Error ? error.message : String(error)}`)
      }
    } finally {
      cancellation.dispose()
    }
  })
  participant.iconPath = vscode.Uri.joinPath(context.extensionUri, 'icon.png')
  context.subscriptions.push(participant)
}

export function deactivate(): void {
  if (savingsRefreshTimer) clearInterval(savingsRefreshTimer)
  if (refreshDebounceTimer) clearTimeout(refreshDebounceTimer)
  if (animationTimer) clearTimeout(animationTimer)
  if (savingsBar) savingsBar.color = undefined
}
