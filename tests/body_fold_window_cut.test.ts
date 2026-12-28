/** A body fold whose read window ends inside the symbol must not name the whole symbol: `file::name@LINE` returns every line of it, including the ones already delivered and the ones the window never reached, while the notice promised only the withheld range. The notice for a cut body names the window range, `file@FIRST-LAST`, which `token-goat read` answers with exactly those lines. Provenance: HAND-DERIVED. The row numbers are built here; the `file@A-B` range form was run against the real `token-goat read` on a scratch file (output `# lines 42-50 of 385`). */
import { describe, it, expect } from 'vitest'

import { planBodyFolds } from '../src/code_fold.js'
import { bodyFoldNotice } from '../src/fold_delivery.js'

function rows(from: number, to: number): { no: number; text: string; raw: string }[] {
  const out: { no: number; text: string; raw: string }[] = []
  for (let no = from; no <= to; no++) out.push({ no, text: `line ${no}`, raw: `${no}\tline ${no}` })
  return out
}

describe('a body fold at the end of a read window', () => {
  it('names the window range when the window cuts the symbol, and the symbol when it does not', () => {
    const span = [{ name: 'cutFn', kind: 'function', lineStart: 1, lineEnd: 60 }]
    const [cut] = planBodyFolds(rows(1, 40), span, 8, 20)
    expect(cut).toBeDefined()
    expect(cut?.lastLine).toBe(40)
    const notice = bodyFoldNotice('cutFn', cut!.firstLine, cut!.lastLine, 'src/a.ts', cut!.declLine, cut!.windowCut === true)
    expect(notice).toBe('... 32 more lines of cutFn (9-40) folded -- token-goat read "src/a.ts@9-40"')
    const [whole] = planBodyFolds(rows(1, 60), span, 8, 20)
    const wholeNotice = bodyFoldNotice('cutFn', whole!.firstLine, whole!.lastLine, 'src/a.ts', whole!.declLine, whole!.windowCut === true)
    expect(wholeNotice).toBe('... 52 more lines of cutFn (9-60) folded -- token-goat read "src/a.ts::cutFn@1"')
  })
})
