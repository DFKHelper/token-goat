/** Imports that name a project file without a relative path: by the name of a package in the same repository (`@scope/utils`), or through the `paths` and `baseUrl` of a tracked `tsconfig.json`. The import graph traced only relative specifiers, so every file reached only these ways looked as if nothing imported it. Both inputs come from the project and are untrusted: the files read are tracked, outside dependency folders, capped in number and size, a broken one is skipped, an `extends` that leaves the project root or cycles is not followed, and a file the host denies reading is not read. */
import * as fs from 'node:fs'
import * as path from 'node:path'

import { mapDenies } from './read_deny.js'
import { foldPath } from './util.js'

/** Resolve a relative specifier written in `fromFile` to a tracked file, or null; the import graph's own relative resolver. */
export type RelativeResolver = (fromFile: string, spec: string) => string | null

export interface WorkspaceResolver {
  /** The tracked files `spec` names from `fromFile` through a tsconfig or a workspace package; empty when none. */
  resolveAll: (fromFile: string, spec: string) => string[]
  /** True when `spec` starts with the name of a package in this repository. */
  namesWorkspacePackage: (spec: string) => boolean
  /** How many config files were left unread because the read cap was reached. */
  unreadConfigFiles: () => number
}

// limit: 300 config files read and 256 KiB each; a repository with more leaves the rest unread revisit-when: a monorepo reports a workspace package it holds past the cap
export const MAX_CONFIG_FILES = 300
const MAX_CONFIG_BYTES = 256 * 1024
const MAX_EXTENDS_DEPTH = 10

const DEPENDENCY_FOLDERS: ReadonlySet<string> = new Set(['node_modules', 'bower_components', 'jspm_packages', 'vendor', '.yarn', '.pnpm-store'])

/** Folders a package's published entry sits in while its source sits in `src/` (or beside the package.json). */
const BUILD_FOLDERS: ReadonlySet<string> = new Set(['dist', 'build', 'lib', 'out', 'esm', 'cjs', 'es', 'es5', 'es6', 'esm5', 'esm2015', 'types', 'typings', 'compiled'])

interface PackageInfo {
  /** The package.json file. */
  file: string
  main: string[]
  exports: unknown
}

interface TsConfig {
  /** Absolute folder `paths` targets are resolved from. */
  pathsBase: string | null
  paths: Map<string, string[]> | null
  baseUrl: string | null
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

/** Parse JSON that may carry comments and trailing commas (a tsconfig does); null when it is still not JSON. */
export function parseJsonc(text: string): unknown {
  const src = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
  try { return JSON.parse(src) } catch { /* fall through to the tolerant read */ }
  const out: string[] = []
  let lastComma = -1
  for (let i = 0; i < src.length; i++) {
    const ch = src[i] as string
    if (ch === '"') {
      let j = i + 1
      while (j < src.length && src[j] !== '"') j += src[j] === '\\' ? 2 : 1
      out.push(src.slice(i, j + 1))
      lastComma = -1
      i = j
    } else if (ch === '/' && src[i + 1] === '/') {
      while (i < src.length && src[i] !== '\n') i++
      i--
    } else if (ch === '/' && src[i + 1] === '*') {
      const end = src.indexOf('*/', i + 2)
      i = end === -1 ? src.length : end + 1
    } else if (/\s/.test(ch)) {
      out.push(ch)
    } else {
      if ((ch === '}' || ch === ']') && lastComma >= 0) out[lastComma] = ''
      lastComma = ch === ',' ? out.length : -1
      out.push(ch)
    }
  }
  try { return JSON.parse(out.join('')) } catch { return null }
}

function insideRoot(rootDir: string, file: string): boolean {
  const rel = path.relative(rootDir, file)
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel)
}

function inDependencyFolder(rootDir: string, file: string): boolean {
  return path.relative(rootDir, file).split(/[\\/]/).slice(0, -1).some((seg) => DEPENDENCY_FOLDERS.has(seg))
}

/** The package name `spec` starts with: `@scope/name` for a scoped specifier, else the first segment. */
function packageNameOf(spec: string): string {
  const parts = spec.split('/')
  return spec.startsWith('@') ? parts.slice(0, 2).join('/') : (parts[0] ?? '')
}

/** Every string a package.json `exports` value (or sub-value) can lead to, conditions and arrays included. */
function exportTargets(value: unknown, out: string[] = []): string[] {
  if (typeof value === 'string') out.push(value)
  else if (Array.isArray(value)) for (const v of value) exportTargets(v, out)
  else if (isObject(value)) for (const [k, v] of Object.entries(value)) if (!k.startsWith('.')) exportTargets(v, out)
  return out
}

/** The condition-free targets of the root export: a bare string, an array, or a conditions object, or the `.` entry of a subpath map. */
function rootExportTargets(exportsField: unknown): string[] {
  if (isObject(exportsField) && Object.keys(exportsField).some((k) => k.startsWith('.'))) return exportTargets(exportsField['.'])
  return exportTargets(exportsField)
}

/** The targets of the subpath export `./sub`, a pattern key (`./*`) included; null when there is no subpath map. */
function subpathExportTargets(exportsField: unknown, sub: string): string[] | null {
  if (!isObject(exportsField) || !Object.keys(exportsField).some((k) => k.startsWith('.'))) return null
  const key = `./${sub}`
  if (key in exportsField) return exportTargets(exportsField[key])
  let best: { prefix: string; suffix: string; value: unknown } | null = null
  for (const [k, v] of Object.entries(exportsField)) {
    const star = k.indexOf('*')
    if (star === -1) continue
    const prefix = k.slice(0, star)
    const suffix = k.slice(star + 1)
    if (key.startsWith(prefix) && key.endsWith(suffix) && key.length >= prefix.length + suffix.length && (best === null || prefix.length > best.prefix.length)) best = { prefix, suffix, value: v }
  }
  if (best === null) return []
  const captured = key.slice(best.prefix.length, key.length - best.suffix.length)
  return exportTargets(best.value).map((t) => t.replace(/\*/g, captured))
}

export function buildWorkspaceResolver(files: readonly string[], rootDir: string, resolveRelative: RelativeResolver): WorkspaceResolver {
  let loaded = false
  const packages = new Map<string, PackageInfo[]>()
  const configFiles = new Map<string, string[]>()
  const trackedByFolded = new Map<string, string>()
  const configCache = new Map<string, TsConfig | null>()
  const spent = { reads: 0, unread: 0 }
  let denies: ((file: string) => boolean) | null = null
  let realRoot: string | null = null

  const readJson = (file: string): unknown => {
    if (spent.reads >= MAX_CONFIG_FILES) { spent.unread++; return null }
    spent.reads++
    try {
      denies ??= mapDenies(rootDir)
      if (denies(file)) return null
      realRoot ??= fs.realpathSync.native(rootDir)
      if (!insideRoot(realRoot, fs.realpathSync.native(file))) return null
      if (fs.statSync(file).size > MAX_CONFIG_BYTES) return null
      return parseJsonc(fs.readFileSync(file, 'utf8'))
    } catch { return null }
  }

  const load = (): void => {
    if (loaded) return
    loaded = true
    for (const f of files) trackedByFolded.set(foldPath(f), f)
    for (const file of files) {
      const base = path.basename(file).toLowerCase()
      if (!insideRoot(rootDir, file) || inDependencyFolder(rootDir, file)) continue
      if (base === 'package.json') {
        const json = readJson(file)
        if (!isObject(json) || typeof json['name'] !== 'string' || json['name'] === '') continue
        const main = [json['types'], json['typings'], json['module'], json['main']].filter((v): v is string => typeof v === 'string' && v !== '')
        const list = packages.get(json['name']) ?? []
        list.push({ file, main, exports: json['exports'] })
        packages.set(json['name'], list)
      } else if (/^(?:ts|js)config[^\\/]*\.json$/.test(base)) {
        const dir = path.dirname(file)
        const list = configFiles.get(foldPath(dir)) ?? []
        list.push(file)
        configFiles.set(foldPath(dir), list)
      }
    }
    for (const list of configFiles.values()) list.sort((a, b) => (path.basename(a).toLowerCase() === 'tsconfig.json' ? -1 : path.basename(b).toLowerCase() === 'tsconfig.json' ? 1 : a.localeCompare(b)))
  }

  /** The tracked files an entry path written relative to the package folder can lead to: the entry itself when it is tracked, and for a build-folder entry the source file it was built from, which counts only when exactly one candidate exists. */
  const entryFiles = (pkg: PackageInfo, entry: string): string[] => {
    const clean = entry.replace(/^\.\//, '').replace(/\.d\.(m|c)?ts$/, '').replace(/^\/+/, '')
    if (clean === '' || clean.startsWith('..')) return []
    const first = clean.split('/')[0] ?? ''
    const direct = resolveRelative(pkg.file, `./${clean}`)
    if (!(BUILD_FOLDERS.has(first) && clean.includes('/'))) return direct === null ? [] : [direct]
    const sources = new Set<string>()
    for (const v of [`src/${clean.slice(first.length + 1)}`, clean.slice(first.length + 1)]) {
      const hit = resolveRelative(pkg.file, `./${v}`)
      if (hit !== null && hit !== direct) sources.add(hit)
    }
    const out = direct === null ? [] : [direct]
    if (sources.size === 1) out.push(...sources)
    return out
  }

  const rootFiles = (pkg: PackageInfo): string[] => {
    const out = new Set<string>()
    const entries = [...pkg.main, ...rootExportTargets(pkg.exports)]
    for (const e of entries) for (const f of entryFiles(pkg, e)) out.add(f)
    if (entries.length === 0) {
      const found = new Set<string>()
      for (const v of ['./', './src/']) {
        const hit = resolveRelative(pkg.file, v)
        if (hit !== null) found.add(hit)
      }
      if (found.size === 1) for (const f of found) out.add(f)
    }
    return [...out]
  }

  const subpathFiles = (pkg: PackageInfo, sub: string): string[] => {
    const mapped = subpathExportTargets(pkg.exports, sub)
    const out = new Set<string>()
    for (const t of mapped ?? []) for (const f of entryFiles(pkg, t)) out.add(f)
    if (mapped === null) {
      for (const f of entryFiles(pkg, sub)) out.add(f)
      if (out.size === 0) for (const f of entryFiles(pkg, `src/${sub}`)) out.add(f)
    }
    return [...out]
  }

  const loadTsConfig = (file: string, seen: Set<string>, depth: number): TsConfig | null => {
    const key = foldPath(file)
    if (configCache.has(key) && depth === 0) return configCache.get(key) ?? null
    if (seen.has(key) || depth > MAX_EXTENDS_DEPTH) return null
    seen.add(key)
    const json = readJson(file)
    if (!isObject(json)) { if (depth === 0) configCache.set(key, null); return null }
    const dir = path.dirname(file)
    let merged: TsConfig = { pathsBase: null, paths: null, baseUrl: null }
    const parents = typeof json['extends'] === 'string' ? [json['extends']] : Array.isArray(json['extends']) ? json['extends'].filter((v): v is string => typeof v === 'string') : []
    for (const parent of parents) {
      if (!parent.startsWith('.') && !path.isAbsolute(parent)) continue
      const target = path.resolve(dir, /\.json$/i.test(parent) ? parent : `${parent}.json`)
      const tracked = insideRoot(rootDir, target) ? trackedByFolded.get(foldPath(target)) : undefined
      if (tracked === undefined) continue
      const inherited = loadTsConfig(tracked, seen, depth + 1)
      if (inherited === null) continue
      merged = { pathsBase: inherited.paths !== null ? inherited.pathsBase : merged.pathsBase, paths: inherited.paths ?? merged.paths, baseUrl: inherited.baseUrl ?? merged.baseUrl }
    }
    const options = isObject(json['compilerOptions']) ? json['compilerOptions'] : {}
    if (typeof options['baseUrl'] === 'string') merged.baseUrl = path.resolve(dir, options['baseUrl'])
    if (isObject(options['paths'])) {
      const paths = new Map<string, string[]>()
      for (const [k, v] of Object.entries(options['paths'])) if (Array.isArray(v)) paths.set(k, v.filter((t): t is string => typeof t === 'string'))
      merged.paths = paths
      merged.pathsBase = dir
    }
    if (depth === 0) configCache.set(key, merged)
    return merged
  }

  const fromTsconfigs = (fromFile: string, spec: string): string[] => {
    for (let dir = path.dirname(path.resolve(fromFile)); ; dir = path.dirname(dir)) {
      for (const file of configFiles.get(foldPath(dir)) ?? []) {
        const cfg = loadTsConfig(file, new Set(), 0)
        if (cfg === null) continue
        const base = cfg.baseUrl ?? cfg.pathsBase
        const targets: string[] = []
        if (cfg.paths !== null && base !== null) {
          let best: { len: number; captured: string; list: string[] } | null = null
          for (const [key, list] of cfg.paths) {
            const star = key.indexOf('*')
            if (star === -1) { if (key === spec) best = { len: Infinity, captured: '', list }; continue }
            const prefix = key.slice(0, star)
            const suffix = key.slice(star + 1)
            if (spec.startsWith(prefix) && spec.endsWith(suffix) && spec.length >= prefix.length + suffix.length && (best === null || prefix.length > best.len)) best = { len: prefix.length, captured: spec.slice(prefix.length, spec.length - suffix.length), list }
          }
          if (best !== null) for (const t of best.list) targets.push(path.resolve(base, t.replace(/\*/g, best.captured)))
        }
        if (targets.length === 0 && cfg.baseUrl !== null && !spec.startsWith('.') && !path.isAbsolute(spec)) targets.push(path.resolve(cfg.baseUrl, spec))
        const found = new Set<string>()
        for (const abs of targets) {
          const rel = path.relative(dir, abs)
          if (path.isAbsolute(rel)) continue
          const hit = resolveRelative(path.join(dir, '_'), `./${rel.split(path.sep).join('/')}`)
          if (hit !== null) found.add(hit)
        }
        if (found.size > 0) return [...found]
      }
      if (foldPath(dir) === foldPath(rootDir) || path.dirname(dir) === dir) break
    }
    return []
  }

  const resolveAll = (fromFile: string, spec: string): string[] => {
    if (spec === '' || spec.startsWith('.') || spec.startsWith('/') || spec.startsWith('node:')) return []
    load()
    const viaConfig = fromTsconfigs(fromFile, spec)
    if (viaConfig.length > 0) return viaConfig
    const name = packageNameOf(spec)
    const sub = spec.slice(name.length + 1)
    const out = new Set<string>()
    for (const pkg of packages.get(name) ?? []) for (const f of sub === '' ? rootFiles(pkg) : subpathFiles(pkg, sub)) out.add(f)
    return [...out]
  }

  const namesWorkspacePackage = (spec: string): boolean => {
    if (spec === '' || spec.startsWith('.') || spec.startsWith('/') || spec.startsWith('node:')) return false
    load()
    return packages.has(packageNameOf(spec))
  }

  return { resolveAll, namesWorkspacePackage, unreadConfigFiles: () => spent.unread }
}
