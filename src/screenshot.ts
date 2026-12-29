/** Local screenshot capture for `token-goat screenshot`, so a page render can reach the model as a small shrunk image instead of round-tripping through a separate browser-automation MCP tool. Uses `puppeteer-core` (drives an existing browser via CDP, never bundles/downloads Chromium) and reuses `shrinkImage()` -- the same function `preReadImageHandler` already applies to local file reads -- so the output goes through one shrink pipeline. */

import dns from 'node:dns/promises'
import fs from 'node:fs'
import path from 'node:path'
import { loadConfig } from './config.js'
import { isPrivateIpv4Octets, isPrivateIpv6Groups, parseIpv6Groups, urlPolicyDenialReason } from './url_policy.js'
import { shrinkImage } from './image_shrink.js'
import { createLazyModuleLoader } from './lazy_module.js'
import { atomicWriteBytes, redactUrlQuery, withExtension } from './util.js'
import { echoedValue } from './hint_suggestion_guard.js'

export interface ScreenshotOptions {
  executablePath?: string
  width?: number
  height?: number
  fullPage?: boolean
  /** Extra Chromium command-line flags. Not exposed on the CLI: this exists so the SSRF regression tests can point a hostname at a local server via `--host-resolver-rules`. Any MAP rule here is also read as the authoritative resolution for that host, because it IS what Chromium will dial -- the policy must judge the address actually connected to. */
  extraLaunchArgs?: string[]
}

export interface ScreenshotResult {
  path: string
  originalBytes: number
  finalBytes: number
  /** The page's HTTP status when it is 400 or more (the picture is kept); absent for a good page or one with no network response, such as a file: page. */
  status?: number
}

// Narrow structural type for the one puppeteer-core surface this module uses, so the module compiles/tests without puppeteer-core's own types installed.
interface PuppeteerRequest {
  url(): string
  isNavigationRequest(): boolean
  abort(): Promise<void>
  continue(): Promise<void>
  frame?(): unknown
}
interface PuppeteerResponse {
  url(): string
  request(): PuppeteerRequest
  remoteAddress(): { ip?: string }
}
interface PuppeteerPage {
  setViewport(opts: { width: number; height: number }): Promise<void>
  setRequestInterception(enabled: boolean): Promise<void>
  evaluateOnNewDocument?(fn: () => void): Promise<unknown>
  on(event: 'request', handler: (req: PuppeteerRequest) => void): void
  on(event: 'response', handler: (res: PuppeteerResponse) => void): void
  goto(url: string, opts: { waitUntil: string; timeout: number }): Promise<{ status?: () => number } | null | undefined | unknown>
  screenshot(opts: { type: string; fullPage: boolean }): Promise<Buffer>
  mainFrame?(): unknown
}
interface PuppeteerBrowser {
  newPage(): Promise<PuppeteerPage>
  close(): Promise<void>
}
interface PuppeteerModule {
  launch(opts: { headless: boolean; executablePath: string; args?: string[]; ignoreDefaultArgs?: string[] }): Promise<PuppeteerBrowser>
}

const loadPuppeteer = createLazyModuleLoader(
  async () => (await import('puppeteer-core')) as unknown as PuppeteerModule,
  'screenshot disabled (puppeteer-core unavailable)',
)

/** Folder and file names under `chromium-<revision>` per platform, read off playwright-core 1.61.0-alpha lib/coreBundle.js EXECUTABLE_PATHS.chromium (win-x64, linux-x64, linux-arm64, mac-x64, mac-arm64). The Windows `chrome-win` folder is from older installs, `chrome-win64` is the current one -- probe both. */
const MAC_CHROME = ['Google Chrome for Testing.app', 'Contents', 'MacOS', 'Google Chrome for Testing']
const PLAYWRIGHT_CHROME_PATHS: Partial<Record<NodeJS.Platform, string[][]>> = {
  win32: [['chrome-win64', 'chrome.exe'], ['chrome-win', 'chrome.exe']],
  darwin: [['chrome-mac-arm64', ...MAC_CHROME], ['chrome-mac-x64', ...MAC_CHROME]],
  linux: [['chrome-linux64', 'chrome'], ['chrome-linux', 'chrome']],
}

function findPlaywrightChromium(msPlaywrightDir: string, platform: NodeJS.Platform): string[] {
  let entries: string[]
  try {
    entries = fs.readdirSync(msPlaywrightDir)
  } catch {
    return []
  }
  const versioned = entries
    .map((e) => /^chromium-(\d+)$/.exec(e))
    .filter((m): m is RegExpExecArray => m !== null)
    .sort((a, b) => parseInt(b[1] as string, 10) - parseInt(a[1] as string, 10))

  const candidates: string[] = []
  for (const m of versioned) {
    for (const parts of PLAYWRIGHT_CHROME_PATHS[platform] ?? PLAYWRIGHT_CHROME_PATHS.linux ?? []) {
      candidates.push(path.join(msPlaywrightDir, m[0], ...parts))
    }
  }
  return candidates
}

/** The places a browser may be found on `platform`, with `env` as that platform's environment. Both are injectable so a row can run each platform's rules on any host. */
export function browserCandidatePaths(platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env): string[] {
  if (platform === 'win32') {
    const candidates: string[] = []
    const programFiles = env['PROGRAMFILES']
    const programFilesX86 = env['PROGRAMFILES(X86)']
    const localAppData = env['LOCALAPPDATA']
    if (programFiles) candidates.push(path.join(programFiles, 'Google', 'Chrome', 'Application', 'chrome.exe'))
    if (programFilesX86) candidates.push(path.join(programFilesX86, 'Google', 'Chrome', 'Application', 'chrome.exe'))
    if (localAppData) {
      candidates.push(path.join(localAppData, 'Google', 'Chrome', 'Application', 'chrome.exe'))
      candidates.push(...findPlaywrightChromium(path.join(localAppData, 'ms-playwright'), platform))
    }
    return candidates
  }
  const home = env['HOME']
  if (platform === 'darwin') {
    const candidates = ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome']
    if (home) candidates.push(...findPlaywrightChromium(path.join(home, 'Library', 'Caches', 'ms-playwright'), platform))
    return candidates
  }
  const candidates = ['/usr/bin/google-chrome-stable', '/usr/bin/google-chrome', '/usr/bin/chromium-browser', '/usr/bin/chromium']
  const cacheRoot = env['XDG_CACHE_HOME'] || (home ? path.join(home, '.cache') : undefined)
  if (cacheRoot) candidates.push(...findPlaywrightChromium(path.join(cacheRoot, 'ms-playwright'), platform))
  return candidates
}

/** Resolves a browser executable: explicit param > config `screenshot.chrome_path` > `TOKEN_GOAT_CHROME_PATH` env > common per-platform install/Playwright-cache locations. A path the user named that does not exist throws, naming the path and where it was set: starting another browser than the one named would drive the wrong one. */
export function resolveBrowserExecutablePath(explicit?: string): string | null {
  const named: Array<[string | undefined, string]> = [
    [explicit, '--executable-path'],
    [loadConfig().screenshot.chrome_path, 'screenshot.chrome_path'],
    [process.env['TOKEN_GOAT_CHROME_PATH'], 'TOKEN_GOAT_CHROME_PATH'],
  ]
  for (const [value, source] of named) {
    if (!value) continue
    if (fs.existsSync(value)) return value
    throw new Error(`The Chrome/Chromium executable ${value} (set by ${source}) does not exist; fix that setting or remove it to let token-goat look for a browser.`)
  }

  for (const candidate of browserCandidatePaths()) {
    if (fs.existsSync(candidate)) return candidate
  }
  return null
}

/** Classifies one IP *address* (never a name). Split out of isBlockedLiteralIp so that addresses coming back from a DNS answer -- which are always literals -- run through the exact same ranges as a literal typed into the URL, instead of a second list that would drift. Delegates the actual range table to url_policy.ts's isPrivateIpv4Octets/isPrivateIpv6Groups, the same functions webfetch.ts's DNS-pinned fetch policy uses, so the headless-browser channel and the fetch channel can't silently diverge on what counts as internal. Decimal/octal/hex integer spellings of an IPv4 address (e.g. http://2130706433/) don't need handling here: `new URL` normalizes those to dotted-quad before `hostname` is read. */
export function isBlockedIpAddress(addr: string): boolean {
  const bare = addr.replace(/^\[/, '').replace(/\]$/, '')
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(bare)
  if (v4) return isPrivateIpv4Octets(Number(v4[1]), Number(v4[2]), Number(v4[3]))
  const groups = parseIpv6Groups(bare)
  return groups !== null && isPrivateIpv6Groups(groups)
}

/** Returns the first blocked address in a resolution answer, or null when every address is allowed. ANY blocked address rejects the whole host: an attacker owns their own record set, so a host answering both a public A record and a private one must not be reachable at all. */
export function blockedAddressAmong(addresses: readonly string[]): string | null {
  return addresses.find((addr) => isBlockedIpAddress(addr)) ?? null
}

// Loopback and link-local (incl. cloud metadata at 169.254.169.254) are always rejected when literal IPs; RFC1918 private ranges are the other block class. This is the synchronous literal-IP half of the policy; the DNS-rebinding half (a *name* that resolves into one of these ranges) lives in resolveTargetForPolicy below, which resolves the name and classifies the answers through the very same isBlockedIpAddress.
function isBlockedLiteralIp(host: string): boolean {
  if (host === 'localhost') return true
  return isBlockedIpAddress(host)
}

/** Returns why a screenshot navigation target is refused, or null if it's allowed. Rejects any scheme other than http:/https:, and (unless opted out via screenshot.block_private_targets=false) literal loopback/link-local/RFC1918 hosts -- so injected content can't aim the headless browser at cloud metadata (169.254.169.254) or a localhost-only service, whose rendered output would otherwise be fed back into the model's context via OCR. Returning the reason rather than throwing lets the per-request interception hook in takeScreenshot reuse the exact same policy for every redirect hop and sub-resource, where an exception can't cross the callback boundary. */
export function screenshotUrlRefusal(url: string): string | null {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return `Invalid screenshot URL: ${redactUrlQuery(url)}`
  }
  // A screenshot URL can be signed (SAS token, share signature), so error text shows only origin + pathname, never the query string -- otherwise a URL rejected for its scheme prints its own access token into stderr and from there into the model's context.
  const safeUrl = parsed.origin !== 'null' ? parsed.origin + parsed.pathname : redactUrlQuery(url)
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return `Rejected screenshot URL scheme ${echoedValue(parsed.protocol)} (only http:/https: are allowed): ${safeUrl}`
  }
  // The headless browser is the third way bytes leave this machine, after the WebFetch hook and performHttpFetch, and it was the one channel webfetch.allow/webfetch.deny never reached: an install configured to deny everything still rendered whatever URL it was handed. Checking here rather than at the command entry point is deliberate -- this function is re-applied by the request-interception hook to every redirect hop and every sub-resource the page loads, so an allowed page cannot pull an image, script, or iframe from a denied host either.
  const policyDenial = urlPolicyDenialReason(url, loadConfig().webfetch)
  if (policyDenial !== null) {
    return `Rejected screenshot target: ${policyDenial}: ${safeUrl}`
  }
  if (loadConfig().screenshot.block_private_targets && isBlockedLiteralIp(parsed.hostname)) {
    return (
      `Rejected screenshot target ${echoedValue(parsed.hostname)} (loopback/link-local/private IP). ` +
      'Set screenshot.block_private_targets = false in token-goat config to opt in for ' +
      'legitimate internal-service screenshots.'
    )
  }
  return null
}

export function validateScreenshotUrl(url: string): void {
  const refusal = screenshotUrlRefusal(url)
  if (refusal !== null) throw new Error(refusal)
}

const HOST_RESOLVER_FLAG = '--host-resolver-rules='
/** How many cross-host navigation hops (redirects) are re-launched with a fresh pin before the capture is abandoned. Real redirect chains are short; this only bounds a hostile loop. */
const MAX_PIN_HOPS = 5

/** Reads the `MAP <pattern> <target>` clauses out of any caller-supplied --host-resolver-rules. These rules ARE Chromium's resolver, so they are the truth about what it will dial; honouring them here keeps the address this module validates identical to the address that gets connected to, which is the whole point of the exercise. First rule for a pattern wins, matching Chromium's own first-match-wins ordering. */
export function parseHostResolverMap(args: readonly string[]): Map<string, string> {
  const rules = new Map<string, string>()
  for (const arg of args) {
    if (!arg.startsWith(HOST_RESOLVER_FLAG)) continue
    for (const clause of arg.slice(HOST_RESOLVER_FLAG.length).split(',')) {
      const parts = clause.trim().split(/\s+/)
      if (parts.length < 3 || (parts[0] as string).toUpperCase() !== 'MAP') continue
      const pattern = (parts[1] as string).toLowerCase()
      if (!rules.has(pattern)) rules.set(pattern, parts[2] as string)
    }
  }
  return rules
}

/** Strips the optional `:port` off a resolver-rule target, handling `[v6]:port` bracket form. A bare IPv6 literal keeps all its colons, so only a single trailing colon is treated as a port. */
function mapTargetHost(target: string): string {
  const bracketed = /^\[([^\]]+)\]/.exec(target)
  if (bracketed) return bracketed[1] as string
  const colon = target.indexOf(':')
  if (colon !== -1 && target.indexOf(':', colon + 1) === -1) return target.slice(0, colon)
  return target
}

function isIpLiteral(host: string): boolean {
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(host) || parseIpv6Groups(host) !== null
}

/** Resolves a hostname to every address it answers with, so the policy can be applied to the addresses rather than to the name. Literals resolve to themselves; resolver-rule targets take precedence over real DNS because Chromium will obey them; everything else goes to dns.lookup with all:true so both A and AAAA answers are classified, not just the first one. Rejects rather than returning empty on failure -- callers fail closed. */
async function resolveHostAddresses(host: string, mapRules: Map<string, string>): Promise<string[]> {
  const bare = host.replace(/^\[/, '').replace(/\]$/, '').toLowerCase()
  if (isIpLiteral(bare)) return [bare]
  const mapped = mapRules.get(bare) ?? mapRules.get('*')
  if (mapped !== undefined) {
    const target = mapTargetHost(mapped)
    // `~NOTFOUND` and friends are Chromium's "make this fail to resolve" directives.
    if (target.startsWith('~')) throw new Error(`resolver rule maps it to ${target}`)
    if (isIpLiteral(target)) return [target]
    if (target.toLowerCase() !== bare) return resolveHostAddresses(target, mapRules)
  }
  const answers = await dns.lookup(bare, { all: true })
  return answers.map((a) => a.address)
}

const BLOCK_OPT_IN =
  'Set screenshot.block_private_targets = false in token-goat config to opt in for legitimate internal-service screenshots.'

/** The async half of the screenshot target policy: resolve the host, then apply the identical address ranges the synchronous literal check uses. Returns the resolved addresses alongside the verdict so an allowed host can be *pinned* to exactly what was validated. */
export async function resolveTargetForPolicy(
  rawUrl: string,
  mapRules: Map<string, string>,
): Promise<{ reason: string | null; host: string; addresses: string[] }> {
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    return { reason: `Invalid screenshot URL: ${redactUrlQuery(rawUrl)}`, host: '', addresses: [] }
  }
  const host = parsed.hostname
  let addresses: string[]
  try {
    addresses = await resolveHostAddresses(host, mapRules)
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err)
    // Fail closed: an unresolvable name must not be handed to the browser to resolve unchecked.
    return { reason: `Rejected screenshot target ${echoedValue(host)}: DNS resolution failed (${detail}). ${BLOCK_OPT_IN}`, host, addresses: [] }
  }
  if (addresses.length === 0) {
    return { reason: `Rejected screenshot target ${echoedValue(host)}: DNS returned no addresses. ${BLOCK_OPT_IN}`, host, addresses: [] }
  }
  const blocked = blockedAddressAmong(addresses)
  if (blocked !== null) {
    return {
      reason: `Rejected screenshot target ${echoedValue(host)} (resolves to ${blocked}, a loopback/link-local/private IP). ${BLOCK_OPT_IN}`,
      host,
      addresses,
    }
  }
  return { reason: null, host, addresses }
}

/** Rewrites the launch args so every validated host carries a `MAP host <validated address>` pin. Without this, Chromium performs its OWN lookup after our check and the answer can differ -- that gap between the two resolutions IS the DNS-rebinding attack. Caller-supplied rules are kept first so their patterns keep winning, and are never duplicated. */
function withPins(callerArgs: readonly string[], pins: ReadonlyMap<string, string>): string[] {
  if (pins.size === 0) return [...callerArgs]
  const clauses: string[] = []
  for (const arg of callerArgs) {
    if (arg.startsWith(HOST_RESOLVER_FLAG)) clauses.push(arg.slice(HOST_RESOLVER_FLAG.length))
  }
  for (const [host, addr] of pins) {
    clauses.push(`MAP ${host} ${addr.includes(':') ? `[${addr}]` : addr}`)
  }
  const rest = callerArgs.filter((a) => !a.startsWith(HOST_RESOLVER_FLAG))
  return [...rest, `${HOST_RESOLVER_FLAG}${clauses.join(',')}`]
}

function hostKey(rawUrl: string): string {
  try {
    return new URL(rawUrl).hostname.replace(/^\[/, '').replace(/\]$/, '').toLowerCase()
  } catch {
    return ''
  }
}

/** True when Chromium's resolver is already fixed for this host, so no second lookup can differ from the one that was validated: a literal address, one of our pins, or a caller rule. */
function isPinned(host: string, pins: ReadonlyMap<string, string>, mapRules: ReadonlyMap<string, string>): boolean {
  return isIpLiteral(host) || pins.has(host) || mapRules.has(host) || mapRules.has('*')
}

interface CaptureContext {
  puppeteer: PuppeteerModule
  executablePath: string
  launchArgs: string[]
  enforce: boolean
  mapRules: Map<string, string>
  pins: Map<string, string>
  opts: ScreenshotOptions | undefined
}

/** The address a response's socket reports, bracket-free, or null when there is none. */
function connectedAddress(res: PuppeteerResponse): string | null {
  let ip: string | undefined
  try {
    ip = res.remoteAddress().ip
  } catch {
    // No socket to judge (a cache hit, a data URL, a service worker): not a refusal.
    return null
  }
  const bare = (ip ?? '').replace(/^\[/, '').replace(/\]$/, '').trim()
  return bare === '' ? null : bare
}

/** The eight IPv6 groups of a dotted IPv4 address as its ::ffff: mapped form, or null when the text is not one. */
function mappedGroups(text: string): number[] | null {
  return parseIpv6Groups(/^\d{1,3}(\.\d{1,3}){3}$/.test(text) ? `::ffff:${text}` : text)
}

/** True when two addresses name one host; IPv6 compares by its eight groups, and an IPv4 address equals its ::ffff: mapped form. */
function sameAddress(a: string, b: string): boolean {
  const ga = parseIpv6Groups(a) ?? mappedGroups(a)
  const gb = parseIpv6Groups(b) ?? mappedGroups(b)
  if (ga !== null && gb !== null) return ga.every((v, i) => v === gb[i])
  return a.toLowerCase() === b.toLowerCase()
}

interface PeerCheck {
  onResponse(res: PuppeteerResponse): void
  refusal(): string | null
}

/** Judges the address each response connected to; responses before the main document's wait for it. */
function createPeerCheck(ctx: CaptureContext, mainFrame: unknown): PeerCheck {
  const held: Array<{ host: string; ip: string }> = []
  let mainAnswered = false
  let proxied = false
  let reason: string | null = null
  const judge = (host: string, ip: string): void => {
    if (proxied || reason !== null || !isBlockedIpAddress(ip)) return
    reason = `Rejected screenshot target ${echoedValue(host)} (connected to ${ip}, a loopback/link-local/private IP). ${BLOCK_OPT_IN}`
  }
  return {
    onResponse(res) {
      const req = res.request()
      const host = hostKey(res.url())
      const ip = connectedAddress(res)
      if (req.isNavigationRequest() && (mainFrame === undefined || req.frame?.() === mainFrame)) {
        mainAnswered = true
        const pin = ctx.pins.get(host)
        // A system proxy reports its own address for every response, so a main document off its pin means proxied.
        if (ip !== null && pin !== undefined && !sameAddress(ip, pin)) proxied = true
        for (const entry of held.splice(0)) judge(entry.host, entry.ip)
        return
      }
      if (ip === null || ctx.mapRules.has(host)) return
      if (mainAnswered) judge(host, ip)
      else held.push({ host, ip })
    },
    refusal: () => reason,
  }
}

/** Runs inside the page and every frame (a copy of its source is sent to Chrome), so it uses only browser globals. Replaces `WebSocket`, `Worker` and `SharedWorker` with stubs that open nothing and report a failed connection in a later task, and makes `navigator.serviceWorker.register` reject, so a page script that uses them keeps running. */
export function withdrawUninterceptedEgress(): void {
  const message = 'refused while screenshot.block_private_targets is on'
  const later = (fn: () => void): void => {
    setTimeout(fn, 0)
  }
  const plainEvent = (type: string, extra: Record<string, unknown>): Event => {
    const make = (): Event => (extra['code'] !== undefined && typeof CloseEvent === 'function' ? new CloseEvent(type, extra) : new Event(type))
    const event = make()
    for (const key of Object.keys(extra)) if (!(key in event)) Object.defineProperty(event, key, { value: extra[key] })
    return event
  }
  const fire = (target: EventTarget & Record<string, unknown>, type: string, extra: Record<string, unknown>): void => {
    const event = plainEvent(type, extra)
    const handler = target['on' + type]
    if (typeof handler === 'function') (handler as (e: Event) => void).call(target, event)
    target.dispatchEvent(event)
  }
  const defineStub = (name: string, value: unknown): void => {
    try {
      Object.defineProperty(window, name, { value, configurable: false, writable: false })
    } catch {
      // A non-configurable property stays; the launch-level checks still apply.
    }
  }
  class WebSocketStub extends EventTarget {
    static readonly CONNECTING = 0
    static readonly OPEN = 1
    static readonly CLOSING = 2
    static readonly CLOSED = 3
    readonly CONNECTING = 0
    readonly OPEN = 1
    readonly CLOSING = 2
    readonly CLOSED = 3
    readyState = 0
    bufferedAmount = 0
    extensions = ''
    protocol = ''
    binaryType = 'blob'
    onopen: unknown = null
    onerror: unknown = null
    onclose: unknown = null
    onmessage: unknown = null
    readonly url: string
    constructor(url: string | URL) {
      super()
      this.url = String(url)
      later(() => {
        this.readyState = 3
        fire(this as unknown as EventTarget & Record<string, unknown>, 'error', {})
        fire(this as unknown as EventTarget & Record<string, unknown>, 'close', { code: 1006, reason: '', wasClean: false })
      })
    }
    send(): void {}
    close(): void {}
  }
  class WorkerStub extends EventTarget {
    onerror: unknown = null
    onmessage: unknown = null
    onmessageerror: unknown = null
    readonly port = { postMessage(): void {}, start(): void {}, close(): void {}, onmessage: null }
    constructor() {
      super()
      later(() => fire(this as unknown as EventTarget & Record<string, unknown>, 'error', {}))
    }
    postMessage(): void {}
    terminate(): void {}
  }
  const refusal = (): Promise<never> => Promise.reject(new DOMException(`Service workers are ${message}`, 'SecurityError'))
  const serviceWorker = {
    controller: null,
    ready: new Promise<never>(() => {}),
    register: refusal,
    getRegistration: (): Promise<undefined> => Promise.resolve(undefined),
    getRegistrations: (): Promise<unknown[]> => Promise.resolve([]),
  }
  try {
    Object.defineProperty(Navigator.prototype, 'serviceWorker', { get: () => serviceWorker, configurable: true })
  } catch {
    // A non-configurable property stays; the launch-level checks still apply.
  }
  defineStub('WebSocket', WebSocketStub)
  defineStub('Worker', WorkerStub)
  defineStub('SharedWorker', WorkerStub)
}

/** One browser launch + navigation. Resolves to the captured bytes, or -- when the main frame tries to navigate to a host that is not yet pinned (a cross-host redirect) -- to that hop's URL, so the caller can validate and pin it and try again. */
/** The main document's HTTP status from a goto response, or undefined when the page has none (a file: page resolves to null) or the response is not the shape puppeteer returns. */
function httpStatusOf(response: unknown): number | undefined {
  if (typeof response !== 'object' || response === null) return undefined
  const read = (response as { status?: unknown }).status
  if (typeof read !== 'function') return undefined
  const code: unknown = read.call(response)
  return typeof code === 'number' && Number.isInteger(code) ? code : undefined
}

async function captureOnce(url: string, ctx: CaptureContext): Promise<{ buffer: Buffer; status?: number } | { redirectTo: string }> {
  // Puppeteer starts Chrome with --disable-popup-blocking, which lets a page open a window that request interception never sees; under enforcement the blocker stays on.
  const browser = await ctx.puppeteer.launch({
    headless: true,
    executablePath: ctx.executablePath,
    args: ctx.launchArgs,
    ...(ctx.enforce ? { ignoreDefaultArgs: ['--disable-popup-blocking'] } : {}),
  })
  try {
    const page = await browser.newPage()
    // WebSocket upgrades and service-worker fetches bypass request interception, so the page loses both rather than being judged by peer address.
    if (ctx.enforce) await page.evaluateOnNewDocument?.(withdrawUninterceptedEgress)
    await page.setViewport({ width: ctx.opts?.width ?? 1280, height: ctx.opts?.height ?? 800 })
    const mainFrame = typeof page.mainFrame === 'function' ? page.mainFrame() : undefined
    const peers = ctx.enforce ? createPeerCheck(ctx, mainFrame) : null
    if (peers !== null) page.on('response', (res) => peers.onResponse(res))
    const peerRefusal = (): string | null => peers?.refusal() ?? null

    // The pre-flight validation only sees the FIRST url; page.goto follows redirects, so `http://attacker.example/r` answering `302 Location: http://169.254.169.254/` would otherwise render cloud metadata. Request interception re-applies the identical policy -- now including the DNS-resolution half -- to every request the page makes: each redirect hop arrives as its own request event, and so does every sub-resource (image/script/iframe/XHR).
    //
    // data:/blob:/about: sub-resources are allowed through deliberately: they are page-local, cause no network egress, and aborting them would break rendering of legitimate inline images for no security gain.
    const navRefusal: { reason: string | null } = { reason: null }
    const hop: { url: string | null } = { url: null }
    await page.setRequestInterception(true)
    page.on('request', (req) => {
      void (async () => {
        try {
          const target = req.url()
          const isNav = req.isNavigationRequest()
          if (!isNav && /^(data|blob|about):/i.test(target)) {
            await req.continue()
            return
          }
          const refusal = screenshotUrlRefusal(target)
          if (refusal !== null) {
            // A blocked navigation (i.e. a redirect hop) fails the whole render: that page is the thing being captured. A blocked sub-resource is just dropped -- the rest of the page is still a legitimate capture, and one hostile <img> shouldn't deny the user a screenshot. Only the first navigation refusal is kept; it diverted the render.
            if (isNav && navRefusal.reason === null) navRefusal.reason = refusal
            await req.abort()
            return
          }
          if (ctx.enforce) {
            const host = hostKey(target)
            const isMainFrame = isNav && (mainFrame === undefined || req.frame?.() === mainFrame)
            // A main-frame hop to an unpinned host is bounced back to the caller rather than continued: continuing would let Chromium resolve it independently of our check, which is exactly the rebinding gap. The retry re-launches with it pinned.
            if (isMainFrame && !isPinned(host, ctx.pins, ctx.mapRules)) {
              if (hop.url === null) hop.url = target
              await req.abort()
              return
            }
            const verdict = await resolveTargetForPolicy(target, ctx.mapRules)
            if (verdict.reason !== null) {
              if (isNav && navRefusal.reason === null) navRefusal.reason = verdict.reason
              await req.abort()
              return
            }
          }
          await req.continue()
        } catch {
          // The request was already handled or the page went away mid-decision; nothing to do.
        }
      })()
    })

    let navResponse: unknown = null
    try {
      navResponse = await page.goto(url, { waitUntil: 'networkidle2', timeout: 60_000 })
    } catch (err) {
      const refused = peerRefusal()
      if (refused !== null) throw new Error(refused, { cause: err })
      if (hop.url !== null) return { redirectTo: hop.url }
      // An aborted main-frame navigation surfaces as a generic net::ERR_FAILED, which would hide why it failed -- report the policy refusal instead.
      if (navRefusal.reason !== null) throw new Error(navRefusal.reason, { cause: err })
      throw err
    }
    // A connection refusal outranks a redirect: a retry would drop the refused responses with this launch.
    const refusedAfterLoad = peerRefusal()
    if (refusedAfterLoad !== null) throw new Error(refusedAfterLoad)
    if (hop.url !== null) return { redirectTo: hop.url }
    // A blocked redirect can also resolve without rejecting (the browser lands on an error page), so refuse on any recorded navigation refusal rather than trusting goto's outcome alone.
    if (navRefusal.reason !== null) throw new Error(navRefusal.reason)
    const status = httpStatusOf(navResponse)
    const buffer = await page.screenshot({ type: 'png', fullPage: ctx.opts?.fullPage ?? false })
    return status !== undefined && status >= 400 ? { buffer, status } : { buffer }
  } finally {
    await browser.close()
  }
}

export async function takeScreenshot(url: string, destPath: string, opts?: ScreenshotOptions): Promise<ScreenshotResult> {
  validateScreenshotUrl(url)
  if (loadConfig().network.offline) {
    throw new Error(`Offline mode is on (network.offline): refusing to navigate to ${redactUrlQuery(url)}`)
  }
  const puppeteer = await loadPuppeteer()
  if (!puppeteer) {
    throw new Error('puppeteer-core is not installed; run `npm install puppeteer-core` to enable screenshot')
  }

  const executablePath = resolveBrowserExecutablePath(opts?.executablePath)
  if (!executablePath) {
    throw new Error(
      'No Chrome/Chromium executable found. Set screenshot.chrome_path in token-goat config, pass ' +
        '--executable-path, or set TOKEN_GOAT_CHROME_PATH. A Playwright Chrome-for-Testing cache ' +
        '(e.g. %LOCALAPPDATA%\\ms-playwright\\chromium-<version>\\chrome-win64\\chrome.exe on Windows) is also detected automatically.',
    )
  }

  const callerArgs = opts?.extraLaunchArgs ?? []
  const mapRules = parseHostResolverMap(callerArgs)
  const enforce = loadConfig().screenshot.block_private_targets
  const pins = new Map<string, string>()
  let targetUrl = url
  let buffer: Buffer | null = null
  let status: number | undefined
  for (let attempt = 0; attempt < MAX_PIN_HOPS; attempt++) {
    if (enforce) {
      // Resolve the name, refuse on any private answer, then PIN the surviving address into Chromium's resolver. Validating a lookup and letting Chromium run its own is the rebinding hole; the pin makes the validated address the connected address.
      const verdict = await resolveTargetForPolicy(targetUrl, mapRules)
      if (verdict.reason !== null) throw new Error(verdict.reason)
      const host = hostKey(targetUrl)
      if (!isPinned(host, pins, mapRules)) pins.set(host, verdict.addresses[0] as string)
    }
    const ctx: CaptureContext = {
      puppeteer,
      executablePath,
      launchArgs: withPins(callerArgs, pins),
      enforce,
      mapRules,
      pins,
      opts,
    }
    const outcome = await captureOnce(targetUrl, ctx)
    if ('buffer' in outcome) {
      buffer = outcome.buffer
      status = outcome.status
      break
    }
    targetUrl = outcome.redirectTo
  }
  if (buffer === null) {
    throw new Error(
      `Screenshot abandoned after ${MAX_PIN_HOPS} cross-host redirect hops (last: ${redactUrlQuery(targetUrl)})`,
    )
  }
  const shrunk = await shrinkImage(buffer)
  const finalBuffer = shrunk?.data ?? buffer
  // shrinkImage may re-encode the PNG capture to JPEG/WebP when it exceeds the shrink threshold; writing those bytes under the originally-requested (e.g. `.png`) extension would silently mislabel the file's actual format. Rename the destination extension to match the real output format and report the actual saved path.
  const finalPath = withExtension(destPath, shrunk ? shrunk.format : 'png')
  // Refuse a corrected name that is an existing file the caller did not name; the same name stays allowed.
  if (finalPath !== destPath && fs.existsSync(finalPath)) {
    throw new Error(`screenshot: ${echoedValue(finalPath)} already exists; the captured image would overwrite it. Pass a destination with the ${path.extname(finalPath)} extension to choose another name.`)
  }
  atomicWriteBytes(finalPath, finalBuffer)
  return { path: finalPath, originalBytes: buffer.length, finalBytes: finalBuffer.length, ...(status !== undefined ? { status } : {}) }
}
