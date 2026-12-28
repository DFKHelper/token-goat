/** A list-only rsync run and a quiet wget to stdout hand the model the listing and the downloaded text whole; real captures in tests/fixtures/rsync_wget_captures.ts. */
import { describe, expect, it } from 'vitest'
import { CurlFilter, RsyncFilter } from '../src/tool_filters/shell_file.js'
import { RSYNC_LIST_ONLY_30, WGET_QUIET_BODY_10 } from './fixtures/rsync_wget_captures.js'

describe('RsyncFilter keeps the rows of a listing', () => {
  const f = new RsyncFilter()
  const rows = RSYNC_LIST_ONLY_30.split('\n')

  it('keeps all 30 rows of rsync -r --list-only (the file names are the answer)', () => {
    const out = f.compress(RSYNC_LIST_ONLY_30, '', 0, ['rsync', '-r', '--list-only', '/usr/share/doc/git/']).split('\n')
    for (const row of rows) expect(out).toContain(row)
    expect(out.join('\n')).not.toContain('collapsed')
  })

  it('keeps the listing rows and still collapses a bare path line beside them', () => {
    const out = f.compress([...rows.slice(0, 3), 'docs/notes/a.txt'].join('\n'), '', 0, ['rsync', '-r', 'src/', 'dest/']).split('\n')
    for (const row of rows.slice(0, 3)) expect(out).toContain(row)
    expect(out).not.toContain('docs/notes/a.txt')
    expect(out.join('\n')).toContain('collapsed 1 per-file transfer lines')
  })
})

describe('CurlFilter on a quiet wget keeps the body', () => {
  const f = new CurlFilter()

  it('keeps all 10 lines of wget -qO- text that begins with Length:, Location:, Sending or Resolving', () => {
    const out = f.compress(WGET_QUIET_BODY_10, '', 0, ['wget', '-qO-', 'http://127.0.0.1:18763/notes.txt']).split('\n')
    for (const row of WGET_QUIET_BODY_10.split('\n')) expect(out).toContain(row)
    expect(out.join('\n')).not.toContain('dropped')
  })

  it('keeps the body for --quiet and for -q in a cluster or apart', () => {
    for (const argv of [['wget', '--quiet', '-O', '-', 'u'], ['wget', '-q', '-O-', 'u'], ['wget', '-nvq', '-O-', 'u']]) {
      const out = f.compress(WGET_QUIET_BODY_10, '', 0, argv)
      expect(out).toContain('Length: 1048576 bytes expected for token-goat.tgz')
    }
  })

  it('still drops the connection chatter of a wget that is not quiet', () => {
    const chatter = ['Resolving example.test (example.test)... 192.0.2.1', 'Length: 1256 (1.2K) [text/html]', 'Location: /next [following]'].join('\n')
    const out = f.compress(chatter, '', 0, ['wget', 'http://example.test/'])
    expect(out).not.toContain('Resolving example.test')
    expect(out).toContain('dropped 3 connection-metadata lines')
  })
})
