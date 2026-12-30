/** OCR — extract text from text-heavy images (screenshots of a terminal, a stack trace, a table, an editor, a doc page) instead of paying vision tokens to reconstruct their pixels. `tesseract.js` is the only realistic offline-capable OCR engine for a Node CLI with no guaranteed network at runtime: it is pure JS/WASM (no native binary to cross-compile, unlike a Tesseract C++ binding), and its one genuinely network-dependent piece — the `eng.traineddata` language model (5.2 MB, ~2.9 MB gzipped in transit) — is fetched once and then cached under `tokenGoatHome()`, so every read after the first works fully offline. It is registered as `optionalDependencies` and added to `esbuild.config.mjs`'s `EXTERNAL_NATIVE_DEPS` (see that file's comment) so an install that skips optional deps degrades gracefully instead of breaking the build. The one thing that makes this module unusually shaped: `tesseract.js` v6's Node worker does NOT reliably surface load failures as a rejected promise. Verified directly against this package/Node version: pointing `createWorker` at an unreadable local `langPath` throws an uncaught exception from inside the worker's internal `worker_threads` message handler (bypassing any surrounding try/catch — Node's `Worker` is an `EventEmitter`, and tesseract.js's `worker.onerror = ...` assignment is not the same as `worker.on('error', ...)`, so the default "unhandled error event" throw applies); pointing it at an unreachable network host (an offline machine with no cached model) instead makes `createWorker`'s returned promise hang forever, settling neither way. Either failure mode would violate this hook's "must fail open, never blocks a Read" contract if `createWorker` were called in-process — a crash kills the whole hook invocation, and a hang is worse: `main.ts` deliberately never calls `process.exit()` (so buffered stdout flushes cleanly on Windows pipes), so a hung promise here would hang the entire CLI process forever. The fix is process isolation, not a try/catch: {@link ocrImage} spawns a short-lived Node child process to do the actual `tesseract.js` work, talks to it over stdin/stdout, and enforces its own hard kill-timeout from the parent. However the child misbehaves — crash, hang, garbage output — the parent's timeout guarantees a `SIGKILL` and a `null` result, never a hang or a crash in the process the hook actually runs in. */

import { spawnOwned, type OwnedChild } from './process_tree.js'
import { createHash } from 'node:crypto'
import * as fs from 'node:fs'
import { createRequire } from 'node:module'
import * as path from 'node:path'

import { loadConfig } from './config.js'
import { tokenGoatHome } from './disk_cache.js'
import { fenceUntrustedOcrText } from './injection_scan.js'
import { DEFAULT_OCR_LANG, isSupportedOcrLang, resolveOcrLangs, type SupportedOcrLang } from './ocr_languages.js'
import { SUPPORTED_OCR_LANGS, getOcrLangSpec, type OcrLangSpec } from './ocr_hashes.js'
import { ensureDirSync } from './util.js'

// limit: unzipped model cap; largest pinned nld is 6065224 bytes. revisit-when: a pinned language exceeds it
const OCR_LANG_MAX_UNZIPPED_BYTES = 6065224

export { DEFAULT_OCR_LANG, SUPPORTED_OCR_LANGS, getOcrLangSpec, isSupportedOcrLang, resolveOcrLangs, type OcrLangSpec, type SupportedOcrLang }

/** Result of a successful OCR pass. `confidence` is Tesseract's own 0-100 mean-word-confidence score. */
export interface OcrResult {
  readonly text: string
  readonly confidence: number
}

/** Hard ceiling on the whole spawn-recognize-parse round trip, including a cold-cache language-model download. Bounded low enough that an offline machine with no cached model doesn't stall a Read for long, high enough that a real download over a slow link usually completes. Overridable for tests exercising the timeout path itself, which would otherwise have to burn the real 12s per case. */
let _ocrTimeoutMs = 12_000

/** How long past the parent's own timeout the OCR child waits before it ends itself. */
const OCR_CHILD_GRACE_MS = 5_000

/** Extra time allowed on top of {@link _ocrTimeoutMs} only while the language model is not cached yet, so the first download is not charged to the recognition limit. */
const OCR_DOWNLOAD_TIMEOUT_MS = 30_000
let _ocrDownloadTimeoutMs = OCR_DOWNLOAD_TIMEOUT_MS

let _ocrTimedOutPart: 'download' | 'recognition' | null = null

/** Which part of the last OCR ran out of time: the first-run model download or the recognition itself; null when nothing timed out. */
export function ocrTimedOutPart(): 'download' | 'recognition' | null {
  return _ocrTimedOutPart
}

/** Test seam for {@link _ocrTimeoutMs}; it also drops the download allowance to zero so a test that sets the whole budget keeps that budget. */
export function setOcrTimeoutForTesting(ms: number | undefined): void {
  _ocrTimeoutMs = ms ?? 12_000
  _ocrDownloadTimeoutMs = ms === undefined ? OCR_DOWNLOAD_TIMEOUT_MS : 0
}

/** Test seam for the download allowance; call it after {@link setOcrTimeoutForTesting}. */
export function setOcrDownloadTimeoutForTesting(ms: number): void {
  _ocrDownloadTimeoutMs = ms
}

/** Resolves all active OCR languages. English ('eng') is always included, plus any configured or requested additions. */
export function getActiveOcrLangs(lang?: string): SupportedOcrLang[] {
  if (typeof lang === 'string' && lang.trim()) {
    return resolveOcrLangs(lang)
  }
  try {
    const configured = loadConfig().image_shrink?.ocr_lang
    if (typeof configured === 'string' && configured.trim()) {
      return resolveOcrLangs(configured)
    }
  } catch {
    // Fall back to default if config cannot be loaded
  }
  return [DEFAULT_OCR_LANG]
}

/** Resolve the effective OCR language string (e.g. 'eng' or 'eng+fra'). */
export function resolveOcrLang(lang?: string): string {
  return getActiveOcrLangs(lang).join('+')
}

/** The default file tesseract.js writes into its cache directory for the default language. Cached under `tokenGoatHome()` so installs share one download and it survives across CLI invocations, each hook event normally being its own short-lived process. */
export const OCR_LANG_FILE = `${DEFAULT_OCR_LANG}.traineddata`

/** Where the language model is fetched from, pinned to an immutable npm version. tesseract.js's own default is `https://cdn.jsdelivr.net/npm/@tesseract.js-data/eng/4.0.0_best_int` (`worker-script/index.js`, the `lstmOnly` branch this module takes by passing OEM 1). That URL looks pinned and is not: jsDelivr's npm route is `/npm/<package>[@<version>]/<path>`, the default carries no `@<version>`, so the package resolves to whatever `latest` points at and `4.0.0_best_int` is a directory inside it. Any future publish of `@tesseract.js-data/eng` therefore changes the bytes every token-goat install downloads, with no lockfile entry to notice it, because this is an HTTP fetch rather than a dependency. Naming the version closes that. */
export const OCR_LANG_PATH = getOcrLangSpec('eng').langPath

/** SHA-256 of the decompressed `eng.traineddata` that {@link OCR_LANG_PATH} serves. tesseract.js downloads `eng.traineddata.gz`, gunzips it, and writes the decompressed bytes to the cache directory, so this is the hash of the cached file rather than of the download. Provenance: CAPTURE, computed from `npm pack @tesseract.js-data/eng@1.0.0` rather than from the CDN. Deriving the expected value from the registry and checking it against what the CDN serves means the two channels have to agree; taking it from the CDN would only prove the CDN agrees with itself. */
export const OCR_LANG_SHA256 = getOcrLangSpec('eng').sha256

/** Verification outcome for the cached language model. `absent` is the ordinary cold-cache state, not a failure. */
export type OcrLangCacheState = 'ok' | 'absent' | 'mismatch' | 'unreadable'

/** Hash the cached language model against its pinned SHA-256 digest in {@link SUPPORTED_OCR_LANGS}. tesseract.js performs no integrity check of any kind on this artifact: a grep of the installed package for `createHash`, `integrity`, `sha256` or `sha512` matches nothing. So the check has to live here, on the cache directory this module already owns and passes in as `cachePath`. */
export function verifyOcrLangCache(lang?: string): OcrLangCacheState {
  const activeLangs = getActiveOcrLangs(lang)
  let anyAbsent = false
  for (const l of activeLangs) {
    const spec = getOcrLangSpec(l)
    const file = path.join(ocrCacheDir(), `${l}.traineddata`)
    try {
      if (!fs.existsSync(file)) {
        anyAbsent = true
        continue
      }
      const bytes = fs.readFileSync(file)
      if (createHash('sha256').update(bytes).digest('hex') !== spec.sha256) {
        return 'mismatch'
      }
    } catch {
      return 'unreadable'
    }
  }
  return anyAbsent ? 'absent' : 'ok'
}

/** Delete a language model that failed verification, so the next call starts from a cold cache and re-downloads from the pinned URL. Quarantining rather than retrying in-process keeps the failure path free of retry logic: one call refuses, the next one is a normal cold start. */
export function quarantineOcrLangCache(lang?: string): void {
  const activeLangs = getActiveOcrLangs(lang)
  for (const l of activeLangs) {
    const spec = getOcrLangSpec(l)
    const file = path.join(ocrCacheDir(), `${l}.traineddata`)
    try {
      if (fs.existsSync(file)) {
        const bytes = fs.readFileSync(file)
        if (createHash('sha256').update(bytes).digest('hex') !== spec.sha256) {
          fs.rmSync(file, { force: true })
        }
      }
    } catch {
      // Best effort. A cache we cannot delete is still one we refuse to use, because the sticky flag below is what gates the next call, not the file's absence.
    }
  }
}

/** Set once a cached model fails verification, so the rest of this process declines OCR rather than re-hashing a file it has already rejected. */
let _ocrIntegrityFailed = false

/** Did OCR decline because the cached language model failed its hash check? Callers use this to tell an integrity refusal apart from the other reasons {@link ocrImage} returns null, which otherwise all look identical and would be reported as a missing dependency. */
export function ocrIntegrityFailed(): boolean {
  return _ocrIntegrityFailed
}

/** tesseract.js downloads its language data from a CDN on a cold cache and offers no option to forbid that, so offline mode checks the cache itself: a machine that already has the file still does OCR, and one that does not declines instead of reaching cdn.jsdelivr.net. */
export function ocrBlockedOffline(lang?: string): boolean {
  if (!loadConfig().network.offline) return false
  return verifyOcrLangCache(lang) === 'absent'
}

function ocrCacheDir(): string {
  return path.join(tokenGoatHome(), 'ocr-cache')
}

/** Create the model cache directory if it is missing. Best effort: a cache we cannot create costs a re-download per call, which is the pre-existing behaviour, so it must not fail the OCR itself. */
function ensureOcrCacheDir(): void {
  try {
    ensureDirSync(ocrCacheDir())
  } catch {
    // Read-only or otherwise unwritable home. tesseract.js will skip its cache write the same way.
  }
}

const _require = createRequire(import.meta.url)

/** `undefined` until first resolved; `null` once resolution fails (dep skipped/broken). Resolved once because availability does not change within a process — mirrors `image_shrink.ts`'s `_sharpCache` pattern. */
let _tesseractEntryPath: string | null | undefined

/** Resolve `tesseract.js`'s real entry file path via Node's own module resolution — from `dist/token-goat.mjs`'s location, this walks up to token-goat's own `node_modules`, exactly like the bare `import('tesseract.js')` other lazy-loaders in this codebase use, but resolves synchronously to a path the spawned child process can `require()` directly (see the module doc comment for why the child never inherits token-goat's own working directory or module graph). */
function resolveTesseractEntry(): string | null {
  if (_tesseractEntryPath !== undefined) return _tesseractEntryPath
  try {
    _tesseractEntryPath = _require.resolve('tesseract.js')
  } catch {
    _tesseractEntryPath = null
  }
  return _tesseractEntryPath
}

/** Is the OCR engine itself present? A null OCR result means "tesseract.js is not installed" only when this is false; when it is true, a null result is the engine running and producing nothing for this input (an unreadable image, a timeout, an offline model fetch) -- a different answer the caller must not report as a missing dependency. */
export function isOcrEngineAvailable(): boolean {
  return resolveTesseractEntry() !== null
}

/** Test seam: lets tests substitute a fake resolved entry path (e.g. pointing at a stub module) without needing the real `tesseract.js` package installed, or force "unavailable" by passing null. */
export function setTesseractEntryForTesting(entryPath: string | null | undefined): void {
  _tesseractEntryPath = entryPath
}

/** Once a spawn/timeout failure is observed, OCR is treated as unavailable for the rest of this process — avoids re-paying the full timeout on every subsequent image in a process that reads several (e.g. `hook_lib.ts`'s in-process bridges, or a batch of Reads relayed through one process). A normal per-image recognition failure (exit code 1, bad image) does NOT set this — only a broken subprocess boundary itself does. */
let _ocrUnavailableThisProcess = false

/** Test seam to reset the sticky-disable flag between test cases. */
export function resetOcrStateForTesting(): void {
  _ocrUnavailableThisProcess = false
  _ocrIntegrityFailed = false
  _tesseractEntryPath = undefined
  _ocrTimeoutMs = 12_000
  _ocrDownloadTimeoutMs = OCR_DOWNLOAD_TIMEOUT_MS
  _ocrTimedOutPart = null
}

/** Inline child-process script: loads `tesseract.js` from the resolved absolute entry path (never a bare specifier — the child's own module resolution starts from `process.cwd()`, which for a globally installed CLI is the caller's project directory, not token-goat's install dir), reads the image bytes from stdin, OCRs them, and prints a one-line JSON result to stdout. `errorHandler: () => {}` swallows tesseract.js's internal "load failed" event so it does not throw inside the worker's message handler (see module doc comment) — the parent's timeout is what actually bounds a load failure, not this handler. */
export function buildChildScript(entryPath: string, cacheDir: string, lang?: string, timeoutMs: number = _ocrTimeoutMs): string {
  const activeLangs = getActiveOcrLangs(lang)
  const activeLangString = activeLangs.join('+')
  // The worker fetches only English itself; opt-in models are cached from their own pinned paths before it starts.
  const spec = getOcrLangSpec(DEFAULT_OCR_LANG)
  return [
    // Death condition for the case no parent handler can run (the parent was killed outright): the child ends itself shortly after the parent's own timeout would have, and the unref'd timer never keeps a finished child alive.
    `setTimeout(() => process.exit(1), ${Math.max(1, Math.trunc(timeoutMs)) + OCR_CHILD_GRACE_MS}).unref();`,
    `const { createWorker } = require(${JSON.stringify(entryPath)});`,
    'const chunks = [];',
    "process.stdin.on('data', (c) => chunks.push(c));",
    "process.stdin.on('end', async () => {",
    '  try {',
    '    const buf = Buffer.concat(chunks);',
    `    const worker = await createWorker(${JSON.stringify(activeLangString)}, 1, { cachePath: ${JSON.stringify(cacheDir)}, langPath: ${JSON.stringify(spec.langPath)}, errorHandler: () => {} });`,
    '    const { data } = await worker.recognize(buf);',
    "    process.stdout.write(JSON.stringify({ text: data.text || '', confidence: data.confidence || 0 }));",
    '    await worker.terminate();',
    '    process.exit(0);',
    '  } catch (e) {',
    '    process.exit(1);',
    '  }',
    '});',
  ].join('\n')
}

/** Write the verified model to a temp file in the same folder and rename it in, so a crash or a full disk mid-write never leaves a half-written model at the path the cache check trusts. */
function writeFileAtomic(file: string, bytes: Buffer): void {
  const tmp = `${file}.${process.pid}.tmp`
  try {
    fs.writeFileSync(tmp, bytes)
    fs.renameSync(tmp, file)
  } catch (err) {
    fs.rmSync(tmp, { force: true })
    throw err
  }
}

/** OCR an image buffer in an isolated child process. Returns `null` on any failure — dep unavailable, spawn error, timeout, non-zero exit, or unparsable output — never throws. */
export async function ocrImage(input: Buffer, lang?: string): Promise<OcrResult | null> {
  if (_ocrUnavailableThisProcess) return null

  const activeLangs = getActiveOcrLangs(lang)
  const entryPath = resolveTesseractEntry()
  if (entryPath === null) return null

  if (ocrBlockedOffline(lang)) return null

  if (_ocrIntegrityFailed) return null

  // A warm cache is verified before the model is ever handed to the parser, which is the common case once the first OCR of the install has run. A cold cache cannot be: the file does not exist until tesseract.js downloads it, so that first pass is verified after the fact below, which guards the returned text and every later call rather than that one parse.
  const cacheState = verifyOcrLangCache(lang)
  if (cacheState === 'mismatch') {
    _ocrIntegrityFailed = true
    quarantineOcrLangCache(lang)
    return null
  }
  // A model that is not cached yet is downloaded inside the child, so that run gets the download allowance on top of the recognition limit.
  const budgetMs = cacheState === 'ok' ? _ocrTimeoutMs : _ocrTimeoutMs + _ocrDownloadTimeoutMs
  _ocrTimedOutPart = null

  // Pre-download and verify any additional non-English languages that are absent from cache. English is handled by Tesseract.js directly (or already cached), but additional languages need their respective pinned CDN packages fetched and verified into cacheDir before worker init.
  for (const l of activeLangs) {
    if (l !== DEFAULT_OCR_LANG) {
      const file = path.join(ocrCacheDir(), `${l}.traineddata`)
      if (!fs.existsSync(file)) {
        if (loadConfig().network.offline) return null
        try {
          // The deadline covers the headers and the body read, so a server that stalls mid-download ends the call instead of holding the Read. The model is not cached, so it gets the download allowance on top of the recognition limit, as the first English run does.
          const res = await fetch(getOcrLangSpec(l).langPath + `/${l}.traineddata.gz`, { signal: AbortSignal.timeout(_ocrTimeoutMs + _ocrDownloadTimeoutMs) })
          if (!res.ok) return null
          const gz = Buffer.from(await res.arrayBuffer())
          const unzipped = (await import('node:zlib')).gunzipSync(gz, { maxOutputLength: OCR_LANG_MAX_UNZIPPED_BYTES })
          if (createHash('sha256').update(unzipped).digest('hex') !== getOcrLangSpec(l).sha256) {
            _ocrIntegrityFailed = true
            return null
          }
          ensureOcrCacheDir()
          writeFileAtomic(file, unzipped)
        } catch (err) {
          // An over-cap payload is treated like a bad hash: the pinned bytes cannot be this file.
          if ((err as { code?: unknown } | null)?.code === 'ERR_BUFFER_TOO_LARGE') _ocrIntegrityFailed = true
          // The deadline above ends the fetch with a TimeoutError, which is the download running out, not the recognition.
          if ((err as { name?: unknown } | null)?.name === 'TimeoutError') _ocrTimedOutPart = 'download'
          return null
        }
      }
    }
  }

  return new Promise<OcrResult | null>((resolve) => {
    let settled = false
    let owned: OwnedChild
    try {
      // tesseract.js swallows a failed cache write, so an absent directory does not fail the OCR -- it silently re-downloads the ~2.9 MB language model on every single call, and leaves the warm-cache verification above with nothing to verify. Nothing else creates this directory.
      ensureOcrCacheDir()
      // Owned: the child (and any process it starts) is ended on the timeout, when this process exits, and on INT/TERM/HUP, and it ends itself if this process is killed outright (see buildChildScript).
      owned = spawnOwned(process.execPath, ['-e', buildChildScript(entryPath, ocrCacheDir(), lang, budgetMs)], {
        stdio: ['pipe', 'pipe', 'ignore'],
      })
    } catch {
      _ocrUnavailableThisProcess = true
      resolve(null)
      return
    }
    const child = owned.child

    const chunks: Buffer[] = []

    const finish = (result: OcrResult | null, subprocessBroken: boolean): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (subprocessBroken) _ocrUnavailableThisProcess = true
      try {
        owned.kill()
      } catch {
        // Already exited; nothing to clean up.
      }
      resolve(result)
    }

    // See module doc comment: a load failure inside tesseract.js can hang the child's own createWorker promise forever rather than reject it, so this timeout — not a rejection handler — is what guarantees the parent (and thus the hook process) never blocks.
    const timer = setTimeout(() => {
      _ocrTimedOutPart = cacheState === 'ok' ? 'recognition' : 'download'
      finish(null, true)
    }, budgetMs)

    child.stdout?.on('data', (c: Buffer) => chunks.push(c))
    child.on('error', () => finish(null, true))
    child.on('close', (code) => {
      if (code !== 0) {
        finish(null, false)
        return
      }
      // The child has run, so a cold cache is now populated. Verify before the text it produced is allowed out: a model that fails its hash is one whose output nothing should trust, and leaving it cached would let every later call use it without a download to re-check.
      if (verifyOcrLangCache(lang) === 'mismatch') {
        _ocrIntegrityFailed = true
        quarantineOcrLangCache(lang)
        finish(null, false)
        return
      }
      try {
        const raw: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'))
        const parsed = raw as { text?: unknown; confidence?: unknown }
        const text = typeof parsed.text === 'string' ? parsed.text.trim() : ''
        const confidence = typeof parsed.confidence === 'number' ? parsed.confidence : 0
        finish({ text, confidence }, false)
      } catch {
        finish(null, false)
      }
    })

    // A child that exits before it reads leaves this write with EPIPE or EOF, and a stream error nobody listens for is thrown as an uncaught exception. The exit itself is what decides the result, through the close handler above.
    child.stdin?.on('error', () => {})
    try {
      child.stdin?.end(input)
    } catch {
      finish(null, false)
    }
  })
}

/** Heuristic for "is this OCR result evidence of a text-heavy image" — requires both a confident recognition (Tesseract's own score, not a separate pixel-based classifier) and a non-trivial amount of extracted text. Confidence alone is not enough: a photo with one crisp word on a sign or logo can still score high confidence on that one word while the rest of the frame is pixels, so `minChars` guards against a short high-confidence fragment being mistaken for a genuinely text-heavy image. */
export function isTextHeavy(result: OcrResult, minConfidence: number, minChars = 40): boolean {
  return result.confidence >= minConfidence && result.text.length >= minChars
}

/** Build the human-readable OCR summary + extracted text, mirroring `image_shrink.ts`'s `formatShrinkSummary` convention: one savings-style line, then the payload the model actually reads. This REPLACES the image entirely (no data URL) rather than supplementing it — the whole point is to avoid paying vision tokens for pixels the model would only use to reconstruct this same text. */
export function formatOcrSummary(result: OcrResult, subject: string, originalBytes: number): string {
  const kb = Math.round(originalBytes / 1024)
  const summary =
    `token-goat OCR'd ${subject} instead of shrinking it: text-heavy image detected ` +
    `(${Math.round(result.confidence)}% confidence), extracted ${result.text.length} chars ` +
    `of text from ${kb}kb of pixels.`
  return `${summary}\n\n${fenceUntrustedOcrText(result.text)}`
}
