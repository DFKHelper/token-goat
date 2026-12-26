/** The labelled files the retrieval gate searches, read from a pinned commit rather than the checkout. A checkout that has moved on (an ordinary edit to a labelled file) cannot change the corpus, so the gate's ranks move only for a change to the code under test. A commit the clone lacks stops the run with the fetch command; nothing falls back to the working tree. */
import { spawnSync } from 'node:child_process'

const SHA = /^[0-9a-f]{40}$/

/** The command that brings the pinned commit into a shallow clone; the gate names it when the commit is missing. */
export function fetchCommand(commit: string): string {
  return `git fetch --no-tags --depth=1 origin ${commit}`
}

/** Throws the plain stop when `commit` is not a full sha or the clone at `repoRoot` does not hold it. */
export function requirePinnedCommit(repoRoot: string, commit: string): void {
  if (!SHA.test(commit)) throw new Error(`the pinned corpus commit ${JSON.stringify(commit)} is not a full 40-character sha in evals/retrieval/baseline.json`)
  const r = spawnSync('git', ['cat-file', '-e', `${commit}^{commit}`], { cwd: repoRoot, encoding: 'utf8', windowsHide: true, timeout: 60_000 })
  if (r.error !== undefined || r.status !== 0) throw new Error(`the pinned corpus commit ${commit} is not in this clone; run: ${fetchCommand(commit)}`)
}

/** Whether `rel` is a file in the tree of `commit`. The clone must hold the commit (`requirePinnedCommit` throws otherwise). */
export function pinnedFileExists(repoRoot: string, commit: string, rel: string): boolean {
  requirePinnedCommit(repoRoot, commit)
  const r = spawnSync('git', ['cat-file', '-e', `${commit}:${rel}`], { cwd: repoRoot, windowsHide: true, timeout: 60_000 })
  if (r.error !== undefined) throw new Error(`git cat-file ${commit}:${rel} failed: ${r.error.message}`)
  return r.status === 0
}

/** The bytes of `rel` at `commit`, read with git; the working tree is never consulted. */
export function readPinnedFile(repoRoot: string, commit: string, rel: string): Buffer {
  requirePinnedCommit(repoRoot, commit)
  const r = spawnSync('git', ['show', `${commit}:${rel}`], { cwd: repoRoot, windowsHide: true, timeout: 60_000, maxBuffer: 64 * 1024 * 1024 })
  if (r.error !== undefined || r.status !== 0) throw new Error(`git show ${commit}:${rel} failed: ${r.error?.message ?? String(r.stderr)}`)
  return r.stdout
}
