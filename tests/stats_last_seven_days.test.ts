// "Last 7 Days" lists the local calendar days from today back six days, not the seven newest days that happen to hold rows. HAND-DERIVED: the expected dates are computed from a pinned local clock with Date arithmetic, independently of the report code; the heading text is the one the plain report already printed.
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { dataDirForHome } from '../src/constants.js'
import { closeAllDbs } from '../src/db.js'
import Database from '../src/sqlite_driver.js'
import { GLOBAL_SCHEMA_SQL, summarize, toLocalDateKey } from '../src/stats.js'
import { _buildStatsDataForTest, renderStats } from '../src/stats_report.js'

const NOON = new Date(2026, 5, 15, 12, 0, 0)

function localNoonDaysAgo(n: number): Date {
  return new Date(NOON.getFullYear(), NOON.getMonth(), NOON.getDate() - n, 12, 0, 0)
}

let home: string
let dbPath: string

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(NOON)
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-last7-'))
  const dir = dataDirForHome(home)
  fs.mkdirSync(dir, { recursive: true })
  dbPath = path.join(dir, 'global.db')
  const db = new Database(dbPath)
  db.exec(GLOBAL_SCHEMA_SQL)
  db.close()
})

afterEach(() => {
  vi.useRealTimers()
  closeAllDbs()
  fs.rmSync(home, { recursive: true, force: true })
})

function seed(daysAgo: number[]): void {
  const db = new Database(dbPath)
  for (const n of daysAgo) {
    db.prepare('INSERT INTO stats (ts, kind, bytes_saved, tokens_saved) VALUES (?, ?, ?, ?)').run(Math.floor(localNoonDaysAgo(n).getTime() / 1000), 'image_shrink', 5000, 1000)
  }
  db.close()
}

function plainReport(): string {
  const origIsTty = process.stdout.isTTY
  Object.defineProperty(process.stdout, 'isTTY', { value: false, configurable: true })
  let output = ''
  const originalLog = console.log
  console.log = (msg: string) => {
    output += msg + '\n'
  }
  try {
    renderStats({ windowDays: 0, homeDir: home })
  } finally {
    console.log = originalLog
    Object.defineProperty(process.stdout, 'isTTY', { value: origIsTty, configurable: true })
  }
  return output
}

function lastSevenSection(output: string): string[] {
  const lines = output.split('\n')
  const at = lines.indexOf('## Last 7 Days')
  if (at < 0) return []
  const rest = lines.slice(at + 1)
  const end = rest.findIndex((l) => !l.startsWith('  '))
  return end < 0 ? rest : rest.slice(0, end)
}

const key = (n: number): string => toLocalDateKey(localNoonDaysAgo(n))

describe('plain stats: Last 7 Days', () => {
  it('lists today and six days ago and leaves out seven days ago', () => {
    seed([0, 6, 7])
    const section = lastSevenSection(plainReport()).join('\n')
    expect(section).toContain(key(0))
    expect(section).toContain(key(6))
    expect(section).not.toContain(key(7))
  })

  it('leaves out a day from last month instead of listing it as a recent one', () => {
    seed([0, 35])
    const out = plainReport()
    expect(lastSevenSection(out).join('\n')).toContain(key(0))
    expect(out).not.toContain(key(35))
  })

  it('says so in one line and prints no empty heading when only old days hold rows', () => {
    seed([35, 40])
    const out = plainReport()
    expect(out).not.toContain('## Last 7 Days')
    expect(out.split('\n').filter((l) => l === 'No events in the last 7 days.')).toHaveLength(1)
  })

  it('keeps a day with no rows between two that have some out of the list without hiding its neighbours', () => {
    seed([0, 2])
    const section = lastSevenSection(plainReport()).join('\n')
    expect(section).toContain(key(0))
    expect(section).toContain(key(2))
    expect(section).not.toContain(key(1))
  })

  it('still lists seven consecutive days that all hold rows, today included', () => {
    seed([0, 1, 2, 3, 4, 5, 6])
    const section = lastSevenSection(plainReport())
    expect(section).toHaveLength(7)
    for (let n = 0; n < 7; n++) expect(section.join('\n')).toContain(key(n))
  })
})

describe('rich stats: the small daily chart', () => {
  it('draws only the last 30 local days, not the 30 newest days that hold rows', () => {
    seed([0, 1, 29, 30, 60])
    const data = _buildStatsDataForTest(summarize(0, undefined, home), 0)
    expect(data.totals.sparklines?.events).toHaveLength(3)
  })
})
