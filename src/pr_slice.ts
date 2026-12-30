/** Surgical GitHub PR reads via the `gh` CLI. `gh pr view`/`gh pr diff`/`gh api .../pulls/N/comments` each return a payload that can be huge (a large diff, dozens of review comments, a long description) when an agent only needs one slice of it. This module fetches and formats exactly one slice -- changed files, one file's diff, review comments, or description/metadata -- mirroring json_query.ts's and openapi_query.ts's "extract one thing instead of the whole document" shape, except the source document here is `gh` subprocess output instead of a local file. `gh` availability is cached per-process the same way video_chapters.ts caches ffprobe's availability -- a single spawnSync probe, reused for the life of the process. */

import { spawnSync } from 'node:child_process'
import { EXTERNAL_TOOL_TIMEOUT_MS, resolveSpawnTarget } from './process_util.js'
import { unquoteGitPath } from './pack.js'

let _ghAvailable: boolean | undefined

/** True when `gh` (the GitHub CLI) is present on PATH. Cached per-process. */
export function isGhAvailable(): boolean {
  if (_ghAvailable !== undefined) return _ghAvailable
  try {
    const res = spawnSync(resolveSpawnTarget('gh'), ['--version'], {
      stdio: 'ignore',
      timeout: EXTERNAL_TOOL_TIMEOUT_MS,
      killSignal: 'SIGKILL',
    })
    // a timed-out probe reports absent for this call only; the result is not cached
    if (typeof res.signal === 'string') return false
    _ghAvailable = res.status === 0
  } catch {
    _ghAvailable = false
  }
  return _ghAvailable
}

/** Extracts `owner/repo` out of a git remote URL (`git@github.com:owner/repo.git`, `ssh://git@github.com/owner/repo.git` or `https://[user[:password]@]github.com/owner/repo(.git)?`), or null when the URL isn't a recognizable GitHub remote. The host must be exactly `github.com`; any user or password part is dropped and never returned. */
export function parseGithubRepoFromRemoteUrl(url: string): string | null {
  const trimmed = url.trim()
  const ssh = /^git@github\.com:([^/]+\/[^/]+?)(?:\.git)?\/?$/.exec(trimmed)
  if (ssh?.[1] !== undefined) return ssh[1]
  const hosted = /^(?:https|ssh):\/\/(?:[^/@]*@)?github\.com(?::\d+)?\/([^/]+\/[^/]+?)(?:\.git)?\/?$/i.exec(trimmed)
  if (hosted?.[1] !== undefined) return hosted[1]
  return null
}

/** The parts of a pull request URL, or why it is not one: another host, or a GitHub URL that is not `/owner/name/pull/<number>` with an optional tail (`/files`, a query, a fragment). The parts are only split out here; callers still run {@link isSafeRepoSlug} and {@link isSafePrNumber} on them. */
export type PrUrlParse = { ok: true; repo: string; pr: string } | { ok: false; reason: 'host'; host: string } | { ok: false; reason: 'shape' }

export function parsePrUrl(raw: string): PrUrlParse {
  const m = /^https?:\/\/([^/?#]+)\/([^/?#]+)\/([^/?#]+)\/pull\/([^/?#]+)(?:[/?#].*)?$/is.exec(raw.trim())
  const authority = /^https?:\/\/([^/?#]*)/i.exec(raw.trim())?.[1]
  if (authority !== undefined && !['github.com', 'www.github.com'].includes(authority.toLowerCase())) return { ok: false, reason: 'host', host: authority }
  if (m === null) return { ok: false, reason: 'shape' }
  return { ok: true, repo: `${m[2]}/${m[3]}`, pr: m[4]! }
}

/** True when `repo` is a plain `owner/name` slug safe to interpolate into a `gh api` path. `fetchPrComments` builds `repos/${repo}/pulls/${pr}/comments` and hands it to an already authenticated `gh`, so the slug is a path fragment in a request carrying the user's own token. `parseGithubRepoFromRemoteUrl` accepts `[^/]+/[^/]+`, which admits `..` in either segment, so a remote of `https://github.com/../..` resolved to a slug that walks the API path up to a different endpoint entirely. A leading `-` is refused for the separate reason that the same value is passed to `gh pr view --repo <repo>`, where a value starting with a dash is read as a flag rather than as the argument it was meant to be. */
export function isSafeRepoSlug(repo: string): boolean {
  const parts = repo.split('/')
  if (parts.length !== 2) return false
  return parts.every((p) => /^[A-Za-z0-9._-]+$/.test(p) && p !== '.' && p !== '..' && !p.startsWith('-'))
}

/** True when `pr` is a bare PR number. Same reasoning as {@link isSafeRepoSlug}: it lands in the same `gh api` path and in the same argv position where a leading dash reads as a flag. */
export function isSafePrNumber(pr: string): boolean {
  return /^[0-9]+$/.test(pr)
}

/** The four `pr-slice` slice specs. */
export type PrSliceSpec =
  | { kind: 'files' }
  | { kind: 'diff'; path: string }
  | { kind: 'comments' }
  | { kind: 'description' }

/** Parses the raw `<slice>` CLI argument into a {@link PrSliceSpec}, or null when it doesn't match any recognized slice (an empty `diff:` path counts as unrecognized). */
export function parsePrSliceArg(raw: string): PrSliceSpec | null {
  if (raw === 'files') return { kind: 'files' }
  if (raw === 'comments') return { kind: 'comments' }
  if (raw === 'description') return { kind: 'description' }
  if (raw.startsWith('diff:')) {
    const filePath = raw.slice('diff:'.length)
    return filePath.length > 0 ? { kind: 'diff', path: filePath } : null
  }
  return null
}

function ghErrorMessage(res: { error?: NodeJS.ErrnoException; stderr?: string; stdout?: string; signal?: string | null }): string {
  if (res.error?.code === 'ETIMEDOUT') return `timed out after ${EXTERNAL_TOOL_TIMEOUT_MS / 1000} s`
  if (res.error?.code === 'ENOBUFS') return 'output too large: gh was stopped at its buffer limit'
  if (typeof res.signal === 'string') return `gh was killed by ${res.signal}`
  const stderr = (res.stderr ?? '').trim()
  if (stderr.length > 0) return stderr
  return (res.stdout ?? '').trim()
}

/** Runs `gh pr view <pr> --repo <repo> --json <fields>` and returns the parsed JSON payload. Throws a clear error (gh's own stderr, or a parse-failure message) on any failure. */
function ghPrViewJson(pr: string, repo: string, fields: string): unknown {
  const res = spawnSync(resolveSpawnTarget('gh'), ['pr', 'view', pr, '--repo', repo, '--json', fields], {
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
    timeout: EXTERNAL_TOOL_TIMEOUT_MS,
    killSignal: 'SIGKILL',
  })
  if (res.status !== 0) {
    throw new Error(`gh pr view failed for PR #${pr} in ${repo}: ${ghErrorMessage(res)}`)
  }
  try {
    return JSON.parse(res.stdout)
  } catch {
    throw new Error(`gh pr view returned unparseable JSON for PR #${pr} in ${repo}`)
  }
}

export interface PrFile {
  path: string
  additions: number
  deletions: number
}

/** Fetches the changed-files list (path plus +/- line counts) for a PR. */
export function fetchPrFiles(pr: string, repo: string): PrFile[] {
  const data = ghPrViewJson(pr, repo, 'files') as { files?: Array<{ path: string; additions: number; deletions: number }> }
  return (data.files ?? []).map((f) => ({ path: f.path, additions: f.additions, deletions: f.deletions }))
}

export interface PrDescription {
  number: number
  title: string
  body: string | null
  author: string | null
  state: string
  isDraft: boolean
  baseRefName: string
  headRefName: string
  url: string
  createdAt: string
  updatedAt: string
}

/** Fetches title/body/author/state/refs/URL/timestamps for a PR -- metadata only, no files or comments. */
export function fetchPrDescription(pr: string, repo: string): PrDescription {
  const data = ghPrViewJson(
    pr,
    repo,
    'number,title,body,author,state,isDraft,baseRefName,headRefName,url,createdAt,updatedAt',
  ) as {
    number: number
    title: string
    body?: string | null
    author?: { login?: string } | null
    state: string
    isDraft: boolean
    baseRefName: string
    headRefName: string
    url: string
    createdAt: string
    updatedAt: string
  }
  return {
    number: data.number,
    title: data.title,
    body: data.body ?? null,
    author: data.author?.login ?? null,
    state: data.state,
    isDraft: data.isDraft,
    baseRefName: data.baseRefName,
    headRefName: data.headRefName,
    url: data.url,
    createdAt: data.createdAt,
    updatedAt: data.updatedAt,
  }
}

/** Runs `gh pr diff <pr> --repo <repo>` and returns the full unified diff text. */
export function fetchPrDiff(pr: string, repo: string): string {
  const res = spawnSync(resolveSpawnTarget('gh'), ['pr', 'diff', pr, '--repo', repo], {
    encoding: 'utf8',
    maxBuffer: 128 * 1024 * 1024,
    timeout: EXTERNAL_TOOL_TIMEOUT_MS,
    killSignal: 'SIGKILL',
  })
  if (res.status !== 0) {
    throw new Error(`gh pr diff failed for PR #${pr} in ${repo}: ${ghErrorMessage(res)}`)
  }
  return res.stdout
}

const DIFF_GIT_HEADER_RE = /^diff --git (?:a\/(.+) b\/(.+)|"a\/(.+)" "b\/(.+)"|a\/(.+) "b\/(.+)"|"a\/(.+)" b\/(.+))$/

// The two paths of a `diff --git` header, with the quoted form git writes for a non-ASCII name decoded; git quotes each name on its own, so one side may be plain. Null for any other line.
function diffHeaderPaths(line: string): [string, string] | null {
  const m = DIFF_GIT_HEADER_RE.exec(line)
  if (m === null) return null
  if (m[1] !== undefined && m[2] !== undefined) return [m[1], m[2]]
  if (m[3] !== undefined) return [unquoteGitPath(m[3]), unquoteGitPath(m[4] ?? '')]
  if (m[5] !== undefined) return [m[5], unquoteGitPath(m[6] ?? '')]
  return [unquoteGitPath(m[7] ?? ''), m[8] ?? '']
}

/** Extracts just the diff block for one file (`diff --git a/<path> b/<path>` through the next such header, or end of text) out of a full unified diff produced by `gh pr diff`. Returns null when no block matches the given path. `git`'s diff headers always use forward slashes, even for a Windows repo (git's internal path representation is POSIX-style regardless of platform), but `filePath` here is a raw CLI argument that a Windows user may naturally type with backslashes (e.g. pasted from Explorer, or copied from another token-goat command's backslash-normalized output). Without converting backslashes to forward slashes before comparing, that never-matches the header and every `diff:src\foo.ts`-style invocation silently reports "No diff found" even though the file is genuinely in the diff. */
export function extractFileDiff(diffText: string, filePath: string): string | null {
  const wantPath = filePath.replace(/\\/g, '/')
  const lines = diffText.split(/\r?\n/)
  let start = -1
  for (let i = 0; i < lines.length; i++) {
    const paths = diffHeaderPaths(lines[i] ?? '')
    if (paths === null) continue
    if (paths[0] === wantPath || paths[1] === wantPath) {
      start = i
      break
    }
  }
  if (start < 0) return null

  let end = lines.length
  for (let i = start + 1; i < lines.length; i++) {
    if (diffHeaderPaths(lines[i] ?? '') !== null) {
      end = i
      break
    }
  }
  return lines.slice(start, end).join('\n')
}

export interface PrReviewComment {
  path: string
  line: number | null
  author: string | null
  body: string
  createdAt: string
  diffHunk?: string
}

/** Rows one request returns: a full first page of review comments, or a full read of changed files, may be a cut of a longer list. */
export const PR_COMMENTS_PAGE_ROWS = 100
export const PR_FILES_LIST_ROWS = 100

/** Whether a list of `count` rows, read with a `rows` cap, may have been cut short. */
export function listMayBeCut(count: number, rows: number): boolean {
  return count >= rows
}

/** The line printed after a list that may be cut, naming how many rows were shown. */
export function listCutNotice(noun: string, count: number): string {
  return `Showing the first ${count} ${noun}; the list may be longer.`
}

/** Fetches review comments via `gh api repos/<repo>/pulls/<pr>/comments`. Returns one page of 100 (not paginated) -- a surgical slice, not a full comment-history dump. */
export function fetchPrComments(pr: string, repo: string): PrReviewComment[] {
  const res = spawnSync(resolveSpawnTarget('gh'), ['api', `repos/${repo}/pulls/${pr}/comments?per_page=${PR_COMMENTS_PAGE_ROWS}`], {
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
    timeout: EXTERNAL_TOOL_TIMEOUT_MS,
    killSignal: 'SIGKILL',
  })
  if (res.status !== 0) {
    throw new Error(`gh api pulls/comments failed for PR #${pr} in ${repo}: ${ghErrorMessage(res)}`)
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(res.stdout)
  } catch {
    throw new Error(`gh api pulls/comments returned unparseable JSON for PR #${pr} in ${repo}`)
  }
  if (!Array.isArray(parsed)) return []
  return parsed.map((c) => {
    const rec = c as Record<string, unknown>
    const user = rec['user'] as Record<string, unknown> | undefined
    const line = rec['line']
    const diffHunk = rec['diff_hunk']
    return {
      path: String(rec['path'] ?? ''),
      line: typeof line === 'number' ? line : null,
      author: typeof user?.['login'] === 'string' ? (user['login'] as string) : null,
      body: String(rec['body'] ?? ''),
      createdAt: String(rec['created_at'] ?? ''),
      ...(typeof diffHunk === 'string' ? { diffHunk } : {}),
    }
  })
}

/** Formats a changed-files list as `path  +additions -deletions` lines. */
export function formatFilesSlice(files: readonly PrFile[]): string {
  if (files.length === 0) return '(no files changed)'
  return files.map((f) => `${f.path}  +${f.additions} -${f.deletions}`).join('\n')
}

/** Formats a PR's description/metadata as a short text block. */
export function formatDescriptionSlice(d: PrDescription): string {
  const lines = [
    `#${d.number}: ${d.title}`,
    `${d.state}${d.isDraft ? ' (draft)' : ''} — ${d.author ?? '(unknown author)'}`,
    `${d.headRefName} -> ${d.baseRefName}`,
    d.url,
    '',
    d.body !== null && d.body.length > 0 ? d.body : '(no description)',
  ]
  return lines.join('\n')
}

/** Formats review comments as one block per comment. */
export function formatCommentsSlice(comments: readonly PrReviewComment[]): string {
  if (comments.length === 0) return '(no review comments)'
  return comments
    .map((c) => `${c.path}${c.line !== null ? `:${c.line}` : ''} — ${c.author ?? '(unknown)'} (${c.createdAt})\n${c.body}`)
    .join('\n\n')
}
