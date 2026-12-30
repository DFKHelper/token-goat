/** `stats` counts ignored hints only and names `doctor --fix` only when the gate check says the gate is missing. Fixtures: HAND-DERIVED row counts; the ignored/followed/suppressed/pending meaning is FORMAT-DERIVED from categoryStats in src/hint_stats.ts and the hint_emissions columns in src/db.ts. */
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { closeAllDbs, getDb } from '../src/db.js'
import { dataDirForHome } from '../src/constants.js'
import { stripAnsiEscapes } from '../src/render/ansi.js'
import { renderStats as renderRich } from '../src/render/stats_renderer.js'
import type { StatsData } from '../src/render/types.js'
import { GLOBAL_SCHEMA_SQL, summarize } from '../src/stats.js'
import { _buildStatsDataForTest, renderStats } from '../src/stats_report.js'

const roots: string[] = []
afterEach(() => {
  closeAllDbs()
  while (roots.length > 0) fs.rmSync(roots.pop()!, { recursive: true, force: true })
})

function scratch(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  roots.push(dir)
  return dir
}

interface Emission {
  displayed: number
  observable: number
  resolved: number
  acted_on: number
  agoDays?: number
}
const IGNORED: Emission = { displayed: 1, observable: 1, resolved: 1, acted_on: 0 }
const FOLLOWED: Emission = { displayed: 1, observable: 1, resolved: 1, acted_on: 1 }
const SUPPRESSED: Emission = { displayed: 0, observable: 1, resolved: 1, acted_on: 0 }
const PENDING: Emission = { displayed: 1, observable: 1, resolved: 0, acted_on: 0 }

/** A scratch home whose global.db holds one hint stat event and the given emission rows. */
function homeWith(rows: Emission[]): string {
  const home = scratch('tg-hint-advice-')
  const dataDir = dataDirForHome(home)
  fs.mkdirSync(dataDir, { recursive: true })
  const db = getDb(path.join(dataDir, 'global.db'), { create: true })
  db.exec(GLOBAL_SCHEMA_SQL)
  db.prepare('INSERT INTO stats (ts, kind, tokens_saved, bytes_saved) VALUES (?, ?, ?, ?)').run(Math.floor(Date.now() / 1000), 'session_hint', 100, 500)
  const ins = db.prepare('INSERT INTO hint_emissions (category, session_id, harness, emitted_at, resolved, acted_on, observable, displayed) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
  for (const r of rows) ins.run('read_dedup', 's1', 'claudecode', Date.now() - (r.agoDays ?? 0) * 86_400_000, r.resolved, r.acted_on, r.observable, r.displayed)
  closeAllDbs()
  return home
}

function plain(home: string, windowDays = 30): string {
  let out = ''
  const log = console.log
  const tty = process.stdout.isTTY
  Object.defineProperty(process.stdout, 'isTTY', { value: false, configurable: true })
  console.log = (m: string) => {
    out += m + '\n'
  }
  try {
    renderStats({ windowDays, homeDir: home })
  } finally {
    console.log = log
    Object.defineProperty(process.stdout, 'isTTY', { value: tty, configurable: true })
    closeAllDbs()
  }
  return out
}

function richData(over: Partial<StatsData>): StatsData {
  return {
    period_start: new Date(0),
    period_end: new Date(86_400_000),
    totals: { events: 140, bytes: 1000, tokens: 250, sparklines: null },
    by_kind: [{ kind: 'session_hint', bytes: 0, tokens: 0, events: 137, bytes_mode_only: false }],
    by_day: [],
    by_project: [],
    by_command: [],
    ...over,
  }
}

describe('stats counts ignored hints only', () => {
  it('summarize counts ignored rows, not followed, suppressed or pending ones', () => {
    const home = homeWith([IGNORED, IGNORED, FOLLOWED, FOLLOWED, FOLLOWED, SUPPRESSED, SUPPRESSED, SUPPRESSED, SUPPRESSED, PENDING])
    expect(summarize(30, undefined, home).hints_ignored).toBe(2)
  })

  it('summarize leaves an ignored row outside the window uncounted', () => {
    const home = homeWith([IGNORED, { ...IGNORED, agoDays: 20 }])
    expect(summarize(7, undefined, home).hints_ignored).toBe(1)
    expect(summarize(30, undefined, home).hints_ignored).toBe(2)
  })

  it('the plain report names the ignored count and not the stat-event count', () => {
    const home = homeWith([IGNORED, IGNORED, FOLLOWED, SUPPRESSED])
    const out = plain(home)
    expect(out).toContain('2 hints ignored')
    expect(out).not.toContain('not acted on')
  })

  it('the plain report stays silent when every shown hint was followed', () => {
    const out = plain(homeWith([FOLLOWED, FOLLOWED, SUPPRESSED]))
    expect(out).not.toContain('ignored')
    expect(out).not.toContain('not acted on')
  })

  it('the rich report names the ignored count beside zero direct commands', () => {
    const out = stripAnsiEscapes(renderRich(richData({ by_source: [{ source: 'hint', bytes: 9, tokens: 9, events: 723 }], hints_ignored: 3 })))
    expect(out).toContain('3 hints ignored')
    expect(out).not.toContain('723 hints')
    expect(out).not.toContain('not acted on')
  })

  it('the rich report flags nothing when no hint was ignored', () => {
    const out = stripAnsiEscapes(renderRich(richData({ by_source: [{ source: 'hint', bytes: 9, tokens: 9, events: 723 }], hints_ignored: 0 })))
    expect(out).not.toContain('0 direct commands')
  })
})

describe('the doctor --fix advice follows the gate check', () => {
  const lowCompliance = (over: Partial<StatsData>): string =>
    stripAnsiEscapes(renderRich(richData({ by_command: [{ command: 'outline', events: 3, bytes: 1000, tokens: 250 }], ...over })))

  it('names doctor --fix when the gate is missing', () => {
    const out = lowCompliance({ hints_ignored: 137, gate_missing: true })
    expect(out).toContain('Low surgical compliance:')
    expect(out).toContain('3 commands vs 137 ignored hints')
    expect(out).toContain('Run `token-goat doctor --fix` to inject the instruction gate.')
  })

  it('leaves doctor --fix out when the gate is in place', () => {
    const out = lowCompliance({ hints_ignored: 137, gate_missing: false })
    expect(out).toContain('Low surgical compliance:')
    expect(out).not.toContain('doctor --fix')
  })

  it('does not call it low compliance when few hints were ignored, however many fired', () => {
    const out = lowCompliance({ hints_ignored: 2, gate_missing: true })
    expect(out).not.toContain('Low surgical compliance:')
  })

  it('builds gate_missing from the real gate check: a project gate clears it, none sets it', () => {
    const home = homeWith([IGNORED])
    const summary = summarize(30, undefined, home)
    const bare = scratch('tg-gate-bare-')
    expect(_buildStatsDataForTest(summary, 30, bare).gate_missing).toBe(true)
    const gated = scratch('tg-gate-on-')
    const begin = '<!-- token-goat-vscode-begin -->'
    fs.writeFileSync(path.join(gated, 'CLAUDE.md'), `${begin}\nuse token-goat\n<!-- token-goat-vscode-end -->\n`)
    expect(_buildStatsDataForTest(summary, 30, gated).gate_missing).toBe(false)
  })
})
