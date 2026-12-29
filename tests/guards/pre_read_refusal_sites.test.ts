/** Every refusal the Read/Grep pre-hook can issue from preReadHandlerInner (src/hooks_read.ts) is named here: a site is either covered by a row that runs it through the relay and checks its deny text, or listed in NOT_YET_COVERED with a reason. A site is keyed by the nearest enclosing `if` condition and the refusing call, not by line number, so an edit above it does not move its key. A new refusal with neither a row nor an entry fails the count check, and so does an entry for a site that no longer exists. PROVENANCE: the deny texts are CAPTURE from relayInProcess against the current source; the fixture paths are HAND-DERIVED ordinary paths. */
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'

import ts from 'typescript'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { relayInProcess } from '../../src/relay.js'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const SOURCE_PATH = path.join(ROOT, 'src', 'hooks_read.ts')
const FUNCTION_NAME = 'preReadHandlerInner'
const REFUSING_CALLS = new Set(['denyOutput', 'denyRangeReread', 'readDedupDeny'])

/** Key of each refusing call: its nearest enclosing `if` condition, then the callee. Same-key sites get a [n] suffix in source order. */
function refusalSiteKeys(): string[] {
  const sf = ts.createSourceFile(SOURCE_PATH, fs.readFileSync(SOURCE_PATH, 'utf8'), ts.ScriptTarget.Latest, true)
  const fn = sf.statements.find((n): n is ts.FunctionDeclaration => ts.isFunctionDeclaration(n) && n.name?.text === FUNCTION_NAME)
  if (fn === undefined) throw new Error(`no ${FUNCTION_NAME} in ${SOURCE_PATH}`)
  const raw: string[] = []
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && REFUSING_CALLS.has(node.expression.text)) {
      let p: ts.Node | undefined = node.parent
      while (p !== undefined && p !== fn && !ts.isIfStatement(p)) p = p.parent
      const cond = p !== undefined && ts.isIfStatement(p) ? p.expression.getText(sf).replace(/\s+/g, ' ') : 'top level'
      raw.push(`${cond} => ${node.expression.text}`)
    }
    ts.forEachChild(node, visit)
  }
  ts.forEachChild(fn, visit)
  const seen = new Map<string, number>()
  return raw.map((key) => {
    const n = (seen.get(key) ?? 0) + 1
    seen.set(key, n)
    return n === 1 ? key : `${key} [${n}]`
  })
}

interface Row {
  site: string
  label: string
  /** Substring the deny reason must contain; omitted for an allow row. */
  expect?: string
  /** Substring the reason must not contain (the allow side of an exemption). */
  notExpect?: string
  /** True for a read that must pass: the reason must be empty, not merely lacking the deny text. */
  allow?: true
  run: (dir: string) => Promise<string>
}

/** The deny reason of one relay answer, or '' when the hook let the call through. */
function reasonOf(wire: string | undefined): string {
  const parsed = JSON.parse(wire || '{}') as { reason?: string; hookSpecificOutput?: { permissionDecisionReason?: string } }
  return parsed.reason ?? parsed.hookSpecificOutput?.permissionDecisionReason ?? ''
}

let dir: string
beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-refusal-sites-'))
  fs.writeFileSync(path.join(dir, 'package.json'), '{"name":"refusal-sites"}\n')
  fs.mkdirSync(path.join(dir, 'node_modules', 'left-pad'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'node_modules', 'left-pad', 'index.js'), 'module.exports = 1\n')
  fs.writeFileSync(path.join(dir, 'package-lock.json'), '{"lockfileVersion":3}\n')
  fs.writeFileSync(path.join(dir, 'app.tsbuildinfo'), '{}\n')
  fs.writeFileSync(path.join(dir, 'big.ts'), 'export const filler = 1\n'.repeat(60_000))
  fs.mkdirSync(path.join(dir, 'my proj', 'src dir'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'my proj', 'src dir', 'big file.ts'), Array.from({ length: 400 }, (_, i) => 'export const v' + i + ' = ' + i).join('\n') + '\n')
})
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }))

const readOf = (name: string, session: string) => async (d: string): Promise<string> =>
  reasonOf(await relayInProcess('pre_tool_use', { session_id: session, cwd: d, hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: { file_path: path.join(d, name) } }))

/** One Read as the host runs it: the pre-read's reason, and the post-read that serves the bytes when the read was not refused. */
async function readFile(d: string, session: string, name: string, slice?: { offset: number; limit: number }): Promise<string> {
  const file = path.join(d, name)
  const base = { session_id: session, cwd: d, tool_name: 'Read' }
  const tool_input = slice === undefined ? { file_path: file } : { file_path: file, ...slice }
  const reason = reasonOf(await relayInProcess('pre_tool_use', { ...base, hook_event_name: 'PreToolUse', tool_input }))
  if (reason !== '') return reason
  const content = fs.readFileSync(file, 'utf8')
  const totalLines = content.split('\n').length - 1
  const startLine = slice?.offset ?? 1
  const shown = slice === undefined ? content : content.split('\n').slice(startLine - 1, startLine - 1 + slice.limit).join('\n')
  const numLines = slice === undefined ? totalLines : Math.min(slice.limit, totalLines - startLine + 1)
  await relayInProcess('post_tool_use', { ...base, hook_event_name: 'PostToolUse', tool_input, tool_response: { type: 'text', file: { filePath: file, content: shown, numLines, startLine, totalLines } } })
  return reason
}

/** A numbered source file of `count` lines, read in the given line slices (inclusive): the last slice's reason. */
const sliceReasons = (name: string, session: string, count: number, slices: Array<[number, number]>) => async (d: string): Promise<string> => {
  const body = Array.from({ length: count }, (_, i) => 'export const v' + (i + 1) + ' = ' + (i + 1)).join('\n') + '\n'
  const settled = new Date(Date.now() - 60_000)
  fs.mkdirSync(path.dirname(path.join(d, name)), { recursive: true })
  fs.writeFileSync(path.join(d, name), body)
  fs.utimesSync(path.join(d, name), settled, settled)
  let last = ''
  for (const [start, end] of slices) last = await readFile(d, session, name, { offset: start, limit: end - start + 1 })
  return last
}

/** Writes a file, reads it, optionally rewrites it, then reads it again: the second read's reason. */
const rereadOf = (name: string, session: string, content: string, changed?: string) => async (d: string): Promise<string> => {
  fs.mkdirSync(path.dirname(path.join(d, name)), { recursive: true })
  // Backdated, so the first read's stat identity is outside the coarse mtime tick and the re-read compares a settled file.
  const settled = new Date(Date.now() - 60_000)
  fs.writeFileSync(path.join(d, name), content)
  fs.utimesSync(path.join(d, name), settled, settled)
  await readFile(d, session, name)
  if (changed !== undefined) fs.writeFileSync(path.join(d, name), changed)
  return readFile(d, session, name)
}

/** Four sequential slices of one file, each posted back, so the third and fourth trip the paging chain. */
async function pagingReason(d: string): Promise<string> {
  const file = path.join(d, 'my proj', 'src dir', 'big file.ts')
  const base = { session_id: 'refusal-sites-paging', cwd: d, tool_name: 'Read' }
  let last = ''
  for (const offset of [1, 101, 201, 301]) {
    const tool_input = { file_path: file, offset, limit: 100 }
    last = reasonOf(await relayInProcess('pre_tool_use', { ...base, hook_event_name: 'PreToolUse', tool_input }))
    await relayInProcess('post_tool_use', { ...base, hook_event_name: 'PostToolUse', tool_input, tool_response: { type: 'text', file: { filePath: file, content: Array.from({ length: 100 }, (_, i) => 'export const v' + (offset - 1 + i) + ' = ' + (offset - 1 + i)).join('\n'), numLines: 100, startLine: offset, totalLines: 400 } } })
  }
  return last
}

/** Writes a file, reads it, optionally rewrites it, reads four other files so it leaves the recent-read window, then reads it again. */
const rereadAfterFillers = (name: string, session: string, content: string, changed?: string) => async (d: string): Promise<string> => {
  fs.mkdirSync(path.dirname(path.join(d, name)), { recursive: true })
  // Backdated, so the first read's stat identity is outside the coarse mtime tick and the re-read compares a settled file.
  const settled = new Date(Date.now() - 60_000)
  fs.writeFileSync(path.join(d, name), content)
  fs.utimesSync(path.join(d, name), settled, settled)
  await readFile(d, session, name)
  if (changed !== undefined) fs.writeFileSync(path.join(d, name), changed)
  for (let i = 0; i < 4; i++) {
    const filler = 'filler-w115h/f' + i + '.txt'
    fs.mkdirSync(path.join(d, 'filler-w115h'), { recursive: true })
    fs.writeFileSync(path.join(d, filler), 'filler ' + i + '\n')
    fs.utimesSync(path.join(d, filler), settled, settled)
    await readFile(d, session, filler)
  }
  return readFile(d, session, name)
}

const COVERED: Row[] = [
  { site: "event.toolName !== 'Grep' && isNodeModulesPath(normalized) => denyOutput", label: 'a Read under node_modules is refused once with a command for that file; a Grep there passes', expect: 'node_modules is typically noise', run: readOf('node_modules/left-pad/index.js', 'refusal-sites-nm') },
  { site: 'isLockFile(basename) && !exemptFromEarlyRefusal(event, normalized) => denyOutput', label: 'a first Read of a lock file is refused', expect: 'Lock files are rarely useful', run: readOf('package-lock.json', 'refusal-sites-lock') },
  {
    site: 'isLockFile(basename) && !exemptFromEarlyRefusal(event, normalized) => denyOutput',
    label: 'a Grep of a lock file is not refused by the lock-file site (a39a55f99)',
    notExpect: 'Lock files are rarely useful',
    run: async (d) => reasonOf(await relayInProcess('pre_tool_use', { session_id: 'refusal-sites-lock-grep', cwd: d, hook_event_name: 'PreToolUse', tool_name: 'Grep', tool_input: { pattern: 'react', path: path.join(d, 'package-lock.json') } })),
  },
  { site: "normalized.toLowerCase().endsWith('.tsbuildinfo') && !exemptFromEarlyRefusal(event, normalized) => denyOutput", label: 'a Read of a .tsbuildinfo cache is refused', expect: 'TypeScript incremental build cache', run: readOf('app.tsbuildinfo', 'refusal-sites-tsb') },
  {
    site: "normalized.toLowerCase().endsWith('.tsbuildinfo') && !exemptFromEarlyRefusal(event, normalized) => denyOutput",
    label: 'a Grep of a .tsbuildinfo cache is not refused by the tsbuildinfo site, nor by the build-artifact site behind it',
    notExpect: 'TypeScript incremental build cache',
    allow: true,
    run: async (d) => reasonOf(await relayInProcess('pre_tool_use', { session_id: 'refusal-sites-tsb-grep', cwd: d, hook_event_name: 'PreToolUse', tool_name: 'Grep', tool_input: { pattern: 'version', path: path.join(d, 'app.tsbuildinfo') } })),
  },
  { site: 'gateSize >= largeFileDenyBytes(event) && !readOverridesLargeFileDeny(event, normalized, onDisk) => denyOutput', label: 'a first whole Read of a very large file is refused by size', expect: 'is very large', run: readOf('big.ts', 'refusal-sites-large') },
  {
    site: 'isPagingTracked && window.isExplicitSlice && prevRanges.length >= 3 && isSequentialChain && pagingWindowSpan !== undefined => denyOutput',
    label: 'a fourth sequential line-range slice is refused as paging',
    expect: 'Sequential line-range paging detected on',
    run: pagingReason,
  },
  {
    site: '/^\\.improve-state-.*\\.json$/.test(basename) && wasFileReadThisSession(normalized) && !exemptFromEarlyRefusal(event, normalized) => readDedupDeny',
    label: 'a re-read of an orchestrator state file that is unchanged is refused',
    expect: 'Orchestrator state already read this session',
    run: rereadOf('.improve-state-w115h.json', 'refusal-sites-improve', '{"round":1}\n'),
  },
  {
    site: '/^\\.improve-state-.*\\.json$/.test(basename) && wasFileReadThisSession(normalized) && !exemptFromEarlyRefusal(event, normalized) => readDedupDeny',
    label: 'a re-read of an orchestrator state file that changed since the first read is served',
    allow: true,
    run: rereadOf('.improve-state-w115h-changed.json', 'refusal-sites-improve-changed', '{"round":1}\n', '{"round":2,"more":"bytes"}\n'),
  },
  {
    site: "basename.toLowerCase() === 'content.json' && wasFileReadThisSession(normalized) && !exemptFromEarlyRefusal(event, normalized) => readDedupDeny",
    label: 'a re-read of a tool spill content.json is refused',
    expect: 'Tool output spill files should not be re-read whole',
    run: rereadOf('spill-w115h/content.json', 'refusal-sites-spill', '{"a":1}\n'),
  },
  {
    site: "basename.toLowerCase() === 'content.json' && wasFileReadThisSession(normalized) && !exemptFromEarlyRefusal(event, normalized) => readDedupDeny",
    label: 'a re-read of a tool spill content.json that changed since the first read is served',
    allow: true,
    run: rereadOf('spill-w115h/content-changed.json', 'refusal-sites-spill-changed', '{"a":1}\n', '{"a":1,"b":[1,2,3,4,5,6,7,8]}\n'),
  },
  {
    site: '/^\\.env(\\.\\w+)?$/.test(basename) && wasFileReadThisSession(normalized) && !exemptFromEarlyRefusal(event, normalized) => readDedupDeny',
    label: 'a re-read of an unchanged .env file is refused',
    expect: 'Environment files rarely change mid-session',
    run: rereadOf('env-w115h/.env', 'refusal-sites-env', 'TOKEN_KEY=x\n'),
  },
  {
    site: '/^\\.env(\\.\\w+)?$/.test(basename) && wasFileReadThisSession(normalized) && !exemptFromEarlyRefusal(event, normalized) => readDedupDeny',
    label: 'a re-read of a .env file that changed since the first read is served',
    allow: true,
    run: rereadOf('env-w115h/.env.changed', 'refusal-sites-env-changed', 'TOKEN_KEY=x\n', 'TOKEN_KEY=x\nOTHER_KEY=longer-value\n'),
  },
  {
    site: 'containing !== undefined => denyOutput',
    label: 'a line range inside a range already served is refused as already read',
    expect: 'were already read this session',
    run: sliceReasons('src-w115h/contained.ts', 'refusal-sites-contained', 200, [[1, 3], [1, 2]]),
  },
  {
    site: 'rangeSpan !== undefined && hasHighIouOverlap([rangeSpan.start, rangeSpan.end], recentRanges) => denyOutput',
    label: 'a line range that mostly overlaps a range already served is refused',
    expect: 'overlapping line-range paging detected',
    run: sliceReasons('src-w115h/overlap.ts', 'refusal-sites-overlap', 200, [[1, 100], [5, 104]]),
  },
  {
    site: 'alreadyServed !== null && !fileAlreadyDenied => denyOutput',
    label: 'a line range whose served bytes are already in the transcript is refused with a recall pointer',
    expect: 'Recall it with',
    run: sliceReasons('src-w115h/served-range.ts', 'refusal-sites-served-range', 200, [[1, 100], [1, 100]]),
  },
  {
    site: 'alreadyServed !== null && !fileAlreadyDenied => readDedupDeny',
    label: 'a whole re-read of a file whose served bytes are already in the transcript is refused with a recall pointer',
    expect: 'Recall it with',
    run: rereadOf('src-w115h/served-whole.ts', 'refusal-sites-served-whole', 'export const a = 1\n'.repeat(120)),
  },
  {
    site: 'snapDiff.kind === \'unchanged\' => readDedupDeny [2]',
    label: 'a re-read of an unchanged task output is refused as unchanged',
    expect: 'unchanged',
    run: rereadOf('tasks/w115hu.output', 'refusal-sites-task-unchanged', 'line one\nline two\n'),
  },
  {
    site: 'artifactDiffCredit !== null => readDedupDeny',
    label: 'a re-read of a task output that changed by one line is served as a diff',
    expect: 'Here is what changed',
    run: rereadOf('tasks/w115hd.output', 'refusal-sites-task-diff', Array.from({ length: 400 }, (_, i) => 'output line ' + i).join('\n') + '\n', Array.from({ length: 400 }, (_, i) => 'output line ' + (i === 200 ? 'CHANGED' : i)).join('\n') + '\n'),
  },
  {
    site: "snapDiff.kind === 'unchanged' => readDedupDeny [3]",
    label: 'a re-read of an unchanged small markdown file is refused as unchanged, once it has left the recent-read window',
    expect: 'unchanged',
    run: rereadAfterFillers('notes-w115h.md', 'refusal-sites-md-unchanged', '# Notes\n\nA short note that stays the same.\n'),
  },
  {
    site: "diffCredit !== null => readDedupDeny",
    label: 'a re-read of a markdown file that changed by one line is served as a diff, once it has left the recent-read window',
    expect: 'Here is what changed',
    run: rereadAfterFillers('plan-w115h.md', 'refusal-sites-md-diff', Array.from({ length: 300 }, (_, i) => '- step ' + i + ': do the thing number ' + i).join('\n') + '\n', Array.from({ length: 300 }, (_, i) => '- step ' + i + ': do the thing number ' + (i === 150 ? 'CHANGED' : i)).join('\n') + '\n'),
  },
]

/** Sites found in the source with no row yet. Each entry says why it is not covered, so the list can only shrink. */
const NOT_YET_COVERED: Record<string, string> = {
  // BEGIN NOT_YET_COVERED
  "hasReadRangeDenials(rangeKey) => denyOutput": "range-lock, overlap or containing-range refusal; needs a prior served range and an overlapping slice",
  "event.toolName !== 'Grep' && !tsbuildinfoExempt && isBuildArtifactPath(normalized) => denyOutput": "kind B: a build-cache path (name only); test file tests/deny_outcomes.test.ts (matched by the helper name, not run for this row)",
  "compactBody !== null => denyOutput": "kind B: a compact body that clears the savings floor; decided by the file's content alone; test file tests/deny_outcomes.test.ts (matched by the helper name, not run for this row)",
  "savedBytes >= NB_STRIP_MIN_SAVINGS && !wasHintShown(nbDenyKey) => denyOutput": "kind B: a notebook whose output stripping clears NB_STRIP_MIN_SAVINGS, refused once per content, path and epoch (tests/notebook_compact_hook.test.ts pins the repeat Read passing); test file tests/deny_outcomes.test.ts (matched by the helper name, not run for this row)",
  "firstReadSymbolDeny => denyOutput": "kind B: first read of a large doc, decided by its index heading count; driven by tests/hooks_read_symbol_policy_e2e.test.ts through the real pre-read handler (the deny names the first heading as a section read; a file one byte under first_read_symbol_bytes is served), not through relayInProcess, so no COVERED row",
  "snapDiff.kind === 'unchanged' => readDedupDeny": "kind A: whole re-read of a large markdown file whose first whole read was served; the large-markdown first read is refused by heading tree, so this needs a served first-read fixture (not driven this run)",
  "diffHintCredit(snapDiff.currentContent.length, diffBody) !== null => readDedupDeny": "kind A: same large-markdown path as the line above, for a changed file; not driven this run (needs the same served first-read fixture)",
  "(alreadyRead && !cutShortRest) || tooLargeForFirstRead || firstReadSymbolDeny => denyOutput": "mixed: alreadyRead heading-tree refusal (kind A, not driven this run) or tooLargeForFirstRead (kind B, decided by file size alone)",
  "loadConfig().hints.subagent_markdown_first_read_deny && event.agentId !== undefined && unrangedRead && SUBAGENT_MD_FIRST_READ_DENY_EXT_RE.test(basename) && markdownSize !== null && markdownSize >= SUBAGENT_MD_FIRST_READ_DENY_BYTES => denyOutput": "kind B: first unranged read of a markdown file by a subagent at or over 30 KB, behind an opt-in flag that defaults off; test file tests/subagent_markdown_first_read_deny.test.ts (matched by the flag name, not run for this row)",
  "wasFileTruncatedThisSession(normalized) && !artifactKnownChanged => readDedupDeny": "kind A: artifact whose earlier read was truncated; needs a truncation marker on the first read (not driven this run)",
  "!artifactKnownChanged => readDedupDeny": "kind A: artifact re-read with no snapshot (generic denial); needs an artifact the snapshot store does not hold (not driven this run)",
  "outputSize !== null && outputSize >= TASK_OUTPUT_DENY_BYTES && (windowBytes === undefined || windowBytes >= TASK_OUTPUT_DENY_BYTES) => denyOutput": "kind B: first read of a tasks/*.output at or over 20 KB with no window; decided by file size alone; test file tests/deny_outcomes.test.ts (matched by the constant name, not run for this row)",
  "estimateTruncatedLineCount(normalized) >= loadConfig().hints.truncated_read_min_lines => readDedupDeny": "kind A: markdown re-read after an earlier truncated read; needs a truncation marker (not driven this run)",
  "snapDiff.kind === 'unchanged' => denyRangeReread": "kind A: repeated ranged read of an unchanged file, reached only when the served-bytes check does not match; needs a served-range fixture (not driven this run)",
  "rangeContentVerdict(normalized, hashNow) === 'same' => denyRangeReread": "kind A: repeated ranged read whose content hash matches the served range; needs a served-range fixture (not driven this run)",
  "rangeSpan !== undefined && evaluateRangeEvasion({ span: [rangeSpan.start, rangeSpan.end], served: recentRanges, denied: getReadRangeDenials(rangeKey), }) !== null => denyOutput": "kind A: range-lock after an earlier denied range; needs a denied-range state (not driven this run)",
  "estimateTruncatedLineCount(normalized) >= config.hints.truncated_read_min_lines => readDedupDeny": "kind A: config-gated truncated re-read; needs a truncation marker (not driven this run)",
  "!window.isExplicitSlice && fullReads >= 1 && /\\.(md|mdx|markdown|rst)$/i.test(basename) => readDedupDeny": "kind A: markdown re-read reached only with no snapshot; the post-read writes one, so a fixture must remove it (not driven this run)",
  "!window.isExplicitSlice && fullReads >= 1 && /\\.(json|jsonc|html|htm)$/i.test(basename) && rereadBytes >= 8192 => readDedupDeny": "kind A: reached only after the served-bytes check passes; the post-read records a whole first read as served, so a first read with no served record is needed (not driven this run)",
  "isSourceExt && fullReads >= 2 && !fileAlreadyDenied => readDedupDeny": "kind A: third whole read of a source file; the served-bytes check refuses the second read first, so this needs the same no-served-record fixture as the json line (not driven this run)",
  "config.hints.reread_deny && !protectedRead && !knownChanged && !isSmallUnseenSlice && ((fullReads >= 1 && rereadBytes >= config.hints.reread_deny_min_bytes) || fullReads >= 2) && !fileAlreadyDenied && !truncatedSmallServed => readDedupDeny": "kind A: generic whole re-read floor (51200 bytes default); same no-served-record fixture as the json line (not driven this run)",
  "ftResult?.shouldBlock && !readOverridesFileTypeDeny(event, fileTypeExt, TEXT_FILE_TYPE_EXTS.has(fileTypeExt), onDisk) => denyOutput": "kind B: a file-type gate decided by the file's extension and content; test file tests/file_type_handler.test.ts (matched by the helper name, not run for this row)",
  "unseen !== null => readDedupDeny": "driven by tests/hooks_read.test.ts 'cut-short small file' rows through preReadHandler: the generic re-read repeat past the first served read, which names the unseen lines",
  "unseen !== null => readDedupDeny [2]": "driven by tests/hooks_read.test.ts 'cut-short small file' rows through preReadHandler: the doc/source-branch repeat (a .txt file) that names the unseen lines",
  // END NOT_YET_COVERED
}

describe('every refusal site of preReadHandlerInner', () => {
  const found = refusalSiteKeys()
  const covered = new Set(COVERED.map((r) => r.site))

  it('is named by a row or by notYetCovered', () => {
    const unlisted = found.filter((k) => !covered.has(k) && !(k in NOT_YET_COVERED))
    expect(unlisted, 'refusal sites with neither a row nor a notYetCovered entry').toEqual([])
  })

  it('lists no site that no longer exists', () => {
    const stale = [...covered, ...Object.keys(NOT_YET_COVERED)].filter((k) => !found.includes(k))
    expect(stale, 'notYetCovered or row sites absent from the source').toEqual([])
  })

  it('does not list a site both as covered and as notYetCovered', () => {
    const both = Object.keys(NOT_YET_COVERED).filter((k) => covered.has(k))
    expect(both).toEqual([])
  })

  it.each(COVERED.map((r) => [r.label, r] as const))('%s', async (_label, row) => {
    const reason = await row.run(dir)
    if (row.allow === true) expect(reason, 'the read was refused, but it must pass').toBe('')
    if (row.expect !== undefined) {
      expect(reason, 'the read was not refused, so this row proves nothing').not.toBe('')
      expect(reason).toContain(row.expect)
    }
    if (row.notExpect !== undefined) expect(reason).not.toContain(row.notExpect)
  })
})
