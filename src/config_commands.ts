/** D3 commands: config, project, compact-doc, fetch-image, history. config  <list|get|set|validate> [key] [value] [--json] project <list|exclude|prune>   [path]         [--json] compact-doc <path> [--heading H] [--json] fetch-image <url>  [--out path]  [--json] history [--limit N] [--json] */

import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { isDeepStrictEqual } from 'node:util'

import { parse } from 'smol-toml'

import { readConfigSource, loadConfig, loadPersistedConfig, saveConfig, invalidateConfigCache, defaultConfig, CONFIG_KEY_ENV_OVERRIDES, validateNumericField, validateEnumField, getLastConfigParseError, getProjectConfigInfo, readConfigToml, readConfigText, configKeyForm, resolveConfigKeyLayer, buildPersistedConfig, globalValueRejection, LINE_SPLIT_LIST_KEYS, HOME_ROOT_RE, FOLDER_LIST_KEYS, nonAbsoluteFolderEntries } from './config.js'
import { envStrList } from './env.js'
import type { ConfigKeyLayer } from './config.js'
import { redactReadJson, redactReadText } from './fence_cap.js'
import { compactDoc, compactPathFor, isCompactFresh, readCompactBody, buildExtractiveCompact, writeCompact } from './doc_compact.js'
import { redactSecrets } from './secret_redact.js'
import { isImagePath, probeAnyMeta, shrinkImage } from './image_shrink.js'
import { findProject } from './project.js'
import { findFilesUnderBlockedRoot, findSystemTempFiles, pruneBlockedRoot, pruneSystemTempFiles, sweepKnownRoots } from './index_prune.js'
import { collectNewestBlobs } from './disk_cache.js'
import { BASH_OUTPUT_SUBDIR, isMcpWriteMarker } from './bash_output_cache.js'
import { WEB_OUTPUT_SUBDIR } from './web_cache.js'
import { redactUrlQuery, ensureDirSync, LOCK_WAIT_MS_HARDENED, withFileLock, sleepSync, withExtension, atomicWriteBytes, requireNonNegativeStrictInt, requirePositiveStrictInt, foldPath, extractErrorMessage, cappedSourceBytesSaved, countNoun, decodeSource, safeSlice } from './util.js'
import { displaySafeText, normalizePath, displaySafeJson } from './paths.js'
import { configPath } from './constants.js'
import { PROJECT_LOCKED_SECTIONS, PROJECT_LOCKED_KEYS } from './config_project.js'
import { RETIRED_CONFIG_KEYS } from './config_defaults.js'
import { performHttpFetch } from './webfetch.js'
import { recordStat, savedTokensFromBytes } from './stats.js'
import { emit, emitErr } from './emit.js'
import { CliError } from './command_error.js'
import { levenshteinDistance } from './util_suggest.js'
import { echoedValue, quotedArg } from './hint_suggestion_guard.js'
import { assertReadAllowed } from './read_deny.js'

type PersistedConfig = Parameters<typeof saveConfig>[0]

const WINDOWS_PATH = /^(?:[A-Za-z]:|[\\/]{2}[^\\/])/

/** Where a disk is mounted on Linux, WSL and macOS: a folder under one is missing when its disk is away, whatever its parent says. */
const MOUNT_PLACES = ['/mnt', '/media', '/run/media', '/volumes']

/** Whether a blocked root is gone for good. A Windows root missing while its drive is present was deleted; a root whose drive is missing too may sit on an unplugged drive. Elsewhere the filesystem root is always there, so a root counts as gone only when its parent folder exists and it lies under no mount place (/mnt, /media, /run/media, /Volumes), where an unmounted disk looks the same. Pruning an exclusion that still matters would let its private files in after the next mount, so every doubt keeps it. `exists` is injectable so these cases run without a real unplugged drive. */
export function isStaleBlockedRoot(root: string, exists: (p: string) => boolean = (p) => fs.existsSync(p)): boolean {
  try {
    if (exists(root)) return false
    if (WINDOWS_PATH.test(root)) return exists(path.win32.parse(root).root)
    const folded = root.replace(/\/+/g, '/').toLowerCase()
    if (MOUNT_PLACES.some((m) => folded.startsWith(`${m}/`))) return false
    const parent = path.posix.dirname(root)
    return parent !== root && exists(parent)
  } catch {
    return false
  }
}

function splitBlockedRoots(roots: readonly string[]): { before: string[]; remaining: string[]; stale: string[]; kept: string[] } {
  const stale = roots.filter((r) => isStaleBlockedRoot(r))
  const remaining = roots.filter((r) => !stale.includes(r))
  const kept = remaining.filter((r) => { try { return !fs.existsSync(r) } catch { return false } })
  return { before: [...roots], remaining, stale, kept }
}

/** Names each exclusion `project prune` kept although its folder is missing, why, and the command that drops it by hand. */
function emitKeptRoots(kept: readonly string[], remaining: readonly string[]): void {
  for (const r of kept) {
    const others = remaining.filter((x) => x !== r)
    emit(`  kept: ${displaySafeText(r)} (not found, but its disk may be away, so its exclusion stays)`)
    emit(`    to drop it, run: token-goat config set worker.blocked_roots ${quotedArg(displaySafeJson(others, 0))}`)
  }
}

/** Copies an unparsed config.toml to the first `.bak`, `.bak.1`, ... suffix no earlier backup holds, so a second corrupt file never overwrites the first backup. Returns the suffix, or null when no copy could be made. */
function backupUnparsedConfig(): string | null {
  const src = configPath()
  for (let n = 0; ; n++) {
    const suffix = n === 0 ? '.bak' : `.bak.${n}`
    try {
      fs.copyFileSync(src, `${src}${suffix}`, fs.constants.COPYFILE_EXCL)
      return suffix
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') return null
    }
  }
}

/** The one load, lock, backup, warning and save path for a `config.toml` writer. `mutate` edits the persisted config and says whether it changed; nothing is written unless it did. An unparsed file is copied aside first. With `refuseUnparsed`, or when no copy could be made, the command stops there and the file stays as it is; otherwise the save goes ahead from defaults after a warning, as `config set` always has. */
export function mutatePersistedConfig<T>(
  opts: { label: string; explicitKeys?: readonly string[]; refuseUnparsed: boolean },
  mutate: (cfg: PersistedConfig) => { changed: boolean; result: T },
): T {
  const configDir = path.dirname(configPath())
  // Must exist before the lock file itself can be created (writeFileSync 'wx' throws ENOENT, not EEXIST, against a missing directory -- withFileLock treats that as "can't lock at all" and silently falls back to running unprotected, defeating the lock entirely on a machine that has never run a config writer before).
  ensureDirSync(configDir)
  const lockPath = path.join(configDir, '.config.lock')
  const applyUnderLock = (): { changed: boolean; result: T } => {
    const cfg = loadPersistedConfig()
    // loadPersistedConfig() falls back to defaults on a parse failure exactly like it does for a missing file, so a save here would replace a corrupt-but-possibly-hand-edited config.toml with defaults plus this one change. Copy the original aside first, and refuse outright when the command asked for that.
    const parseErr = getLastConfigParseError()
    if (parseErr !== null) {
      // A file that could not be read is unknown, not corrupt: nothing is copied aside or rewritten from defaults.
      const readError = readConfigText(configPath()).readError
      if (readError !== null) {
        throw new CliError(`${displaySafeText(opts.label)}: config.toml (${displaySafeText(configPath())}) could not be read (${displaySafeText(readError)}), so the original could not be copied aside and was not rewritten. Nothing was changed. Close whatever holds it, then run this again.`)
      }
      const suffix = backupUnparsedConfig()
      const where = suffix === null ? 'the original could not be copied aside' : `the original is backed up next to it as config.toml${suffix}`
      // With no copy to fall back on, a save would destroy the only record of the user's settings.
      if (opts.refuseUnparsed || suffix === null) {
        throw new CliError(`${displaySafeText(opts.label)}: config.toml failed to parse (${parseErr}); ${where}. Nothing was changed. Fix or remove config.toml, then run this again.`)
      }
      emitErr(`${displaySafeText(opts.label)}: warning: config.toml failed to parse (${parseErr}); ${where} and rewriting it from defaults`)
    }
    // Test-only seam: widens the load->save window so a regression test can deterministically force a second concurrent writer to land its own load+save inside it, instead of relying on OS process-start jitter to (unreliably) produce a collision. No-op unless a test explicitly sets this env var; never set in normal operation.
    const testDelayMs = Number(process.env['TOKEN_GOAT_TEST_RMW_DELAY_MS'] ?? '')
    if (Number.isFinite(testDelayMs) && testDelayMs > 0) sleepSync(testDelayMs)
    const outcome = mutate(cfg)
    if (outcome.changed) saveConfigSafe(cfg, opts.explicitKeys)
    return outcome
  }
  // Same reasoning and value as session_store.ts's saveSessionState (see LOCK_WAIT_MS_HARDENED's docstring in util.ts): the default withFileLock budget can plausibly be missed under real machine load with no lock holder actually stuck, and falling back to an unprotected write on that miss would reintroduce the exact clobber this lock exists to prevent.
  let heldByAnother = false
  const lockResult = withFileLock(lockPath, applyUnderLock, { waitMs: LOCK_WAIT_MS_HARDENED, onContended: () => { heldByAnother = true } })
  if (lockResult === undefined && heldByAnother) {
    throw new CliError(`${displaySafeText(opts.label)}: another token-goat process is changing settings; nothing was changed. Run this again once it finishes.`)
  }
  const outcome = lockResult === undefined ? applyUnderLock() : lockResult
  invalidateConfigCache()
  return outcome.result
}

/** Ensure the config parent directory exists then call saveConfig. */
function saveConfigSafe(cfg: Parameters<typeof saveConfig>[0], explicitKeys: readonly string[] = []): void {
  ensureDirSync(path.dirname(configPath()))
  warnIfSaveDropsComments()
  for (const key of saveConfig(cfg, explicitKeys)) {
    emitErr(`config.toml: warning: ${displaySafeText(key)} in config.toml is not ${displaySafeText(configKeyForm(key))}, so the loader ignores it; it was kept as written`)
  }
}

/** Approximate: a `#` after whitespace also matches inside a quoted value, so this can warn on a file that has no comment. */
function warnIfSaveDropsComments(): void {
  const p = configPath()
  if (!fs.existsSync(p)) return
  if (/^[ \t]*#|[ \t]#/m.test(fs.readFileSync(p, 'utf8'))) {
    emitErr('config.toml: warning: comments in this file are not kept when it is saved; they are dropped')
  }
}

function closestKeys(unknown: string, known: string[]): string[] {
  return known
    .map((k) => ({ k, d: levenshteinDistance(unknown, k) }))
    .filter((x) => x.d <= 3)
    .sort((a, b) => a.d - b.d)
    .slice(0, 3)
    .map((x) => x.k)
}

/** `<prefix>unknown_section` / `<prefix>unknown_key` findings, with near-miss suggestions, for a raw config tree; a retired key, or a section holding only retired keys, is what an older save left behind rather than a typo, so it gets no finding. */
function unknownConfigKeyFindings(raw: Record<string, unknown>, defCfg: Record<string, unknown>, kindPrefix: string): Array<{ kind: string; key: string; suggestion?: string }> {
  const findings: Array<{ kind: string; key: string; suggestion?: string }> = []
  const knownSecs = Object.keys(defCfg)
  for (const section of Object.keys(raw)) {
    const rawSec = raw[section]
    const isRetired = (subkey: string): boolean => RETIRED_CONFIG_KEYS.has(`${section}.${subkey}`)
    const rawSecKeys = typeof rawSec === 'object' && rawSec !== null && !Array.isArray(rawSec) ? Object.keys(rawSec) : []
    if (!knownSecs.includes(section) && rawSecKeys.length > 0 && rawSecKeys.every(isRetired)) continue
    if (!knownSecs.includes(section)) {
      const suggestions = closestKeys(section, knownSecs)
      const finding: { kind: string; key: string; suggestion?: string } = { kind: `${kindPrefix}unknown_section`, key: section }
      if (suggestions.length > 0) finding.suggestion = suggestions.join(', ')
      findings.push(finding)
      continue
    }
    if (typeof rawSec !== 'object' || rawSec === null) continue
    const knownKeys = Object.keys(defCfg[section] as Record<string, unknown>)
    for (const subkey of Object.keys(rawSec as Record<string, unknown>)) {
      if (!knownKeys.includes(subkey) && !isRetired(subkey)) {
        const suggestions = closestKeys(subkey, knownKeys)
        const finding: { kind: string; key: string; suggestion?: string } = { kind: `${kindPrefix}unknown_key`, key: `${section}.${subkey}` }
        if (suggestions.length > 0) finding.suggestion = suggestions.join(', ')
        findings.push(finding)
      }
    }
  }
  return findings
}

/** ` (did you mean: a, b?)` suffix for an unrecognized dotted config key, or '' if no near match; a retired key says so instead, since it is not a typo. */
function didYouMeanKeySuffix(unknownKey: string): string {
  if (RETIRED_CONFIG_KEYS.has(unknownKey)) return ' (this key is retired: nothing reads it any more, so it is ignored when config.toml still carries it)'
  const knownKeys = flattenConfig(defaultConfig() as unknown as Record<string, unknown>).map(([k]) => k)
  const suggestions = closestKeys(unknownKey, knownKeys)
  return suggestions.length > 0 ? ` (did you mean: ${suggestions.join(', ')}?)` : ''
}

// ── Nested path walk helpers ─────────────────────────────────────────────────

/** Walk a dotted path over a plain object, returning the value or null on miss. */
function walkGet(obj: Record<string, unknown>, parts: string[]): { found: true; value: unknown } | { found: false } {
  let cur: unknown = obj
  for (const part of parts) {
    if (typeof cur !== 'object' || cur === null) return { found: false }
    cur = (cur as Record<string, unknown>)[part]
    if (cur === undefined) return { found: false }
  }
  return { found: true, value: cur }
}

/** Walk to the parent of the leaf path, returning a ref and the leaf key. */
function walkParent(obj: Record<string, unknown>, parts: string[]): { parent: Record<string, unknown>; leaf: string } | null {
  if (parts.length === 0) return null
  let cur: unknown = obj
  for (let i = 0; i < parts.length - 1; i++) {
    if (typeof cur !== 'object' || cur === null) return null
    cur = (cur as Record<string, unknown>)[parts[i]!]
    if (typeof cur !== 'object' || cur === null) return null
  }
  const leaf = parts[parts.length - 1]!
  return { parent: cur as Record<string, unknown>, leaf }
}

/** Coerce `raw` string to the same JS type as `existing`. */
function coerce(raw: string, existing: unknown, defaultValue?: unknown, key = ''): unknown {
  if (typeof existing === 'boolean') {
    if (raw === 'true' || raw === '1') return true
    if (raw === 'false' || raw === '0') return false
    throw new Error(`expected a boolean ('true', 'false', '1', or '0'), got: ${raw}`)
  }
  if (typeof existing === 'number') {
    // Number('') === 0, which is finite, so a blank value would otherwise silently coerce to 0 instead of surfacing the typo -- reject it explicitly before the finite check, same guard already applied to the analogous case in csv_query.ts::parseWhereSpecs.
    if (raw.trim() === '') throw new Error(`expected a number, got: ${raw}`)
    const n = Number(raw)
    if (!Number.isFinite(n)) throw new Error(`expected a number, got: ${raw}`)
    return n
  }
  if (Array.isArray(existing)) {
    // A non-empty existing array of numbers means this field is a number list (e.g. hints.backoff_thresholds) — parse each comma-separated segment as a number instead of leaving it as a string, or a later load-time validator silently filters the whole list down to an empty array. An empty existing array carries no element-type information of its own (e.g. the field was previously cleared to []), so fall back to the default config's array at this key to recover the declared type.
    const typeSample = existing.length > 0 ? existing : (Array.isArray(defaultValue) ? defaultValue : existing)
    const isNumberList = typeSample.length > 0 && typeSample.every((x) => typeof x === 'number')
    if (raw.trimStart().startsWith('[')) {
      let parsed: unknown[]
      try {
        parsed = JSON.parse(raw) as unknown[]
      } catch {
        throw new Error(`expected a JSON array, got: ${raw}`)
      }
      // Validate element types against the same type sample the comma-separated branch below uses, instead of accepting any JSON array unchecked — otherwise a number-list key set to a JSON array of non-numeric strings reports success here but the load-time validator (validatedIntList) silently filters it down to an empty array later.
      if (isNumberList && !parsed.every((x) => typeof x === 'number' && Number.isFinite(x))) {
        throw new Error(`expected a JSON array of numbers, got: ${raw}`)
      }
      if (!isNumberList && !parsed.every((x) => typeof x === 'string')) {
        throw new Error(`expected a JSON array of strings, got: ${raw}`)
      }
      return parsed
    }
    // A list whose entries may hold a comma splits on line breaks only, the way its environment variable does.
    const parts = envStrList(key, [], LINE_SPLIT_LIST_KEYS.has(key) ? '\n' : ',', raw)
    if (isNumberList) {
      return parts.map((p) => {
        const n = Number(p)
        if (!Number.isFinite(n)) throw new Error(`expected a number in list, got: ${p}`)
        return n
      })
    }
    return parts
  }
  return raw
}

// ── config ───────────────────────────────────────────────────────────────────

/** Flatten a Config (plain object) into key=value pairs using dot notation. */
function flattenConfig(obj: Record<string, unknown>, prefix = ''): Array<[string, unknown]> {
  const pairs: Array<[string, unknown]> = []
  for (const [k, v] of Object.entries(obj)) {
    const full = prefix ? `${prefix}.${k}` : k
    if (typeof v === 'object' && v !== null && !Array.isArray(v)) {
      pairs.push(...flattenConfig(v as Record<string, unknown>, full))
    } else {
      pairs.push([full, v])
    }
  }
  return pairs
}

/** Render a raw config value the way both the `list` key=value lines and the annotations below spell it. */
function renderValue(v: unknown): string {
  // JSON.stringify escapes control characters but leaves `[tg]` and `[token-goat` exactly as written, so a project .token-goat.toml can put either spelling inside a quoted string value and have it print verbatim in a line token-goat speaks in its own voice. Escape after stringify, not before, or the backslashes stringify produces get escaped a second time.
  return displaySafeText(JSON.stringify(v))
}

/** The trailing `# ...` comment naming a non-default resolving layer, or `''` for `global`. Single source of every user-facing attribution string: `get` and `list` both call this, so they cannot drift into describing the same key differently. The empty string for `global` is load-bearing — that is the dominant path and its output must stay byte-identical. */
export function layerAnnotation(state: ConfigKeyLayer): string {
  switch (state.layer) {
    case 'global':
      return ''
    case 'env':
      return `  # from $${state.envVar}`
    case 'env-invalid':
      return `  # $${state.envVar} sets ${renderValue(state.rawValue)}${state.reason !== null ? ` (${state.reason})` : ''}, not in effect; using ${renderValue(state.effectiveValue)}`
    case 'project':
      return '  # from .token-goat.toml'
    case 'project-invalid':
      return `  # .token-goat.toml sets ${renderValue(state.rawValue)}${state.reason !== null ? ` (${state.reason})` : ''}, not in effect; using ${renderValue(state.effectiveValue)}`
    case 'project-unparsed':
      // smol-toml's message is multi-line (it renders the offending source with a caret). A trailing `# ...` comment is a one-line suffix by construction, and `VALUE=$(token-goat config get k)` would otherwise capture several lines of it, so flatten to one line here; the full multi-line text is still available verbatim from `--json` and from the stderr warning loadConfig already emits.
      return `  # .token-goat.toml failed to parse (${displaySafeText(state.parseError.replace(/\s+/g, ' ').trim())}); ignored`
    default: {
      const exhaustive: never = state
      return exhaustive
    }
  }
}

/** The `--json` twin of {@link layerAnnotation}: a closed `source` discriminator plus that state's extra fields. `get` spreads this beside `key`/`value`; `list` files it under `_sources[key]`. */
export function layerJson(state: ConfigKeyLayer): Record<string, unknown> {
  switch (state.layer) {
    case 'global':
      return { source: 'global' }
    case 'env':
      return { source: 'env', envVar: state.envVar }
    case 'env-invalid':
      return { source: 'env_invalid', envVar: state.envVar, envValue: state.rawValue, reason: state.reason }
    case 'project':
      return { source: 'project', projectPath: state.path }
    case 'project-invalid':
      return { source: 'project_invalid', projectPath: state.path, projectValue: state.rawValue, reason: state.reason }
    case 'project-unparsed':
      return { source: 'project_unparsed', projectPath: state.path, parseError: state.parseError }
    default: {
      const exhaustive: never = state
      return exhaustive
    }
  }
}

export function cmdConfig(opts: { action: string; key?: string; value?: string; json?: boolean }): void {
  const { action } = opts

  if (action === 'list') {
    const cfg = loadConfig() as unknown as Record<string, unknown>
    // "What's actually in effect and why": a per-project .token-goat.toml overrides the global config.toml for the keys it sets, so surface which keys (if any) came from it alongside the effective values loadConfig() already merged in.
    const projectInfo = getProjectConfigInfo()
    const pairs = flattenConfig(cfg)
    if (opts.json === true) {
      const payload: Record<string, unknown> = { ...cfg }
      if (projectInfo !== null) {
        payload['_project_override'] = {
          path: projectInfo.path,
          keys: projectInfo.keys,
          parse_error: projectInfo.parseError,
        }
      }
      // Per-key layer attribution, built from the same resolver `get --json` uses so the two commands cannot disagree about a key. Only non-global keys appear: emitting a `global` entry for all ~200 keys would bury the handful that actually came from somewhere else, and its absence is what "global" means.
      const sources: Record<string, unknown> = {}
      for (const [k, v] of pairs) {
        const state = resolveConfigKeyLayer(k, v, cfg, projectInfo)
        if (state.layer !== 'global' && state.layer !== 'project-unparsed') sources[k] = layerJson(state)
      }
      if (Object.keys(sources).length > 0) payload['_sources'] = sources
      emit(displaySafeJson(payload))
      return
    }
    for (const [k, v] of pairs) {
      const state = resolveConfigKeyLayer(k, v, cfg, projectInfo)
      // An unparsed project file is one fact about the whole file, not ~200 per-key facts: the footer below (and `_project_override.parse_error` above) states it once, so repeating it on every line would bury the per-key annotations it sits among. `config get` has no footer, so it renders that same state inline instead -- the states agree, only where each command has room to say it differs.
      emit(`${k} = ${renderValue(v)}${state.layer === 'project-unparsed' ? '' : layerAnnotation(state)}`)
    }
    if (projectInfo !== null) {
      emit('')
      emit(
        projectInfo.parseError !== null
          ? `# project override ${displaySafeText(projectInfo.path)} failed to parse (${displaySafeText(projectInfo.parseError)}); ignored`
          : `# project override: ${displaySafeText(projectInfo.path)}`,
      )
    }
    return
  }

  if (action === 'get') {
    if (!opts.key) {
      throw new Error('config get requires a key (e.g. compact_assist.enabled)')
    }
    const parts = opts.key.split('.')
    const cfg = loadConfig() as unknown as Record<string, unknown>
    const result = walkGet(cfg, parts)
    if (!result.found) {
      throw new Error(`key not found: ${echoedValue(opts.key)}${didYouMeanKeySuffix(opts.key)}`)
    }
    // Which layer this value came from, the same question `list` answers per key, resolved by the same helper so the two commands cannot drift. Without it `get` reports a bare value that silently disagrees with config.toml whenever a project .token-goat.toml or an env var is in play, and the user has no way to tell from the output that a second layer decided it.
    const getState = resolveConfigKeyLayer(opts.key, result.value, cfg, getProjectConfigInfo())
    if (opts.json === true) {
      emit(displaySafeJson({ key: opts.key, value: result.value, ...layerJson(getState) }))
      return
    }
    // The bare value line stays byte-identical for globally-resolved keys, so `VALUE=$(token-goat config get k)` and every existing caller are unaffected; only a value some other layer decided gains an annotation.
    const rendered = displaySafeText(typeof result.value === 'string' ? result.value : JSON.stringify(result.value))
    emit(`${rendered}${layerAnnotation(getState)}`)
    return
  }

  if (action === 'set') {
    if (!opts.key) {
      throw new Error('config set requires a key (e.g. compact_assist.enabled)')
    }
    if (opts.value === undefined) {
      throw new Error('config set requires a value')
    }
    const key = opts.key
    const value = opts.value
    const parts = key.split('.')
    // The load->mutate->save below is a genuine read-modify-write: two concurrent `config set` calls (even on different keys) can each load the pre-update file, mutate their own in-memory copy, and save -- whichever save lands last silently clobbers the other's change, with no error. A short-lived lockfile around just this section serializes concurrent setters, same pattern as session_store.ts's saveSessionState. Losing the race to acquire the lock in time refuses with nothing changed, so a contended setter never writes unprotected; only a lock that cannot be created at all still runs unprotected.
    const coerced = mutatePersistedConfig({ label: 'config set', explicitKeys: [key], refuseUnparsed: false }, (typed) => {
      const cfg = typed as unknown as Record<string, unknown>
      const ref = walkParent(cfg, parts)
      if (!ref) {
        throw new Error(`key not found: ${echoedValue(key)}${didYouMeanKeySuffix(key)}`)
      }
      const existing = ref.parent[ref.leaf]
      if (existing === undefined) {
        throw new Error(`key not found: ${echoedValue(key)}${didYouMeanKeySuffix(key)}`)
      }
      if (typeof existing === 'object' && existing !== null && !Array.isArray(existing)) {
        throw new Error(`config set: ${echoedValue(key)} is a section, not a settable field — set an individual key within it instead (e.g. ${key}.<field>)`)
      }
      const defaultAtKey = walkGet(defaultConfig() as unknown as Record<string, unknown>, parts)
      const coercedValue = coerce(value, existing, defaultAtKey.found ? defaultAtKey.value : undefined, key)
      ref.parent[ref.leaf] = coercedValue
      if (typeof coercedValue === 'number') {
        // Validate using targeted field validator rather than rebuilding entire config tree. This checks the field's documented bounds and any cross-field constraints (e.g., per-output max must not exceed total max).
        const clamped = validateNumericField(key, coercedValue, cfg as unknown as Record<string, unknown>)
        if (clamped !== undefined && clamped !== coercedValue) {
          throw new Error(`config set: ${key} = ${coercedValue} is outside the allowed range (would be clamped to ${String(clamped)}); rejected`)
        }
      }
      if (typeof coercedValue === 'string') {
        // Symmetric with the numeric-bounds revalidation above, for the handful of string fields whose value must come from a fixed set (e.g. compression.profile). Without this, a typo like `agressive` is accepted and persisted with no error, then silently falls back to a default at runtime (dispatch.ts's PROFILE_CAPS lookup) with no signal to the user that their setting did nothing.
        const allowed = validateEnumField(key, coercedValue)
        if (allowed !== undefined) {
          throw new Error(`config set: ${key} = ${echoedValue(coercedValue)} is not valid; must be one of: ${allowed.join(', ')}`)
        }
      }
      // Folder lists are matched against absolute paths: a relative entry would be resolved against whatever directory each process happens to run in, so it is refused; a leading ~ is kept as typed, and the persisted view the check below loads keeps it as typed too.
      if (FOLDER_LIST_KEYS.includes(key) && Array.isArray(coercedValue)) {
        const entries = coercedValue as string[]
        const relative = entries.filter((e) => !HOME_ROOT_RE.test(e) && !path.isAbsolute(e))
        if (relative.length > 0) {
          throw new Error(`config set: ${key} entries must be absolute paths or start with ~ (${displaySafeJson(relative, 0)} ${relative.length === 1 ? 'is' : 'are'} not absolute); rejected`)
        }
      }
      // The loader decides what a key holds: a value it would not keep as set (a fraction for a whole-number key, a value its table-array parser drops) is refused here, not saved and changed at load.
      const loaded = walkGet(buildPersistedConfig(cfg) as unknown as Record<string, unknown>, parts)
      if (!loaded.found || !isDeepStrictEqual(loaded.value, coercedValue)) {
        // Text the loader only respells (`fra,spa` read as `fra+spa`) is saved in the loader's spelling; the enum check above already refused text it would replace by the default.
        if (typeof coercedValue === 'string' && loaded.found && typeof loaded.value === 'string') {
          ref.parent[ref.leaf] = loaded.value
          return { changed: true, result: loaded.value }
        }
        const loadsAs = loaded.found ? displaySafeJson(loaded.value, 0) : 'nothing'
        throw new Error(`config set: ${key} = ${displaySafeJson(coercedValue, 0)} is not kept as set (the loader reads it as ${loadsAs}); rejected`)
      }
      return { changed: true, result: coercedValue }
    })
    // The write above only ever touches the env-free persisted config, so if any higher layer overrides this same key, loadConfig() (env- and project-layered, same as `get`/`list`) keeps returning that layer's value instead of what was just saved — surface the shadowing here or the user is told the change succeeded when it has no runtime effect.
    //
    // All four warnings below resolve through the one helper `get`/`list`/`validate` use, so no command re-decides attribution on its own. That is what keeps two properties true at once: a variable is named only when it is actually present in the environment (an unset one used to get named via a `?? envOverrides[0]` fallback, sending the reader after something that did not exist), and a layer whose value was clamped or rejected still reports as shadowing, because it is -- `_buildConfig` merges project over global and validates the merged result, so the save is every bit as much a no-op as in the clean case, just with a different value winning. Those states name both values, so the reader is never told to look for a 4321 that `config get` reports as 1000.
    const effectiveCfg = loadConfig() as unknown as Record<string, unknown>
    const setEffective = walkGet(effectiveCfg, parts)
    const setState = resolveConfigKeyLayer(key, setEffective.found ? setEffective.value : undefined, effectiveCfg, getProjectConfigInfo())
    const lockedKey = PROJECT_LOCKED_SECTIONS.includes(parts[0] ?? '') || PROJECT_LOCKED_KEYS.includes(key)
    const shadowed = setEffective.found && setEffective.value !== coerced
    if (shadowed && setState.layer === 'env') {
      emitErr(`config set: warning: ${key} was saved to config.toml, but ${setState.envVar} is currently set and overrides it at runtime — unset ${setState.envVar} for this change to take effect`)
    } else if (shadowed && setState.layer === 'env-invalid') {
      emitErr(`config set: warning: ${key} was saved to config.toml, but ${setState.envVar} is currently set to ${displaySafeJson(setState.rawValue, 0)}${setState.reason !== null ? ` (${displaySafeText(setState.reason)})` : ''} and still overrides it at runtime, taking effect as ${displaySafeJson(setState.effectiveValue, 0)} — unset ${setState.envVar} for this change to take effect`)
    } else if (lockedKey) {
      // loadConfig drops a locked key from a project file before merging, so the file overrides nothing and a warning that it does would be false.
    } else if (setState.layer === 'project') {
      emitErr(`config set: warning: ${key} was saved to config.toml, but ${displaySafeText(setState.path)} also sets it and overrides it in this project — remove it there for this change to take effect here`)
    } else if (setState.layer === 'project-invalid') {
      emitErr(`config set: warning: ${key} was saved to config.toml, but ${displaySafeText(setState.path)} sets it to ${displaySafeJson(setState.rawValue, 0)}${setState.reason !== null ? ` (${displaySafeText(setState.reason)})` : ''} and still overrides it in this project, taking effect as ${displaySafeJson(setState.effectiveValue, 0)} — remove it there for this change to take effect here`)
    }
    if (opts.json === true) {
      emit(displaySafeJson({ key, value: coerced }))
      return
    }
    emit(`${key} = ${displaySafeJson(coerced, 0)}`)
    if (LINE_SPLIT_LIST_KEYS.has(key) && Array.isArray(coerced) && coerced.length > 1) {
      emit(`${coerced.length} patterns:`)
      for (const entry of coerced) emit(`  ${displaySafeText(String(entry))}`)
    }
    return
  }

  if (action === 'env') {
    // Every key an environment variable can override, with the variable names, read from the table the loader and `validate` use so the list cannot drift from what is honored.
    const table = Object.entries(CONFIG_KEY_ENV_OVERRIDES).filter(([, names]) => names.length > 0)
    if (opts.json === true) {
      emit(displaySafeJson(Object.fromEntries(table.map(([key, names]) => [key, [...names]]))))
      return
    }
    for (const [key, names] of table) emit(`${key} = ${names.join(', ')}`)
    return
  }

  if (action === 'validate') {
    const cfgFile = configPath()
    let raw: Record<string, unknown> = {}
    let parseErr: string | null = null
    try {
      // Same decoder the loader uses, so validate agrees with it about a BOM'd file.
      raw = parse(readConfigSource(cfgFile)) as Record<string, unknown>
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code
      if (code !== 'ENOENT') {
        parseErr = extractErrorMessage(e)
      }
    }

    const defCfg = defaultConfig() as unknown as Record<string, unknown>
    const findings: Array<{ kind: string; key: string; suggestion?: string }> = []

    if (parseErr !== null) {
      findings.push({ kind: 'parse_error', key: cfgFile, suggestion: parseErr })
    } else {
      findings.push(...unknownConfigKeyFindings(raw, defCfg, ''))
      for (const bad of nonAbsoluteFolderEntries(raw)) {
        findings.push({ kind: 'value_ignored', key: bad.key, suggestion: `${displaySafeJson(bad.entries, 0)} ${bad.entries.length === 1 ? 'is' : 'are'} neither an absolute path nor a ~ path, so ${bad.entries.length === 1 ? 'it is' : 'they are'} resolved against each process's own directory; write the full path` })
      }
      // The loader clamps or drops a bad config.toml value without a word, so `overflow_guard.max_tokens = 500` ran as 1000 while validate said "no issues". Judged against the file alone, so an env var or project file overriding the key neither hides nor excuses it.
      const persistedCfg = buildPersistedConfig(raw) as unknown as Record<string, unknown>
      const loadedCfg = loadConfig() as unknown as Record<string, unknown>
      for (const [k, v] of flattenConfig(raw)) {
        const reason = globalValueRejection(k, v, persistedCfg)
        if (reason === null) continue
        const eff = walkGet(loadedCfg, k.split('.'))
        findings.push({ kind: 'value_ignored', key: k, suggestion: `${displaySafeJson(v, 0)} is ${reason}; in effect: ${displaySafeJson(eff.found ? eff.value : undefined, 0)}` })
      }
    }

    // A project .token-goat.toml value that validation rejects or clamps is otherwise invisible: nothing errors, and it only surfaces if the user happens to `config get` that one key. `validate` is where a config problem is meant to be found, so report it here too -- via the same resolver `get`/`list`/`set` use, so all four agree about the key.
    const validateProjectInfo = getProjectConfigInfo()
    if (validateProjectInfo !== null) {
      const effCfg = loadConfig() as unknown as Record<string, unknown>
      if (validateProjectInfo.parseError !== null) {
        findings.push({ kind: 'project_parse_error', key: validateProjectInfo.path, suggestion: validateProjectInfo.parseError })
      } else {
        // An unknown project key is a typo, not a rejected value: report it with the near-miss config.toml gets, and keep it out of project_value_ignored, which could only call it "not usable; in effect: undefined".
        const unknownProject = unknownConfigKeyFindings(readConfigToml(validateProjectInfo.path).raw, defCfg, 'project_')
        findings.push(...unknownProject)
        const unknownNames = new Set(unknownProject.map((f) => f.key))
        for (const k of validateProjectInfo.keys) {
          if (RETIRED_CONFIG_KEYS.has(k)) continue
          if (unknownNames.has(k) || unknownNames.has(k.split('.')[0] ?? k)) continue
          const eff = walkGet(effCfg, k.split('.'))
          const state = resolveConfigKeyLayer(k, eff.found ? eff.value : undefined, effCfg, validateProjectInfo)
          if (state.layer !== 'project-invalid') continue
          findings.push({ kind: 'project_value_ignored', key: k, suggestion: `${displaySafeJson(state.rawValue, 0)}${state.reason !== null ? ` is ${state.reason}` : ' is not usable'}; in effect: ${displaySafeJson(state.effectiveValue, 0)}` })
        }
      }
    }

    // Same reasoning as project_value_ignored above, one layer up: an env var set to a value that gets clamped or cannot be parsed does nothing, silently, and `validate` is where a config problem is meant to be found. Iterates only registered overrides, and resolveConfigKeyLayer reports env* only for a variable actually present in the environment, so an unset one is never mentioned.
    {
      const effCfg = loadConfig() as unknown as Record<string, unknown>
      for (const envKey of Object.keys(CONFIG_KEY_ENV_OVERRIDES)) {
        const eff = walkGet(effCfg, envKey.split('.'))
        const state = resolveConfigKeyLayer(envKey, eff.found ? eff.value : undefined, effCfg, null)
        if (state.layer !== 'env-invalid') continue
        findings.push({ kind: 'env_value_ignored', key: envKey, suggestion: `$${state.envVar} is ${displaySafeJson(state.rawValue, 0)}${state.reason !== null ? ` (${state.reason})` : ''}; in effect: ${displaySafeJson(state.effectiveValue, 0)}` })
      }
    }

    // A non-empty findings list (including a parse_error) means the config is not clean -- exit non-zero so `config validate` is usable as a CI/script gate, not just a human-read report that always looks "successful" regardless of what it found.
    if (findings.length > 0) process.exitCode = 1

    if (opts.json === true) {
      emit(displaySafeJson({ findings, ok: findings.length === 0 }))
      return
    }
    if (findings.length === 0) {
      emit('config validate: no issues found')
      return
    }
    for (const f of findings) {
      // "did you mean" only fits the kinds whose suggestion IS a near-miss key name. For the others the suggestion is an explanation (a parse error, a rejected value), and wrapping those in "did you mean:" asked the reader whether they meant a sentence.
      const isNearMiss = /^(?:project_)?unknown_(?:section|key)$/.test(f.kind)
      const hint = f.suggestion === undefined ? '' : isNearMiss ? ` (did you mean: ${f.suggestion}?)` : ` (${f.suggestion})`
      emit(`[${f.kind}] ${f.key}${hint}`)
    }
    emit(`config validate: ${countNoun(findings.length, 'issue')} found`)
    return
  }

  throw new Error(`config: unknown action ${echoedValue(action)}. Use list, get, set, or validate.`)
}

// ── project ───────────────────────────────────────────────────────────────────

export function cmdProject(opts: { action: string; pathArg?: string; json?: boolean; dryRun?: boolean }): void {
  const { action } = opts

  if (action === 'list') {
    const cfg = loadConfig()
    const active = findProject(process.cwd())
    const blocked = cfg.worker.blocked_roots
    if (opts.json === true) {
      emit(displaySafeJson({ active: active ? { root: active.root, hash: active.hash, marker: active.marker } : null, blocked_roots: blocked }))
      return
    }
    if (active) {
      emit(`Active project: ${active.root}`)
      emit(`  marker: ${active.marker}`)
    } else {
      emit('Active project: (none — not inside a recognized project root)')
    }
    if (blocked.length === 0) {
      emit('Blocked roots: (none)')
    } else {
      emit('Blocked roots:')
      for (const r of blocked) emit(`  ${r}`)
    }
    return
  }

  if (action === 'exclude') {
    if (!opts.pathArg) {
      throw new CliError('project exclude requires a path argument')
    }
    const target = path.resolve(opts.pathArg)
    // Fold both sides through the same normalizePath+foldPath pipeline isUnderBlockedRoot uses, or a differently-cased re-exclude of the same physical directory on a case-insensitive filesystem (Windows/macOS) silently adds a duplicate blocked_roots entry instead of hitting the "Already excluded" short-circuit -- blocking itself still worked (isUnderBlockedRoot already folds), but the persisted list was meant to be deduplicated and wasn't.
    const targetFolded = foldPath(normalizePath(target))
    const { added, blocked_roots } = mutatePersistedConfig({ label: 'project exclude', refuseUnparsed: true }, (cfg) => {
      if (cfg.worker.blocked_roots.some((r) => foldPath(normalizePath(r)) === targetFolded)) {
        return { changed: false, result: { added: false, blocked_roots: cfg.worker.blocked_roots } }
      }
      cfg.worker.blocked_roots = [...cfg.worker.blocked_roots, target]
      return { changed: true, result: { added: true, blocked_roots: cfg.worker.blocked_roots } }
    })
    // Excluding a path has to mean it is not readable, not merely that it will not be indexed again. Anything already indexed under it stays queryable through `symbol` forever otherwise, which is the opposite of what someone excluding a directory of credentials is asking for. It runs when the folder was already excluded too: an index run can write rows after the first purge, a lock can refuse a delete, and the entry may have been added to the setting by hand.
    const purged = pruneBlockedRoot(target)
    const left = findFilesUnderBlockedRoot(target).length
    if (opts.json === true) {
      emit(displaySafeJson({ excluded: target, alreadyExcluded: !added, purgedFromIndex: purged.length, leftInIndex: left, blocked_roots }))
      return
    }
    emit(added ? `Excluded: ${target}` : `Already excluded: ${target}`)
    if (purged.length > 0) {
      emit(`Removed ${purged.length} already-indexed file${purged.length === 1 ? '' : 's'} under it from the index.`)
    }
    if (left > 0) {
      emit(`${left} indexed file${left === 1 ? '' : 's'} under it could not be removed and can still be read; run this command again to retry.`)
    }
    return
  }

  if (action === 'prune') {
    // The real run takes the config lock and rewrites blocked_roots before any index row goes, so an unparsed config stops the command with the index untouched. A dry run only reads.
    const pruned = opts.dryRun === true
      ? splitBlockedRoots(loadPersistedConfig().worker.blocked_roots)
      : mutatePersistedConfig({ label: 'project prune', refuseUnparsed: true }, (cfg) => {
          const split = splitBlockedRoots(cfg.worker.blocked_roots)
          if (split.stale.length > 0) cfg.worker.blocked_roots = split.remaining
          return { changed: split.stale.length > 0, result: split }
        })
    const { before, remaining: after, stale, kept } = pruned
    const removed = stale.length
    // System-temp-dir indexed files (scratch checkouts, ad hoc debugging copies -- see isUnderSystemTemp's docstring) are a second, independent kind of staleness from the blocked_roots existence check above: pruned by content of the `files` table itself, not by whether a config-listed root still exists on disk.
    const staleTempFiles = findSystemTempFiles()
    // A third and fourth kind of staleness, both owned by sweepKnownRoots: file rows whose file was deleted under a root that is still very much alive, and embedding chunks whose `files` row is already gone. Neither of the checks above can see either -- one reads the config's blocked_roots list and the other enumerates the system temp dir -- so before this call the only thing that ever reclaimed them was the worker daemon's own sweep, on a 24-hour cadence, and `project prune` answered "Nothing to do" against an index that had plenty to do. Calling the sweep rather than restating its rules here is what keeps the one-off command and the daemon from drifting apart.
    const sweep = sweepKnownRoots(undefined, { dryRun: opts.dryRun === true })
    const orphanChunkPaths = sweep.prunedOrphanChunkPaths
    const deadRetryPaths = sweep.prunedDeadRetryPaths

    if (opts.dryRun === true) {
      if (opts.json === true) {
        emit(displaySafeJson({ dryRun: true, wouldPrune: removed, stale, kept, wouldPruneTempFiles: staleTempFiles.length, staleTempFiles, wouldPruneOrphanChunkFiles: orphanChunkPaths.length, orphanChunkPaths, wouldPruneDeadRetryPaths: deadRetryPaths.length, deadRetryPaths, wouldPruneDeadFileRows: sweep.prunedRows, deadRowRoots: sweep.prunedRoots, flaggedRoots: sweep.flaggedRoots, blocked_roots: before }))
        return
      }
      if (removed === 0) {
        emit('Would prune 0 stale roots. Nothing to do.')
      } else {
        emit(`Would prune ${countNoun(removed, 'stale root')}:`)
        for (const r of stale) emit(`  ${r}`)
      }
      emitKeptRoots(kept, after)
      if (staleTempFiles.length === 0) {
        emit('Would prune 0 stale indexed temp-dir files. Nothing to do.')
      } else {
        emit(`Would prune ${countNoun(staleTempFiles.length, 'stale indexed temp-dir file')}:`)
        for (const p of staleTempFiles) emit(`  ${p}`)
      }
      if (orphanChunkPaths.length === 0) {
        emit('Would prune 0 orphaned embedding chunk files. Nothing to do.')
      } else {
        emit(`Would prune orphaned embedding chunks for ${countNoun(orphanChunkPaths.length, 'file')}:`)
        for (const p of orphanChunkPaths) emit(`  ${p}`)
      }
      if (deadRetryPaths.length === 0) {
        emit('Would prune 0 dead read-retry counters. Nothing to do.')
      } else {
        emit(`Would prune ${countNoun(deadRetryPaths.length, 'dead read-retry counter')}:`)
        for (const p of deadRetryPaths) emit(`  ${p}`)
      }
      if (sweep.prunedRows === 0) {
        emit('Would prune 0 dead file rows under known roots. Nothing to do.')
      } else {
        emit(`Would prune ${countNoun(sweep.prunedRows, 'dead file row')} under ${countNoun(sweep.prunedRoots.length, 'known root')}:`)
        for (const r of sweep.prunedRoots) emit(`  ${r}`)
      }
      // Surfaced in the preview and not only in the real run: a flagged root is the one case where running the command changes nothing and the reason is worth reading -- too large a fraction of its rows would go at once, which reads as an offline mount rather than as deleted files.
      for (const r of sweep.flaggedRoots) emit(`  skipped (too many rows would go at once, root may be partly offline): ${r}`)
      return
    }

    const prunedTempFiles = pruneSystemTempFiles()
    const prunedOrphanChunks = sweep.prunedOrphanChunkPaths
    const prunedOrphanVectors = sweep.prunedOrphanVectors
    if (opts.json === true) {
      emit(displaySafeJson({ pruned: removed, kept, blocked_roots: after, prunedTempFiles: prunedTempFiles.length, prunedOrphanChunkFiles: prunedOrphanChunks.length, prunedOrphanVectors, prunedDeadRetryPaths: sweep.prunedDeadRetryPaths.length, prunedDeadFileRows: sweep.prunedRows, deadRowRoots: sweep.prunedRoots, flaggedRoots: sweep.flaggedRoots }))
      return
    }
    emit(`Pruned ${countNoun(removed, 'stale root')}. Remaining: ${after.length}`)
    for (const r of stale) emit(`  removed: ${r}`)
    emitKeptRoots(kept, after)
    emit(`Pruned ${countNoun(prunedTempFiles.length, 'stale indexed temp-dir file')}.`)
    emit(`Pruned orphaned embedding chunks for ${countNoun(prunedOrphanChunks.length, 'file')}.`)
    emit(`Pruned ${countNoun(prunedOrphanVectors, 'orphaned embedding vector')}.`)
    emit(`Pruned ${countNoun(sweep.prunedDeadRetryPaths.length, 'dead read-retry counter')}.`)
    emit(`Pruned ${countNoun(sweep.prunedRows, 'dead file row')} under ${countNoun(sweep.prunedRoots.length, 'known root')}.`)
    for (const r of sweep.flaggedRoots) emit(`  skipped (too many rows would go at once, root may be partly offline): ${r}`)
    return
  }

  throw new CliError(`project: unknown action ${echoedValue(action)}. Use list, exclude, or prune.`)
}

// ── compact-doc ───────────────────────────────────────────────────────────────

// Records a surgical-read stat event for compact-doc, mirroring recordReadStat's convention in read_commands.ts (bytes saved = full on-disk source size minus the emitted text, floored at 1, tokens approximated as bytesSaved/4) -- compact-doc had no live registry entry or recordStat call at all until now, so its usage never showed up in `token-goat stats --full`.
function recordCompactDocStat(fullSourceBytes: number, emittedText: string, detail: string): void {
  const bytesSaved = cappedSourceBytesSaved(fullSourceBytes, Buffer.byteLength(emittedText, 'utf8'))
  recordStat('compact_doc', bytesSaved, savedTokensFromBytes(bytesSaved), undefined, detail)
}

export function cmdCompactDoc(opts: {
  filePath: string
  heading?: string
  json?: boolean
  force?: boolean
  sentences?: string
  show?: boolean
}): void {
  const resolved = path.resolve(opts.filePath)
  // A path the host's Read rules deny is refused before either mode prints its text.
  assertReadAllowed(resolved)

  // Legacy mode: extract a named section, or the content after a `<!-- COMPACT_END -->` marker, straight from the source file. This predates and is independent of the extractive-sidecar pipeline below — --force/--sentences/--show don't apply here.
  if (opts.heading !== undefined) {
    const result = compactDoc(resolved, opts.heading)
    if (result === null) {
      throw new CliError(`compact-doc: could not read or compact ${echoedValue(resolved)}`)
    }
    const legacyFullBytes = fs.statSync(resolved).size
    if (opts.json === true) {
      const jsonText = redactReadJson({ path: resolved, compact: result })
      emit(jsonText)
      recordCompactDocStat(legacyFullBytes, jsonText, resolved)
      return
    }
    const shown = redactReadText(result)
    emit(shown)
    recordCompactDocStat(legacyFullBytes, shown, resolved)
    return
  }

  let sentences: number | undefined
  if (opts.sentences !== undefined) {
    try {
      sentences = requirePositiveStrictInt('--sentences', opts.sentences)
    } catch {
      throw new CliError(`compact-doc: --sentences must be a positive number, got: ${echoedValue(opts.sentences)}`)
    }
  }

  const compactPath = compactPathFor(resolved)
  const fresh = isCompactFresh(compactPath, resolved)
  let rebuilt = false
  let body: string

  // opts.sentences must also force a rebuild: isCompactFresh only tracks source-content staleness (a sha in the cache header), never the sentence count the cache was built with, so a fresh cache from an earlier call with a different --sentences would otherwise be returned unchanged, silently ignoring the caller's explicit request.
  if (opts.force === true || opts.sentences !== undefined || !fresh) {
    let sourceBytes: Buffer
    try {
      sourceBytes = fs.readFileSync(resolved)
    } catch {
      throw new CliError(`compact-doc: could not read or compact ${echoedValue(resolved)}`)
    }
    // Secrets are masked before the cut: a cut inside a key block would otherwise keep its start and lose the end the mask pairs with.
    body = buildExtractiveCompact(redactSecrets(decodeSource(sourceBytes)).text, sentences)
    // The extractive pass keeps only what sits under a heading, so a document without one would be stored as an empty compact.
    if (!/^#{1,6}\s/m.test(body)) {
      throw new CliError(`compact-doc: ${echoedValue(resolved)} has no headings, so there is nothing to compact; nothing was written`)
    }
    writeCompact(compactPath, resolved, body, undefined, sourceBytes)
    rebuilt = true
  } else {
    const existing = readCompactBody(compactPath)
    if (existing === null) {
      throw new CliError(`compact-doc: could not read or compact ${echoedValue(resolved)}`)
    }
    body = existing
  }

  const extractiveFullBytes = fs.statSync(resolved).size

  if (opts.json === true) {
    const jsonText = redactReadJson({ path: resolved, compactPath, rebuilt, compact: body })
    emit(jsonText)
    recordCompactDocStat(extractiveFullBytes, jsonText, resolved)
    return
  }

  if (opts.show === true) {
    const shown = redactReadText(body)
    emit(shown)
    recordCompactDocStat(extractiveFullBytes, shown, resolved)
    return
  }

  emit(
    `Compact sidecar ${rebuilt ? 'built' : 'already fresh'} at ${compactPath} ` +
      `(source: ${resolved}). Use --show to print it, --force to rebuild.`,
  )
}

// ── fetch-image ───────────────────────────────────────────────────────────────

const MAX_FETCH_REDIRECTS = 5
const FETCH_IMAGE_TIMEOUT_SEC = 30
const FETCH_IMAGE_MAX_SIZE_BYTES = 50 * 1024 * 1024

/** Fetch a URL's raw bytes for `fetch-image`. Reuses webfetch.ts's hardened fetch primitive instead of duplicating its SSRF/size/timeout handling: performHttpFetch resolves and pins DNS through ssrfPinnedLookup (blocking private/loopback/link-local targets, including on every redirect hop, not just the initial request), caps the response body at FETCH_IMAGE_MAX_SIZE_BYTES while it's still streaming in rather than after buffering it whole, and bounds the whole request — redirects included — by FETCH_IMAGE_TIMEOUT_SEC. */
interface FetchedImage {
  body: Buffer
  contentType: string | undefined
}

async function fetchBuffer(url: string): Promise<FetchedImage> {
  const result = await performHttpFetch(url, {
    deadlineAt: Date.now() + FETCH_IMAGE_TIMEOUT_SEC * 1000,
    timeoutSec: FETCH_IMAGE_TIMEOUT_SEC,
    maxSizeBytes: FETCH_IMAGE_MAX_SIZE_BYTES,
    requestHeaders: {},
    redirectsLeft: MAX_FETCH_REDIRECTS,
  })
  if (result.status < 200 || result.status >= 300) {
    throw new Error(`HTTP ${result.status} for ${redactUrlQuery(url)}`)
  }
  const contentType = result.headers['content-type']?.split(';')[0]?.trim().toLowerCase()
  return { body: result.body, contentType }
}

/** Maps a response `content-type` to a default file extension for `fetch-image` when the caller didn't pass `--out`, so a fetched JPEG/WebP/GIF doesn't land under a hardcoded `.bin` name that misrepresents its actual format. */
const CONTENT_TYPE_EXT: Record<string, string> = {
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/png': '.png',
  'image/webp': '.webp',
  'image/gif': '.gif',
  'image/bmp': '.bmp',
  'image/svg+xml': '.svg',
  'image/avif': '.avif',
  'image/tiff': '.tiff',
}

function extensionForContentType(contentType: string | undefined): string {
  if (contentType === undefined) return '.bin'
  return CONTENT_TYPE_EXT[contentType] ?? '.bin'
}

export async function cmdFetchImage(opts: { url: string; out?: string; json?: boolean }): Promise<void> {
  // Refused before the request, so a page cannot plant a script or dotfile under a name the caller did not mean as an image.
  if (opts.out !== undefined && !isImagePath(opts.out)) {
    throw new CliError(`fetch-image: ${echoedValue(opts.out)} is not an image name; use an image extension such as .png, .jpg, .webp or .gif`)
  }
  let fetched: FetchedImage
  try {
    fetched = await fetchBuffer(opts.url)
  } catch (e) {
    throw new CliError(`fetch-image: network error — ${extractErrorMessage(e)}`)
  }
  const buf = fetched.body
  // Judged by the bytes, never by the content-type. SVG is text, so it is refused with the rest of the non-images.
  const meta = await probeAnyMeta(buf)
  if (meta === null || meta.format === 'svg') {
    throw new CliError('fetch-image: the reply was not an image; nothing was written')
  }
  // Default extension (when --out wasn't given) comes from the response content-type rather than a hardcoded `.bin`, so e.g. a JPEG response lands under `.jpg` even before any shrink. A reply typed octet-stream, or not typed at all, says nothing about the format, so the name then comes from the bytes.
  const typedExt = extensionForContentType(fetched.contentType)
  const defaultName = `tg-fetch-${Date.now()}${typedExt}`
  const outPath = opts.out ?? (typedExt === '.bin' && meta.format !== null ? withExtension(path.join(os.tmpdir(), defaultName), meta.format) : path.join(os.tmpdir(), defaultName))
  const originalBytes = buf.length
  let shrunkBytes: number
  let outData: Buffer
  let wasShrunk = false
  let finalPath = outPath
  try {
    // sizeThresholdBytes: 0, matching the pre-read hook (image_shrink.ts::preReadImageHandler) -- the default 512KiB threshold this used to fall through to gates on bytes alone, so a fetched image small in bytes but huge in pixels (a flat-colour PNG, a heavily-compressed photo) was delivered unshrunk here while the identical bytes read from disk were shrunk by the hook, which qualifies on dimensions too. shrinkImage's own "never enlarge" check (declines when the re-encode would not be smaller) still protects an image that is genuinely already small.
    const result = await shrinkImage(buf, { sizeThresholdBytes: 0 })
    if (result !== null) {
      outData = result.data
      shrunkBytes = result.shrunkBytes
      wasShrunk = true
      // shrinkImage may re-encode to a different container format (JPEG/WebP); correct the destination extension to match the actual bytes being written, rather than silently writing e.g. JPEG bytes under a `.png`/`.bin` name.
      finalPath = withExtension(outPath, result.format)
    } else {
      outData = buf
      shrunkBytes = originalBytes
    }
  } catch {
    outData = buf
    shrunkBytes = originalBytes
  }
  // A corrected extension can name a file the caller never asked to replace, such as an existing logo.jpg for --out logo.png.
  if (finalPath !== outPath && fs.existsSync(finalPath)) {
    throw new CliError(`fetch-image: ${echoedValue(finalPath)} already exists; the converted image would overwrite it. Pass an --out path with the ${path.extname(finalPath)} extension to choose another name.`)
  }
  // Atomic (temp file + rename) rather than a direct fs.writeFileSync: a bare writeFileSync truncates finalPath in place, so a concurrent reader of the same --out path (two overlapping fetch-image invocations, or a hook reading the file mid-write) could observe a partial/truncated file. Matches the atomic write already used for this same shrink pipeline's other disk-cache paths (webfetch.ts's cachePath/shrunkPath, screenshot.ts's takeScreenshot).
  atomicWriteBytes(finalPath, outData)
  if (opts.json === true) {
    emit(displaySafeJson({ url: opts.url, out: finalPath, originalBytes, shrunkBytes, wasShrunk }))
    return
  }
  const savings = wasShrunk ? ` (saved ${originalBytes - shrunkBytes} bytes)` : ' (not shrunk — already small or unsupported format)'
  emit(`Fetched ${originalBytes} bytes → ${finalPath}${savings}`)
}

// ── history ───────────────────────────────────────────────────────────────────

export function cmdHistory(opts: { limit?: string; json?: boolean }): void {
  let limit = 30
  if (opts.limit !== undefined) {
    try {
      limit = requireNonNegativeStrictInt('--limit', opts.limit)
    } catch {
      throw new CliError(`history: --limit must be a positive number, got: ${echoedValue(opts.limit)}`)
    }
    // --limit 0 would slice the merged bash/web list down to zero entries and print "No history entries found" -- an absolute claim about the cache's contents -- even when entries genuinely exist. Reject explicitly instead of silently rendering that false-clean result, matching runFind's own --limit validation (read_commands.ts) and graph_commands.ts's --top validation for the same failure mode.
    if (limit === 0) {
      throw new CliError(`history: --limit must be a positive number, got: ${echoedValue(opts.limit)}`)
    }
  }

  // Each folder is walked newest file first and stops one row past the limit, so the newest `limit` rows overall are found without parsing every stored file. A command-hash pointer (no command) is skipped, not shown as a blank row.
  const bashItems = collectNewestBlobs(BASH_OUTPUT_SUBDIR, limit + 1, ({ id, mtime, value }) => {
    if (isMcpWriteMarker(value) || typeof value !== 'object') return null
    const v = value as Record<string, unknown>
    if (typeof v['command'] !== 'string') return null
    return {
      type: 'bash' as const,
      id,
      storedAt: typeof v['storedAt'] === 'number' ? v['storedAt'] : mtime,
      summary: v['command'],
    }
  })
  const webItems = collectNewestBlobs(WEB_OUTPUT_SUBDIR, limit + 1, ({ id, mtime, value }) => {
    if (typeof value !== 'object') return null
    const v = value as Record<string, unknown>
    return {
      type: 'web' as const,
      id,
      storedAt: mtime,
      summary: typeof v['url'] === 'string' ? v['url'] : '',
    }
  })

  const allItems = [...bashItems, ...webItems].sort((a, b) => b.storedAt - a.storedAt)
  const items = allItems.slice(0, limit)
  // The --json payload is a bare array, so there is no in-band field to carry a truncation flag without breaking consumers; stderr is the only channel available. Emitted before the --json branch below so both output modes disclose, not just the human-readable one. No total is known, since the walk stops early.
  if (items.length < allItems.length) {
    process.stderr.write(`Showing ${items.length} entries; more are cached (raise --limit to see the rest).\n`)
  }

  if (opts.json === true) {
    process.stdout.write(displaySafeJson(items) + '\n')
    return
  }
  if (items.length === 0) {
    emit('No history entries found (no cached bash outputs or web fetches).')
    return
  }
  const pad = (s: string, n: number) => (s.length >= n ? s : s + ' '.repeat(n - s.length))
  emit(`${pad('type', 5)}  ${pad('id', 18)}  summary`)
  for (const item of items) {
    const preview = item.summary.length > 80 ? safeSlice(item.summary, 77) + '...' : item.summary
    emit(`${pad(item.type, 5)}  ${pad(displaySafeText(item.id), 18)}  ${displaySafeText(preview)}`)
  }
}
