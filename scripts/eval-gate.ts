/** CI gate on retrieval quality: builds the pinned eval corpus (the files the golden set labels plus seeded distractors), runs the `fused` and `semantic` arms of scripts/eval-retrieval.ts over it, and compares the ranks with evals/retrieval/baseline.json. Exits 1 on a significant fall in MRR@10 and on a significant rise the baseline does not record; see evals/retrieval/gate.ts. Usage: npx tsx scripts/eval-gate.ts --home <dir> [--bin dist/token-goat.mjs] [--distractors 150] [--corpus-commit <sha>] [--report run.json] [--update] `--report` skips the run and gates an existing eval-retrieval report. `--update` rewrites the baseline from the run instead of comparing. The labelled files are read from the commit `corpus_commit` in the baseline (or `--corpus-commit`), never from the checkout, so an edit to a labelled file does not move the ranks. The corpus is a slice on purpose: the full repository takes far longer to embed than a CI job should spend, and it changes with every commit, which would move the numbers for reasons that are not retrieval. */
import { spawnSync } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { compareToBaseline, toBaseline, type PinnedBaseline, type RunRow } from '../evals/retrieval/gate.js'
import { requirePinnedCommit } from '../evals/retrieval/pinned_corpus.js'
import { num } from '../evals/retrieval/quality.js'
import { isMainModule } from './is-main-module.mjs'

export const GATED_ARMS = 'fused,semantic'
export const BASELINE_PATH = 'evals/retrieval/baseline.json'
/** Distractor files in the gated corpus. */
export const GATE_DISTRACTORS = 150

interface ReportFile {
  readonly arms: Record<string, RunRow[]>
}

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`)
  return i === -1 ? undefined : process.argv[i + 1]
}

/** Runs the eval harness over the pinned corpus and returns its report. The harness exits nonzero on a crash, which is a gate failure, not a pass. */
function runEval(home: string, bin: string, distractors: number, pin: string): ReportFile {
  mkdirSync(home, { recursive: true })
  const out = path.join(path.resolve(home), 'gate-report.json')
  const args = ['--import', 'tsx', 'scripts/eval-retrieval.ts', '--home', home, '--bin', path.resolve(bin), '--reindex', '--arms', GATED_ARMS, '--distractors', String(distractors), '--pin', pin, '--out', out]
  const r = spawnSync(process.execPath, args, { stdio: ['ignore', 'inherit', 'inherit'], windowsHide: true })
  if (r.error !== undefined || r.status !== 0) throw new Error(`eval-retrieval exited ${r.status}${r.error === undefined ? '' : `: ${r.error.message}`}`)
  return JSON.parse(readFileSync(out, 'utf8')) as ReportFile
}

function main(): void {
  const distractors = Number(arg('distractors') ?? GATE_DISTRACTORS)
  if (!Number.isInteger(distractors) || distractors < 0) throw new Error('--distractors takes a whole number of files')
  const reportPath = arg('report')
  const home = arg('home')
  if (reportPath === undefined && home === undefined) {
    process.stderr.write('eval-gate: --home <dir> is required unless --report is given; the eval writes to the savings ledger and must not touch your real one.\n')
    process.exit(2)
  }
  const base = JSON.parse(readFileSync(BASELINE_PATH, 'utf8')) as PinnedBaseline
  const pin = arg('corpus-commit') ?? base.corpus_commit
  if (reportPath === undefined) {
    try {
      requirePinnedCommit('.', pin)
    } catch (err) {
      process.stderr.write(`eval-gate: ${err instanceof Error ? err.message : String(err)}\n`)
      process.exit(2)
    }
  }
  const report = reportPath !== undefined ? (JSON.parse(readFileSync(reportPath, 'utf8')) as ReportFile) : runEval(home ?? '', arg('bin') ?? 'dist/token-goat.mjs', distractors, pin)
  if (process.argv.includes('--update')) {
    const pinned: PinnedBaseline = { ...toBaseline(report.arms, distractors), corpus_commit: pin }
    writeFileSync(BASELINE_PATH, `${JSON.stringify(pinned, null, 1)}\n`)
    process.stdout.write(`eval-gate: wrote ${BASELINE_PATH} pinned to ${pin}\n`)
    return
  }
  const { rows, failures } = compareToBaseline(report.arms, base, distractors)
  for (const r of rows) process.stdout.write(`eval-gate: ${r.arm.padEnd(10)} n=${String(r.n).padStart(2)}  MRR@10 delta ${num(r.delta)}  ${r.verdict}\n`)
  for (const f of failures) process.stderr.write(`eval-gate: FAIL ${f}\n`)
  if (failures.length > 0) process.exit(1)
  process.stdout.write('eval-gate: ok, retrieval matches the committed baseline\n')
}

if (isMainModule(import.meta.url)) main()
