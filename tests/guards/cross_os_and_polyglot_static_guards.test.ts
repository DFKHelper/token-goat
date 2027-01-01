import { spawnSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'

import { load as loadYaml } from 'js-yaml'
import ts from 'typescript'
import { describe, expect, it } from 'vitest'

import { normalizePath } from '../../src/paths.js'
import { resolveWindowsBash } from '../../src/shell.js'
import { pinnedPopulation } from './population.js'
import { spawnSyncOwned } from '../helpers/spawn_owned.js'
import { hasUnparenthesizedCaseInCommandSubstitution } from '../helpers/shell_static.js'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')

function filesIn(directory: string, extension: string, recursive = false): string[] {
  const found: string[] = []
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const file = path.join(directory, entry.name)
    if (entry.isDirectory() && recursive) found.push(...filesIn(file, extension, true))
    else if (entry.isFile() && file.endsWith(extension)) found.push(file)
  }
  return found.sort()
}

function pinnedFiles(directory: string, extension: string, floor: number, ceiling: number, recursive = false): string[] {
  const files = filesIn(directory, extension, recursive)
  return [...pinnedPopulation({ what: `${path.relative(ROOT, directory)} ${extension} files`, items: files, floor, ceiling })]
}

function staticStrings(file: string): string[] {
  const source = fs.readFileSync(file, 'utf8')
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
  const strings: string[] = []
  const visit = (node: ts.Node): void => {
    if (ts.isStringLiteralLike(node) || ts.isNoSubstitutionTemplateLiteral(node)) strings.push(node.text)
    else if (ts.isTemplateExpression(node)) {
      strings.push(node.head.text)
      for (const span of node.templateSpans) strings.push(span.literal.text)
    }
    ts.forEachChild(node, visit)
  }
  visit(tree)
  return strings
}

function stringValue(node: ts.Expression): string | undefined {
  let value = node
  while (ts.isParenthesizedExpression(value) || ts.isAsExpression(value) || ts.isTypeAssertionExpression(value) || ts.isNonNullExpression(value)) {
    value = value.expression
  }
  if (ts.isStringLiteralLike(value) || ts.isNoSubstitutionTemplateLiteral(value)) return value.text
  if (ts.isArrayLiteralExpression(value) && value.elements.length === 1) {
    const first = value.elements[0]
    return first === undefined || ts.isSpreadElement(first) ? undefined : stringValue(first)
  }
  return undefined
}

function methodName(expression: ts.Expression): string | undefined {
  if (ts.isPropertyAccessExpression(expression)) return expression.name.text
  if (ts.isElementAccessExpression(expression) && expression.argumentExpression !== undefined) {
    return stringValue(expression.argumentExpression)
  }
  return undefined
}

function isPathRelatedName(name: string): boolean {
  const words = name.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase().split(/[^a-z0-9]+/)
  return words.some((word) => ['path', 'home', 'root', 'spec', 'file', 'dir', 'cwd', 'tilde'].includes(word))
}

function isPathRelatedExpression(expression: ts.Expression): boolean {
  if (ts.isIdentifier(expression)) return isPathRelatedName(expression.text)
  if (ts.isPropertyAccessExpression(expression)) {
    return isPathRelatedName(expression.name.text) || isPathRelatedExpression(expression.expression)
  }
  if (ts.isElementAccessExpression(expression)) return isPathRelatedExpression(expression.expression)
  return false
}

function isHomePathContext(node: ts.CallExpression): boolean {
  const member = node.expression
  const receiver =
    ts.isPropertyAccessExpression(member) || ts.isElementAccessExpression(member) ? member.expression : undefined
  if (receiver !== undefined && isPathRelatedExpression(receiver)) return true

  for (let parent = node.parent; parent !== undefined; parent = parent.parent) {
    if (ts.isFunctionDeclaration(parent) && parent.name !== undefined && isPathRelatedName(parent.name.text)) return true
    if (ts.isMethodDeclaration(parent) && isPathRelatedName(parent.name.getText())) return true
    if (ts.isFunctionExpression(parent) || ts.isArrowFunction(parent)) {
      const owner = parent.parent
      if (
        (ts.isVariableDeclaration(owner) || ts.isPropertyAssignment(owner)) &&
        ts.isIdentifier(owner.name) &&
        isPathRelatedName(owner.name.text)
      ) {
        return true
      }
    }
  }
  return false
}

function tildeMatcherCalls(file: string, source = fs.readFileSync(file, 'utf8')): string[] {
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
  const found: string[] = []
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && ['includes', 'indexOf'].includes(methodName(node.expression) ?? '')) {
      const first = node.arguments[0]
      const value = first === undefined ? undefined : stringValue(ts.isSpreadElement(first) ? first.expression : first)
      if (value === '~' && isHomePathContext(node)) {
        found.push(`${path.relative(ROOT, file)}:${tree.getLineAndCharacterOfPosition(node.getStart(tree)).line + 1}`)
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(tree)
  return found
}

function nodeScriptParseErrors(file: string, source: string): string[] {
  const result = ts.transpileModule(source, {
    fileName: file,
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.Latest },
    reportDiagnostics: true,
  })
  return (result.diagnostics ?? []).map(
    (diagnostic) => `${file}: ${ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n')}`,
  )
}

describe('cross-OS and polyglot static checks', () => {
  it('parses every lefthook shell script with Bash', () => {
    // Measured 19 .sh files: the 17 on origin/main (secrets-push.sh among them) plus prepush-proc.sh and leg-run.sh, the Git Bash launcher for pre-push legs.
    const scripts = pinnedFiles(path.join(ROOT, '.lefthook-scripts'), '.sh', 19, 19)
    const bash = process.platform === 'win32' ? resolveWindowsBash() : 'bash'
    expect(bash, 'Bash is required to validate the shell scripts').not.toBeNull()
    for (const file of scripts) {
      expect(hasUnparenthesizedCaseInCommandSubstitution(fs.readFileSync(file, 'utf8')), path.relative(ROOT, file)).toBe(false)
      const shellPath = normalizePath(file)
      const result = spawnSync(bash!, ['-n', shellPath], { cwd: ROOT, encoding: 'utf8', timeout: 10_000, windowsHide: true })
      expect({ file: path.relative(ROOT, file), status: result.status, stderr: result.stderr, error: result.error?.message }).toMatchObject({
        status: 0,
      })
    }
  })

  it('parses every repository Node script', () => {
    const scripts = pinnedFiles(path.join(ROOT, 'scripts'), '.mjs', 48, 48)
    expect(nodeScriptParseErrors('broken.mjs', 'const = ;')).not.toEqual([])
    const errors = scripts.flatMap((file) => nodeScriptParseErrors(path.relative(ROOT, file), fs.readFileSync(file, 'utf8')))
    expect(errors, 'repository Node scripts must be syntactically valid').toEqual([])
  })

  it('parses every workflow and JSON schema', () => {
    const workflows = pinnedFiles(path.join(ROOT, '.github', 'workflows'), '.yml', 8, 8)
    const schemas = pinnedFiles(path.join(ROOT, 'schemas'), '.json', 1, 1)
    for (const file of workflows) loadYaml(fs.readFileSync(file, 'utf8'), { filename: file })
    for (const file of schemas) JSON.parse(fs.readFileSync(file, 'utf8'))
  })

  it('does not use substring matching for home-tilde checks', () => {
    // 600 -> 601: db_write_marks.ts added (601 files); 601 -> 602: semantic_query.ts added (602 files); 602 -> 604: project map modules added; 604 -> 605: browser_screenshot_shrink.ts added; 605 -> 606: image_codecs.ts added. 606 -> 607: chunk_vectors.ts added (607 files); 607 -> 608: hooks_read_cut_notice.ts added, a lazily loaded module for cut-read notices that keeps the hook start-up bundle under its ceiling (608 files). 608 -> 609: hook_answer_merge.ts added, a lazily loaded module that joins hook answers and fits the session-start answer within the host limit (609 files). Measured 612 with index_eligibility.ts added, the one predicate `index` and the sweep share. 612 -> 613: shell_guards.ts added, the Bash hook's shell and commit-message checks kept out of the Write/Edit guards (613 files). 613 -> 614: the wrapped-shell, leftover-package and missing-chunk modules joined in from the other branch. 614 -> 617: re-measured after both branches were merged (617 files, counting src/html-to-text.d.ts). 617 -> 619: parser_treesitter_parse.ts and structured_line_scan.ts added, parsing code split out of hook start. 619 -> 622: plain_hook_command.ts and entry_command.ts joined in from the other branch (622 files measured). 622 -> 623: test_path_sql.ts added, the SQL test-path condition moved out of util.ts to keep the hook start-up bundle under its ceiling. 623 -> 628: modules joined in from other branches, measured 628. 628 -> 629: cli_wait.ts added (629 files). 629 -> 630: spawn_named_brief.ts added, loaded lazily by hooks_agent_spawn.ts (630 files). 630 -> 631: session_start_size.ts added (631 files), a lazily loaded module for context-stats. 631 -> 632: src/hook_budget.ts added (632 files), the wait budget git calls read. 632 -> 633: native_process_query.ts added (633 files), the native process lookup that tg-hook answers before PowerShell.
    const sources = pinnedFiles(path.join(ROOT, 'src'), '.ts', 581, 633, true)
    const offenders = sources.flatMap((file) => tildeMatcherCalls(file))
    expect(offenders, 'use equality or a path-boundary prefix for a leading tilde').toEqual([])
  })

  it('distinguishes path checks from language-token scans', () => {
    expect(tildeMatcherCalls('fixture.ts', "function expandSpecPath(path: string) { return path.includes('~') }")).toEqual([
      'fixture.ts:1',
    ])
    expect(
      tildeMatcherCalls('fixture.ts', "function findMultilineOpener(line: string, from: number) { return line.indexOf('~', from) }"),
    ).toEqual([])
  })

  it('keeps shell helper literals compatible with Bash 3.2 case parsing', () => {
    const helpers = pinnedFiles(path.join(ROOT, 'tests', 'helpers'), '.ts', 90, 110)
    const offenders = helpers.flatMap((file) =>
      staticStrings(file)
        .filter(hasUnparenthesizedCaseInCommandSubstitution)
        .map(() => path.relative(ROOT, file)),
    )
    expect(offenders, 'case patterns inside command substitution must start with (').toEqual([])
  })

  it('detects an unparenthesized command-substitution case arm and accepts the compatible form', () => {
    expect(hasUnparenthesizedCaseInCommandSubstitution('value=$(case "$x" in bad) echo ok ;; esac)')).toBe(true)
    expect(hasUnparenthesizedCaseInCommandSubstitution('value=$(case "$x" in (*pat*) echo ok ;; esac)')).toBe(false)
  })

  const hasCargoFmt = spawnSync('cargo', ['fmt', '--version'], { cwd: ROOT, encoding: 'utf8', timeout: 10_000, windowsHide: true }).status === 0

  // cargo runs under a POSIX shell so spawnSyncOwned can end the rustfmt it starts when the bound ends the check; the shell is the one the owner-token reap needs.
  const cargoBash = (process.platform === 'win32' ? resolveWindowsBash() : 'bash') ?? ''
  it.skipIf(!hasCargoFmt || cargoBash === '')('keeps native/tg-hook Rust sources formatted per rustfmt', () => {
    const check = spawnSyncOwned(cargoBash, ['-c', 'exec cargo "$@"', 'cargo', 'fmt', '--manifest-path', 'native/tg-hook/Cargo.toml', '--', '--check'], {
      cwd: ROOT,
      encoding: 'utf8',
      timeout: 15_000,
      windowsHide: true,
      returnOnTimeout: true,
    })
    expect({ status: check.status, stdout: check.stdout, stderr: check.stderr }).toMatchObject({ status: 0 })
  })
})
