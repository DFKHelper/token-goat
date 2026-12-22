// Guard: no file in src, scripts, tests, native or .lefthook-scripts ends processes by image name. taskkill /IM, pkill and killall end every process of that name, other people's included. TypeScript and JavaScript: a start is a call whose string arguments name the command. Shell files: the command word of each segment. Rust: its string literals. A mention in a comment, a fixture or a guard's own example is text, not a start.

import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import ts from 'typescript'
import { describe, expect, it } from 'vitest'

import { pinnedPopulation } from './population.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.resolve(HERE, '..', '..')
const SCANNED_DIRS = ['src', 'scripts', 'tests', 'native', '.lefthook-scripts', '.github']
const SKIPPED_DIRS = new Set(['node_modules', 'dist', 'target', '.git'])
export const CANDIDATE = /\.(?:ts|mts|cts|mjs|cjs|js|rs|sh|ps1|psm1|cmd|bat|ya?ml)$|^\.lefthook-scripts\//
const SCRIPT_SOURCE = /\.(?:ts|mts|cts|mjs|cjs|js)$/
const STOP_BY_NAME = /\b(?:Stop-Process|spps)\b[^;|]*-(?:Name|ProcessName)\b|\b(?:Get-Process|gps)\b(?:[^;|]*-(?:Name|ProcessName)\b|\s+[\w*])[^;]*\|\s*(?:Stop-Process|spps)\b/i
// A YAML `key: ` (optionally a list item's `- `) before a command: the value after it is a command line.
const YAML_KEY = /^[ \t]*(?:-[ \t]+)?[\w-]+:[ \t]+/gm
// A superset of every start below: a file without one of these words cannot start a kill by name.
const KILL_HINT = /taskkill|pkill|killall|stop-process|spps|\/\/?im\b/i
const PROCESS_STARTS = new Set(['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'spawnOwned', 'run'])
const NAME_KILLERS = new Set(['pkill', 'killall'])
const IM_FLAG = /^\/\/?im$/i
// Commands that run their own argument as a command line; the rest of the words are judged in turn.
const LAUNCHERS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'wsl', 'cmd', 'xargs', 'sudo', 'setsid'])
const WRAPPER_WORDS = new Set(['!', 'if', 'then', 'else', 'elif', 'do', 'while', 'until', 'time', 'exec', 'command', 'builtin', 'nohup', 'env', 'nice', 'timeout', 'stdbuf', '/c'])
const ENV_ASSIGNMENT = /^[A-Za-z_]\w*=/
const NUMBER = /^\d+(?:\.\d+)?[smhd]?$/
const VALUE_OPTIONS = new Set(['-s', '-k', '-n'])

function listCandidates(): string[] {
  const out: string[] = []
  const walk = (dir: string): void => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (e.isDirectory()) {
        if (!SKIPPED_DIRS.has(e.name)) walk(path.join(dir, e.name))
      } else out.push(path.relative(REPO, path.join(dir, e.name)).split(path.sep).join('/'))
    }
  }
  for (const d of SCANNED_DIRS) walk(path.join(REPO, d))
  return out.filter((rel) => CANDIDATE.test(rel))
}

function isWrapperWord(word: string, prev: string): boolean {
  return ENV_ASSIGNMENT.test(word) || WRAPPER_WORDS.has(word) || word.startsWith('-') || NUMBER.test(word) || VALUE_OPTIONS.has(prev)
}

/** True when the words, read as one command, end processes by name: the command word, past wrappers, is pkill or killall, or taskkill with /IM. */
function commandKills(words: readonly string[]): boolean {
  let i = 0
  while (i < words.length && isWrapperWord(words[i] ?? '', i > 0 ? (words[i - 1] ?? '') : '')) i++
  const command = words[i]
  if (command === undefined) return false
  const name = (command.split('/').pop() ?? '').toLowerCase().replace(/\.exe$/, '')
  if (NAME_KILLERS.has(name)) return true
  if (name === 'taskkill') return words.slice(i + 1).some((w) => IM_FLAG.test(w))
  if (LAUNCHERS.has(name)) return commandKills(words.slice(i + 1))
  return false
}

/** Shell text: quotes are unwrapped (separators inside them do not split), then each segment's command word is judged. */
function shellKills(text: string): boolean {
  const flat = text
    .replace(/\\\r?\n/g, ' ')
    .replace(/(^|\s)#.*$/gm, '$1')
    .replace(/"[^"\n]*"|'[^'\n]*'/g, (quoted) => quoted.replace(/[;&|(){}`\n]/g, ' ').replace(/^["']|["']$/g, ''))
  return flat.split(/[;&|(){}`\n]/).some((segment) => commandKills(segment.split(/\s+/).map((w) => w.replace(/^["']+|["']+$/g, '')).filter((w) => w !== '')))
}

/** Local names bound by an import of a process start, so `import { spawnSync as run2 }` is judged as spawnSync. */
function processAliases(sf: ts.SourceFile): Map<string, string> {
  const aliases = new Map<string, string>()
  for (const st of sf.statements) {
    const bindings = ts.isImportDeclaration(st) ? st.importClause?.namedBindings : undefined
    if (bindings === undefined || !ts.isNamedImports(bindings)) continue
    for (const el of bindings.elements) {
      const imported = (el.propertyName ?? el.name).text
      if (PROCESS_STARTS.has(imported)) aliases.set(el.name.text, imported)
    }
  }
  return aliases
}

/** Every `name = initializer` in the file, by name. Same-file only: a value assembled in another file is not followed. */
function declarations(sf: ts.SourceFile): Map<string, ts.Expression> {
  const out = new Map<string, ts.Expression>()
  const visit = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) out.set(node.name.text, node.initializer)
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return out
}

function calleeName(call: ts.CallExpression, aliases: ReadonlyMap<string, string>): string {
  const callee = call.expression
  if (ts.isIdentifier(callee)) return aliases.get(callee.text) ?? callee.text
  return ts.isPropertyAccessExpression(callee) ? callee.name.text : ''
}

/** The text an expression evaluates to: a literal, a template or a `+` join (unknown parts blanked), or a same-file name's initializer. */
function textOf(expr: ts.Expression, decls: ReadonlyMap<string, ts.Expression>, depth = 0): string | undefined {
  if (ts.isStringLiteralLike(expr)) return expr.text
  if (ts.isTemplateExpression(expr)) return expr.head.text + expr.templateSpans.map((s) => ` ${s.literal.text}`).join('')
  if (ts.isBinaryExpression(expr) && expr.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    return (textOf(expr.left, decls, depth) ?? ' ') + (textOf(expr.right, decls, depth) ?? ' ')
  }
  if (ts.isIdentifier(expr) && depth < 8) {
    const init = decls.get(expr.text)
    return init === undefined ? undefined : textOf(init, decls, depth + 1)
  }
  return undefined
}

/** The string texts an argument hands to a process start: an expression's text, or the texts of an array's elements. */
function argTexts(arg: ts.Expression, decls: ReadonlyMap<string, ts.Expression>): string[] {
  if (ts.isArrayLiteralExpression(arg)) return arg.elements.flatMap((e) => argTexts(e, decls))
  const text = textOf(arg, decls)
  return text === undefined ? [] : [text]
}

function tsKills(code: string, file: string): boolean {
  const sf = ts.createSourceFile(file, code, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
  const aliases = processAliases(sf)
  const decls = declarations(sf)
  let found = false
  const visit = (node: ts.Node): void => {
    if (found) return
    if (ts.isCallExpression(node) && PROCESS_STARTS.has(calleeName(node, aliases))) {
      const texts = node.arguments.flatMap((a) => argTexts(a, decls))
      found = texts.some((t) => shellKills(t) || IM_FLAG.test(t))
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return found
}

function rustKills(code: string): boolean {
  return code.split(/\r?\n/).some((line) => {
    if (line.trimStart().startsWith('//')) return false
    return [...line.matchAll(/"((?:[^"\\]|\\.)*)"/g)].some((m) => shellKills(m[1] ?? '') || IM_FLAG.test(m[1] ?? ''))
  })
}

/** PowerShell and cmd: a shell command line, or a Stop-Process that names its targets (`-Name`), outside comment lines. */
function scriptKills(code: string): boolean {
  return shellKills(code) || code.split(/\r?\n/).some((line) => !line.trimStart().startsWith('#') && STOP_BY_NAME.test(line))
}

/** YAML: each `key: value` (a CI step's `run:`) is a command line; the keys themselves are not. */
function yamlKills(code: string): boolean {
  return shellKills(code.replace(YAML_KEY, ' '))
}

function startsKillByName(code: string, file: string): boolean {
  if (file.endsWith('.rs')) return rustKills(code)
  if (SCRIPT_SOURCE.test(file)) return tsKills(code, file)
  if (/\.(?:ps1|cmd)$/.test(file)) return scriptKills(code)
  if (file.endsWith('.yml')) return yamlKills(code)
  return shellKills(code)
}

describe('no file ends a process by image name', () => {
  it.each(['scripts/hook.cjs', 'scripts/run.ps1', 'scripts/run.cmd', 'scripts/ci.yml'])('scans %s as a candidate', (rel) => {
    expect(CANDIDATE.test(rel)).toBe(true)
  })

  it('no source in the scanned trees starts taskkill /IM, pkill or killall', () => {
    const files = pinnedPopulation({
      what: 'source files in src, scripts, tests, native and .lefthook-scripts',
      items: listCandidates(),
      floor: 400,
      mustInclude: ['src/process_tree.ts', 'scripts/prepush-green.mjs', '.lefthook-scripts/prepush-cap.sh', 'native/tg-hook/src/sys.rs'],
    })
    const starts = files.filter((rel) => {
      const code = readFileSync(path.join(REPO, rel), 'utf8')
      return KILL_HINT.test(code) && startsKillByName(code, rel)
    })
    expect(starts, 'a kill by image name ends every process of that name: end the owned pid tree with taskkill /T /F /PID').toEqual([])
  })

  // Provenance: HAND-DERIVED. Each snippet is written to be, or not to be, a start of a kill by name, by reading the rule.
  it.each([
    ["spawnSync('taskkill', ['/IM', 'node.exe'])", 'fixture.ts', true],
    ["execFileSync('taskkill', ['/im', 'node.exe'], { windowsHide: true })", 'fixture.ts', true],
    ["execSync('taskkill /IM node.exe')", 'fixture.ts', true],
    ['execSync(`taskkill //IM ${name}`)', 'fixture.ts', true],
    ["spawnSync('pkill', ['-f', 'x'])", 'fixture.ts', true],
    ["execSync('pkill -f x')", 'fixture.ts', true],
    ["spawnSync('sh', ['-c', 'killall node'])", 'fixture.ts', true],
    ["spawnSync('bash', ['-lc', 'taskkill', '/IM', 'x'])", 'fixture.ts', true],
    ["spawnSync('taskkill', ['/T', '/F', '/PID', String(pid)])", 'fixture.ts', false],
    ["spawnSync(TASKKILL, ['/T', '/F', '/PID', String(pid)], { timeout: 15_000 })", 'fixture.ts', false],
    ["// spawnSync('taskkill', ['/IM', 'node.exe'])\nconst x = 1", 'fixture.ts', false],
    ["const msg = 'run taskkill /IM node.exe to end it'; console.log(msg)", 'fixture.ts', false],
    ["expect(classify('Bash', { command: 'pkill -f x' }))", 'fixture.ts', false],
    ["spawnSync('npm', ['ci'])", 'fixture.ts', false],
    ['taskkill //T //F //PID 123', 'fixture.sh', false],
    ['taskkill //IM node.exe //F', 'fixture.sh', true],
    ['if pkill -f x; then echo y; fi', 'fixture.sh', true],
    ['# taskkill /IM node.exe', 'fixture.sh', false],
    ['echo "taskkill /IM x"', 'fixture.sh', false],
    ['timeout -s KILL 10 taskkill /IM node.exe', 'fixture.sh', true],
    ['x=$(killall node)', 'fixture.sh', true],
    ['wsl bash -lc "pkill -f x"', 'fixture.sh', true],
    ['taskkill \\\n  /IM node.exe', 'fixture.sh', true],
    ['pgrep node | head -n 1', 'fixture.sh', false],
    ['Command::new("taskkill").args(["/IM", "node.exe"])', 'fixture.rs', true],
    ['Command::new("taskkill").args(["/T", "/F", "/PID", pid])', 'fixture.rs', false],
    ['// taskkill /IM node.exe', 'fixture.rs', false],
    // Not followed: a command assembled in another file or returned by a function (cross-file data flow); each fixture is one file.
    ["import { spawnSync as run2 } from 'node:child_process'\nrun2('taskkill', ['/IM', 'node.exe'])", 'fixture.ts', true],
    ["spawnSync('taskkill ' + '/IM node.exe')", 'fixture.ts', true],
    ["const cmd = 'taskkill /IM node.exe'\nspawnSync('sh', ['-c', cmd])", 'fixture.ts', true],
    ["spawnSync('taskkill', ['/IM', 'node.exe'])", 'fixture.cjs', true],
    ['Stop-Process -Name node', 'fixture.ps1', true],
    ['Stop-Process -Id $pid', 'fixture.ps1', false],
    ['Get-Process -Name node | Stop-Process -Force', 'fixture.ps1', true],
    ['Get-Process node | Stop-Process -Force', 'fixture.ps1', true],
    ['spps -Name node', 'fixture.ps1', true],
    ['gps node | spps', 'fixture.ps1', true],
    ['Get-Process -Id $pid | Stop-Process', 'fixture.ps1', false],
    ['Get-Process -Name node | Select-Object Id', 'fixture.ps1', false],
    ['& taskkill /IM node.exe', 'fixture.ps1', true],
    ['cmd /c taskkill /IM node.exe', 'fixture.cmd', true],
    ["spawnSync('cmd', ['/c', 'taskkill /IM node.exe'])", 'fixture.ts', true],
    ['ls | xargs taskkill /IM', 'fixture.sh', true],
    ['      - run: taskkill /IM node.exe', 'fixture.yml', true],
    ['# run: taskkill /IM node.exe', 'fixture.yml', false],
  ])('the scan reads %s in %s as a kill=%s', (source, file, expected) => {
    expect(startsKillByName(source, file)).toBe(expected)
  })
})
