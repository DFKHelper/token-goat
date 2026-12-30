/** Extract failing test blocks from test runner output. */

import { stripAnsiEscapes } from './render/ansi.js';
import { createHash } from 'node:crypto';
import { redactReadJson } from './fence_cap.js';
import { allOfCount } from './filter_notice.js';
import { countNoun } from './util.js'
import { UNTRUSTED_TOOL_TAG } from './injection_scan.js'
import { redactOrWithhold } from './redact_or_withhold.js'
import { fenceUntrusted } from './untrusted_fence.js'

/** A single failure block with name and body. */
export interface FailureBlock {
  name: string;
  body: string;
}

/** Result of parsing test failures from output. */
export interface FailureResult {
  runner: string;
  blocks: FailureBlock[];
  summaryLines: string[];
  statsLine: string;
}

/** Get count of failures. */
export function getFailureCount(result: FailureResult): number {
  return result.blocks.length || result.summaryLines.length;
}

// ───────────────────────────────────────────────────────────────────────────── Regexes ─────────────────────────────────────────────────────────────────────────────

const PYTEST_SECTION = /^=+ (.+?) =+$/;
// Only these titles end a section; any other `=== x ===` line is output a test printed.
const PYTEST_FLOW_TITLE = /^(?:FAILURES|ERRORS|.*short test summary.*|warnings summary|PASSES|test session starts|no tests ran\b.*|\d+ (?:passed|failed|errors?|skipped|deselected|xfailed|xpassed|warnings?)\b.*)$/;
// The lookahead rejects pytest's traceback divider (`_ _ _ _`), which holds no name character.
const PYTEST_BLOCK_SEP = /^_+ (?=.*[^_\s])(.+?) _+$/;
const JEST_BLOCK_START = /^\s+● /;
// jest's console section heading; the output under it is not a failure.
const JEST_CONSOLE_HEADING = /^\s+● Console\s*$/;
const GO_FAIL = /^--- FAIL:\s+(\S+)/;
const CARGO_FAIL = /^test (.+?)(?: - (?:should panic|compile fail|compile))? \.\.\. FAILED/;
const CARGO_SECTION = /^---- (.+) (?:stdout|stderr) ----$/;
const PYTEST_FAILING_ROW = /^(?:FAILED|ERROR|SUBFAILED)\b/;
const CARGO_RESULT = /^test result:/;
// Vitest prints each failure as ` FAIL  <file> > <test name>` under a `⎯ Failed Tests N ⎯` banner, with the assertion detail on the very next line. The leading space distinguishes it from Jest's column-0 `FAIL <file>` summary line.
const VITEST_FAIL_HEADER = /^\s+FAIL\s+(.+?)\s*$/;
const VITEST_BANNER = /⎯+\s*Failed Tests\s+\d+\s*⎯+/;
const VITEST_SEPARATOR = /^⎯+.*⎯+$/;
const VITEST_SUMMARY = /^\s*(Test Files|Tests|Start at|Duration)\s/;

// ───────────────────────────────────────────────────────────────────────────── Runner detection ─────────────────────────────────────────────────────────────────────────────

function detectRunner(text: string): string {
  if (text.includes('=== FAILURES ===') || text.includes('=== ERRORS ===')) {
    return 'pytest';
  }
  if (/\bFAILED\b.+::test_/.test(text) || /short test summary/i.test(text)) {
    return 'pytest';
  }
  // Checked before jest: both print `FAIL`, but vitest's banner and its `Test Files`/`Tests` summary pair are unambiguous, and its FAIL lines are indented where jest's sit at column 0.
  if (VITEST_BANNER.test(text) || (/^\s*Test Files\s+/m.test(text) && /^\s*Tests\s+\d+\s+(failed|passed)/m.test(text))) {
    return 'vitest';
  }
  if (/^\s+●\s/m.test(text) || /^FAIL\s+\S+\.test\b/m.test(text)) {
    return 'jest';
  }
  if (/^--- FAIL:/m.test(text)) {
    return 'go';
  }
  if (/^test .+ \.\.\. FAILED/m.test(text) || /^test result: (?:ok|FAILED)\./m.test(text)) {
    return 'cargo';
  }
  return 'unknown';
}

// ───────────────────────────────────────────────────────────────────────────── Per-runner extractors ─────────────────────────────────────────────────────────────────────────────

function extractPytest(lines: string[]): FailureResult {
  const result: FailureResult = {
    runner: 'pytest',
    blocks: [],
    summaryLines: [],
    statsLine: '',
  };

  let inFailures = false;
  let inBlock = false;
  let inSummary = false;
  let currentName = '';
  let currentBody: string[] = [];

  for (const line of lines) {
    const s = line.trimEnd();

    const m = PYTEST_SECTION.exec(s);
    if (m && PYTEST_FLOW_TITLE.test(m[1]!)) {
      const section = m[1]!;
      // Close any open block
      if (inBlock && currentName) {
        result.blocks.push({ name: currentName, body: currentBody.join('\n') });
        currentName = '';
        currentBody = [];
        inBlock = false;
      }

      if (section === 'FAILURES' || section === 'ERRORS') {
        inFailures = true;
        inSummary = false;
      } else if (section.includes('short test summary')) {
        inFailures = false;
        inSummary = true;
      } else if (/\d+ (failed|error)/.test(section)) {
        result.statsLine = s;
        inSummary = false;
      } else {
        inFailures = false;
        inSummary = false;
      }
      continue;
    }

    if (inSummary) {
      if (PYTEST_FAILING_ROW.test(s)) result.summaryLines.push(s);
      continue;
    }

    if (inFailures) {
      const bm = PYTEST_BLOCK_SEP.exec(s);
      if (bm) {
        if (inBlock && currentName) {
          result.blocks.push({ name: currentName, body: currentBody.join('\n') });
        }
        currentName = bm[1]!;
        currentBody = [];
        inBlock = true;
        continue;
      }
      if (inBlock) {
        currentBody.push(s);
      }
    }
  }

  // Flush last block
  if (inBlock && currentName) {
    result.blocks.push({ name: currentName, body: currentBody.join('\n') });
  }

  // Fallback: no section structure — collect FAILED lines
  if (result.blocks.length === 0 && result.summaryLines.length === 0) {
    for (const line of lines) {
      if (line.startsWith('FAILED ')) {
        result.summaryLines.push(line.trimEnd());
      }
    }
  }

  return result;
}

function extractJest(lines: string[]): FailureResult {
  const result: FailureResult = {
    runner: 'jest',
    blocks: [],
    summaryLines: [],
    statsLine: '',
  };

  let inBlock = false;
  let currentName = '';
  let currentBody: string[] = [];

  for (const line of lines) {
    const s = line.trimEnd();

    if (JEST_CONSOLE_HEADING.test(s)) {
      if (inBlock && currentName) {
        result.blocks.push({ name: currentName, body: currentBody.join('\n') });
        inBlock = false;
        currentName = '';
        currentBody = [];
      }
      continue;
    }

    if (JEST_BLOCK_START.test(s)) {
      if (inBlock && currentName) {
        result.blocks.push({ name: currentName, body: currentBody.join('\n') });
      }
      currentName = s.replace(/^\s+●\s+/, '');
      currentBody = [s];
      inBlock = true;
      continue;
    }

    if (inBlock) {
      // A FAIL header or "Tests:" line closes the block
      if (/^(FAIL|PASS|Tests:|Test Suites:)\s/.test(s)) {
        if (/^Tests:\s/.test(s)) {
          result.statsLine = s;
        }
        result.blocks.push({ name: currentName, body: currentBody.join('\n') });
        inBlock = false;
        currentName = '';
        currentBody = [];
      } else {
        currentBody.push(s);
      }
    }

    if (/^FAIL\s/.test(s)) {
      result.summaryLines.push(s);
    }
  }

  if (inBlock && currentName) {
    result.blocks.push({ name: currentName, body: currentBody.join('\n') });
  }

  return result;
}

function extractVitest(lines: string[]): FailureResult {
  // One block per ` FAIL  file > name` header, body running to the next FAIL, the [i/j] separator, or the summary. Anchoring on FAIL headers means the count is exactly the number of failing tests -- not the several keyword-bearing lines (`Failed Tests`, `AssertionError`) the generic extractor was inflating a single failure into -- and the assertion detail that follows each header is kept in that block's body instead of being dropped.
  const result: FailureResult = { runner: 'vitest', blocks: [], summaryLines: [], statsLine: '' };
  let inBlock = false;
  let currentName = '';
  let currentBody: string[] = [];

  const flush = (): void => {
    if (inBlock && currentName) result.blocks.push({ name: currentName, body: currentBody.join('\n').trimEnd() });
    inBlock = false;
    currentName = '';
    currentBody = [];
  };

  for (const line of lines) {
    const s = line.trimEnd();
    const header = VITEST_FAIL_HEADER.exec(s);
    if (header) {
      flush();
      currentName = header[1] ?? '';
      currentBody = [];
      inBlock = true;
      result.summaryLines.push(currentName);
      continue;
    }
    if (VITEST_SUMMARY.test(s)) {
      if (/^\s*Tests\s/.test(s)) result.statsLine = s.trim();
      flush();
      continue;
    }
    if (inBlock) {
      // The [i/j] rule that separates one failure's report from the next is a boundary, not body.
      if (VITEST_SEPARATOR.test(s)) {
        flush();
        continue;
      }
      currentBody.push(s);
    }
  }

  flush();
  return result;
}

function extractGo(lines: string[]): FailureResult {
  const result: FailureResult = {
    runner: 'go',
    blocks: [],
    summaryLines: [],
    statsLine: '',
  };

  let inBlock = false;
  let currentName = '';
  let currentBody: string[] = [];

  for (const line of lines) {
    const s = line.trimEnd();

    const m = GO_FAIL.exec(s);
    if (m) {
      if (inBlock && currentName) {
        result.blocks.push({ name: currentName, body: currentBody.join('\n') });
      }
      currentName = m[1]!;
      currentBody = [s];
      inBlock = true;
      continue;
    }

    // A bare FAIL/PASS/ok summary line (unindented) closes the block; the package-summary form (real content after the token) carries the stats
    if (/^(FAIL|PASS|ok)(\s|$)/.test(s)) {
      if (/^(?:FAIL|ok)\s+\S/.test(s)) {
        result.statsLine = s;
      }
      if (inBlock) {
        result.blocks.push({ name: currentName, body: currentBody.join('\n') });
        inBlock = false;
        currentName = '';
        currentBody = [];
      }
      continue;
    }

    if (inBlock) {
      currentBody.push(s);
    }
  }

  if (inBlock && currentName) {
    result.blocks.push({ name: currentName, body: currentBody.join('\n') });
  }

  return result;
}

function extractCargo(lines: string[]): FailureResult {
  const result: FailureResult = {
    runner: 'cargo',
    blocks: [],
    summaryLines: [],
    statsLine: '',
  };

  // First pass: collect failing test names (in order) and their one-line summaries, plus the final stats line.
  const failNames: string[] = [];
  const summaryByName = new Map<string, string>();

  for (const line of lines) {
    const s = line.trimEnd();
    const m = CARGO_FAIL.exec(s);
    if (m) {
      const name = m[1]!;
      failNames.push(name);
      summaryByName.set(name, s);
      continue;
    }
    if (CARGO_RESULT.test(s)) {
      result.statsLine = s;
    }
  }

  // Second pass: cargo's detail lives in separate `---- name stdout ----`
  // / `---- name stderr ----` sections, keyed by test name. Accumulate
  // until the next section header, a `failures:` recap, a `test result:` line, or end of input closes the section.
  const detailByName = new Map<string, string[]>();
  let currentName = '';
  let currentBody: string[] = [];

  const flush = () => {
    if (currentName) {
      const existing = detailByName.get(currentName) ?? [];
      detailByName.set(currentName, existing.concat(currentBody));
    }
    currentName = '';
    currentBody = [];
  };

  for (const line of lines) {
    const s = line.trimEnd();
    const m = CARGO_SECTION.exec(s);
    if (m) {
      flush();
      currentName = m[1]!;
      continue;
    }
    if (currentName && (/^failures:/.test(s) || CARGO_RESULT.test(s))) {
      flush();
      continue;
    }
    if (currentName) {
      currentBody.push(s);
    }
  }
  flush();

  for (const name of failNames) {
    const detail = detailByName.get(name);
    const body = detail && detail.length > 0 ? detail.join('\n').trim() : summaryByName.get(name)!;
    result.blocks.push({ name, body });
  }

  // No failing-test row: a cut-short or non-libtest run keeps whatever failure lines the generic reader finds, so a `test result: FAILED.` line is never read as a clean run, and the zero counts of a green one are skipped.
  if (result.blocks.length === 0) {
    result.summaryLines = extractGeneric(lines).summaryLines;
  }

  return result;
}

// A count of zero beside a failure word (`0 failed`, `Failed: 0`) says the run passed. The digit must not follow another digit, so `10 failed` and `Failed: 20` stay failures.
const ZERO_FAILURE_COUNT = /(?<![\d.])0\s+(?:failed|failures?|errors?)\b|\b(?:failed|failures?|errors?)\s*[:=]\s*0(?!\d|\.\d)/gi;

function extractGeneric(lines: string[]): FailureResult {
  const result: FailureResult = {
    runner: 'unknown',
    blocks: [],
    summaryLines: [],
    statsLine: '',
  };

  for (const line of lines) {
    const s = line.trimEnd();
    if (/\b(FAILED|FAILURE|ERROR)\b/i.test(s.replace(ZERO_FAILURE_COUNT, ' '))) {
      result.summaryLines.push(s);
    }
  }

  return result;
}

// ───────────────────────────────────────────────────────────────────────────── Public API ─────────────────────────────────────────────────────────────────────────────

/** Runner name to its failure extractor: the one table extractFailures dispatches through and src/filter_counts.ts counts, so a runner added here is counted without a second edit. A Map, not an object, so a caller-supplied runner named like an Object.prototype member cannot match. extractGeneric is the fallback for any other runner and is deliberately not in the table. */
export const FAILURE_EXTRACTORS: ReadonlyMap<string, (lines: string[]) => FailureResult> = new Map([
  ['pytest', extractPytest],
  ['vitest', extractVitest],
  ['jest', extractJest],
  ['go', extractGo],
  ['cargo', extractCargo],
]);

/** Parse test runner output and return only the failing blocks. */
export function extractFailures(text: string, options?: { runner?: string }): FailureResult {
  const cleaned = stripAnsiEscapes(text);
  const lines = cleaned.split('\n');
  const detected = options?.runner ?? detectRunner(cleaned);
  const extract = FAILURE_EXTRACTORS.get(detected) ?? extractGeneric;
  return extract(lines);
}

/** Format failures as human-readable text. */
export function formatFailuresText(result: FailureResult): string {
  if (result.blocks.length === 0 && result.summaryLines.length === 0) {
    return 'No failures found.';
  }

  const parts: string[] = [];
  const sep = '─'.repeat(60);

  // Test output is third-party text: redact it, then fence it as tool output.
  const safe = (text: string): string => fenceUntrusted(redactOrWithhold(text, false), UNTRUSTED_TOOL_TAG);

  for (const block of result.blocks) {
    parts.push(sep, `FAIL  ${redactOrWithhold(block.name, false)}`, sep, safe(block.body), '');
  }

  if (result.summaryLines.length > 0) {
    if (parts.length > 0) {
      parts.push(sep);
    }
    parts.push(safe(result.summaryLines.join('\n')));
  }

  if (result.statsLine) {
    parts.push(safe(result.statsLine));
  }

  const n = getFailureCount(result);
  parts.push(`\n${countNoun(n, 'failure')}  [${result.runner}]`);
  return parts.join('\n');
}

/** Format failures as JSON. */
export function formatFailuresJson(result: FailureResult): string {
  return redactReadJson(
    {
      runner: result.runner,
      count: getFailureCount(result),
      failures: result.blocks.map((b) => ({ name: b.name, body: b.body })),
      summary: result.summaryLines,
      stats: result.statsLine,
    });
}

// ───────────────────────────────────────────────────────────────────────────── Delta (--delta) ─────────────────────────────────────────────────────────────────────────────

/** Result of diffing a failure-signature snapshot from a prior run against the current one. `stillFailing` is intentionally not summarized further here -- callers that want a compact report show its length, not its contents; this type carries the full list so a caller that wants detail still can. */
export interface FailureDelta {
  hasBaseline: boolean;
  newlyFailing: string[];
  newlyFixed: string[];
  stillFailing: string[];
}

/** A failure identity with secrets masked as the text form masks them. A masked name keeps a short digest of the original beside it, so two different secrets stay two failures in the delta while the secret itself is never stored; a name with nothing to mask is returned as it was. */
export function maskSignature(name: string): string {
  const masked = redactOrWithhold(name, false, true);
  if (masked === name) return name;
  return `${masked}#${createHash('sha256').update(name).digest('hex').slice(0, 12)}`;
}

/** Extract a stable per-failure identity list from a parsed result, for diffing across runs. Block names (pytest/jest/go/cargo) are the same test identity the extractors already isolate out of the runner's own failure headers (e.g. pytest's `___ test_foo ___` separator, Go's `--- FAIL: TestFoo`) -- none of them embed a source line number, so line-number drift between two runs of the same test never registers as "a different test". Falls back to summary lines when a runner has no block structure (pytest's FAILED-line fallback path, and the generic/unknown runner). Deduplicated, insertion order preserved. */
export function failureSignatures(result: FailureResult): string[] {
  const raw =
    result.blocks.length > 0
      ? result.blocks.map((b) => b.name.trim())
      : result.summaryLines.map((s) => s.trim()).filter((s) => s !== '');
  return Array.from(new Set(raw.map(maskSignature)));
}

/** Diff a previous failure-signature snapshot against the current run's signatures. `prevSignatures === null` means no baseline exists yet for this project/key (the first `--delta` invocation, or a wiped/corrupted state file). Rather than reporting an empty, uninformative delta, everything currently failing is reported as `newlyFailing` -- the first run still surfaces the full failure list (useful on its own), and the caller's output makes clear it's establishing a baseline rather than showing a real regression set. */
export function computeFailureDelta(prevSignatures: string[] | null, currSignatures: string[]): FailureDelta {
  if (prevSignatures === null) {
    return { hasBaseline: false, newlyFailing: [...currSignatures], newlyFixed: [], stillFailing: [] };
  }
  const prevSet = new Set(prevSignatures);
  const currSet = new Set(currSignatures);
  return {
    hasBaseline: true,
    newlyFailing: currSignatures.filter((s) => !prevSet.has(s)),
    newlyFixed: prevSignatures.filter((s) => !currSet.has(s)),
    stillFailing: currSignatures.filter((s) => prevSet.has(s)),
  };
}

/** Format a delta result as human-readable text. Still-failing tests are reported as a count, not a full list -- that's the point of `--delta`: an iterate-fix-rerun loop wants "did I fix what I intended, did I break anything new", not a re-dump of everything already known to be failing. */
export function formatFailureDeltaText(delta: FailureDelta, runner: string): string {
  if (!delta.hasBaseline) {
    const lines = [
      `No baseline yet for this project/key -- showing ${allOfCount(delta.newlyFailing.length, 'current failure')} as new.  [${runner}]`,
    ];
    if (delta.newlyFailing.length === 0) {
      lines.push('(no failures)');
    } else {
      for (const name of delta.newlyFailing) lines.push(`+ ${name}`);
    }
    return lines.join('\n');
  }

  const lines: string[] = [];
  lines.push(`Newly failing (${delta.newlyFailing.length}):`);
  if (delta.newlyFailing.length === 0) {
    lines.push('  (none)');
  } else {
    for (const name of delta.newlyFailing) lines.push(`  + ${name}`);
  }
  lines.push('');
  lines.push(`Newly fixed (${delta.newlyFixed.length}):`);
  if (delta.newlyFixed.length === 0) {
    lines.push('  (none)');
  } else {
    for (const name of delta.newlyFixed) lines.push(`  - ${name}`);
  }
  lines.push('');
  lines.push(`Still failing (unchanged): ${delta.stillFailing.length}`);
  lines.push(
    `\n[${runner}]  ${delta.newlyFailing.length} newly failing, ${delta.newlyFixed.length} newly fixed, ${delta.stillFailing.length} still failing`
  );
  return lines.join('\n');
}

/** Format a delta result as JSON. Mirrors formatFailureDeltaText's "still-failing is a count, not a dump" choice -- `stillFailingCount` only, not `stillFailing: string[]`, keeping the JSON and text shapes symmetric. */
export function formatFailureDeltaJson(delta: FailureDelta, runner: string): string {
  return redactReadJson(
    {
      runner,
      hasBaseline: delta.hasBaseline,
      newlyFailing: delta.newlyFailing,
      newlyFixed: delta.newlyFixed,
      stillFailingCount: delta.stillFailing.length,
    });
}
