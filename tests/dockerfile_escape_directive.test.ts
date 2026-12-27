/** extractDockerfileSymbols honours the `# escape=` parser directive. Fixture provenance: FORMAT-DERIVED from the Dockerfile reference, https://docs.docker.com/reference/dockerfile/#escape (parser directives are comment lines of the form `# directive=value` at the very top, before any comment, blank line or instruction; escape takes a backslash or a backtick; Windows paths end in a backslash, so a Windows Dockerfile sets the backtick). The page was not re-fetched when this test was written. */
import { describe, expect, it } from 'vitest'

import { extractDockerfileSymbols } from '../src/parser_structured.js'

function spans(lines: string[]): Array<[string, number, number]> {
  return extractDockerfileSymbols(lines.join('\n'), 'Dockerfile').map((s) => [s.name, s.lineStart, s.lineEnd])
}

describe('Dockerfile escape directive', () => {
  it('lists the instruction after a Windows path ending in a backslash when the directive sets the backtick', () => {
    expect(
      spans(['# escape=`', 'FROM mcr.microsoft.com/windows/servercore:ltsc2022', 'WORKDIR C:\\app\\', 'COPY . .']),
    ).toEqual([
      ['FROM mcr.microsoft.com/windows/servercore:ltsc2022', 2, 2],
      ['WORKDIR C:\\app\\', 3, 3],
      ['COPY . .', 4, 4],
    ])
  })

  it('continues an instruction on a trailing backtick, and not on a trailing backslash, under the backtick directive', () => {
    expect(spans(['# escape=`', 'RUN a `', '  && b', 'RUN c \\', 'RUN d'])).toEqual([
      ['RUN a `', 2, 3],
      ['RUN c \\', 4, 4],
      ['RUN d', 5, 5],
    ])
  })

  it('reads the directive after another directive and in any letter case', () => {
    expect(spans(['# syntax=docker/dockerfile:1', '# ESCAPE = `', 'WORKDIR C:\\app\\', 'COPY . .'])).toEqual([
      ['WORKDIR C:\\app\\', 3, 3],
      ['COPY . .', 4, 4],
    ])
  })

  it('keeps the backslash with no directive', () => {
    expect(spans(['FROM x', 'WORKDIR C:\\app\\', 'COPY . .'])).toEqual([
      ['FROM x', 1, 1],
      ['WORKDIR C:\\app\\', 2, 3],
    ])
  })

  it('ignores a directive that follows a comment, a blank line or an instruction', () => {
    for (const head of [['# note', '# escape=`'], ['', '# escape=`'], ['FROM x', '# escape=`']]) {
      const seen = spans([...head, 'WORKDIR C:\\app\\', 'COPY . .']).map((s) => s[0])
      expect(seen).not.toContain('COPY . .')
    }
  })

  it('ignores an escape value that is neither a backslash nor a backtick', () => {
    expect(spans(['# escape=x', 'WORKDIR C:\\app\\', 'COPY . .']).map((s) => s[0])).not.toContain('COPY . .')
  })
})
