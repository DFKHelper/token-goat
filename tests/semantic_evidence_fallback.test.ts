/** The cached-entry fallback of `semantic` keeps to the rules the other two halves keep: no model load when matching on meaning is off or deferred, no text of a file the Read rules deny, no unrelated entry passed off as an answer. */
// Provenance: HAND-DERIVED. Entries are stored through recordEvidence with the arguments hooks_read_post.ts passes for a completed Read; the vectors are written by hand (unit vectors, so the L2 distance is sqrt(2 - 2 * dot)); the deny rule uses Claude Code's documented Read(...) syntax.
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

let testDataDir = ''

vi.mock('../src/constants.js', async (importOriginal) => {
  const original = await importOriginal<Record<string, unknown>>()
  return { ...original, dataDir: () => testDataDir }
})

import { invalidateConfigCache } from '../src/config.js'
import { setPipelineFnForTesting } from '../src/embeddings.js'
import { MAX_EMBEDS_PER_SEARCH, recordEvidence } from '../src/evidence_cache.js'
import { recordDownloadFailure } from '../src/model_download_gate.js'
import { resetReadDenyCache } from '../src/read_deny.js'
import { runSemantic } from '../src/read_semantic.js'
import { clearModuleCaches } from '../src/reset.js'
import { resetPermissionSourceCache } from '../src/rewrite_permission.js'

let project = ''
let cfg = ''
let cwdSpy: ReturnType<typeof vi.spyOn>
let embedded: string[] = []
const saved: Record<string, string | undefined> = {}

// Every text the stand-in model is asked for, in order: the query and then each entry text a search embeds.
function installModel(): void {
  embedded = []
  setPipelineFnForTesting(async () => async (text: string) => {
    embedded.push(text)
    const vector = new Float32Array(384)
    if (text.includes('marine')) vector[0] = 1
    else if (text.includes('tidal')) {
      vector[0] = 0.5
      vector[1] = Math.sqrt(0.75)
    } else vector[1] = 1
    return { data: vector }
  })
}

function store(rel: string, text: string): string {
  const source = path.join(project, rel)
  recordEvidence({ projectRoot: project, source, representation: 'file', text })
  return source
}

function writeRules(deny: string[]): void {
  fs.writeFileSync(path.join(project, '.claude', 'settings.json'), JSON.stringify({ permissions: { deny } }))
  resetReadDenyCache()
  resetPermissionSourceCache()
}

beforeEach(() => {
  testDataDir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-evfb-data-')))
  project = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-evfb-project-')))
  cfg = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-evfb-cfg-')))
  for (const k of ['CLAUDE_CONFIG_DIR', 'CLAUDE_PROJECT_DIR', 'TOKEN_GOAT_EMBEDDINGS_ENABLED', 'TOKEN_GOAT_MODEL_CACHE_DIR']) saved[k] = process.env[k]
  process.env['CLAUDE_CONFIG_DIR'] = cfg
  process.env['CLAUDE_PROJECT_DIR'] = project
  process.env['TOKEN_GOAT_EMBEDDINGS_ENABLED'] = 'true'
  invalidateConfigCache()
  fs.mkdirSync(path.join(project, '.claude'), { recursive: true })
  writeRules(['Read(vault/**)'])
  cwdSpy = vi.spyOn(process, 'cwd').mockReturnValue(project)
  installModel()
})

afterEach(() => {
  cwdSpy.mockRestore()
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
  invalidateConfigCache()
  resetReadDenyCache()
  resetPermissionSourceCache()
  clearModuleCaches()
  fs.rmSync(testDataDir, { recursive: true, force: true })
  fs.rmSync(project, { recursive: true, force: true })
  fs.rmSync(cfg, { recursive: true, force: true })
})

describe('the cached-entry fallback leaves the model alone when matching on meaning is off', () => {
  it('embeds nothing and answers no match when embeddings are switched off', async () => {
    store('ocean.md', 'marine biology report')
    process.env['TOKEN_GOAT_EMBEDDINGS_ENABLED'] = '0'
    invalidateConfigCache()
    const notices: string[] = []
    const result = await runSemantic('marine', { noticeSink: notices })
    expect(embedded).toEqual([])
    expect(result.code).toBe(1)
    expect(result.text).toContain('no matches for')
    expect(result.text).not.toContain('ocean.md')
  })

  it('embeds nothing and answers no match when the download is held for the worker', async () => {
    store('ocean.md', 'marine biology report')
    // The shared cache CI keeps warm would make the model present, and a download is only held while it is still needed.
    delete process.env['TOKEN_GOAT_MODEL_CACHE_DIR']
    recordDownloadFailure('https://huggingface.co/model.onnx', new Error('network down'))
    const notices: string[] = []
    const result = await runSemantic('marine', { noticeSink: notices })
    expect(embedded).toEqual([])
    expect(result.code).toBe(1)
    expect(result.text).not.toContain('ocean.md')
  })

  it('says the same in --json: an empty answer with exit 1', async () => {
    store('ocean.md', 'marine biology report')
    process.env['TOKEN_GOAT_EMBEDDINGS_ENABLED'] = '0'
    invalidateConfigCache()
    const result = await runSemantic('marine', { json: true, noticeSink: [] })
    const payload = JSON.parse(result.text) as { items: unknown[]; source: string }
    expect(embedded).toEqual([])
    expect(result.code).toBe(1)
    expect(payload.items).toEqual([])
    expect(payload.source).toBe('fts')
  })

  it('still shows a related entry with embeddings on (must not flip)', async () => {
    store('ocean.md', 'marine biology report')
    const result = await runSemantic('marine', { noticeSink: [] })
    expect(result.code).toBe(0)
    expect(result.text).toContain('# cached file evidence')
    expect(result.text).toContain('marine biology report')
  })
})

describe('the cached-entry fallback honours the Read deny rules', () => {
  it('leaves out an entry whose source the rules now deny, and shows the allowed one beside it', async () => {
    store('vault/secret.md', 'marine DENIEDTEXT')
    store('notes.md', 'marine allowed notes')
    const result = await runSemantic('marine', { noticeSink: [] })
    expect(result.code).toBe(0)
    expect(result.text).toContain('allowed notes')
    expect(result.text).not.toContain('DENIEDTEXT')
    expect(result.text).not.toContain('secret.md')
    expect(embedded.some((t) => t.includes('DENIEDTEXT'))).toBe(false)
  })

  it('answers no match when the only entry is denied, in text and in --json', async () => {
    store('vault/secret.md', 'marine DENIEDTEXT')
    const text = await runSemantic('marine', { noticeSink: [] })
    expect(text.code).toBe(1)
    expect(text.text).not.toContain('DENIEDTEXT')
    expect(text.text).not.toContain('secret.md')
    const json = await runSemantic('marine', { json: true, noticeSink: [] })
    expect(json.code).toBe(1)
    expect(json.text).not.toContain('DENIEDTEXT')
    expect(json.text).not.toContain('secret.md')
  })

  it('fails closed on an entry whose source cannot be judged', async () => {
    recordEvidence({ projectRoot: project, source: 'not a path\u0000at all', representation: 'tool-output', text: 'marine NULSOURCE' })
    const result = await runSemantic('marine', { noticeSink: [] })
    expect(result.text).not.toContain('NULSOURCE')
    expect(result.code).toBe(1)
  })
})

describe('the cached-entry fallback applies the relevance floor and the weak label', () => {
  it('answers no match for an unrelated query instead of listing the stored entry', async () => {
    store('ocean.md', 'marine biology report')
    const result = await runSemantic('quarterly tax filing', { noticeSink: [] })
    expect(result.code).toBe(1)
    expect(result.text).toContain('no matches for')
    expect(result.text).not.toContain('ocean.md')
  })

  it('answers no match in --json for an unrelated query', async () => {
    store('ocean.md', 'marine biology report')
    const result = await runSemantic('quarterly tax filing', { json: true, noticeSink: [] })
    const payload = JSON.parse(result.text) as { items: unknown[]; source: string }
    expect(result.code).toBe(1)
    expect(payload.items).toEqual([])
    expect(payload.source).toBe('fts')
  })

  it('labels a weak match in text: shown, with the notice saying it may be unrelated', async () => {
    store('tide.md', 'tidal pools')
    const notices: string[] = []
    const result = await runSemantic('marine', { noticeSink: notices })
    expect(result.code).toBe(0)
    expect(result.text).toContain('tidal pools')
    expect(notices.join('\n')).toContain('these cached entries may be unrelated')
    expect(notices.join('\n')).toContain('closest was 1.000, weak above 0.85')
  })

  it('labels a weak match in --json with lowConfidence', async () => {
    store('tide.md', 'tidal pools')
    const result = await runSemantic('marine', { json: true, noticeSink: [] })
    const payload = JSON.parse(result.text) as { source: string; lowConfidence?: { closestDistance: number; threshold: number } }
    expect(result.code).toBe(0)
    expect(payload.source).toBe('workspace-evidence')
    expect(payload.lowConfidence?.threshold).toBe(0.85)
    expect(payload.lowConfidence?.closestDistance).toBeCloseTo(1, 5)
  })

  it('gives a close match no weak label', async () => {
    store('ocean.md', 'marine biology report')
    const notices: string[] = []
    const result = await runSemantic('marine', { json: true, noticeSink: notices })
    expect(result.code).toBe(0)
    expect(JSON.parse(result.text)).not.toHaveProperty('lowConfidence')
    expect(notices).toEqual([])
  })
})

describe('the cached-entry fallback bounds how many entries it embeds in one call', () => {
  it('embeds the newest entries without a vector up to the bound and says how many were left out', async () => {
    const extra = 3
    for (let i = 0; i < MAX_EMBEDS_PER_SEARCH + extra; i += 1) store(`n${i}.md`, `marine entry ${i}`)
    const notices: string[] = []
    const result = await runSemantic('marine', { noticeSink: notices })
    expect(result.code).toBe(0)
    expect(embedded.length - 1).toBe(MAX_EMBEDS_PER_SEARCH)
    expect(embedded.some((t) => t === 'marine entry 0')).toBe(false)
    expect(embedded.some((t) => t === `marine entry ${MAX_EMBEDS_PER_SEARCH + extra - 1}`)).toBe(true)
    expect(notices.join('\n')).toContain(`Left out of the cached-entry search to bound its cost: ${extra} entries without a stored vector.`)
  })

  it('says nothing when every entry fits', async () => {
    store('ocean.md', 'marine biology report')
    const notices: string[] = []
    await runSemantic('marine', { noticeSink: notices })
    expect(notices.join('\n')).not.toContain('left out')
  })
})
