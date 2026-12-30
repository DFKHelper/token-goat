/** Text-processing and session/index/config CLI commands (Family C2). Commands: todo, trace, logfold, lockdeps (pure text), note, hot, recent, ignores (session/index/config integration). */

import * as fs from 'fs'
import * as path from 'path'

import { load as loadYaml } from 'js-yaml'

import { SKIP_DIRS } from './baseline.js'
import { getProjectConfigInfo, loadConfig, resolveConfigKeyLayer } from './config.js'
import { layerAnnotation, layerJson } from './config_commands.js'
import { tokenGoatHome } from './disk_cache.js'
import { emitErr } from './emit.js'
import { ownGet } from './own_lookup.js'
import { displaySafeText, toDisplayPath, displaySafeJson } from './paths.js'
import { autoNoteAnchor, resolveNoteAnchor } from './cli_file_ops.js'
import { listingAnchorStatus } from './note_anchor.js'
import { findProject, getDisplayRoot, type Project } from './project.js'
import { adoptMovedNotes, anchorLabel, clearScope, detailsLabel, loadScopeEntries, MAX_ENTRIES as MAX_NOTE_ENTRIES, noteAgeLabel, normalizeNoteDetails, notesScopeFor, oneLineNoteValue, recordNotesHome, setEntry, unsetScopeEntry, type NoteDetailsInput, type NoteEntry, type NotesScope } from './project_memory.js'
import { getSessionFiles } from './session.js'
import { resolveSavedSession } from './compact.js'
import { echoedValue } from './hint_suggestion_guard.js'
import { decodeSource } from './encoding.js'
import { foldPath, requirePositiveStrictInt } from './util.js'
import { suggestPackageNames } from './util_suggest.js'
import { detectWalkMode } from './walk_mode.js'
import { LOCK_PRIORITY } from './lockfiles.js'
import { cmdTodo } from './text_todo.js'
import { cmdTrace, isPathUnderRoot } from './text_trace.js'
import { cmdLogfold } from './text_logfold.js'
import { sourceLines } from './source_lines.js'
import { assertReadAllowed } from './read_deny.js'

export { cmdTodo, cmdTrace, cmdLogfold }

// ── Shared utilities ────────────────────────────────────────────────────────

/** Split a lock file's text into lines, reading CRLF and a lone CR as line breaks. */
function splitLines(text: string): string[] {
  return sourceLines(text)
}


// ── lockdeps ─────────────────────────────────────────────────────────────────

export interface DepEntry {
  name: string
  version: string
  kind: 'direct' | 'transitive' | 'unknown'
}

export function findLockfile(startPath: string): { file: string; others: string[] } | null {
  const stat = fs.statSync(startPath, { throwIfNoEntry: false })
  if (stat !== undefined && stat.isFile()) {
    // An explicit lockfile path is the caller's actual choice -- honor it directly instead of falling through to a directory-based priority search, which would silently discard it in favor of whatever LOCK_PRIORITY picks from its containing directory.
    return { file: startPath, others: [] }
  }
  const dir = stat !== undefined && stat.isDirectory() ? startPath : path.dirname(startPath)

  const found: string[] = []
  for (const name of LOCK_PRIORITY) {
    const candidate = path.join(dir, name)
    if (fs.existsSync(candidate)) found.push(candidate)
  }
  // also look for requirements*.txt; requirements.txt leads, the rest follow in code-unit order, never in directory listing order
  try {
    const entries = fs.readdirSync(dir).filter((e) => /^requirements.*\.txt$/.test(e))
    entries.sort((a, b) => (a === 'requirements.txt' ? -1 : b === 'requirements.txt' ? 1 : a < b ? -1 : a > b ? 1 : 0))
    for (const e of entries) {
      const p = path.join(dir, e)
      if (!found.includes(p)) found.push(p)
    }
  } catch {
    // ignore
  }

  if (found.length === 0) return null
  const primary = found[0] as string
  return { file: primary, others: found.slice(1) }
}

interface V1PackageLockDependency {
  version?: string
  dev?: boolean
  optional?: boolean
  requires?: Record<string, string>
  dependencies?: Record<string, V1PackageLockDependency>
}

// npm v1 lockfiles (lockfileVersion: 1, npm 5/6) have no `packages` map; deps instead live in a nested `dependencies` tree. Recursively flatten it into the same DepEntry shape the v2/v3 `packages` path produces, so downstream output is format-agnostic.
function collectV1Dependencies(
  deps: Record<string, V1PackageLockDependency>,
  directNames: ReadonlySet<string> | null,
  out: DepEntry[],
): void {
  for (const [name, val] of Object.entries(deps)) {
    out.push({ name, version: val.version ?? '', kind: directNames !== null && directNames.has(name) ? 'direct' : 'transitive' })
    if (val.dependencies !== undefined) collectV1Dependencies(val.dependencies, null, out)
  }
}

/** The names a v1 lock file's project declares directly. A v1 file has no root entry and hoists transitive packages to the top level, so the neighbouring package.json says which are direct; a package.json that is missing, unreadable, malformed or denied by the Read rules counts as absent, and then a top-level package is direct only when no entry in the tree lists it in `requires`. */
function npmV1DirectNames(lockPath: string | undefined, top: Record<string, V1PackageLockDependency>): Set<string> {
  if (lockPath !== undefined) {
    try {
      const manifest = path.join(path.dirname(lockPath), 'package.json')
      assertReadAllowed(manifest)
      const raw = JSON.parse(decodeSource(fs.readFileSync(manifest))) as Record<string, unknown>
      const names = new Set<string>()
      for (const field of ['dependencies', 'devDependencies', 'optionalDependencies']) {
        const map = raw[field]
        if (typeof map === 'object' && map !== null && !Array.isArray(map)) for (const n of Object.keys(map)) names.add(n)
      }
      return names
    } catch {
      // absent, denied, unreadable or malformed: use the lock file's own requires below
    }
  }
  const required = new Set<string>()
  const walk = (deps: Record<string, V1PackageLockDependency>): void => {
    for (const val of Object.values(deps)) {
      for (const n of Object.keys(val.requires ?? {})) required.add(n)
      if (val.dependencies !== undefined) walk(val.dependencies)
    }
  }
  walk(top)
  return new Set(Object.keys(top).filter((n) => !required.has(n)))
}

function parsePackageLockJson(content: string, lockPath?: string): DepEntry[] {
  const raw = JSON.parse(content) as {
    packages?: Record<string, { version?: string; dev?: boolean; peer?: boolean }>
    name?: string
    dependencies?: Record<string, V1PackageLockDependency>
  }
  if (raw.packages === undefined && raw.dependencies !== undefined) {
    const deps: DepEntry[] = []
    collectV1Dependencies(raw.dependencies, npmV1DirectNames(lockPath, raw.dependencies), deps)
    return deps
  }
  const pkgs = raw.packages ?? {}
  // optionalDependencies must count as direct the same as dependencies/devDependencies -- an npm v2/v3 lockfile's root "" entry carries all three sibling maps (mirrors package.json's own three top-level dependency fields), and parsePnpmLock's rootSections handling already folds pnpm's equivalent root optionalDependencies into its direct-version set below. Omitting it here mislabeled any package declared only as optional (e.g. fsevents) as 'transitive'.
  const directDeps =
    (pkgs[''] as { dependencies?: Record<string, unknown>; devDependencies?: Record<string, unknown>; optionalDependencies?: Record<string, unknown> } | undefined) ?? {}
  const allDirect = new Set([
    ...Object.keys(directDeps.dependencies ?? {}),
    ...Object.keys(directDeps.devDependencies ?? {}),
    ...Object.keys(directDeps.optionalDependencies ?? {}),
  ])
  const deps: DepEntry[] = []
  for (const [key, val] of Object.entries(pkgs)) {
    if (key === '') continue
    const name = key.split('node_modules/').pop() ?? key
    const version = (val as { version?: string }).version ?? ''
    // A package is genuinely direct only when its own key IS the top-level `node_modules/<name>` entry, not merely when its bare name happens to match a direct dependency's name. Checking allDirect.has(name) alone mislabels a nested transitive dependency as direct whenever a deeper package (e.g. node_modules/some-lib/node_modules/semver) pulls in a different version of a package that also happens to be a top-level direct dependency (semver).
    const isTopLevel = key === `node_modules/${name}`
    deps.push({ name, version, kind: isTopLevel && allDirect.has(name) ? 'direct' : 'transitive' })
  }
  return deps
}

function parseYarnLock(content: string): DepEntry[] {
  const deps: DepEntry[] = []
  const headerRe = /^"?(@?[^@"]+)@/
  const versionRe = /^\s{2}version[:\s]+"?([^"\s]+)"?/
  const lines = splitLines(content)
  let pendingName: string | null = null
  for (const line of lines) {
    if (line.trim() === '' || line.startsWith('#')) { pendingName = null; continue }
    if (!line.startsWith(' ') && !line.startsWith('\t')) {
      const m = headerRe.exec(line)
      if (m !== null) pendingName = m[1]?.trim() ?? null
      continue
    }
    if (pendingName !== null) {
      const vm = versionRe.exec(line)
      if (vm !== null) {
        deps.push({ name: pendingName, version: vm[1] ?? '', kind: 'unknown' })
        pendingName = null
      }
    }
  }
  return deps
}

function parseTomlPackages(content: string): DepEntry[] {
  const deps: DepEntry[] = []
  const lines = splitLines(content)
  let inPackage = false
  let name = ''
  let version = ''
  for (const line of lines) {
    if (/^\[\[package\]\]/.test(line)) {
      if (inPackage && name) deps.push({ name, version, kind: 'unknown' })
      inPackage = true
      name = ''
      version = ''
      continue
    }
    // Any other array-of-tables header (Cargo's `[[patch.unused]]`) ends the package, so its own `name` and `version` lines are not read as the package's.
    if (inPackage && /^\[\[/.test(line)) {
      if (name) deps.push({ name, version, kind: 'unknown' })
      inPackage = false
      continue
    }
    if (inPackage && /^name\s*=/.test(line)) {
      const m = /=\s*"([^"]+)"/.exec(line)
      if (m !== null) name = m[1] ?? ''
    }
    if (inPackage && /^version\s*=/.test(line)) {
      const m = /=\s*"([^"]+)"/.exec(line)
      if (m !== null) version = m[1] ?? ''
    }
  }
  if (inPackage && name) deps.push({ name, version, kind: 'unknown' })
  return deps
}

function parsePipfileLock(content: string): DepEntry[] {
  const raw = JSON.parse(content) as {
    default?: Record<string, { version?: string }>
    develop?: Record<string, { version?: string }>
  }
  // Pipfile.lock's default/develop sections list the full resolved set (direct and transitive alike) with no dependency-edge data to tell them apart -- same limitation as parseTomlPackages/parseYarnLock/parseRequirementsTxt below, all of which correctly report 'unknown' rather than guessing 'direct' for every entry.
  const deps: DepEntry[] = []
  for (const [name, meta] of Object.entries(raw.default ?? {})) {
    deps.push({ name, version: (meta.version ?? '').replace(/^==/, ''), kind: 'unknown' })
  }
  for (const [name, meta] of Object.entries(raw.develop ?? {})) {
    deps.push({ name, version: (meta.version ?? '').replace(/^==/, ''), kind: 'unknown' })
  }
  return deps
}

// A requirement that is only an address (`git+https://host/MyProject.git@v1.0`, a `.whl` or `.zip` URL, optionally behind `-e`) names its package by the last path segment: a wheel file name is `name-version-...`, a source archive `name-version.ext`, a repository `name.git`.
function requirementAddressEntry(raw: string): DepEntry | null {
  const m = /^\s*(?:-e\s+|--editable[\s=]+)?(?:[a-z][a-z0-9+.-]*\+)?[a-z][a-z0-9+.-]*:\/\/(\S+)/i.exec(raw)
  if (m === null) return null
  const address = (m[1] ?? '').split('#')[0]?.split('?')[0] ?? ''
  let last = address.split('/').filter((p) => p !== '').pop() ?? ''
  const hostOnly = !address.includes('/')
  if (hostOnly) return null
  try {
    last = decodeURIComponent(last)
  } catch {
    // An undecodable segment is read as written.
  }
  const wheel = /^([A-Za-z0-9_.]+)-(\d[^-]*)(?:-.*)?\.whl$/i.exec(last)
  if (wheel !== null) return { name: wheel[1] ?? '', version: wheel[2] ?? '', kind: 'unknown' }
  const archive = /^(.+?)-(\d.*?)\.(?:tar\.gz|tar\.bz2|tar\.xz|tgz|zip)$/i.exec(last)
  if (archive !== null) return { name: archive[1] ?? '', version: archive[2] ?? '', kind: 'unknown' }
  const name = last.replace(/@.*$/, '').replace(/\.git$/i, '')
  if (/\.(?:whl|zip|tgz|tar(?:\.\w+)?)$/i.test(name)) return null
  return /^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(name) ? { name, version: '', kind: 'unknown' } : null
}

function parseRequirementsTxt(content: string): DepEntry[] {
  const deps: DepEntry[] = []
  for (const raw of splitLines(content)) {
    // A whole-line comment (line starts with '#', ignoring leading whitespace) is never a requirement spec, even when its text happens to mention "#egg=" -- e.g. a doc comment giving a VCS-install example. Skip it before the egg-fragment recovery below gets a chance to treat that mention as a real dependency (regression from the #104 fix, which applied the recovery unconditionally to every raw line).
    if (/^\s*#/.test(raw)) continue
    // A VCS direct reference (git+https://..., hg+..., etc.) legally uses '#' as a URL-fragment delimiter for '#egg=<name>', not a comment marker -- stripping at the first '#' truncates the URL and leaves the name-capture regex below matching the URL scheme ("git") instead of the real package name. Recover the name from the fragment before the generic comment-strip would otherwise discard it. Only apply the egg-fragment recovery when the line itself IS the VCS spec (starts with a VCS scheme, optionally behind pip's editable-install flag). An ordinary pinned dependency with a trailing inline comment that merely mentions "#egg=" (e.g. documenting an alternate install method) must not have its real spec discarded and replaced by a fabricated dependency parsed from the comment. The optional `-e `/`--editable[= ]` prefix covers pip's editable-install form (`-e git+https://github.com/x/y.git#egg=y`) -- pip's own documentation recommends this exact shape for a VCS dependency, making it at least as common as the non-editable form already handled above. Without it, the line falls through to the generic `line.startsWith('-')` guard below (added to skip pip flag lines like `-r other.txt`), which also matches `-e ...` and silently drops the whole dependency -- not just its egg name, the entry itself never appears in `lockdeps`'s output at all.
    const eggMatch = /^\s*(?:-e\s+|--editable[\s=]+)?(?:git|hg|svn|bzr)\+.*#egg=([A-Za-z0-9_.-]+)/.exec(raw)
    if (eggMatch !== null) {
      deps.push({ name: eggMatch[1] ?? '', version: '', kind: 'unknown' })
      continue
    }
    const addressed = requirementAddressEntry(raw)
    if (addressed !== null) {
      deps.push(addressed)
      continue
    }
    const line = raw.split('#')[0]?.trim() ?? ''
    if (!line || line.startsWith('-')) continue
    // The optional `[extras]` (e.g. `requests[security]`, `celery[redis]`, `uvicorn[standard]`) sits between the name and the version operator, so it must be consumed explicitly or the version-capture group never reaches the `==`/`>=` that follows -- dropping the version for every extras-qualified requirement. The operator class must also include `~` for PEP 440's `~=` compatible-release operator, another idiomatic form whose version was silently lost.
    const m = /^([A-Za-z0-9_.-]+)(?:\[[^\]]*\])?\s*(?:[>=!~<]+\s*([^\s,;]+))?/.exec(line)
    if (m !== null) {
      deps.push({ name: m[1] ?? '', version: m[2] ?? '', kind: 'unknown' })
    }
  }
  return deps
}

// A pnpm-lock.yaml `packages` key is `name@version` (scoped: `@scope/name@version`), optionally prefixed with a leading `/` (lockfileVersion < 9's key style) and/or suffixed with one or more `(peerName@peerVersion)` parenthetical groups recording which peer-dependency resolution this particular package variant was built against (e.g. `react-redux@8.1.0(react@18.2.0)`). Both must be stripped before splitting on the version-separating `@`, and a scoped name's own leading `@` must be skipped over when searching for that separator or `@scope/name@1.0.0` mis-splits at the scope's `@` instead of the real one.
//
// lockfileVersion 9 NESTS peer suffixes when a peer itself has peers, e.g. `@testing-library/react@13.4.0(react-dom@18.2.0(react@18.2.0))(react@18.2.0)`. A single `/(\([^()]*\))+$/` regex can't strip that -- `[^()]*` cannot span the inner `(`, so it removed only the last group and left `(react-dom@18.2.0(react@18.2.0))` fused into the version. Walk the trailing balanced parenthetical groups from the end instead: a semver version never contains parens, so every back-to-back balanced `(...)` group at the tail is peer metadata.
function stripPnpmPeerSuffix(value: string): string {
  let end = value.length
  while (end > 0 && value[end - 1] === ')') {
    let depth = 0
    let i = end - 1
    for (; i >= 0; i--) {
      const ch = value[i]
      if (ch === ')') depth++
      else if (ch === '(') {
        depth--
        if (depth === 0) break
      }
    }
    // Unbalanced (stray ')') -- leave the string untouched rather than truncate real content.
    if (depth !== 0 || i < 0) break
    end = i
  }
  return value.slice(0, end)
}

// Legacy pnpm (`lockfileVersion` < 6) suffixes a resolved version with `_<peerSpec>` instead of the modern `(peerName@peerVersion)` parenthetical form, e.g. `1.0.0_react@16.0.0`. Semver versions never contain `_`, so truncating at the first one is safe.
function stripPnpmLegacyPeerHash(value: string): string {
  const idx = value.indexOf('_')
  return idx === -1 ? value : value.slice(0, idx)
}

function splitPnpmPackageKey(rawKey: string): { name: string; version: string } | null {
  const key = stripPnpmPeerSuffix(rawKey.startsWith('/') ? rawKey.slice(1) : rawKey)
  const scoped = key.startsWith('@')
  const nameSearchStart = scoped ? key.indexOf('/') : 0
  if (scoped && nameSearchStart === -1) return null
  // A tarball or git dependency's key is `name@<address>`, and the address holds `/` and `:`, so the version separator is the `@` just before the scheme.
  const addressAt = key.slice(nameSearchStart).search(/@(?:https?|git\+[a-z]+|git|file|link):/)
  if (addressAt > 0) {
    const name = key.slice(0, nameSearchStart + addressAt)
    const version = key.slice(nameSearchStart + addressAt + 1)
    return name ? { name, version } : null
  }
  // Legacy (lockfileVersion < 6) keys are slash-separated (`/lodash/4.17.21`, `/@babel/core/7.12.10_@babel+core@7.12.10`) rather than `@`-separated, and their optional `_<peerSpec>` suffix can itself contain an `@` -- so an `@`-first search can mis-split a legacy key at that embedded `@` instead of falling through to the slash-based parse below. Checking for an *additional* `/` past the scope's own first `/` (or, for an unscoped name, any `/` at all) distinguishes the two styles unambiguously: neither modern key style ever contains a second `/` before its version.
  const additionalSlashIdx = key.indexOf('/', nameSearchStart + 1)
  if (additionalSlashIdx !== -1) {
    const name = key.slice(0, additionalSlashIdx)
    const version = stripPnpmLegacyPeerHash(key.slice(additionalSlashIdx + 1))
    if (!name || !version) return null
    return { name, version }
  }
  const versionSepIdx = key.indexOf('@', nameSearchStart + 1)
  if (versionSepIdx === -1) return null
  const name = key.slice(0, versionSepIdx)
  const version = key.slice(versionSepIdx + 1)
  if (!name || !version) return null
  return { name, version }
}

// Collects name -> resolved version (peer-suffix stripped, matching splitPnpmPackageKey's own stripping of `packages` keys) from one importer dependency section (`dependencies`/`devDependencies`/`optionalDependencies`). lockfileVersion 6+ shapes each entry as `{ specifier: '^1.0.0', version: '1.0.0' }`; legacy (`lockfileVersion` < 6) root dependency sections instead use a bare resolved-version string directly, e.g. `{ lodash: '4.17.21' }`.
function collectPnpmDirectVersions(section: unknown, out: Map<string, string>): void {
  if (section === null || typeof section !== 'object') return
  for (const [name, val] of Object.entries(section as Record<string, unknown>)) {
    if (typeof val === 'string' && val) {
      out.set(name, stripPnpmLegacyPeerHash(stripPnpmPeerSuffix(val)))
      continue
    }
    const version = (val as { version?: unknown } | undefined)?.version
    if (typeof version === 'string' && version) out.set(name, stripPnpmPeerSuffix(version))
  }
}

// pnpm-lock.yaml has real edge data (unlike yarn.lock/TOML/Pipfile.lock's flat resolved sets), so direct-vs-transitive is derived precisely: a `packages` entry counts as 'direct' only when its own name AND resolved version match a root-project dependency, not merely by name -- a package can legitimately appear at one resolved version as a direct dependency and at another as a transitive one (e.g. via peer-dependency-driven duplicate resolution), and a name-only match would mislabel the transitive variant too. lockfileVersion >= 9 nests every workspace project's dependency sections under `importers`, keyed by project path relative to the lockfile ('.' for the root/only project in a non-workspace repo); lockfileVersion < 9 has `dependencies`/`devDependencies` directly at the document root instead, with no `importers` wrapper at all.
function parsePnpmLock(content: string): DepEntry[] {
  let raw: unknown
  try {
    raw = loadYaml(content)
  } catch (error) {
    // A lock that does not parse is not a lock with no packages: say so, as the npm and yarn parsers would.
    throw new Error('pnpm-lock.yaml is not valid YAML', { cause: error })
  }
  if (raw === null || typeof raw !== 'object') return []
  const doc = raw as {
    importers?: Record<string, { dependencies?: unknown; devDependencies?: unknown; optionalDependencies?: unknown }>
    dependencies?: unknown
    devDependencies?: unknown
    optionalDependencies?: unknown
    packages?: Record<string, unknown>
  }

  const directVersions = new Map<string, string>()
  const rootSections = doc.importers !== undefined ? doc.importers['.'] : doc
  collectPnpmDirectVersions(rootSections?.dependencies, directVersions)
  collectPnpmDirectVersions(rootSections?.devDependencies, directVersions)
  collectPnpmDirectVersions(rootSections?.optionalDependencies, directVersions)

  const deps: DepEntry[] = []
  for (const key of Object.keys(doc.packages ?? {})) {
    const parsed = splitPnpmPackageKey(key)
    if (parsed === null) continue
    const isDirect = directVersions.get(parsed.name) === parsed.version
    deps.push({ name: parsed.name, version: parsed.version, kind: isDirect ? 'direct' : 'transitive' })
  }
  return deps
}

const KNOWN_LOCK_BASENAMES = new Set(['package-lock.json', 'yarn.lock', 'pnpm-lock.yaml', 'poetry.lock', 'uv.lock', 'Cargo.lock', 'Pipfile.lock'])

// Userinfo in a package address (`git+https://user:token@host/...`) is a credential; a bare `git@` ssh user is not.
const ADDRESS_USERINFO_RE = /(\b[a-z][a-z0-9+.-]*:\/\/)(?!git@)[^\s/@]+@/gi

export function hideAddressCredentials(text: string): string {
  return text.replace(ADDRESS_USERINFO_RE, (_m, scheme: string) => `${scheme}[redacted]@`)
}

const SUPPORTED_LOCK_NAMES = 'package-lock.json, yarn.lock, pnpm-lock.yaml, poetry.lock, uv.lock, Cargo.lock, Pipfile.lock, or a pip requirements file ending in .txt'

export function parseLockFile(filePath: string): { deps: DepEntry[]; format: string } {
  const base = path.basename(filePath)
  assertReadAllowed(filePath)
  if (!KNOWN_LOCK_BASENAMES.has(base) && !/\.txt$/i.test(base)) {
    throw new Error(`Unknown lock file ${echoedValue(base)}; supported: ${SUPPORTED_LOCK_NAMES}`)
  }
  const content = decodeSource(fs.readFileSync(filePath))
  if (base === 'package-lock.json') return { format: 'npm', deps: parsePackageLockJson(content, filePath) }
  if (base === 'yarn.lock') return { format: 'yarn', deps: parseYarnLock(content) }
  if (base === 'pnpm-lock.yaml') return { format: 'pnpm', deps: parsePnpmLock(content) }
  if (base === 'poetry.lock') return { format: 'poetry', deps: parseTomlPackages(content) }
  if (base === 'uv.lock') return { format: 'uv', deps: parseTomlPackages(content) }
  if (base === 'Cargo.lock') return { format: 'cargo', deps: parseTomlPackages(content) }
  if (base === 'Pipfile.lock') return { format: 'pipfile', deps: parsePipfileLock(content) }
  return { format: 'requirements', deps: parseRequirementsTxt(content) }
}

// ── lockdeps --package (single-package query) ────────────────────────────────

// name -> declared direct-dependency names, plus the set of top-level/direct project dependency names. Only npm's lockfile (v1 nested `dependencies`, or v2/v3 `packages`) actually records edges between packages -- the other formats this file parses (yarn.lock, poetry/uv/Cargo's `[[package]]` TOML blocks, Pipfile.lock, requirements.txt) are flattened here into name/version/kind only, with no graph data to walk. Returns null for any format where edge extraction isn't implemented. `edges` unions the declared edges of every copy of a name (the dependents search walks all copies); `copies` keeps them per lock path, so a query shows the edges of the copy whose version it prints.
interface NpmCopy {
  version: string
  deps: string[]
}
interface NpmEdges {
  edges: Map<string, string[]>
  copies: Map<string, NpmCopy[]>
  directNames: Set<string>
}

function addNpmCopy(edges: Map<string, string[]>, copies: Map<string, NpmCopy[]>, name: string, version: string, deps: string[]): void {
  copies.set(name, [...(copies.get(name) ?? []), { version, deps }])
  edges.set(name, [...new Set([...(edges.get(name) ?? []), ...deps])])
}

function buildNpmEdges(content: string, lockPath?: string): NpmEdges | null {
  const raw = JSON.parse(content) as {
    packages?: Record<
      string,
      {
        version?: string
        dependencies?: Record<string, string>
        devDependencies?: Record<string, string>
        optionalDependencies?: Record<string, string>
      }
    >
    dependencies?: Record<string, V1PackageLockDependency>
  }

  if (raw.packages === undefined && raw.dependencies !== undefined) {
    const edges = new Map<string, string[]>()
    const copies = new Map<string, NpmCopy[]>()
    const directNames = npmV1DirectNames(lockPath, raw.dependencies)
    const walk = (deps: Record<string, V1PackageLockDependency>): void => {
      for (const [name, val] of Object.entries(deps)) {
        // A name can recur at deeper nesting with a different resolved version (diamond dependency); each copy keeps its own edges.
        addNpmCopy(edges, copies, name, val.version ?? '', val.requires !== undefined ? Object.keys(val.requires) : [])
        if (val.dependencies !== undefined) walk(val.dependencies)
      }
    }
    walk(raw.dependencies)
    return { edges, copies, directNames }
  }

  const pkgs = raw.packages
  if (pkgs === undefined) return null
  // Same optionalDependencies gap as parsePackageLockJson's allDirect above: without it, a package declared only as optional at the project root is excluded from directNames and so never appears as a possible source in findReverseDirectDeps's "depended on by direct deps" DFS, even though it is genuinely one of the project's own top-level dependencies.
  const rootEntry = pkgs[''] as
    | { dependencies?: Record<string, string>; devDependencies?: Record<string, string>; optionalDependencies?: Record<string, string> }
    | undefined
  const directNames = new Set([
    ...Object.keys(rootEntry?.dependencies ?? {}),
    ...Object.keys(rootEntry?.devDependencies ?? {}),
    ...Object.keys(rootEntry?.optionalDependencies ?? {}),
  ])
  const edges = new Map<string, string[]>()
  const copies = new Map<string, NpmCopy[]>()
  for (const [key, val] of Object.entries(pkgs)) {
    if (key === '') continue
    const name = key.split('node_modules/').pop() ?? key
    addNpmCopy(edges, copies, name, val.version ?? '', [
      ...new Set([...Object.keys(val.dependencies ?? {}), ...Object.keys(val.devDependencies ?? {}), ...Object.keys(val.optionalDependencies ?? {})]),
    ])
  }
  return { edges, copies, directNames }
}

// DFS from each top-level/direct project dependency, checking whether `target` is reachable through the declared-edge graph. Cycle-safe via a per-source `seen` set.
function findReverseDirectDeps(target: string, edges: Map<string, string[]>, directNames: Set<string>): string[] {
  const result: string[] = []
  for (const direct of directNames) {
    if (direct === target) continue
    const seen = new Set<string>([direct])
    const stack = [...(edges.get(direct) ?? [])]
    let reaches = false
    while (stack.length > 0) {
      const cur = stack.pop() as string
      if (seen.has(cur)) continue
      seen.add(cur)
      if (cur === target) {
        reaches = true
        break
      }
      for (const next of edges.get(cur) ?? []) stack.push(next)
    }
    if (reaches) result.push(direct)
  }
  return result.sort()
}

function cmdLockdepsPackage(lockfile: string, format: string, deps: DepEntry[], query: string, json: boolean): void {
  const matches = deps.filter((d) => d.name === query)
  if (matches.length === 0) {
    const suggestions = suggestPackageNames(query, deps.map((d) => d.name))
    const hint = suggestions.length > 0 ? ` (did you mean: ${suggestions.join(', ')}?)` : ''
    throw new Error(`Package ${echoedValue(query)} not found in ${lockfile}${hint}`)
  }

  // A package can resolve to more than one version across a lockfile's nested node_modules tree; prefer the top-level/direct pin as "the" version and surface the rest via otherVersions rather than silently picking an arbitrary transitive copy.
  const primary = matches.find((d) => d.kind === 'direct') ?? (matches[0] as DepEntry)
  const otherVersions = [...new Set(matches.filter((d) => d.version !== primary.version).map((d) => d.version))]

  const graph = format === 'npm' ? buildNpmEdges(decodeSource(fs.readFileSync(lockfile)), lockfile) : null
  const graphAvailable = graph !== null
  const shownCopy = graph?.copies.get(query)?.find((c) => c.version === primary.version) ?? graph?.copies.get(query)?.[0]
  const dependsOn = [...(shownCopy?.deps ?? [])].sort().map(hideAddressCredentials)
  const dependedOnBy = graph !== null ? findReverseDirectDeps(query, graph.edges, graph.directNames).map(hideAddressCredentials) : []

  if (json) {
    process.stdout.write(
      displaySafeJson(
        { file: lockfile, format, package: primary.name, version: primary.version, kind: primary.kind, otherVersions, graphAvailable, dependsOn, dependedOnBy }) + '\n',
    )
    return
  }

  process.stdout.write(`Lockfile: ${displaySafeText(lockfile)}  (${format})\n`)
  process.stdout.write(`Package: ${displaySafeText(primary.name)}\n`)
  process.stdout.write(`Version: ${displaySafeText(primary.version)}${primary.kind === 'unknown' ? '' : `  (${displaySafeText(primary.kind)})`}\n`)
  if (otherVersions.length > 0) process.stdout.write(`Other versions in lockfile: ${otherVersions.map(displaySafeText).join(', ')}\n`)
  if (!graphAvailable) {
    process.stdout.write(`\nDependency graph not available for format ${echoedValue(format)} (only npm package-lock.json exposes package-to-package edges).\n`)
    return
  }
  process.stdout.write(`\nDepends on (${dependsOn.length}):\n`)
  if (dependsOn.length === 0) process.stdout.write('  (none)\n')
  for (const n of dependsOn) process.stdout.write(`  ${displaySafeText(n)}\n`)
  process.stdout.write(`\nDepended on by direct/top-level deps (${dependedOnBy.length}):\n`)
  if (dependedOnBy.length === 0) process.stdout.write('  (none)\n')
  for (const n of dependedOnBy) process.stdout.write(`  ${displaySafeText(n)}\n`)
}

export function cmdLockdeps(filePath: string | undefined, opts: { json?: boolean; package?: string }): void {
  const target = filePath !== undefined ? path.resolve(filePath) : process.cwd()
  const found = findLockfile(target)
  if (found === null) {
    throw new Error('No lockfile found. Expected one of: ' + LOCK_PRIORITY.join(', ') + ', requirements*.txt')
  }

  const parsed = parseLockFile(found.file)
  const format = parsed.format
  const deps = parsed.deps.map((d) => ({ ...d, name: hideAddressCredentials(d.name), version: hideAddressCredentials(d.version) }))
  const others = found.others

  if (opts.package !== undefined) {
    cmdLockdepsPackage(found.file, format, deps, opts.package, opts.json === true)
    return
  }

  if (opts.json === true) {
    process.stdout.write(displaySafeJson({ file: found.file, format, total: deps.length, others, deps }) + '\n')
    return
  }

  process.stdout.write(`Lockfile: ${displaySafeText(found.file)}  (${format})\n`)
  if (others.length > 0) process.stdout.write(`Other lockfiles found (not parsed): ${others.map(displaySafeText).join(', ')}\n`)
  process.stdout.write(`Total: ${deps.length} packages\n\n`)
  for (const dep of deps) {
    // npm allows any string as a key in a package-lock `packages` map, newlines included, so a dependency name and version are third-party text landing in a listing row of token-goat's own.
    const kindLabel = dep.kind === 'unknown' ? '' : `  (${displaySafeText(dep.kind)})`
    process.stdout.write(`${displaySafeText(dep.name)}  ${displaySafeText(dep.version)}${kindLabel}\n`)
  }
}

// ── note ─────────────────────────────────────────────────────────────────────

function resolveProject(): Project {
  const project = findProject(process.cwd())
  if (project === null) throw new Error('No project root found from cwd. Is this inside a project (git repo, package.json, etc.)?')
  return project
}

/** The notes scope of the project holding the working directory: the same one the session-start hook reads, so list, get and delete agree with what a session is shown. */
function resolveNotesScope(): NotesScope {
  const scope = notesScopeFor(process.cwd())
  if (scope === null) throw new Error('No project root found from cwd. Is this inside a project (git repo, package.json, etc.)?')
  adoptMovedNotes(scope.root, scope.hash)
  return scope
}

/** A note value as the human-facing note lines print it: one line, with control characters escaped. A note can hold text copied from a page or a tool's output, so an ESC sequence in it would otherwise reach the terminal from `note set` and `note list`; `note get` stays byte-verbatim for scripts. */
function noteValueForDisplay(value: string): string {
  return displaySafeText(oneLineNoteValue(value))
}

/** The `note list --json` view of a note: its lesson alone, as before, unless it carries a cue, evidence or verdict, when the lesson and those fields together. A note without evidence stays a bare string, so a consumer written before notes carried evidence reads every note it knew exactly as it did. */
function noteJsonView(note: NoteEntry): string | Record<string, string> {
  const { cue, evidence, verdict } = note
  if (cue === undefined && evidence === undefined && verdict === undefined) return note.value
  return { value: note.value, ...(cue === undefined ? {} : { cue }), ...(evidence === undefined ? {} : { evidence }), ...(verdict === undefined ? {} : { verdict }) }
}

export function cmdNote(
  action: string,
  key: string | undefined,
  value: string | undefined,
  opts: { json?: boolean; anchor?: string } & NoteDetailsInput,
): void {
  const act = action.toLowerCase()
  for (const flag of ['anchor', 'cue', 'evidence', 'verdict'] as const) {
    if (opts[flag] !== undefined && act !== 'set') throw new Error(`--${flag} applies to note set only`)
  }

  if (act === 'list') {
    const project = resolveNotesScope()
    if (opts.json === true) {
      process.stdout.write(displaySafeJson(Object.fromEntries(Object.entries(loadScopeEntries(project)).map(([k, note]) => [k, noteJsonView(note)]))) + '\n')
    } else {
      const pairs = Object.entries(loadScopeEntries(project))
      if (pairs.length === 0) {
        process.stdout.write('(no notes set)\n')
      } else {
        const now = Date.now()
        const statusOf = listingAnchorStatus()
        for (const [k, note] of pairs) {
          const flag = note.anchor === undefined ? '' : anchorLabel(statusOf(project.root, note.anchor))
          process.stdout.write(`${k}${noteAgeLabel(note, now)}${flag}${displaySafeText(detailsLabel(note))} = ${noteValueForDisplay(note.value)}\n`)
        }
      }
    }
    return
  }

  if (act === 'clear') {
    clearScope(resolveNotesScope())
    process.stdout.write('Cleared all notes for this project.\n')
    return
  }

  if (act === 'get') {
    if (key === undefined) throw new Error('note get requires a key')
    const note = ownGet(loadScopeEntries(resolveNotesScope()), key)
    if (note === undefined) throw new Error(`Key not found: ${echoedValue(key)}`)
    process.stdout.write(note.value + '\n')
    // On stderr so stdout stays exactly the value for scripts; a person at a terminal still sees the marker the session-start block shows.
    const marker = detailsLabel(note).trim()
    if (marker !== '') emitErr(displaySafeText(`Note ${marker}`))
    return
  }

  if (act === 'unset') {
    if (key === undefined) throw new Error('note unset requires a key')
    if (!unsetScopeEntry(resolveNotesScope(), key)) throw new Error(`Key not found: ${echoedValue(key)}`)
    process.stdout.write(`Unset: ${key}\n`)
    return
  }

  if (act === 'set') {
    if (key === undefined) throw new Error('note set requires a key')
    if (value === undefined) throw new Error('note set requires a value')
    const details = normalizeNoteDetails(opts)
    const project = resolveNotesScope()
    // An explicit anchor that does not resolve is an error; one found in the note's own text is a convenience, and the note is set either way.
    const anchor = opts.anchor !== undefined ? resolveNoteAnchor(opts.anchor, project.root) : autoNoteAnchor(value, project.root) ?? undefined
    const { previous, evicted } = setEntry(project.hash, key, value, anchor, details)
    recordNotesHome(project.root, project.hash)
    process.stdout.write(`Set: ${key} = ${noteValueForDisplay(value)}\n`)
    if (details.cue !== undefined) process.stdout.write(`Cue: ${noteValueForDisplay(details.cue)}\n`)
    if (details.evidence !== undefined) process.stdout.write(`Evidence: ${noteValueForDisplay(details.evidence)}\n`)
    if (details.verdict !== undefined) process.stdout.write(`Verdict: ${details.verdict}\n`)
    if (anchor !== undefined) process.stdout.write(`Anchored to ${displaySafeText(anchor.file)}::${displaySafeText(anchor.symbol)}; the note is flagged once that symbol changes\n`)
    // A note set overwrites without asking, so say what it overwrote: the old finding is otherwise gone with no trace.
    if (previous !== undefined && previous !== value) process.stdout.write(`Replaced the previous value: ${noteValueForDisplay(previous)}\n`)
    for (const k of evicted) process.stdout.write(`Removed the oldest note to stay within ${MAX_NOTE_ENTRIES}: ${k}\n`)
    return
  }

  throw new Error(`Unknown note action: ${action}. Use: set, get, unset, list, clear`)
}

// ── hot ──────────────────────────────────────────────────────────────────────

interface HotEntry {
  path: string
  readCount: number
}

// Aggregates by foldPath(path) (a no-op on case-sensitive filesystems, see util.ts), not the raw path string -- normalizePath (paths.ts) only lowercases the drive-letter prefix, so the same physical file read under two different literal casings across separate sessions (e.g. a Read tool call typed with different capitalization) would otherwise land in two distinct map entries on a case-insensitive filesystem, splitting/undercounting its true readCount and potentially dropping it out of the --limit-bounded top-N results entirely. The first-seen raw casing is kept as the display path, matching cmdHot's --project filter's existing foldPath usage below.
function loadAllSessionReadCounts(): Map<string, { path: string; readCount: number }> {
  const sessionsDir = path.join(tokenGoatHome(), 'sessions')
  const totals = new Map<string, { path: string; readCount: number }>()
  let entries: fs.Dirent[]
  try {
    entries = fs.readdirSync(sessionsDir, { withFileTypes: true })
  } catch {
    return totals
  }
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue
    const filePath = path.join(sessionsDir, entry.name)
    let raw: unknown
    try {
      raw = JSON.parse(fs.readFileSync(filePath, 'utf8'))
    } catch {
      continue
    }
    if (raw === null || typeof raw !== 'object') continue
    const files = (raw as Record<string, unknown>)['files']
    if (!Array.isArray(files)) continue
    for (const f of files) {
      if (f === null || typeof f !== 'object') continue
      const fp = (f as Record<string, unknown>)['path']
      const rc = (f as Record<string, unknown>)['readCount']
      if (typeof fp !== 'string' || typeof rc !== 'number') continue
      const key = foldPath(fp)
      const existing = totals.get(key)
      totals.set(key, { path: existing?.path ?? fp, readCount: (existing?.readCount ?? 0) + rc })
    }
  }
  return totals
}

export function cmdHot(opts: { limit?: string; project?: boolean; json?: boolean }): void {
  // --limit 0 would slice the sorted entries list down to zero and print "No session read data found." -- an absolute claim about the cache's contents -- even when read history genuinely exists. Reject it with the same positive-number wording as a negative value, matching runFind's own --limit validation (read_commands.ts) and graph_commands.ts's --top validation for the same failure mode.
  const limit = opts.limit !== undefined ? requirePositiveStrictInt('--limit', opts.limit) : 20
  const totals = loadAllSessionReadCounts()

  let entries: HotEntry[] = [...totals.values()].map(({ path: p, readCount: rc }) => ({ path: p, readCount: rc }))
  const preProjectCount = entries.length

  if (opts.project === true) {
    // --project with no project above cwd is a refusal, as in every other project-scoped command, never a global listing.
    const project = resolveProject()
    // foldPath (not a bare .toLowerCase()) so the case-fold is gated on isCaseInsensitiveFs() and respects the TOKEN_GOAT_CASE_INSENSITIVE_FS test override, matching isProjectFrame's own case handling above -- a raw .toLowerCase() always folds regardless of platform, wrongly treating two differently-cased directories as the same path on a case-sensitive filesystem (e.g. this project's own Linux CI runner).
    const root = foldPath(project.root)
    entries = entries.filter((e) => isPathUnderRoot(foldPath(e.path), root))
  }

  entries.sort((a, b) => b.readCount - a.readCount)
  // Counted after the --project filter above and before the cap, so it states the number of rows this invocation could have returned. Counting before the filter would report a total for a different set than the one being paged -- the shape of an accounting defect this repo has shipped more than once.
  const eligibleCount = entries.length
  entries = entries.slice(0, limit)
  const truncated = entries.length < eligibleCount

  if (opts.json === true) {
    // Already an object payload, so the flag goes in-band where `hot --json | jq` can see it. The bare-array listings elsewhere cannot do this without breaking their consumers.
    process.stdout.write(displaySafeJson({ entries, truncated, totalCount: eligibleCount }) + '\n')
    return
  }

  if (entries.length === 0) {
    // Distinguish "read data exists but none of it falls under this project root" from "no read data recorded at all" -- same empty-vs-filtered-store distinction runNoteList makes for --stale-only, so --project finding nothing doesn't read as "no session read data exists" when data just lives elsewhere.
    if (opts.project === true && preProjectCount > 0) {
      const noun = preProjectCount === 1 ? 'file' : 'files'
      process.stdout.write(`No session read data under this project root (${preProjectCount} ${noun} recorded outside it).\n`)
      return
    }
    process.stdout.write('No session read data found.\n')
    return
  }

  const hotDisplayRoot = getDisplayRoot()
  for (const e of entries) {
    process.stdout.write(`${e.readCount}\t${displaySafeText(toDisplayPath(hotDisplayRoot, e.path))}\n`)
  }
  if (truncated) {
    process.stdout.write(`...and ${eligibleCount - entries.length} more (raise --limit to see them).\n`)
  }
}

// ── recent ──────────────────────────────────────────────────────────────────

interface RecentEntry {
  path: string
  readCount: number
  lastReadAt: number
  wasEdited: boolean
}

export function cmdRecent(nStr: string | undefined, opts: { json?: boolean }): void {
  // A limit of 0 would slice the sorted entries list down to zero and print "No files read in this session yet." -- an absolute claim about the session's contents -- even when files were genuinely read. Reject it with the same positive-number wording as a negative value, matching runFind's own --limit validation (read_commands.ts) and graph_commands.ts's --top validation for the same failure mode.
  const n = nStr !== undefined ? requirePositiveStrictInt('recent: limit', nStr) : 20
  // A command-line process holds nothing in memory, so it reads the saved session; a hook-process caller with files in memory keeps using them.
  const inMemory = [...getSessionFiles().values()]
  const saved = inMemory.length > 0 ? null : resolveSavedSession(process.env['CLAUDE_CODE_SESSION_ID'])
  const scope = saved === null ? (inMemory.length > 0 ? 'current-session' : 'none') : saved.scope
  const entries: RecentEntry[] = (saved === null ? inMemory : saved.files)
    .map((e) => ({ path: e.path, readCount: e.readCount, lastReadAt: e.lastReadAt, wasEdited: e.wasEdited }))
    .sort((a, b) => b.lastReadAt - a.lastReadAt)
    .slice(0, n)

  if (opts.json === true) {
    process.stdout.write(displaySafeJson({ entries, scope }) + '\n')
    return
  }

  if (scope === 'none') {
    process.stdout.write('# Recent files\nNo saved session found, so no read files can be listed.\n')
    return
  }
  const header = scope === 'most-recent-session'
    ? '# Recent files (most recent session, not necessarily the current one — use `token-goat hot` for cross-session)\n'
    : '# Recent files (current session only — use `token-goat hot` for cross-session)\n'
  process.stdout.write(header)
  if (entries.length === 0) {
    process.stdout.write('No files read in this session yet.\n')
    return
  }
  const recentDisplayRoot = getDisplayRoot()
  for (const e of entries) {
    const edited = e.wasEdited ? '  [edited]' : ''
    const ts = new Date(e.lastReadAt).toISOString()
    process.stdout.write(`${ts}  ${displaySafeText(toDisplayPath(recentDisplayRoot, e.path))}${edited}\n`)
  }
}

// ── ignores ──────────────────────────────────────────────────────────────────

const USER_SKIP_KEYS = ['skip_dirs', 'skip_files', 'skip_minified', 'large_file_skip_kb'] as const

interface IgnoresReport {
  // The user's own skip settings with each value's source (the `source` field `config get --json` uses): the layer that set it, so a project file or an environment variable is told apart from the user file.
  userSkipSettings: Record<string, Record<string, unknown>>
  walkMode: 'git' | 'non-git'
  // Scoped to `token-goat index` specifically -- it alone resolves files via requireTrackedFiles() (git ls-files in git mode, so .gitignore is genuinely honored there). `map`/`todo`/ `conflicts`/`hot --project` all resolve files via baseline.ts's walkProject instead, which never shells out to git and so never consults .gitignore regardless of walkMode -- see skipDirs below for what those commands actually exclude.
  indexRespectsGitignore: boolean
  // Scoped to `token-goat index --walk` specifically (walk_index.ts's isWalkExcluded) -- the only place `.env`/`.d.ts` filtering is wired in. `map`/`todo`/`conflicts`/`hot --project` never call it and so never exclude these files, in git mode or non-git mode alike.
  walkIndexBuiltinExclusions: string[]
  // The one exclusion genuinely shared by every walkProject-based command (map/todo/conflicts/ hot --project), in git mode and non-git mode alike -- baseline.ts's SKIP_DIRS plus hidden (dot-prefixed) directories, neither of which is gitignore- or git-status-aware.
  skipDirs: string[]
  // Enforced only by `token-goat index`/`index --walk` (cli.ts's cmdIndex) and the worker's drain loop (worker.ts), both via isUnderBlockedRoot -- never consulted by walkProject, so map/todo/conflicts/hot --project ignore it entirely.
  blockedRoots: string[]
  excludeTests: boolean
  // `.tokengoatignore` is read in exactly one place: cmdPack. It never reaches the index, the worker, or any walk-based command. Reported so the answer is on screen rather than inferred from its absence -- the file is named "ignore", so a reader keeping a directory out of the index reaches for it first and is silently wrong.
  packIgnorePatterns: number
}

export function cmdIgnores(opts: { json?: boolean }): void {
  const cwd = process.cwd()
  const cfg = loadConfig()
  const walkMode = detectWalkMode(cwd)
  const walkIndexBuiltinExclusions = ['.env', '.env.*', '*.d.ts']

  const projectInfo = getProjectConfigInfo()
  const effective = cfg as unknown as Record<string, unknown>
  const userSkipSettings: Record<string, Record<string, unknown>> = {}
  const userSkipLines: string[] = []
  for (const name of USER_SKIP_KEYS) {
    const key = `indexing.${name}`
    const value = cfg.indexing[name]
    const state = resolveConfigKeyLayer(key, value, effective, projectInfo)
    userSkipSettings[name] = { value, ...layerJson(state) }
    const note = layerAnnotation(state)
    userSkipLines.push(`  ${key}: ${displaySafeText(JSON.stringify(value))}${note === '' ? '  # config.toml or built-in default' : note}\n`)
  }

  const report: IgnoresReport = {
    userSkipSettings,
    walkMode,
    indexRespectsGitignore: walkMode === 'git',
    walkIndexBuiltinExclusions,
    skipDirs: [...SKIP_DIRS].sort(),
    blockedRoots: cfg.worker.blocked_roots,
    excludeTests: cfg.repomap.exclude_tests,
    packIgnorePatterns: countPackIgnorePatterns(cwd),
  }

  if (opts.json === true) {
    process.stdout.write(displaySafeJson(report) + '\n')
    return
  }

  process.stdout.write(`Walk mode: ${walkMode}\n`)
  if (walkMode === 'git') {
    process.stdout.write('token-goat index: .gitignore exclusions are active (via git ls-files).\n')
  } else {
    process.stdout.write(
      `token-goat index --walk: built-in exclusions ${walkIndexBuiltinExclusions.join(', ')}.\n`,
    )
  }
  // map/todo/conflicts/hot --project all resolve files via a raw filesystem walk (baseline.ts's walkProject), never via git ls-files -- they never see .gitignore or the index --walk exclusions above, in git mode or non-git mode alike. The only exclusion they genuinely share is SKIP_DIRS plus hidden (dot-prefixed) directories.
  process.stdout.write(
    `map/todo/conflicts (and hot --project) ignore neither .gitignore nor ${walkIndexBuiltinExclusions.join(', ')} in either mode -- ` +
      `they only skip: ${report.skipDirs.join(', ')} (and hidden directories, and indexing.skip_dirs below).\n`,
  )
  process.stdout.write('Your skip settings (indexing.skip_dirs also applies to those commands; the indexer reads all four):\n' + userSkipLines.join(''))
  // worker.blocked_roots is only ever consulted by `token-goat index`/`index --walk` (cli.ts's cmdIndex) and the worker's drain loop (worker.ts), both via isUnderBlockedRoot -- baseline.ts's walkProject (and so map/todo/conflicts/hot --project) never checks it. Name the enforcing commands explicitly so this line can't be misread as applying to the walk-based commands described immediately above it.
  if (cfg.worker.blocked_roots.length > 0) {
    process.stdout.write(`Blocked roots (config, enforced by token-goat index / index --walk / worker only): ${cfg.worker.blocked_roots.join(', ')}\n`)
  } else {
    process.stdout.write('Blocked roots (config, enforced by token-goat index / index --walk / worker only): none\n')
  }
  process.stdout.write(`Exclude tests from repomap: ${cfg.repomap.exclude_tests}\n`)
  process.stdout.write(
    report.packIgnorePatterns > 0
      ? `.tokengoatignore: ${report.packIgnorePatterns} pattern${report.packIgnorePatterns === 1 ? '' : 's'}, applied by token-goat pack only -- ` +
          'it does not exclude anything from the symbol index. To keep a path out of the index, run `token-goat project exclude <path>`.\n'
      : '.tokengoatignore: not present. It would apply to token-goat pack only -- to keep a path out of the symbol index, ' +
          'run `token-goat project exclude <path>`.\n',
  )
}

/** Counts the pattern lines in a project's .tokengoatignore, matching cmdPack's own parse: blank and #-comment lines are not patterns. */
function countPackIgnorePatterns(root: string): number {
  try {
    return sourceLines(decodeSource(fs.readFileSync(path.join(root, '.tokengoatignore'))))
      .map((ln) => ln.trim())
      .filter((ln) => ln.length > 0 && !ln.startsWith('#')).length
  } catch {
    return 0
  }
}
