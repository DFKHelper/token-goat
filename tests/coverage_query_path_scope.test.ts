/** A coverage --file query must not match the gaps of another file: a report path that is only a suffix of the query counts for an absolute query alone, and then the longest such path wins. Provenance: HAND-DERIVED (the lcov SF/DA/end_of_record grammar, paths chosen here). */

import { describe, expect, it } from 'vitest'

import { coverageReportHoldsFile, filterCoverageGapsByFile, parseLcov } from '../src/coverage_query.js'

const TWO_INDEXES = 'SF:index.ts\nDA:1,0\nend_of_record\nSF:src/app/index.ts\nDA:1,1\nDA:2,0\nend_of_record\n'
const LONG_AND_SHORT = 'SF:src/app/index.ts\nDA:1,0\nend_of_record\nSF:app/index.ts\nDA:1,0\nend_of_record\nSF:index.ts\nDA:1,0\nend_of_record\n'

function paths(lcov: string, query: string): string[] {
  return filterCoverageGapsByFile(parseLcov(lcov), query).files.map((f) => f.filePath)
}

describe('coverage --file path matching', () => {
  it('a relative query for src/app/index.ts does not take in a root-level index.ts', () => {
    expect(paths(TWO_INDEXES, 'src/app/index.ts')).toEqual(['src/app/index.ts'])
  })

  it('a relative query is not held by a report that names only the shorter path', () => {
    const report = parseLcov('SF:index.ts\nDA:1,0\nend_of_record\n')
    expect(coverageReportHoldsFile(report, 'src/app/index.ts')).toBe(false)
  })

  it('an absolute query still matches a relative report path', () => {
    expect(paths('SF:src/app/index.ts\nDA:1,0\nend_of_record\n', '/work/proj/src/app/index.ts')).toEqual(['src/app/index.ts'])
    expect(paths('SF:src/app/index.ts\nDA:1,0\nend_of_record\n', 'C:/work/proj/src/app/index.ts')).toEqual(['src/app/index.ts'])
    expect(coverageReportHoldsFile(parseLcov('SF:src/app/index.ts\nDA:1,0\nend_of_record\n'), '/work/proj/src/app/index.ts')).toBe(true)
  })

  it('an absolute query prefers the longest matching report path', () => {
    expect(paths(LONG_AND_SHORT, '/work/proj/src/app/index.ts')).toEqual(['src/app/index.ts'])
    expect(paths(TWO_INDEXES, 'C:\\work\\proj\\src\\app\\index.ts')).toEqual(['src/app/index.ts'])
  })

  it('a bare file name still matches every report path that ends with it', () => {
    expect(paths(TWO_INDEXES, 'index.ts')).toEqual(['index.ts', 'src/app/index.ts'])
  })
})
