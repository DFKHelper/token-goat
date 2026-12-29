/** Guard: every routing-gate marker an installer of ours writes into src/ is in ALL_GATE_MARKERS (src/cli_doctor_guidance.ts), so `doctor` knows the gate is present and `doctor --fix` never adds a second block beside another host's. A new installer that writes `<!-- token-goat-NAME-begin -->` fails here until its pair joins that list. Limits: it finds markers written as literal comment strings in src/ only, so a marker built from parts is not seen. Provenance: FORMAT-DERIVED; the scanner reads the literals the installers declare in src/. */

import * as fs from 'node:fs'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

import { pinnedPopulation } from './population.js'
import { ALL_GATE_MARKERS } from '../../src/cli_doctor_guidance.js'

const SRC_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'src')

function sourceFiles(): string[] {
  const items = fs.readdirSync(SRC_DIR, { recursive: true, encoding: 'utf8' }).filter((rel) => rel.endsWith('.ts')).map((rel) => rel.split(path.sep).join('/'))
  return [...pinnedPopulation({ what: 'TypeScript files under src/', items, floor: 400, mustInclude: ['cli_doctor_guidance.ts', 'bridges/visualstudio_install.ts', 'bridges/kimi_install.ts'] })].map((rel) => path.join(SRC_DIR, rel))
}

describe('installer gate markers', () => {
  it('lists every begin marker written in src as a pair with its end marker', () => {
    const found = new Set<string>()
    for (const file of sourceFiles()) {
      for (const m of fs.readFileSync(file, 'utf8').matchAll(/<!-- token-goat(?:-[a-z]+)?-begin -->/g)) found.add(m[0])
    }
    expect([...found].length).toBeGreaterThanOrEqual(6)
    const listed = new Map(ALL_GATE_MARKERS.map(([b, e]) => [b, e]))
    for (const begin of found) {
      expect(listed.get(begin), `${begin} is not in ALL_GATE_MARKERS`).toBe(begin.replace('-begin -->', '-end -->'))
    }
  })

  it('lists no marker twice', () => {
    const begins = ALL_GATE_MARKERS.map(([b]) => b)
    expect(new Set(begins).size).toBe(begins.length)
  })
})
