/** git blame --porcelain from a sha256 repository: a 64-character commit id is read as a commit header. */
import { describe, expect, it } from 'vitest'

import { GitBlameFilter } from '../src/tool_filters/git.js'

// PROVENANCE: CAPTURE. Header shape `<64 hex> <orig> <final> <count>` from `git blame --porcelain` (git 2.53.0) in a repo made with `git init --object-format=sha256`; the lines are reordered so one commit owns two lines in a row.
const A = '6a8e2f5c98a2019bf84a43827f1dd930251bd5aa68440f66acf5f4b3738eb4b5'
const B = 'f14fabe4ebf289f10febca1456181dc447f346e1e5458f26c4b95f32c4157afa'
const porcelain = [
  `${A} 1 1 1`, 'author T', 'author-mail <a@b.c>', 'author-time 1798340714', 'author-tz -0600', 'summary one', 'boundary', 'filename f.txt', '\ta',
  `${A} 2 2 1`, '\tb',
  `${B} 3 3 1`, 'author U', 'author-mail <u@b.c>', 'author-time 1798340714', 'author-tz -0600', 'summary two', 'filename f.txt', '\tc',
  '',
].join('\n')

describe('GitBlameFilter on a sha256 repository', () => {
  it('reads the 64-character ids as commit headers, so a repeated commit folds', () => {
    const out = new GitBlameFilter().compress(porcelain, '', 0, ['git', 'blame', '--porcelain', 'f.txt'])
    expect(out).toContain('1 more line by T')
    expect(out).not.toContain('\tb')
  })
})
