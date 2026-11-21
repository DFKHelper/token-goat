import { afterEach, describe, it, expect } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { fuseChannelHits, DEFAULT_RRF_K } from '../src/search/rrf.js';
import { executeParallelSearch } from '../src/search/parallel_search.js';
import { formatSearchText } from '../src/search/search_cli.js';
import { globalDbPath } from '../src/constants.js';
import { closeAllDbs } from '../src/db.js';
import { indexFileSync } from '../src/parser.js';
import { DELETED_TAG } from '../src/read_commands.js';
import type { ChannelHit, SearchChannel } from '../src/search/types.js';
import { detectEcosystems } from '../src/bridges/detect_ecosystems.js';
import { installJetbrains } from '../src/bridges/jetbrains_install.js';
import { uninstallNeovim } from '../src/bridges/neovim_install.js';

describe('Parallel Search & RRF Fusion', () => {
  it('reconciles overlapping line ranges across different channels into a single consensus result', () => {
    const hitsMap = new Map<SearchChannel, ChannelHit[]>();

    // Symbol channel: function parseData spanning lines 100-130
    hitsMap.set('symbol', [
      {
        channel: 'symbol',
        filePath: 'src/parser.ts',
        name: 'parseData',
        kind: 'function',
        lineStart: 100,
        lineEnd: 130,
        preview: 'export function parseData(input: string)',
        rank: 1,
      },
    ]);

    // Text channel: match inside parseData at line 115
    hitsMap.set('text', [
      {
        channel: 'text',
        filePath: 'src/parser.ts',
        lineStart: 115,
        lineEnd: 115,
        preview: 'const parsed = JSON.parse(input);',
        rank: 1,
      },
    ]);

    // Semantic channel: conceptual match over lines 98-125
    hitsMap.set('semantic', [
      {
        channel: 'semantic',
        filePath: 'src/parser.ts',
        lineStart: 98,
        lineEnd: 125,
        preview: 'parse data function implementation',
        rank: 2,
      },
    ]);

    const fused = fuseChannelHits(hitsMap, { limit: 10 });
    expect(fused.length).toBe(1);
    const top = fused[0]!;
    expect(top.filePath).toBe('src/parser.ts');
    expect(top.name).toBe('parseData');
    expect(top.channels).toContain('symbol');
    expect(top.channels).toContain('text');
    expect(top.channels).toContain('semantic');
    // Consensus score is strictly higher than any single channel score
    const singleChannelScore = 1 / (DEFAULT_RRF_K + 1);
    expect(top.score).toBeGreaterThan(singleChannelScore * 2);
  });

  it('prevents single-channel score inflation when multiple hits occur in the same channel', () => {
    const hitsMap = new Map<SearchChannel, ChannelHit[]>();

    // 5 text hits within the same function
    hitsMap.set('text', [
      { channel: 'text', filePath: 'src/foo.ts', lineStart: 10, lineEnd: 10, preview: 'line 10', rank: 1 },
      { channel: 'text', filePath: 'src/foo.ts', lineStart: 12, lineEnd: 12, preview: 'line 12', rank: 2 },
      { channel: 'text', filePath: 'src/foo.ts', lineStart: 15, lineEnd: 15, preview: 'line 15', rank: 3 },
    ]);

    const fused = fuseChannelHits(hitsMap, { limit: 10 });
    expect(fused.length).toBe(1);
    // Score must be 1 / (DEFAULT_RRF_K + 1), not sum of ranks 1, 2, and 3
    const expectedScore = Number((1 / (DEFAULT_RRF_K + 1)).toFixed(6));
    expect(fused[0]!.score).toBe(expectedScore);
    expect(fused[0]!.channels).toEqual(['text']);
  });

  it('respects limit: 0 and returns an empty list', () => {
    const hitsMap = new Map<SearchChannel, ChannelHit[]>();
    hitsMap.set('symbol', [
      { channel: 'symbol', filePath: 'src/a.ts', lineStart: 1, lineEnd: 5, preview: 'fn', rank: 1 },
    ]);

    const fused = fuseChannelHits(hitsMap, { limit: 0 });
    expect(fused).toEqual([]);
  });

  it('sorts deterministically with tie-breakers on identical scores', () => {
    const hitsMap = new Map<SearchChannel, ChannelHit[]>();
    hitsMap.set('text', [
      { channel: 'text', filePath: 'src/z.ts', lineStart: 10, lineEnd: 10, preview: 'z', rank: 1 },
      { channel: 'text', filePath: 'src/a.ts', lineStart: 10, lineEnd: 10, preview: 'a', rank: 1 },
      { channel: 'text', filePath: 'src/m.ts', lineStart: 10, lineEnd: 10, preview: 'm', rank: 1 },
    ]);

    const fused = fuseChannelHits(hitsMap, { limit: 10 });
    expect(fused.map((f) => f.filePath)).toEqual(['src/a.ts', 'src/m.ts', 'src/z.ts']);
  });

  it('guarantees channel order-independence during hit clustering and fusion', () => {
    const mapOrder1 = new Map<SearchChannel, ChannelHit[]>();
    mapOrder1.set('symbol', [{ channel: 'symbol', filePath: 'src/f.ts', name: 'calc', lineStart: 10, lineEnd: 20, preview: 'calc', rank: 1 }]);
    mapOrder1.set('text', [{ channel: 'text', filePath: 'src/f.ts', lineStart: 15, lineEnd: 15, preview: 'calc body', rank: 2 }]);
    mapOrder1.set('heading', [{ channel: 'heading', filePath: 'src/f.ts', name: 'calc', lineStart: 10, lineEnd: 10, preview: '# calc', rank: 1 }]);

    const mapOrder2 = new Map<SearchChannel, ChannelHit[]>();
    mapOrder2.set('text', [{ channel: 'text', filePath: 'src/f.ts', lineStart: 15, lineEnd: 15, preview: 'calc body', rank: 2 }]);
    mapOrder2.set('heading', [{ channel: 'heading', filePath: 'src/f.ts', name: 'calc', lineStart: 10, lineEnd: 10, preview: '# calc', rank: 1 }]);
    mapOrder2.set('symbol', [{ channel: 'symbol', filePath: 'src/f.ts', name: 'calc', lineStart: 10, lineEnd: 20, preview: 'calc', rank: 1 }]);

    const res1 = fuseChannelHits(mapOrder1);
    const res2 = fuseChannelHits(mapOrder2);

    expect(res1.length).toBe(res2.length);
    expect(res1[0]!.score).toBe(res2[0]!.score);
    expect([...res1[0]!.channels].sort()).toEqual([...res2[0]!.channels].sort());
  });

  it('does not falsely merge distinct named symbols even if adjacent', () => {
    const hitsMap = new Map<SearchChannel, ChannelHit[]>();
    hitsMap.set('symbol', [
      { channel: 'symbol', filePath: 'src/f.ts', name: 'foo', lineStart: 10, lineEnd: 15, preview: 'foo', rank: 1 },
      { channel: 'symbol', filePath: 'src/f.ts', name: 'bar', lineStart: 16, lineEnd: 20, preview: 'bar', rank: 1 },
    ]);

    const fused = fuseChannelHits(hitsMap);
    expect(fused.length).toBe(2);
    expect(fused.map((f) => f.name).sort()).toEqual(['bar', 'foo']);
  });

  // Provenance: HAND-DERIVED line numbers chosen from the acceptance scenarios (CHANGELOG '### Fixed' headings, src/cli.ts:763-1378 buildProgram with a match at 923), not from the matcher.
  it('keeps same-name hits 900 lines apart as separate results', () => {
    const hitsMap = new Map<SearchChannel, ChannelHit[]>();
    hitsMap.set('heading', [
      { channel: 'heading', filePath: 'CHANGELOG.md', name: 'Fixed', lineStart: 77, lineEnd: 90, preview: '### Fixed', rank: 1 },
      { channel: 'heading', filePath: 'CHANGELOG.md', name: 'Fixed', lineStart: 977, lineEnd: 1030, preview: '### Fixed', rank: 2 },
    ]);
    const fused = fuseChannelHits(hitsMap);
    expect(fused.length).toBe(2);
    expect(fused.map((f) => f.lineStart).sort((a, b) => a - b)).toEqual([77, 977]);
    expect(Math.max(...fused.map((f) => f.lineEnd - f.lineStart))).toBeLessThan(100);
  });

  it('reports the matched text line when it falls inside a much larger symbol range', () => {
    const hitsMap = new Map<SearchChannel, ChannelHit[]>();
    hitsMap.set('symbol', [
      { channel: 'symbol', filePath: 'src/cli.ts', name: 'buildProgram', kind: 'function', lineStart: 763, lineEnd: 1378, preview: 'function buildProgram', rank: 1 },
    ]);
    hitsMap.set('text', [
      { channel: 'text', filePath: 'src/cli.ts', lineStart: 923, lineEnd: 923, preview: "command('section')", rank: 1 },
    ]);
    const fused = fuseChannelHits(hitsMap);
    expect(fused.length).toBe(1);
    expect(fused[0]!.lineStart).toBe(763);
    expect(fused[0]!.lineEnd).toBe(1378);
    expect(fused[0]!.matchLine).toBe(923);
    expect(fused[0]!.matchPreview).toBe("command('section')");
  });

  it('still fuses same-name hits 5 lines apart', () => {
    const hitsMap = new Map<SearchChannel, ChannelHit[]>();
    hitsMap.set('symbol', [{ channel: 'symbol', filePath: 'src/a.ts', name: 'calc', lineStart: 10, lineEnd: 20, preview: 'calc', rank: 1 }]);
    hitsMap.set('heading', [{ channel: 'heading', filePath: 'src/a.ts', name: 'calc', lineStart: 25, lineEnd: 26, preview: 'calc', rank: 1 }]);
    const fused = fuseChannelHits(hitsMap);
    expect(fused.length).toBe(1);
    expect(fused[0]!.lineStart).toBe(10);
    expect(fused[0]!.lineEnd).toBe(26);
  });

  it('stops growing an unnamed cluster at the span cap', () => {
    const hits: ChannelHit[] = [];
    for (let i = 0; i < 80; i++) {
      hits.push({ channel: 'text', filePath: 'src/long.ts', lineStart: 1 + i * 5, lineEnd: 1 + i * 5, preview: 'x' + i, rank: i + 1 });
    }
    const fused = fuseChannelHits(new Map([['text', hits]]), { limit: 100 });
    expect(fused.length).toBeGreaterThan(1);
    for (const f of fused) expect(f.lineEnd - f.lineStart + 1).toBeLessThanOrEqual(200);
  });
});

describe('Bridge Installers & Ecosystem Detection Safety', () => {
  it('detectEcosystems identifies presence accurately based on workspace files', () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-detect-test-'));
    try {
      fs.mkdirSync(path.join(tempDir, '.vscode'), { recursive: true });
      fs.mkdirSync(path.join(tempDir, '.idea'), { recursive: true });

      const detected = detectEcosystems({ projectRoot: tempDir });
      const detectedIds = detected.items.filter((item) => item.detected).map((item) => item.id);

      expect(detectedIds).toContain('vscode');
      expect(detectedIds).toContain('jetbrains');
      expect(detectedIds).not.toContain('neovim');
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('uninstallNeovim refuses to remove unmanaged lua configuration', () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-nvim-test-'));
    try {
      const nvimDir = path.join(tempDir, '.nvim');
      fs.mkdirSync(nvimDir, { recursive: true });
      const customLua = path.join(nvimDir, 'token-goat.lua');
      fs.writeFileSync(customLua, '-- Custom user lua file without token-goat marker\nprint("hello")\n');

      const uninstalled = uninstallNeovim({ project: true, projectRoot: tempDir });
      expect(uninstalled).toBe(false);
      expect(fs.existsSync(customLua)).toBe(true);
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('installJetbrains refuses to overwrite malformed JSON', () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-jb-test-'));
    try {
      const ideaDir = path.join(tempDir, '.idea');
      fs.mkdirSync(ideaDir, { recursive: true });
      const mcpJson = path.join(ideaDir, 'mcp.json');
      fs.writeFileSync(mcpJson, '{ this is not valid json }');

      expect(() => {
        installJetbrains({ project: true, projectRoot: tempDir });
      }).toThrow(/invalid JSON/);

      // Verify the malformed file was not overwritten
      expect(fs.readFileSync(mcpJson, 'utf8')).toBe('{ this is not valid json }');
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('installJetbrains registers mcp-serve command with bundledCliPath', () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-jb-clean-'));
    try {
      const res = installJetbrains({ project: true, projectRoot: tempDir });
      expect(fs.existsSync(res.mcpPath)).toBe(true);

      const parsed = JSON.parse(fs.readFileSync(res.mcpPath, 'utf8'));
      const tgServer = parsed.mcpServers['token-goat'];
      expect(tgServer.command).toBe(process.execPath);
      expect(tgServer.args.length).toBe(2);
      expect(tgServer.args[1]).toBe('mcp-serve');
      expect(tgServer.args[0]).toMatch(/token-goat/);
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });
});

describe('fusion keeps separate same-named definitions as separate results', () => {
  // HAND-DERIVED: src/shapes.ts holds `class Circle` (1-5) with `area` at 2-4 and `class Square` (7-11) with `area` at 8-10; the symbol channel reports each definition once with its own span, and a heading channel with three `### Install` subsections is the markdown form of the same shape. CAPTURE for the failure: `search area -c symbol` on that file printed one invented 2-10 span before the fix.
  it('does not fuse two same-named methods of different classes into one invented span', () => {
    const hitsMap = new Map<SearchChannel, ChannelHit[]>();
    hitsMap.set('symbol', [
      { channel: 'symbol', filePath: 'src/shapes.ts', name: 'area', kind: 'method', lineStart: 2, lineEnd: 4, preview: 'area(): number {', rank: 1 },
      { channel: 'symbol', filePath: 'src/shapes.ts', name: 'area', kind: 'method', lineStart: 8, lineEnd: 10, preview: 'area(): number {', rank: 2 },
      { channel: 'symbol', filePath: 'src/shapes.ts', name: 'Circle', kind: 'class', lineStart: 1, lineEnd: 5, preview: 'class Circle', rank: 3 },
      { channel: 'symbol', filePath: 'src/shapes.ts', name: 'Square', kind: 'class', lineStart: 7, lineEnd: 11, preview: 'class Square', rank: 4 },
    ]);
    const fused = fuseChannelHits(hitsMap, { limit: 10 });
    const spans = fused.filter((f) => f.name === 'area').map((f) => [f.lineStart, f.lineEnd]).sort((a, b) => a[0]! - b[0]!);
    expect(spans).toEqual([[2, 4], [8, 10]]);
    expect(fused).toHaveLength(4);
  });

  it('keeps three same-named headings under different parents as three results', () => {
    const hitsMap = new Map<SearchChannel, ChannelHit[]>();
    hitsMap.set('heading', [
      { channel: 'heading', filePath: 'docs/a.md', name: 'Install', kind: 'heading', lineStart: 3, lineEnd: 6, preview: '### Install', rank: 1 },
      { channel: 'heading', filePath: 'docs/a.md', name: 'Install', kind: 'heading', lineStart: 10, lineEnd: 13, preview: '### Install', rank: 2 },
      { channel: 'heading', filePath: 'docs/a.md', name: 'Install', kind: 'heading', lineStart: 17, lineEnd: 20, preview: '### Install', rank: 3 },
    ]);
    const fused = fuseChannelHits(hitsMap, { limit: 10 });
    expect(fused.map((f) => [f.lineStart, f.lineEnd])).toEqual([[3, 6], [10, 13], [17, 20]]);
  });

  it('still fuses a symbol hit and a semantic hit that describe the same entity', () => {
    const hitsMap = new Map<SearchChannel, ChannelHit[]>();
    hitsMap.set('symbol', [
      { channel: 'symbol', filePath: 'src/shapes.ts', name: 'area', kind: 'method', lineStart: 2, lineEnd: 4, preview: 'area', rank: 1 },
      { channel: 'symbol', filePath: 'src/shapes.ts', name: 'area', kind: 'method', lineStart: 8, lineEnd: 10, preview: 'area', rank: 2 },
    ]);
    hitsMap.set('semantic', [{ channel: 'semantic', filePath: 'src/shapes.ts', name: 'area', kind: 'method', lineStart: 8, lineEnd: 10, preview: 'chunk', rank: 1 }]);
    const fused = fuseChannelHits(hitsMap, { limit: 10 });
    expect(fused).toHaveLength(2);
    const second = fused.find((f) => f.lineStart === 8)!;
    expect(second.channels.slice().sort()).toEqual(['semantic', 'symbol']);
  });
});

// executeParallelSearch on the real index: indexFileSync writes the rows, the channels run as the CLI runs them. PROVENANCE HAND-DERIVED: the fixtures are written here so each premise holds by construction (one code symbol and one heading naming the query, so two distinct results compete for one slot; two same-named definitions, one deleted after indexing), and every expectation is counted from the shown results, not read off the implementation.
describe('executeParallelSearch reports what it shows', () => {
  const dirs: string[] = []
  afterEach(() => {
    closeAllDbs()
    for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true })
  })
  function project(files: Record<string, string>): string {
    const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-search-shown-')))
    dirs.push(dir)
    for (const [rel, text] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true })
      fs.writeFileSync(path.join(dir, rel), text)
      indexFileSync(path.join(dir, rel), globalDbPath())
    }
    return dir
  }

  it('counts each channel over the results it shows, not the hits the limit cut', async () => {
    const dir = project({ 'src/tool.ts': 'export function zorblax(): number {\n  return 1\n}\n', 'docs/guide.md': '# Guide\n\n## zorblax\n\nNotes.\n' })
    const summary = await executeParallelSearch({ query: 'zorblax', limit: 1, projectRoot: dir, channels: ['symbol', 'heading'] })
    expect(summary.results).toHaveLength(1)
    const shown = { symbol: 0, heading: 0, text: 0, semantic: 0 }
    for (const r of summary.results) for (const c of r.channels) shown[c] += 1
    expect(summary.channelCounts).toEqual(shown)
    expect(summary.channelCounts.symbol + summary.channelCounts.heading).toBe(1)
    expect(formatSearchText(summary).split('\n')[0]).toContain(`[symbol:${shown.symbol}, heading:${shown.heading}, text:0, semantic:0]`)
  }, 60_000)

  it('puts a live definition ahead of one whose file is gone, and tags the gone one', async () => {
    const dir = project({ 'a_gone.ts': 'export function quillwort(): number {\n  return 1\n}\n', 'b_live.ts': 'export function quillwort(): number {\n  return 2\n}\n' })
    fs.rmSync(path.join(dir, 'a_gone.ts'))
    const summary = await executeParallelSearch({ query: 'quillwort', limit: 5, projectRoot: dir, channels: ['symbol'] })
    expect(summary.results.map((r) => path.basename(r.filePath))).toEqual(['b_live.ts', 'a_gone.ts'])
    expect(summary.results[0]!.deleted).toBeUndefined()
    expect(summary.results[1]!.deleted).toBe(true)
    const lines = formatSearchText(summary).split('\n')
    expect(lines.find((l) => l.includes('b_live.ts'))).not.toContain(DELETED_TAG)
    expect(lines.find((l) => l.includes('a_gone.ts'))).toContain(DELETED_TAG)
  }, 60_000)

  // Each channel tops out at one hit here, the gone symbol and the live heading both at rank 1; docs_weight puts the heading below the symbol, so only a sink ahead of the limit cut lets the live one take the single slot.
  it('gives the one slot a limit leaves to a live result over a gone one from another channel', async () => {
    const dir = project({ 'a_gone.ts': 'export function quillwort(): number {\n  return 1\n}\n', 'docs/guide.md': '# Guide\n\n## quillwort\n\nNotes.\n' })
    fs.rmSync(path.join(dir, 'a_gone.ts'))
    const summary = await executeParallelSearch({ query: 'quillwort', limit: 1, projectRoot: dir, channels: ['symbol', 'heading'] })
    expect(summary.results.map((r) => path.basename(r.filePath))).toEqual(['guide.md'])
    expect(summary.channelCounts).toEqual({ symbol: 0, heading: 1, text: 0, semantic: 0 })
  }, 60_000)

  // Provenance HAND-DERIVED: the two files are byte-identical, so their previews are identical; a_gone.ts sorts ahead of b_live.ts on a score tie, so a collapse that runs before the sink keeps the gone copy and absorbs the live one.
  it('keeps the live copy of a byte-identical definition whose other copy is gone', async () => {
    const body = 'export function quillwort(): number {\n  return 1\n}\n'
    const dir = project({ 'a_gone.ts': body, 'b_live.ts': body })
    fs.rmSync(path.join(dir, 'a_gone.ts'))
    const summary = await executeParallelSearch({ query: 'quillwort', limit: 5, projectRoot: dir, channels: ['symbol'] })
    const shown = summary.results.map((r) => path.basename(r.filePath))
    expect(shown, 'the live copy must be among the results').toContain('b_live.ts')
    expect(summary.results.find((r) => path.basename(r.filePath) === 'b_live.ts')!.deleted).toBeUndefined()
    expect(shown[0]).toBe('b_live.ts')
  })

  it('still collapses two live byte-identical copies into one result', async () => {
    const body = 'export function quillwort(): number {\n  return 1\n}\n'
    const dir = project({ 'a_live.ts': body, 'b_live.ts': body })
    const summary = await executeParallelSearch({ query: 'quillwort', limit: 5, projectRoot: dir, channels: ['symbol'] })
    expect(summary.results.map((r) => path.basename(r.filePath))).toEqual(['a_live.ts'])
    expect(summary.results[0]!.preview).toContain('(+1 copies)')
  })
})
