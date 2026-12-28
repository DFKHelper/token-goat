import { describe, it, expect } from 'vitest'
import { filterByName } from '../src/tool_filters/index.js'

/** A flag that asks for rows must get them: the loudness summary of an ffmpeg ebur128 run, the rows of a dry run, a bundler row that names the earlier version. Every case goes through `apply` as the shipped path does. Fixture provenance, all FORMAT-DERIVED: the ebur128 Summary block follows FFmpeg n6.1 libavfilter/f_ebur128.c lines 1063-1085 (https://raw.githubusercontent.com/FFmpeg/FFmpeg/n6.1/libavfilter/f_ebur128.c); `MD5=` and the framecrc `#format: frame checksums` header follow libavformat/hashenc.c lines 149-156 and 272-273 and libavformat/framehash.c (same repository, tag n6.1), and the text formats md5, framecrc, framemd5, crc, hash, framehash and streamhash are the ones the manual lists (https://ffmpeg.org/ffmpeg-formats.html); the pub row `> name 1.2.0 (was 1.1.0)` follows dart-lang/pub lib/src/solver/report.dart (https://raw.githubusercontent.com/dart-lang/pub/master/lib/src/solver/report.dart, `output.write(' (was ')`) and its `Would change N dependencies.` summary; the bundler `Installing name 1.2.0 (was 1.1.0)` row follows `version_message` in bundler/lib/bundler/source.rb of rubygems tag v3.5.0 (https://raw.githubusercontent.com/rubygems/rubygems/v3.5.0/bundler/lib/bundler/source.rb); the uv dry-run rows are HAND-DERIVED: their wording is not confirmed against uv's source, and the rule keeps every row of the existing ` + name==version` shape; the PowerShell row follows the ConciseView example `Get-ChildItem: Can't find path ...` of about_Preference_Variables (https://learn.microsoft.com/en-us/powershell/module/microsoft.powershell.core/about/about_preference_variables); the curl headers are Retry-After from RFC 9110 section 10.2.3 (https://www.rfc-editor.org/rfc/rfc9110.html) and the x-ratelimit headers listed on https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api. Names, paths and hashes are invented. */
function run(name: string, stdout: string, argv: string[], exitCode = 0, stderr = ''): string {
  const filter = filterByName(name)
  expect(filter).not.toBeNull()
  return filter?.apply(stdout, stderr, exitCode, argv).text as string
}

describe('ffmpeg keeps the loudness summary and text formats', () => {
  const header = ['ffmpeg version 6.1 Copyright (c) 2000-2023 the FFmpeg developers', "Input #0, wav, from 'in.wav':", '  Metadata:', '    encoder         : Lavf60.3.100', '    title           : Demo', '  Duration: 00:00:10.00, bitrate: 1411 kb/s', '  Stream #0:0: Audio: pcm_s16le, 44100 Hz, stereo, s16, 1411 kb/s']
  const summary = ['[Parsed_ebur128_0 @ 0x55d0c8a0] Summary:', '', '  Integrated loudness:', '    I:         -23.0 LUFS', '    Threshold: -33.0 LUFS', '', '  Loudness range:', '    LRA:         5.3 LU', '    Threshold: -43.0 LUFS', '    LRA low:   -27.6 LUFS', '    LRA high:  -22.3 LUFS', '', '  True peak:', '    Peak:       -1.0 dBFS']

  it('shows the loudness summary of an ebur128 run, and still drops the Metadata block', () => {
    const out = run('ffmpeg', '', ['ffmpeg', '-i', 'in.wav', '-af', 'ebur128=peak=true', '-f', 'null', '-'], 0, [...header, ...summary].join('\n'))
    expect(out).toContain('I:         -23.0 LUFS')
    expect(out).toContain('LRA:         5.3 LU')
    expect(out).toContain('LRA high:  -22.3 LUFS')
    expect(out).toContain('Peak:       -1.0 dBFS')
    expect(out).not.toContain('encoder')
    expect(out).not.toContain('title')
    expect(out).toContain('dropped 3 metadata lines')
  })

  it('shows the hash that -f md5 - writes to stdout', () => {
    const out = run('ffmpeg', 'MD5=3c5e1f0a7b9d4e2f8a6c0b1d2e3f4a5b\n', ['ffmpeg', '-i', 'in.wav', '-f', 'md5', '-'], 0, header.join('\n'))
    expect(out).toContain('MD5=3c5e1f0a7b9d4e2f8a6c0b1d2e3f4a5b')
    expect(out).not.toContain('binary stdout not shown')
  })

  it('shows the checksum rows that -f framecrc pipe:1 writes to stdout', () => {
    const rows = ['#format: frame checksums', '#version: 2', '#hash: CRC32', '0,          0,          0,        1,    17640, 0x1a2b3c4d']
    const out = run('ffmpeg', rows.join('\n'), ['ffmpeg', '-i', 'in.wav', '-f', 'framecrc', 'pipe:1'])
    for (const row of rows) expect(out).toContain(row)
  })

  it('still hides stdout that is muxed media', () => {
    const out = run('ffmpeg', 'RIFF....WAVEfmt binary', ['ffmpeg', '-i', 'in.wav', '-f', 'wav', '-'], 0, header.join('\n'))
    expect(out).not.toContain('RIFF')
    expect(out).toContain('binary stdout not shown')
  })
})

describe('a dry run keeps the rows that name changed packages', () => {
  const plainPubRows = Array.from({ length: 80 }, (_, i) => `  pkg_${i} 1.0.${i}`)

  it('keeps the changed rows of dart pub upgrade --dry-run', () => {
    const out = run('pub', ['Resolving dependencies...', '> collection 1.18.0 (was 1.17.0)', '+ fresh_pkg 2.0.0', ...plainPubRows, 'Would change 2 dependencies.'].join('\n'), ['dart', 'pub', 'upgrade', '--dry-run'])
    expect(out).toContain('> collection 1.18.0 (was 1.17.0)')
    expect(out).toContain('+ fresh_pkg 2.0.0')
    expect(out).toContain('Would change 2 dependencies.')
  })

  it('still collapses the package rows of a pub upgrade that is no dry run', () => {
    const rows = Array.from({ length: 80 }, (_, i) => `> pkg_${i} 1.0.${i} (was 0.9.${i})`)
    const out = run('pub', ['Resolving dependencies...', ...rows, 'Changed 80 dependencies!'].join('\n'), ['dart', 'pub', 'upgrade'])
    expect(out).not.toContain('pkg_5 1.0.5')
    expect(out).toContain('collapsed 80 package lines')
  })

  it('keeps the + and - rows of uv sync --dry-run', () => {
    const out = run('uv', ['Resolved 3 packages in 2ms', 'Would download 2 packages', 'Would install 2 packages', ' + anyio==4.3.0', ' + idna==3.7', ' - sniffio==1.2.0'].join('\n'), ['uv', 'sync', '--dry-run'])
    expect(out).toContain(' + anyio==4.3.0')
    expect(out).toContain(' - sniffio==1.2.0')
    expect(out).not.toContain('per-package')
  })

  it('still collapses the + rows of an uv sync of 80 packages that is no dry run', () => {
    const rows = Array.from({ length: 80 }, (_, i) => ` + pkg-${i}==1.0.${i}`)
    const out = run('uv', ['Resolved 80 packages in 20ms', ...rows].join('\n'), ['uv', 'sync'])
    expect(out).not.toContain('pkg-5==1.0.5')
    expect(out).toContain('dropped 80 per-package +/- diff lines')
  })
})

describe('bundler keeps the rows that name the earlier version', () => {
  it('keeps Installing and Using rows with (was ...) and still collapses plain ones', () => {
    const plain = Array.from({ length: 40 }, (_, i) => `Using gem${i} 1.0.${i}`)
    const out = run('bundler', ['Fetching gem index', ...plain, 'Installing rack 3.0.1 (was 2.2.4)', 'Using rake 13.1.0 (was 13.0.6)', 'Bundle updated!'].join('\n'), ['bundle', 'update'])
    expect(out).toContain('Installing rack 3.0.1 (was 2.2.4)')
    expect(out).toContain('Using rake 13.1.0 (was 13.0.6)')
    expect(out).not.toContain('Using gem5 1.0.5')
    expect(out).toContain("collapsed 40 'Using gem' lines")
  })
})

describe('PowerShell keeps the one-line error of a script module command', () => {
  it('keeps an Install-Module: error row and still drops install progress', () => {
    const out = run('powershell', ["Install-Module: No match was found for the specified search criteria and module name 'Demo.Missing'. Try Get-PSRepository to see all available registered module repositories.", "Installing package 'Demo.Other'", 'VERBOSE: Using the provider NuGet'].join('\n'), ['pwsh', '-Command', 'Install-Module Demo.Missing'], 1)
    expect(out).toContain("Install-Module: No match was found for the specified search criteria and module name 'Demo.Missing'")
    expect(out).not.toContain("Installing package 'Demo.Other'")
    expect(out).not.toContain('VERBOSE: Using the provider')
  })
})

describe('curl -v keeps the retry and rate-limit headers', () => {
  it('keeps retry-after and x-ratelimit-* rows and still drops the other response headers', () => {
    const err = ['* Connected to api.example.test (192.0.2.1) port 443', '> GET /v1/items HTTP/2', '< HTTP/2 429', '< server: nginx', '< retry-after: 120', '< x-ratelimit-limit: 60', '< x-ratelimit-remaining: 0', '< x-ratelimit-reset: 1766930000', '< date: Mon, 28 Dec 2026 12:00:00 GMT', '< content-type: application/json'].join('\n')
    const out = run('curl', '{"message":"rate limited"}', ['curl', '-v', 'https://api.example.test/v1/items'], 0, err)
    expect(out).toContain('retry-after: 120')
    expect(out).toContain('x-ratelimit-limit: 60')
    expect(out).toContain('x-ratelimit-remaining: 0')
    expect(out).toContain('x-ratelimit-reset: 1766930000')
    expect(out).toContain('content-type: application/json')
    expect(out).not.toContain('server: nginx')
    expect(out).not.toContain('date: Mon')
  })
})
