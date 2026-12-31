/** Path labels under `redaction.strict`: a label token-goat builds from an indexed file path keeps its path readable, while a credential-shaped body run stays withheld. PROVENANCE HAND-DERIVED: the directory names below are written by hand to be mixed case with digits (the shape a Windows temp worktree or a deep checkout gives the strict pass), and the body run is a 27-character string of distinct characters chosen so the high-entropy pass matches it; neither is copied out of `looksLikeCredential`. Every surface is run in-process through its own entry point with the strict flag set in the isolated home. */
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { invalidateConfigCache, saveConfig } from '../src/config.js'
import { defaultConfig } from '../src/config_defaults.js'
import { indexFileSync } from '../src/parser.js'
import { normalizePath } from '../src/paths.js'
import { runCallers } from '../src/graph_commands.js'
import { buildProjectMap, formatProjectMap } from '../src/baseline.js'
import { runBlame } from '../src/graph_analysis.js'
import { runImpact } from '../src/graph_commands.js'
import { headingTreeParts } from '../src/hint_target.js'
import { extractMarkdownHeadings } from '../src/hints/markdown_hints.js'
import { runBriefCore } from '../src/read_brief.js'
import { runSemantic } from '../src/read_semantic.js'
import { buildManifest } from '../src/manifest.js'
import { findProject } from '../src/project.js'
import { setEntry } from '../src/project_memory.js'
import { clearModuleCaches } from '../src/reset.js'
import { cmdResume } from '../src/cache_session_commands.js'
import { buildResumePacket } from '../src/resume.js'
import { recordFileEdit } from '../src/session.js'
import { loadSessionState, saveSessionState } from '../src/session_store.js'
import { runGrep, runRead } from '../src/read_commands.js'
import { runOutline, runSkeleton } from '../src/read_outline.js'
import { runParallelSearch } from '../src/search/search_cli.js'
import type { SearchOptions } from '../src/search/types.js'
import { runRefs } from '../src/read_refs.js'
import { runSection } from '../src/read_section.js'
import { runSymbol } from '../src/read_symbol.js'
import { runChanged } from '../src/read_git.js'
import { redactSecrets } from '../src/secret_redact.js'
import { BUNDLE } from './helpers/bundle.js'

const BODY_RUN = 'Kq7Zx2Vm9Tn4Wp8Rb3Jc6Hs1Qa'
const DEEP_DIR = 'Wt9Mp4Qz7Xc2Lk5Vn8Rd3Ju6'
const REL_DIR = `src/${DEEP_DIR}`
const SOURCE = [
  'export function findProjectSession(): number {',
  `  const blob = "${BODY_RUN}"`,
  '  return blob.length',
  '}',
  'export function callsFind(): number {',
  '  return findProjectSession() + 1',
  '}',
  `export function tailRun(): string {`,
  `  return "${REL_DIR}/copilot_waste.ts${BODY_RUN}"`,
  '}',
  '',
].join('\n')
const NOTES = ['## Notes', '', `token ${BODY_RUN}`, ''].join('\n')

const project = join(
  realpathSync.native(mkdtempSync(join(tmpdir(), 'tg-strict-labels-'))),
  'Kq7Zx2Vm9Tn4Wp8Rb3Jc6Hs1Ab',
  'Wt9Mp4Qz7Xc2Lk5Vn8Rd3Ju6',
)

function git(...args: string[]): void {
  execFileSync('git', args, { cwd: project, stdio: 'ignore' })
}

/** Captures what a command writes to stdout while it runs, plus any text it returns. */
function printed(fn: () => unknown): string {
  let out = ''
  const origOut = process.stdout.write.bind(process.stdout)
  process.stdout.write = ((chunk: string | Uint8Array): boolean => {
    out += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8')
    return true
  }) as typeof process.stdout.write
  try {
    const r = fn()
    if (typeof r === 'object' && r !== null && 'text' in r) out += String((r as { text: unknown }).text)
  } finally {
    process.stdout.write = origOut
  }
  return out
}

/** The stdout a command writes while an async `fn` runs, for commands that print rather than return. */
async function printedAsync(fn: () => Promise<unknown>): Promise<string> {
  let out = ''
  const origOut = process.stdout.write.bind(process.stdout)
  process.stdout.write = ((chunk: string | Uint8Array): boolean => {
    out += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8')
    return true
  }) as typeof process.stdout.write
  try {
    await fn()
  } finally {
    process.stdout.write = origOut
  }
  return out
}

function setStrict(strict: boolean): void {
  const cfg = defaultConfig()
  cfg.redaction.strict = strict
  saveConfig(cfg)
  invalidateConfigCache()
}

beforeAll(() => {
  mkdirSync(join(project, REL_DIR), { recursive: true })
  writeFileSync(join(project, REL_DIR, 'copilot_waste.ts'), SOURCE, 'utf-8')
  writeFileSync(join(project, REL_DIR, 'NOTES.md'), NOTES, 'utf-8')
  git('init')
  git('config', 'user.email', 'test@test.com')
  git('config', 'user.name', 'Test')
  git('config', 'core.autocrlf', 'false')
  git('add', '.')
  git('commit', '-m', 'first')
  indexFileSync(normalizePath(join(project, REL_DIR, 'copilot_waste.ts')))
  setStrict(true)
})

afterAll(() => {
  setStrict(false)
  rmSync(join(project, '..', '..'), { recursive: true, force: true })
})

const FILE_REL = `${REL_DIR}/copilot_waste.ts`
const FILE_ABS = join(project, REL_DIR, 'copilot_waste.ts')
const NOTES_ABS = join(project, REL_DIR, 'NOTES.md')

/** Each surface prints the label it must keep readable, exactly as a reader would copy it. */
const surfaces: Array<{ name: string; run: () => string | Promise<string>; label: string }> = [
  {
    name: 'symbol',
    run: () => (runSymbol({ name: 'findProjectSession', projectRoot: project }) as { text: string }).text,
    label: `${FILE_REL}:1-4`,
  },
  {
    name: 'read',
    run: () => (runRead({ spec: `${FILE_ABS}:2`, projectRoot: project }) as { text: string }).text,
    label: FILE_ABS,
  },
  {
    name: 'section',
    run: () => (runSection({ spec: `${NOTES_ABS}::Notes`, projectRoot: project }) as { text: string }).text,
    label: NOTES_ABS,
  },
  {
    name: 'outline',
    run: () => (runOutline({ file: FILE_REL, projectRoot: project }) as { text: string }).text,
    label: FILE_REL,
  },
  {
    name: 'skeleton',
    run: () => (runSkeleton({ file: FILE_REL, projectRoot: project }) as { text: string }).text,
    label: FILE_REL,
  },
  {
    name: 'brief',
    run: () => (runBriefCore({ spec: `${FILE_REL}::findProjectSession`, projectRoot: project }) as { text: string }).text,
    label: FILE_REL,
  },
  {
    name: 'brief callers',
    run: () => (runBriefCore({ spec: `${FILE_REL}::findProjectSession`, projectRoot: project }) as { text: string }).text,
    label: `${FILE_REL}:6`,
  },
  {
    name: 'search',
    run: async () => (await runParallelSearch({ query: 'findProjectSession', projectRoot: project, limit: 5 } as SearchOptions)).text,
    label: FILE_REL,
  },
  {
    name: 'semantic',
    run: async () => (await runSemantic('findProjectSession', { projectRoot: project })).text,
    label: FILE_REL,
  },
  {
    name: 'map --compact',
    run: () => formatProjectMap(buildProjectMap(project, { compact: true }), true),
    label: `${FILE_REL}:1-4`,
  },
  {
    name: 'blame',
    run: () => printed(() => runBlame({ spec: `${FILE_ABS}::findProjectSession`, cwd: project })),
    label: `${FILE_REL}:1-4`,
  },
  {
    name: 'impact',
    run: () => printed(() => runImpact({ symbol: `${FILE_ABS}::findProjectSession` })),
    label: FILE_REL,
  },
  {
    name: 'grep',
    run: () => printed(() => runGrep({ pattern: 'findProjectSession', path: FILE_ABS })),
    label: FILE_ABS,
  },
  {
    name: 'refs',
    run: () => printed(() => runRefs({ spec: `${FILE_ABS}::findProjectSession`, projectRoot: project })),
    label: `${FILE_REL}:6`,
  },
  {
    name: 'callers',
    run: () => printed(() => runCallers({ symbol: `${normalizePath(FILE_ABS)}::findProjectSession` })),
    label: `${FILE_REL}:6`,
  },
]

describe('strict redaction keeps the path label of a command that names a file', () => {
  for (const s of surfaces) {
    it(`${s.name}: the label stays readable and the body run stays withheld`, async () => {
      setStrict(true)
      const out = await s.run()
      expect(out).toContain(s.label)
      expect(out).not.toContain(BODY_RUN)
    })
  }
})

describe('strict redaction: only a run wholly inside a label is exempt', () => {
  it('a body run that starts inside a label is withheld with the label around it', () => {
    setStrict(true)
    const out = (runSymbol({ name: 'tailRun', projectRoot: project }) as { text: string }).text
    expect(out).toContain(`${REL_DIR}/copilot_waste.ts:8-10`)
    expect(out).not.toContain(BODY_RUN)
    expect(out).toContain('[REDACTED:high_entropy]')
  })
})

describe('strict redaction: the exemption is decided per candidate at the guard', () => {
  const label = `${REL_DIR}/copilot_waste.ts`
  it('keeps a label readable and withholds a run that starts inside it and runs past its end', () => {
    const cfg = defaultConfig()
    cfg.redaction.strict = true
    const text = `# tailRun (function) \u2014 ${label}:8-10\n  return "${label}${BODY_RUN}"`
    const out = redactSecrets(text, cfg, { labels: [label] }).text
    expect(out).toContain(`# tailRun (function) \u2014 ${label}:8-10`)
    expect(out).not.toContain(BODY_RUN)
    expect(out).toContain(`${REL_DIR}/copilot_waste.[REDACTED:high_entropy]`)
  })
})

/** Each harness whose compaction hook output and session-start packet print the edited path, as the hook reads it. */
const HARNESSES = ['claudecode', 'copilot_cli'] as const
const STATE_SESSION = 'strict-labels-session'

async function withHarness<T>(harness: string, fn: () => T | Promise<T>): Promise<T> {
  const prev = process.env['TOKEN_GOAT_HARNESS_OVERRIDE']
  process.env['TOKEN_GOAT_HARNESS_OVERRIDE'] = harness
  try {
    return await fn()
  } finally {
    if (prev === undefined) delete process.env['TOKEN_GOAT_HARNESS_OVERRIDE']
    else process.env['TOKEN_GOAT_HARNESS_OVERRIDE'] = prev
  }
}

describe('strict redaction keeps the edited path readable in the manifest and the resume packet', () => {
  beforeAll(() => {
    setEntry(findProject(project)!.hash, 'strictnote', `token ${BODY_RUN}`)
    recordFileEdit(FILE_ABS)
    saveSessionState(STATE_SESSION)
    // A hook or resume reads the state file from disk, as a new process does, not the copy this process still holds.
    clearModuleCaches()
    loadSessionState(STATE_SESSION)
  })
  for (const harness of HARNESSES) {
    it(`${harness} manifest: the path stays readable and the note body stays withheld`, async () => {
      setStrict(true)
      const out = await withHarness(harness, () => buildManifest(STATE_SESSION, project))
      expect(out).toContain(FILE_REL)
      expect(out).not.toContain(BODY_RUN)
    })
    it(`${harness} resume packet: the path stays readable and the note body stays withheld`, async () => {
      setStrict(true)
      const out = (await withHarness(harness, () => buildResumePacket(STATE_SESSION))) ?? ''
      expect(out).toContain(FILE_REL)
      expect(out).not.toContain(BODY_RUN)
    })
  }
  it('resume <session-id>: the path stays readable and the note body stays withheld', async () => {
    setStrict(true)
    const out = await printedAsync(() => cmdResume({ sessionId: STATE_SESSION }))
    expect(out).toContain(FILE_REL)
    expect(out).not.toContain(BODY_RUN)
  })
})

/** The heading tree prints headings, which are file content: a heading holding a credential is withheld, and no path is a label here. */
describe('strict redaction: the heading tree withholds a heading that holds a credential', () => {
  const NOTES_REL = `${REL_DIR}/NOTES.md`
  const HEADINGS = `# Overview\n\n## Keys ${BODY_RUN}\n`
  it('the heading body run is withheld from the section list and the other headings stay readable', () => {
    setStrict(true)
    const { guidance, sectionsList } = headingTreeParts(extractMarkdownHeadings(HEADINGS, Infinity), NOTES_REL, HEADINGS)
    expect(sectionsList).toContain('Overview')
    expect(sectionsList).not.toContain(BODY_RUN)
    expect(guidance).not.toContain(BODY_RUN)
  })
})

// Built from parts so no whole credential-shaped literal sits in the source; the parts join to a GitHub-token shape.
const CRED_NAME = `${['ghp', '_', 'Ab3Cd4Ef5Gh6Ij7Kl8Mn9Op0Qr1St2Uv3Wx4'].join('')}.ts`
const ORDINARY_NAME = 'session_store_helpers_for_long_names.ts'

describe('a file name with a credential shape is withheld from map and changed, strict on and off', () => {
  const sandbox = realpathSync.native(mkdtempSync(join(tmpdir(), 'tg-strict-names-')))
  const gitIn = (...args: string[]): void => {
    execFileSync('git', args, { cwd: sandbox, stdio: 'ignore' })
  }
  beforeAll(() => {
    writeFileSync(join(sandbox, 'base.ts'), 'export const base = 1\n', 'utf-8')
    gitIn('init')
    gitIn('config', 'user.email', 'test@test.com')
    gitIn('config', 'user.name', 'Test')
    gitIn('config', 'core.autocrlf', 'false')
    gitIn('add', '.')
    gitIn('commit', '-m', 'base')
    writeFileSync(join(sandbox, CRED_NAME), 'export const x = 1\n', 'utf-8')
    writeFileSync(join(sandbox, ORDINARY_NAME), 'export const y = 2\n', 'utf-8')
    writeFileSync(join(sandbox, `${DEEP_DIR}.ts`), 'export const z = 3\n', 'utf-8')
    gitIn('add', '.')
    gitIn('commit', '-m', 'names')
  })
  afterAll(() => {
    rmSync(sandbox, { recursive: true, force: true })
  })
  for (const strict of [true, false]) {
    it(`strict ${strict} map: the recent-file list withholds the credential-shaped name and prints the ordinary one`, () => {
      setStrict(strict)
      const out = formatProjectMap(buildProjectMap(sandbox, { compact: false }), false)
      expect(out).toContain(ORDINARY_NAME)
      expect(out).not.toContain(CRED_NAME)
    })
    it(`strict ${strict} map --json: the recent-file list withholds the credential-shaped name and keeps the random-looking one`, () => {
      setStrict(strict)
      const r = spawnSync(process.execPath, [BUNDLE, 'map', '--json'], { cwd: sandbox, stdio: ['ignore', 'pipe', 'pipe'], timeout: 60_000 })
      const text = r.stdout.toString()
      expect(text).toContain(ORDINARY_NAME)
      expect(text).toContain(`${DEEP_DIR}.ts`)
      expect(text).not.toContain(CRED_NAME)
    })
    it(`strict ${strict} changed: the plain list withholds the credential-shaped name and prints the ordinary one`, () => {
      setStrict(strict)
      const out = printed(() => runChanged({ ref: 'HEAD~1', projectRoot: sandbox }))
      expect(out).toContain(ORDINARY_NAME)
      expect(out).not.toContain(CRED_NAME)
    })
    it(`strict ${strict} changed --json: the items withhold the credential-shaped name and print the ordinary one`, () => {
      setStrict(strict)
      const out = printed(() => runChanged({ ref: 'HEAD~1', projectRoot: sandbox, json: true }))
      expect(out).toContain(ORDINARY_NAME)
      expect(out).not.toContain(CRED_NAME)
    })
  }
})

// The top-symbol path of map --json: one indexed symbol per project, the file under a folder named by the case.
describe('map --json top symbol keeps its file path readable under strict, unless the folder name is credential-shaped', () => {
  const CRED_DIR = CRED_NAME.slice(0, -'.ts'.length)
  const sandboxes: string[] = []
  const makeSandbox = (folder: string): string => {
    const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'tg-strict-top-')))
    sandboxes.push(dir)
    mkdirSync(join(dir, 'src', folder), { recursive: true })
    writeFileSync(join(dir, 'src', folder, 'one.ts'), 'export function zzTopSymbolOne(): number { return 1 }\n', 'utf-8')
    execFileSync('git', ['init'], { cwd: dir, stdio: 'ignore' })
    execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' })
    execFileSync('git', ['-c', 'user.email=test@test.com', '-c', 'user.name=Test', 'commit', '-m', 'first'], { cwd: dir, stdio: 'ignore' })
    indexFileSync(normalizePath(join(dir, 'src', folder, 'one.ts')))
    return dir
  }
  afterAll(() => {
    setStrict(false)
    for (const dir of sandboxes) rmSync(dir, { recursive: true, force: true })
  })
  const mapJsonFor = (folder: string): string => {
    const dir = makeSandbox(folder)
    setStrict(true)
    const r = spawnSync(process.execPath, [BUNDLE, 'map', '--json'], { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'], timeout: 60_000 })
    return r.stdout.toString()
  }
  it('strict on: a random-looking folder keeps the top symbol file path readable', () => {
    const text = mapJsonFor(DEEP_DIR)
    const top = (JSON.parse(text) as { topSymbols: Array<{ filePath: string }> }).topSymbols
    expect(top[0]?.filePath ?? '').toContain(DEEP_DIR)
  })
  it('strict on: a credential-shaped folder withholds the top symbol file path', () => {
    const text = mapJsonFor(CRED_DIR)
    expect(text).toContain('zzTopSymbolOne')
    expect(text).not.toContain(CRED_DIR)
  })
})

describe('strict off: the label is printed, and the body run is printed where strict is off', () => {
  for (const s of surfaces) {
    it(`${s.name}: the label is printed`, async () => {
      setStrict(false)
      expect(await s.run()).toContain(s.label)
    })
  }
  it('symbol: the body run is printed when strict is off', () => {
    setStrict(false)
    expect(surfaces[0].run()).toContain(BODY_RUN)
  })
})
