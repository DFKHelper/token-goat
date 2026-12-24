/** A sync-taking call defaults to sync true and writes the native copy and hook pointer. */
// PROVENANCE: HAND-DERIVED rule; sites read from src by the TS compiler API; controls are fixtures here.
import * as fs from 'node:fs'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'

import ts from 'typescript'
import { describe, expect, it } from 'vitest'

import { pinnedPopulation } from './population.js'

const SRC = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'src')

/** Write paths allowed the sync default, keyed rel::function, each with the fact that makes it one. */
const WRITE_PATHS: Record<string, string> = {
  'bridges/codex_install.ts::installCodexFiles': 'install; called by installCodex',
  'bridges/grok_install.ts::buildConfig': 'install; called by installGrokFiles',
  'bridges/copilot_cli_install.ts::buildConfig': 'writes the hooks file; called by install and release paths',
  'bridges/kimi_install.ts::installKimiFiles': 'install; called by installKimi',
  'install.ts::installHooks': 'install; decides the native copy before the install scope, called by cmdInstall and doctor repair',
  'install.ts::installHooksScoped': 'install; called inside withInstallScope at install.ts:362',
  'bridges/hermes_install.ts::installHermesFiles': 'install; called by installHermes',
}

/** Callees that take a sync option whatever their declared parameter type says. */
const takesSyncByName = (name: string): boolean => name === 'nativeHookBinary' || name.endsWith('HookCommandFor')

interface Source {
  rel: string
  sf: ts.SourceFile
}

interface Site {
  where: string
  line: number
  callee: string
  ok: boolean
}

function sourceFiles(dir: string): string[] {
  const out: string[] = []
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) out.push(...sourceFiles(full))
    else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.d.ts')) out.push(full)
  }
  return out
}

function parseSources(files: Array<{ rel: string; text: string }>): Source[] {
  return files.map(({ rel, text }) => ({ rel, sf: ts.createSourceFile(rel, text, ts.ScriptTarget.Latest, true) }))
}

function hasSyncMember(members: ts.NodeArray<ts.TypeElement>): boolean {
  return members.some(
    (m) => m.name !== undefined && (ts.isIdentifier(m.name) || ts.isStringLiteral(m.name)) && m.name.text === 'sync',
  )
}

function isSyncParam(param: ts.ParameterDeclaration, syncTypes: Set<string>): boolean {
  const type = param.type
  if (type === undefined) return false
  if (ts.isTypeLiteralNode(type)) return hasSyncMember(type.members)
  return ts.isTypeReferenceNode(type) && ts.isIdentifier(type.typeName) && syncTypes.has(type.typeName.text)
}

function syncTypeNames(sources: Source[]): Set<string> {
  const names = new Set<string>()
  for (const { sf } of sources) {
    const visit = (node: ts.Node): void => {
      if (ts.isInterfaceDeclaration(node) && hasSyncMember(node.members)) names.add(node.name.text)
      if (ts.isTypeAliasDeclaration(node) && ts.isTypeLiteralNode(node.type) && hasSyncMember(node.type.members)) {
        names.add(node.name.text)
      }
      ts.forEachChild(node, visit)
    }
    visit(sf)
  }
  return names
}

function functionName(node: ts.Node): string | undefined {
  if ((ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node)) && node.name !== undefined) {
    return ts.isIdentifier(node.name) ? node.name.text : undefined
  }
  if ((ts.isArrowFunction(node) || ts.isFunctionExpression(node)) && ts.isVariableDeclaration(node.parent)) {
    return ts.isIdentifier(node.parent.name) ? node.parent.name.text : undefined
  }
  return undefined
}

function syncFunctionNames(sources: Source[], syncTypes: Set<string>): Set<string> {
  const names = new Set<string>()
  for (const { sf } of sources) {
    const visit = (node: ts.Node): void => {
      const name = functionName(node)
      if (name !== undefined && ts.isFunctionLike(node) && node.parameters.some((p) => isSyncParam(p, syncTypes))) {
        names.add(name)
      }
      ts.forEachChild(node, visit)
    }
    visit(sf)
  }
  return names
}

function callee(expr: ts.Expression): string | undefined {
  if (ts.isIdentifier(expr)) return expr.text
  if (ts.isPropertyAccessExpression(expr)) return expr.name.text
  return undefined
}

/** The sync-taking function a node hands on under another name: an import or export alias, or a bare reference passed as an argument. */
function handedOn(node: ts.Node, isSync: (name: string) => boolean): string | undefined {
  if ((ts.isImportSpecifier(node) || ts.isExportSpecifier(node)) && node.propertyName !== undefined) {
    return isSync(node.propertyName.text) ? node.propertyName.text : undefined
  }
  if (ts.isIdentifier(node) && ts.isCallExpression(node.parent) && node.parent.expression !== node) {
    return isSync(node.text) ? node.text : undefined
  }
  return undefined
}

/** True when a sync:false literal or one of the enclosing function's own sync parameters is passed. */
function passesSync(call: ts.CallExpression, syncParams: Set<string>): boolean {
  return call.arguments.some((arg) => {
    if (ts.isObjectLiteralExpression(arg)) {
      return arg.properties.some(
        (p) =>
          ts.isPropertyAssignment(p) &&
          ts.isIdentifier(p.name) &&
          p.name.text === 'sync' &&
          p.initializer.kind === ts.SyntaxKind.FalseKeyword,
      )
    }
    return ts.isIdentifier(arg) && syncParams.has(arg.text)
  })
}

function enclosing(node: ts.Node, syncTypes: Set<string>): { where: string; syncParams: Set<string> } {
  const syncParams = new Set<string>()
  let where: string | undefined
  for (let cur: ts.Node | undefined = node.parent; cur !== undefined; cur = cur.parent) {
    if (ts.isFunctionLike(cur)) {
      for (const p of cur.parameters) {
        if (isSyncParam(p, syncTypes) && ts.isIdentifier(p.name)) syncParams.add(p.name.text)
      }
      where = where ?? functionName(cur)
    }
  }
  return { where: where ?? '<module>', syncParams }
}

function scan(sources: Source[]): Site[] {
  const syncTypes = syncTypeNames(sources)
  const syncFns = syncFunctionNames(sources, syncTypes)
  const isSync = (name: string): boolean => syncFns.has(name) || takesSyncByName(name)
  const sites: Site[] = []
  for (const { rel, sf } of sources) {
    const visit = (node: ts.Node): void => {
      const reference = handedOn(node, isSync)
      if (reference !== undefined) {
        const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1
        sites.push({ where: `${rel}::${enclosing(node, syncTypes).where}`, line, callee: reference, ok: false })
      }
      if (ts.isCallExpression(node)) {
        const name = callee(node.expression)
        if (name !== undefined && isSync(name)) {
          const { where, syncParams } = enclosing(node, syncTypes)
          const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1
          sites.push({ where: `${rel}::${where}`, line, callee: name, ok: passesSync(node, syncParams) })
        }
      }
      ts.forEachChild(node, visit)
    }
    visit(sf)
  }
  return sites
}

/** Calls that neither pass sync false nor sit in a write path. */
function violations(sites: Site[]): string[] {
  return sites
    .filter((s) => !s.ok && !(s.where in WRITE_PATHS))
    .map((s) => `${s.where} calls ${s.callee} at line ${s.line} without sync: false`)
}

let realSitesCache: Site[] | undefined
function realSites(): Site[] {
  realSitesCache ??= scan(
    parseSources(
      sourceFiles(SRC).map((file) => ({
        rel: path.relative(SRC, file).replace(/\\/g, '/'),
        text: fs.readFileSync(file, 'utf8'),
      })),
    ),
  )
  return realSitesCache
}

const fixtureViolations = (text: string): string[] => violations(scan(parseSources([{ rel: 'fixture.ts', text }])))

describe('every caller of a sync-taking function passes sync false or is a write path', () => {
  it('no read-only caller takes the sync default', () => {
    const sites = realSites()
    pinnedPopulation({
      what: 'enclosing functions that call a sync-taking function',
      items: [...new Set(sites.map((s) => s.where))],
      floor: 1,
      mustIncludeExact: [
        'bridges/hermes_install.ts::wiredHermesHookWords',
        'bridges/codex_install.ts::installCodexFiles',
        'bridges/hermes_install.ts::assertHermesHookCommandsCarryable',
      ],
    })
    expect(
      violations(sites),
      'A caller takes the sync default (true), which writes the native copy and hook pointer. ' +
        'Pass { sync: false }, or classify the write path in WRITE_PATHS.',
    ).toEqual([])
  })

  it('every write path still makes a sync-taking call, so no entry is vacuous', () => {
    const sites = new Set(realSites().map((s) => s.where))
    expect(Object.keys(WRITE_PATHS).filter((key) => !sites.has(key))).toEqual([])
  })

  it.each([
    ['a call with no options', "export function readOnly(): unknown { return nativeHookBinary('x') }", true],
    [
      'a call with sync true',
      "export function readOnly(): unknown { return nativeHookBinary('x', { sync: true }) }",
      true,
    ],
    [
      'a call with spread arguments',
      'export function readOnly(a: string[]): unknown { return nativeHookBinary(...a) }',
      true,
    ],
    ['a call at module scope', "export const early = nativeHookBinary('x')", true],
    [
      'a call through a shared options object',
      "const o = { sync: false }\nexport function readOnly(): unknown { return nativeHookBinary('x', o) }",
      true,
    ],
    [
      'a non-sync parameter forwarded',
      "export function readOnly(shimPath: string): unknown { return hermesHookCommandFor(shimPath, 'e') }",
      true,
    ],
    ['an import under another name', "import { nativeHookBinary as bin } from './x.js'\nbin('x')", true],
    [
      'a reference passed to another function',
      'export function readOnly(a: string[]): unknown { return a.map(nativeHookBinary) }',
      true,
    ],
    [
      'a call with sync false',
      "export function readOnly(): unknown { return nativeHookBinary('x', { sync: false }) }",
      false,
    ],
    [
      'a forwarded sync option',
      "export function fwd(p: string, opts: { sync?: boolean } = {}) { return nativeHookBinary(p, opts) }",
      false,
    ],
  ])('control: %s is flagged %s', (_name, text, flagged) => {
    expect(fixtureViolations(text)).toHaveLength(flagged ? 1 : 0)
  })
})
