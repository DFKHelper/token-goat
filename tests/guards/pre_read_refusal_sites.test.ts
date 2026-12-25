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

/** Four sequential slices of one file, each posted back, so the third and fourth trip the paging chain. */
async function pagingReason(d: string): Promise<string> {
  const file = path.join(d, 'my proj', 'src dir', 'big file.ts')
  const base = { session_id: 'refusal-sites-paging', cwd: d, tool_name: 'Read' }
  let last = ''
  for (const offset of [1, 101, 201, 301]) {
    const tool_input = { file_path: file, offset, limit: 100 }
    last = reasonOf(await relayInProcess('pre_tool_use', { ...base, hook_event_name: 'PreToolUse', tool_input }))
    await relayInProcess('post_tool_use', { ...base, hook_event_name: 'PostToolUse', tool_input, tool_response: { type: 'text', file: { filePath: file, content: 'x', numLines: 100, startLine: offset, totalLines: 400 } } })
  }
  return last
}

const COVERED: Row[] = [
  { site: 'isNodeModulesPath(normalized) => denyOutput', label: 'a Read under node_modules is refused as noise', expect: 'node_modules is typically noise', run: readOf('node_modules/left-pad/index.js', 'refusal-sites-nm') },
  { site: 'isLockFile(basename) && !exemptFromEarlyRefusal(event, normalized) => denyOutput', label: 'a first Read of a lock file is refused', expect: 'Lock files are rarely useful', run: readOf('package-lock.json', 'refusal-sites-lock') },
  {
    site: 'isLockFile(basename) && !exemptFromEarlyRefusal(event, normalized) => denyOutput',
    label: 'a Grep of a lock file is not refused by the lock-file site (a39a55f99)',
    notExpect: 'Lock files are rarely useful',
    run: async (d) => reasonOf(await relayInProcess('pre_tool_use', { session_id: 'refusal-sites-lock-grep', cwd: d, hook_event_name: 'PreToolUse', tool_name: 'Grep', tool_input: { pattern: 'react', path: path.join(d, 'package-lock.json') } })),
  },
  { site: "normalized.toLowerCase().endsWith('.tsbuildinfo') => denyOutput", label: 'a Read of a .tsbuildinfo cache is refused', expect: 'TypeScript incremental build cache', run: readOf('app.tsbuildinfo', 'refusal-sites-tsb') },
  { site: 'gateSize >= largeFileDenyBytes() && !readOverridesLargeFileDeny(event, normalized, onDisk) => denyOutput', label: 'a first whole Read of a very large file is refused by size', expect: 'is very large', run: readOf('big.ts', 'refusal-sites-large') },
  {
    site: 'isPagingTracked && window.isExplicitSlice && prevRanges.length >= 3 && isSequentialChain && pagingWindowSpan !== undefined => denyOutput',
    label: 'a fourth sequential line-range slice is refused as paging',
    expect: 'Sequential line-range paging detected on',
    run: pagingReason,
  },
]

/** Sites found in the source with no row yet. Each entry says why it is not covered, so the list can only shrink. */
const NOT_YET_COVERED: Record<string, string> = {
  // BEGIN NOT_YET_COVERED
  "hasReadRangeDenials(rangeKey) => denyOutput": "range-lock, overlap or containing-range refusal; needs a prior served range and an overlapping slice",
  "event.toolName !== 'Grep' && isBuildArtifactPath(normalized) => denyOutput": "refusal by a compact, notebook, artifact or file-type gate; needs a row that names the gate",
  "compactBody !== null => denyOutput": "refusal by a compact, notebook, artifact or file-type gate; needs a row that names the gate",
  "savedBytes >= NB_STRIP_MIN_SAVINGS => denyOutput": "refusal by a compact, notebook, artifact or file-type gate; needs a row that names the gate",
  "firstReadSymbolDeny => denyOutput": "first-read refusal by size, kind or symbol; needs only the row that says why it is right",
  "snapDiff.kind === 'unchanged' => readDedupDeny": "refuses a re-read of a file this session already read; can wrongly refuse a changed or ranged read, so it needs a read, edit, re-read row",
  "diffHintCredit(snapDiff.currentContent.length, diffBody) !== null => readDedupDeny": "refuses a re-read of a file this session already read; can wrongly refuse a changed or ranged read, so it needs a read, edit, re-read row",
  "(alreadyRead && !cutShortRest) || tooLargeForFirstRead || firstReadSymbolDeny => denyOutput": "first-read refusal by size, kind or symbol; needs only the row that says why it is right",
  "loadConfig().hints.subagent_markdown_first_read_deny && event.agentId !== undefined && unrangedRead && SUBAGENT_MD_FIRST_READ_DENY_EXT_RE.test(basename) && markdownSize !== null && markdownSize >= SUBAGENT_MD_FIRST_READ_DENY_BYTES => denyOutput": "first-read refusal by size, kind or symbol; needs only the row that says why it is right",
  "/^\\.improve-state-.*\\.json$/.test(basename) && wasFileReadThisSession(normalized) && !knownChangedSinceRead(event, normalized) => readDedupDeny": "refuses a re-read of a file this session already read; can wrongly refuse a changed or ranged read, so it needs a read, edit, re-read row",
  "basename.toLowerCase() === 'content.json' && wasFileReadThisSession(normalized) && !exemptFromEarlyRefusal(event, normalized) => readDedupDeny": "refuses a re-read of a file this session already read; can wrongly refuse a changed or ranged read, so it needs a read, edit, re-read row",
  "/^\\.env(\\.\\w+)?$/.test(basename) && wasFileReadThisSession(normalized) && !exemptFromEarlyRefusal(event, normalized) => readDedupDeny": "refuses a re-read of a file this session already read; can wrongly refuse a changed or ranged read, so it needs a read, edit, re-read row",
  "wasFileTruncatedThisSession(normalized) && !artifactKnownChanged => readDedupDeny": "refuses a re-read of a file this session already read; can wrongly refuse a changed or ranged read, so it needs a read, edit, re-read row",
  "snapDiff.kind === 'unchanged' => readDedupDeny [2]": "refusal by a session-state or artifact condition; needs a row that names it",
  "artifactDiffCredit !== null => readDedupDeny": "refuses a re-read of a file this session already read; can wrongly refuse a changed or ranged read, so it needs a read, edit, re-read row",
  "!artifactKnownChanged => readDedupDeny": "refuses a re-read of a file this session already read; can wrongly refuse a changed or ranged read, so it needs a read, edit, re-read row",
  "outputSize !== null && outputSize >= TASK_OUTPUT_DENY_BYTES && (windowBytes === undefined || windowBytes >= TASK_OUTPUT_DENY_BYTES) => denyOutput": "first-read refusal by size, kind or symbol; needs only the row that says why it is right",
  "estimateTruncatedLineCount(normalized) >= loadConfig().hints.truncated_read_min_lines => readDedupDeny": "refuses a re-read of a file this session already read; can wrongly refuse a changed or ranged read, so it needs a read, edit, re-read row",
  "snapDiff.kind === 'unchanged' => readDedupDeny [3]": "refusal by a session-state or artifact condition; needs a row that names it",
  "diffCredit !== null => readDedupDeny": "refuses a re-read of a file this session already read; can wrongly refuse a changed or ranged read, so it needs a read, edit, re-read row",
  "alreadyServed !== null && !fileAlreadyDenied => denyOutput": "refusal by a session-state or artifact condition; needs a row that names it",
  "alreadyServed !== null && !fileAlreadyDenied => readDedupDeny": "refuses a re-read of a file this session already read; can wrongly refuse a changed or ranged read, so it needs a read, edit, re-read row",
  "containing !== undefined => denyOutput": "range-lock, overlap or containing-range refusal; needs a prior served range and an overlapping slice",
  "snapDiff.kind === 'unchanged' => denyRangeReread": "refuses a repeated ranged read of an unchanged or same-content range; needs a served-range row pair",
  "rangeContentVerdict(normalized, hashNow) === 'same' => denyRangeReread": "refuses a repeated ranged read of an unchanged or same-content range; needs a served-range row pair",
  "rangeSpan !== undefined && hasHighIouOverlap([rangeSpan.start, rangeSpan.end], recentRanges) => denyOutput": "range-lock, overlap or containing-range refusal; needs a prior served range and an overlapping slice",
  "rangeSpan !== undefined && evaluateRangeEvasion({ span: [rangeSpan.start, rangeSpan.end], served: recentRanges, denied: getReadRangeDenials(rangeKey), }) !== null => denyOutput": "range-lock, overlap or containing-range refusal; needs a prior served range and an overlapping slice",
  "estimateTruncatedLineCount(normalized) >= config.hints.truncated_read_min_lines => readDedupDeny": "refuses a re-read of a file this session already read; can wrongly refuse a changed or ranged read, so it needs a read, edit, re-read row",
  "!window.isExplicitSlice && fullReads >= 1 && /\\.(md|mdx|markdown|rst)$/i.test(basename) => readDedupDeny": "refuses a re-read of a file this session already read; can wrongly refuse a changed or ranged read, so it needs a read, edit, re-read row",
  "!window.isExplicitSlice && fullReads >= 1 && /\\.(json|jsonc|html|htm)$/i.test(basename) && rereadBytes >= 8192 => readDedupDeny": "refuses a re-read of a file this session already read; can wrongly refuse a changed or ranged read, so it needs a read, edit, re-read row",
  "isSourceExt && fullReads >= 2 && !fileAlreadyDenied => readDedupDeny": "refuses a re-read of a file this session already read; can wrongly refuse a changed or ranged read, so it needs a read, edit, re-read row",
  "config.hints.reread_deny && !protectedRead && !knownChanged && !isSmallUnseenSlice && ((fullReads >= 1 && rereadBytes >= config.hints.reread_deny_min_bytes) || fullReads >= 2) && !fileAlreadyDenied => readDedupDeny": "refuses a re-read of a file this session already read; can wrongly refuse a changed or ranged read, so it needs a read, edit, re-read row",
  "ftResult?.shouldBlock && !readOverridesFileTypeDeny(event, fileTypeExt, TEXT_FILE_TYPE_EXTS.has(fileTypeExt), onDisk) => denyOutput": "refusal by a compact, notebook, artifact or file-type gate; needs a row that names the gate",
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
    if (row.expect !== undefined) {
      expect(reason, 'the read was not refused, so this row proves nothing').not.toBe('')
      expect(reason).toContain(row.expect)
    }
    if (row.notExpect !== undefined) expect(reason).not.toContain(row.notExpect)
  })
})
