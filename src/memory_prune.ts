/** Automatic pruning and analysis of Claude Code's native auto-memory store. The auto-memory store lives at `~/.claude/projects/<slug>/memory/`. It uses a lazy-index pattern: `MEMORY.md` is a short one-line-per-entry index; each fact lives in a sibling `*.md` file (YAML frontmatter + body). **What this module does automatically (safe, structural-only):** - Remove index lines whose target `.md` file is absent (dead links). - Remove duplicate index lines pointing to the same target file (keep first). **What it reports but never auto-edits:** - Near-duplicate sibling bodies (via embedding cosine similarity or Jaccard). - Exact-duplicate lines / sections inside `CLAUDE.md` files. */

import * as fs from 'node:fs'
import * as path from 'node:path'

import { estimateTokens } from './compact.js'
import { loadConfig } from './config.js'
import * as embeddings from './embeddings.js'
import { noteOmitted, readDenial } from './read_deny.js'
import { atomicWriteText, foldPath } from './util.js'

// Entry regex: matches markdown link entries in MEMORY.md.
const ENTRY_RE = /^\s*-\s*\[(?<title>[^\]]+)\]\((?<target>[^)]+?\.md)\)/

// A target with a `scheme://` URL prefix (https://, etc.) is never a local sibling file -- it can't be "dead" in the local-filesystem sense, so it must always be treated as valid rather than fs.existsSync-checked. Requires `://`, so a scheme without it (e.g. mailto:) wouldn't match here, but ENTRY_RE above only ever captures targets ending in `.md`, so a non-`//` scheme link is never captured as an entry in the first place.
const URL_SCHEME_RE = /^[a-z][a-z0-9+.-]*:\/\//i

// A fence marker opens or closes a code block; the lines inside it are code, never prose.
const FENCE_RE = /^\s*(```|~~~)/

// Only prose and list lines are removable: headings, table rows, rules and indented code are structure.
function isProseLine(line: string): boolean {
  const stripped = line.trim()
  if (!stripped || /^( {4}|\t)/.test(line)) return false
  if (stripped.startsWith('#') || stripped.startsWith('|')) return false
  return !/^[-*_=:+\s]+$/.test(stripped)
}

// The shared removal rule: 0-based index and trimmed text of each prose line outside a code block.
function proseLines(lines: string[]): Array<[number, string]> {
  const out: Array<[number, string]> = []
  let inFence = false
  lines.forEach((line, i) => {
    if (FENCE_RE.test(line)) {
      inFence = !inFence
    } else if (!inFence && isProseLine(line)) {
      out.push([i, line.trim()])
    }
  })
  return out
}

// A link target is a URL-encoded path, so `my%20note.md` names `my note.md`; the literal name still counts.
function linkTargetExists(memoryDir: string, target: string): boolean {
  const candidates = [target]
  try {
    // decodeURIComponent, not decodeURI: decodeURI leaves %23 (#) and %2F (/) encoded, so a file whose name holds them is reported missing.
    candidates.push(decodeURIComponent(target))
  } catch {
    // Malformed percent-encoding: only the literal name applies.
  }
  return candidates.some((candidate) =>
    path.isAbsolute(candidate) ? fs.existsSync(candidate) : fs.existsSync(path.join(memoryDir, candidate)),
  )
}

/** One parsed line from MEMORY.md. */
export interface IndexEntry {
  raw: string
  title: string
  target: string
  lineno: number
}

/** Parse MEMORY.md text into passthrough lines and entries. Returns `[passthrough, entries]` where passthrough is a list of `[lineno, raw_line]` tuples for lines that are NOT index entries (headers, blank lines, freeform notes). These are preserved verbatim. */
export function parseIndex(text: string): [Array<[number, string]>, IndexEntry[]] {
  const passthrough: Array<[number, string]> = []
  const entries: IndexEntry[] = []
  if (!text) return [passthrough, entries]

  // Split preserving newlines (matches Python splitlines(keepends=True))
  const lines: string[] = []
  let current = ''
  for (const char of text) {
    current += char
    if (char === '\n') {
      lines.push(current)
      current = ''
    }
  }
  if (current) lines.push(current)

  for (let lineno = 0; lineno < lines.length; lineno++) {
    const rawLine = lines[lineno]!

    const m = ENTRY_RE.exec(rawLine)
    if (m?.groups) {
      const title = m.groups['title']
      const target = m.groups['target']
      if (title && target) {
        entries.push({
          raw: rawLine,
          title,
          target,
          lineno,
        })
        continue
      }
    }
    passthrough.push([lineno, rawLine])
  }

  return [passthrough, entries]
}

/** Result of a `pruneIndex()` call. */
export interface PruneResult {
  removedDead: IndexEntry[]
  removedDup: IndexEntry[]
  kept: number
  changed: boolean
  tokensSaved: number
  /** Reconstructed MEMORY.md content, present only when `changed` is true (set regardless of `dryRun`). */
  after?: string
  /** The MEMORY.md text `after` was built from, present with `after`. */
  before?: string
}

/** Read MEMORY.md, drop dead-link and exact-dup-target entries, rewrite atomically. `memoryDir` is the directory containing MEMORY.md and its siblings. When `dryRun` is true the file is never written; the returned result still reflects what *would* have been removed. Returns `PruneResult(changed=false)` when the file is absent, unreadable, or already clean. Never throws — caller decides on logging. */
export function pruneIndex(memoryDir: string, opts?: { dryRun?: boolean }): PruneResult {
  const result: PruneResult = {
    removedDead: [],
    removedDup: [],
    kept: 0,
    changed: false,
    tokensSaved: 0,
  }

  const memoryMd = path.join(memoryDir, 'MEMORY.md')

  let text: string
  try {
    text = fs.readFileSync(memoryMd, 'utf-8')
  } catch {
    return result
  }

  const [passthrough, entries] = parseIndex(text)

  const seenTargets = new Set<string>()
  const keep: IndexEntry[] = []
  const dead: IndexEntry[] = []
  const dups: IndexEntry[] = []

  for (const entry of entries) {
    // A URL target (https://..., mailto:..., etc.) or an absolute filesystem path is never resolvable by joining onto memoryDir -- path.join mangles both into a bogus path that always reports as missing, which used to get every such entry silently flagged as dead and deleted. Resolve each case on its own terms: URLs are always valid (nothing local to check), absolute paths are checked directly.
    const isUrl = URL_SCHEME_RE.test(entry.target)
    const targetExists = isUrl ? true : linkTargetExists(memoryDir, entry.target)
    const foldedTarget = foldPath(entry.target)
    if (!targetExists) {
      dead.push(entry)
    } else if (seenTargets.has(foldedTarget)) {
      dups.push(entry)
    } else {
      seenTargets.add(foldedTarget)
      keep.push(entry)
    }
  }

  result.removedDead = dead
  result.removedDup = dups
  result.kept = keep.length
  result.changed = dead.length > 0 || dups.length > 0
  result.tokensSaved =
    dead.reduce((sum, e) => sum + estimateTokens(e.raw), 0) +
    dups.reduce((sum, e) => sum + estimateTokens(e.raw), 0)

  if (!result.changed) {
    return result
  }

  // Reconstruct in original line order by merging passthrough + kept entries.
  const lineMap = new Map<number, string>()
  for (const [lineno, rawLine] of passthrough) {
    lineMap.set(lineno, rawLine)
  }
  for (const entry of keep) {
    lineMap.set(entry.lineno, entry.raw)
  }

  // Sort by original line number and join.
  const sortedKeys = Array.from(lineMap.keys()).sort((a, b) => a - b)
  let reconstructed = sortedKeys.map((k) => lineMap.get(k) ?? '').join('')

  // Ensure trailing newline.
  if (reconstructed && !reconstructed.endsWith('\n')) {
    reconstructed += '\n'
  }

  result.after = reconstructed
  result.before = text

  if (opts?.dryRun) {
    return result
  }

  try {
    atomicWriteText(memoryMd, reconstructed)
  } catch {
    result.changed = false
  }

  return result
}

/** Jaccard similarity between two strings (token-set, whitespace-tokenised, lowercased). */
function jaccard(a: string, b: string): number {
  const ta = new Set(a.toLowerCase().split(/\s+/))
  const tb = new Set(b.toLowerCase().split(/\s+/))

  if (ta.size === 0 && tb.size === 0) return 1.0
  if (ta.size === 0 || tb.size === 0) return 0.0

  const intersection = new Set([...ta].filter((x) => tb.has(x)))
  const union = new Set([...ta, ...tb])

  return intersection.size / union.size
}

/** Return description + first ~500 body chars for similarity comparison. */
function siblingSnippet(filePath: string): string {
  let text: string
  try {
    text = fs.readFileSync(filePath, { encoding: 'utf-8' })
  } catch {
    return ''
  }

  // Strip YAML frontmatter (--- ... ---) to get the body. Match only a closing `\n---` that is followed by `\n` or end-of-file, not `\n---extra` lines.
  if (text.startsWith('---')) {
    const closeRe = /\n---(?:\n|$)/g
    closeRe.lastIndex = 3
    const closeMatch = closeRe.exec(text)
    const end = closeMatch ? closeMatch.index : -1
    const closeLen = closeMatch ? closeMatch[0].length : 0
    if (end !== -1) {
      const body = text.slice(end + closeLen).trimStart()
      const fm = text.slice(3, end)

      let desc = ''
      for (const line of fm.split('\n')) {
        if (line.startsWith('description:')) {
          desc = line.slice(12).trim().replace(/^["']|["']$/g, '')
          break
        }
      }

      return `${desc} ${body.slice(0, 500)}`.trim()
    }
    return text.slice(0, 500)
  }

  return text.slice(0, 500)
}

/** A group of memory files with highly similar content. */
export interface DupCluster {
  members: string[]
  similarity: number
  method: 'embedding' | 'jaccard'
  tokens: number
}

function cosineSimilarity(a: number[], b: number[]): number {
  let dot = 0
  let na = 0
  let nb = 0
  for (let i = 0; i < a.length; i++) {
    dot += a[i]! * b[i]!
    na += a[i]! * a[i]!
    nb += b[i]! * b[i]!
  }
  if (na === 0 || nb === 0) return 0
  return dot / (Math.sqrt(na) * Math.sqrt(nb))
}

/** Greedy pairwise clustering shared by the embedding and Jaccard paths: seed a group with the next unused item, absorb later unused items that `matches` accepts, then emit a DupCluster once a group has more than one member. `matches` encodes each path's own grouping criterion (embedding compares only against the seed; Jaccard against any existing group member), so behavior is unchanged from the pre-extraction duplicated loops. */
function greedyCluster(
  siblings: string[],
  snippets: string[],
  matches: (seedOrMemberIdx: number, candidateIdx: number, group: number[]) => boolean,
  simFor: (a: number, b: number) => number,
  method: 'embedding' | 'jaccard',
): DupCluster[] {
  const clusters: DupCluster[] = []
  const used = new Set<number>()

  for (let i = 0; i < siblings.length; i++) {
    if (used.has(i)) continue

    const group: number[] = [i]
    for (let j = i + 1; j < siblings.length; j++) {
      if (used.has(j)) continue
      if (matches(i, j, group)) {
        group.push(j)
      }
    }

    if (group.length > 1) {
      const members = group.map((k) => siblings[k]!)
      const tok = group.reduce((sum, k) => sum + estimateTokens(snippets[k]!), 0)

      let maxSim = 0
      for (let a = 0; a < group.length; a++) {
        for (let b = a + 1; b < group.length; b++) {
          maxSim = Math.max(maxSim, simFor(group[a]!, group[b]!))
        }
      }

      clusters.push({
        members,
        similarity: Math.round(maxSim * 1000) / 1000,
        method,
        tokens: tok,
      })
      for (const idx of group) used.add(idx)
    }
  }

  return clusters
}

/** Attempt embedding-based clustering. Returns null (never []) when embeddings are disabled, unavailable, or fail, so the caller falls through to the Jaccard path -- an empty embedding result (no clusters found) is a legitimate `[]`, distinct from "couldn't try". */
async function tryEmbeddingClusters(
  siblings: string[],
  snippets: string[],
  threshold: number,
): Promise<DupCluster[] | null> {
  if (!(loadConfig().indexing?.embeddings_enabled ?? true) || !embeddings.isAvailable()) {
    return null
  }

  let vecs: number[][]
  try {
    vecs = await embeddings.embedTexts(snippets)
  } catch {
    return null
  }

  return greedyCluster(
    siblings,
    snippets,
    (i, j) => cosineSimilarity(vecs[i]!, vecs[j]!) >= threshold,
    (a, b) => cosineSimilarity(vecs[a]!, vecs[b]!),
    'embedding',
  )
}

/** Return clusters of sibling memory files with similar content. Uses embedding cosine similarity when available; falls back to Jaccard >= 0.60 (cruder, flag-only). Pure: never mutates any file. */
export async function findContentDuplicates(
  memoryDir: string,
  _opts?: { threshold?: number },
): Promise<DupCluster[]> {
  // threshold only governs the embedding/cosine path below -- the Jaccard fallback always uses its own fixed JACCARD_THRESHOLD, matching the pre-port Python behavior where a caller-supplied threshold never affected the no-embeddings case.
  const threshold = _opts?.threshold ?? 0.92

  const siblings = fs
    .readdirSync(memoryDir)
    .filter((name) => name.toLowerCase().endsWith('.md') && name.toLowerCase() !== 'memory.md')
    .map((name) => path.join(memoryDir, name))
    .sort()

  if (siblings.length < 2) {
    return []
  }

  const snippets = siblings.map((p) => siblingSnippet(p))

  const embeddingClusters = await tryEmbeddingClusters(siblings, snippets, threshold)
  if (embeddingClusters !== null) {
    return embeddingClusters
  }

  // Jaccard fallback (embeddings disabled/unavailable, or the embedding path errored).
  const JACCARD_THRESHOLD = 0.60

  return greedyCluster(
    siblings,
    snippets,
    (_seed, j, group) => group.some((gi) => jaccard(snippets[gi]!, snippets[j]!) >= JACCARD_THRESHOLD),
    (a, b) => jaccard(snippets[a]!, snippets[b]!),
    'jaccard',
  )
}

/** Audit findings for a single CLAUDE.md file. */
export interface ClaudeMdReport {
  path: string
  /** The exact text the line numbers below were taken from. */
  text: string
  tokens: number
  exactDupLines: Array<[number, number, string]>
  dupSections: Array<[string, number[]]>
  crossFileOverlaps: string[]
}

/** Return duplicate-line and duplicate-section findings across CLAUDE.md files. Report-only: never edits any file. */
export function auditClaudeMd(files: string[]): ClaudeMdReport[] {
  const reports: ClaudeMdReport[] = []
  const allLines: Array<[string, number, string]> = []

  for (const filePath of files) {
    const denial = readDenial(filePath)
    if (denial !== null) {
      noteOmitted(denial)
      continue
    }
    let text: string
    try {
      text = fs.readFileSync(filePath, { encoding: 'utf-8' })
    } catch {
      continue
    }

    const lines = text.split('\n')
    const tokens = estimateTokens(text)
    const exactDups: Array<[number, number, string]> = []
    const dupSections: Array<[string, number[]]> = []

    // Exact duplicate prose and list lines within this file (the same rule `memory --fix` removes by).
    const seenLines = new Map<string, number>()
    for (const [i, stripped] of proseLines(lines)) {
      if (seenLines.has(stripped)) {
        const firstLine = seenLines.get(stripped)!
        exactDups.push([firstLine, i, stripped])
      } else {
        seenLines.set(stripped, i)
      }
    }

    // Duplicate headings (## / ###).
    const seenHeadings = new Map<string, number[]>()
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!
      if (line.startsWith('##')) {
        const heading = line.trim()
        if (!seenHeadings.has(heading)) {
          seenHeadings.set(heading, [])
        }
        seenHeadings.get(heading)!.push(i)
      }
    }

    for (const [heading, lnos] of seenHeadings) {
      if (lnos.length > 1) {
        dupSections.push([heading, lnos])
      }
    }

    reports.push({
      path: filePath,
      text,
      tokens,
      exactDupLines: exactDups,
      dupSections,
      crossFileOverlaps: [],
    })

    for (let i = 0; i < lines.length; i++) {
      const stripped = lines[i]!.trim()
      if (stripped) {
        allLines.push([filePath, i, stripped])
      }
    }
  }

  // Cross-file overlaps: non-blank lines that appear verbatim in >1 file.
  const lineToFiles = new Map<string, Set<string>>()
  for (const [filePath, _i, stripped] of allLines) {
    if (!lineToFiles.has(stripped)) {
      lineToFiles.set(stripped, new Set())
    }
    lineToFiles.get(stripped)!.add(filePath)
  }

  for (const report of reports) {
    const overlaps: string[] = []

    for (const [stripped, filesSet] of lineToFiles) {
      if (filesSet.has(report.path) && filesSet.size > 1) {
        const others = Array.from(filesSet)
          .filter((p) => p !== report.path)
          .map((p) => path.basename(p))

        if (others.length > 0) {
          if (stripped.length > 60) {
            overlaps.push(
              `${JSON.stringify(stripped.slice(0, 60))}… also in ${others.join(', ')}`,
            )
          } else {
            overlaps.push(`${JSON.stringify(stripped)} also in ${others.join(', ')}`)
          }
        }
      }
    }

    report.crossFileOverlaps = overlaps.slice(0, 10)
  }

  return reports
}
