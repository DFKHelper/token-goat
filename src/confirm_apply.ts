/** Small, reusable diff-preview + confirm-before-write helper. Shared shape for any command that proposes whole-file rewrites and needs to show the user exactly what will change before writing: print a unified-diff-style preview (reusing {@link buildLineDiff}), then either apply unconditionally (`opts.yes`), prompt per-file on a TTY, or -- when neither applies (non-interactive, no `--yes`) -- refuse to write and print the diffs as a dry run explaining how to apply. Deliberately minimal: no patch/merge logic, no generic diff library. Just enough to preview + gate a whole-file overwrite. First consumer is `token-goat memory --fix`; written as a standalone module because the advisory CLAUDE.md/memory-migration probe work will need the same preview-then-confirm shape later. */

import * as fs from 'node:fs'
import * as readline from 'node:readline'

import { buildLineDiff } from './hooks_read_slice.js'
import { atomicWriteText } from './util.js'

/** One proposed whole-file rewrite. */
export interface FileChange {
  path: string
  before: string
  after: string
  /** Human label shown in the diff header; defaults to `path`. */
  label?: string
}

export interface ConfirmAndApplyOptions {
  /** Apply every change without prompting (non-interactive / scripted use). */
  yes?: boolean
  /** Override TTY detection (for tests). Defaults to `process.stdin.isTTY === true`. */
  isTTY?: boolean
  /** Injectable y/n prompt (for tests). Defaults to a readline-based stdin prompt. */
  confirm?: (question: string) => Promise<boolean>
  /** Sink for preview/status text. Defaults to `process.stdout.write`. */
  write?: (text: string) => void
}

export interface ConfirmAndApplyResult {
  applied: FileChange[]
  skipped: FileChange[]
  /** Changes refused because the file is not valid UTF-8 text, so a rewrite would replace its bytes; the caller exits 1. */
  failed: FileChange[]
  /** True when nothing was written because stdin was not a TTY and `--yes` was absent. */
  dryRun: boolean
}

type ApplyOutcome = 'applied' | 'changed' | 'invalid-utf8'

/** Writes `change.after` only while the file still holds the `before` text its preview was built from; any other content, or a read failure, is refused. A file whose bytes are not valid UTF-8 is refused too: its decode and the preview both hold U+FFFD for the bad bytes, so they match and the write would replace every such letter for good. */
function applyIfUnchanged(change: FileChange, write: (text: string) => void): ApplyOutcome {
  let bytes: Buffer | undefined
  try {
    bytes = fs.readFileSync(change.path)
  } catch {
    bytes = undefined
  }
  const current = bytes?.toString('utf-8')
  if (bytes !== undefined && Buffer.compare(Buffer.from(current!, 'utf-8'), bytes) !== 0) {
    write(`Not applied to ${change.label ?? change.path} (${change.path}): the file is not valid UTF-8 text, and a rewrite would replace its invalid bytes. Convert it to UTF-8 first.\n`)
    return 'invalid-utf8'
  }
  if (current !== change.before) {
    write(`Not applied to ${change.label ?? change.path}: the file changed after the preview. Re-run to preview the current file.\n`)
    return 'changed'
  }
  atomicWriteText(change.path, change.after)
  return 'applied'
}

async function defaultConfirm(question: string): Promise<boolean> {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout })
  try {
    const answer: string = await new Promise((resolve) => rl.question(question, resolve))
    return /^y(es)?$/i.test(answer.trim())
  } finally {
    rl.close()
  }
}

/** Preview `changes` as unified diffs, then apply per confirmation rules: - `opts.yes === true`: apply every change, no prompting. - No `--yes` and stdin is a TTY: prompt y/n per file; only confirmed files are written. - No `--yes` and stdin is not a TTY: print diffs only, apply nothing (dry run). Never writes a file that wasn't included in `changes`, and never writes content other than the exact `after` shown in that file's diff. */
export async function confirmAndApply(
  changes: FileChange[],
  opts: ConfirmAndApplyOptions = {},
): Promise<ConfirmAndApplyResult> {
  const write = opts.write ?? ((text: string) => { process.stdout.write(text) })
  const isTTY = opts.isTTY ?? process.stdin.isTTY === true
  const confirmFn = opts.confirm ?? defaultConfirm
  const dryRun = opts.yes !== true && !isTTY

  const applied: FileChange[] = []
  const skipped: FileChange[] = []
  const failed: FileChange[] = []

  for (const change of changes) {
    const label = change.label ?? change.path
    const diff = buildLineDiff(change.before, change.after, label)
    write(`\n${diff}\n`)

    if (opts.yes === true) {
      const outcome = applyIfUnchanged(change, write)
      if (outcome === 'applied') applied.push(change)
      else {
        skipped.push(change)
        if (outcome === 'invalid-utf8') failed.push(change)
      }
      continue
    }

    if (!isTTY) {
      skipped.push(change)
      continue
    }

    const ok = await confirmFn(`Apply this change to ${label}? [y/N] `)
    const outcome = ok ? applyIfUnchanged(change, write) : 'changed'
    if (outcome === 'applied') {
      applied.push(change)
    } else {
      skipped.push(change)
      if (outcome === 'invalid-utf8') failed.push(change)
    }
  }

  if (dryRun) {
    write(
      '\nDry run: no files were written (stdin is not a TTY and --yes was not passed).\n' +
        'Re-run with --yes to apply these changes non-interactively.\n',
    )
  }

  return { applied, skipped, failed, dryRun }
}
