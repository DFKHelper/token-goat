import * as fs from 'node:fs'
import * as path from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'
import type * as Constants from '../src/constants.js'

const dbState = vi.hoisted(() => ({ path: '' }))

vi.mock('../src/constants.js', async (importOriginal) => {
  const actual = await importOriginal<typeof Constants>()
  return { ...actual, globalDbPath: () => dbState.path }
})

import { closeDb } from '../src/db.js'
import { indexFileSync } from '../src/parser.js'
import { detectLanguage } from '../src/parser_types.js'
import { runRead } from '../src/read_commands.js'
import { runOutline } from '../src/read_outline.js'

const dbFiles = (): string[] => (dbState.path === '' ? [] : [dbState.path, `${dbState.path}-wal`, `${dbState.path}-shm`])

afterEach(() => {
  if (dbState.path !== '') closeDb(dbState.path)
  for (const file of dbFiles()) fs.rmSync(file, { force: true })
  dbState.path = ''
})

describe('PowerShell symbol extraction', () => {
  it('indexes declarations and serves outline/read from the real parser database', () => {
    const file = path.join(process.cwd(), 'tests', 'fixtures', 'powershell_symbols.ps1')
    dbState.path = path.join(process.cwd(), `.tg-powershell-${process.pid}.db`)

    indexFileSync(file, dbState.path)

    const outline = runOutline({ file, json: true })
    expect(outline.code).toBe(0)
    const items = (JSON.parse(outline.text) as {
      items: Array<{ name: string; kind: string; lineStart: number; lineEnd: number }>
    }).items
    expect(items.map(({ name, kind, lineStart, lineEnd }) => [name, kind, lineStart, lineEnd])).toEqual([
      ['ConvertFrom-ResumeArgs', 'function', 1, 4],
      ['Select-ResumeArgs', 'function', 5, 7],
      ['Invoke-ResumeWorkflow', 'function', 8, 10],
      ['ResumeArgs', 'class', 11, 13],
    ])

    const read = runRead({ spec: `${file}::ConvertFrom-ResumeArgs` })
    expect(read.code).toBe(0)
    expect(read.text).toContain('function ConvertFrom-ResumeArgs')
    expect(read.text).toContain("'converted'")
    expect(['script.ps1', 'module.psm1', 'manifest.psd1'].map(detectLanguage)).toEqual([
      'powershell',
      'powershell',
      'powershell',
    ])
  })
})
