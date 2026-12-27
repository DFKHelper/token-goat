/** Guard test: validates that the reader-facing documentation covers all CLI commands. This test catches drift between the CLI's actual command surface and what the docs document, preventing the manual "did we forget to add the new command?" check from becoming a release chore. The file list is the whole reader-facing set, not README.md alone. The command reference moved out of the README into docs/cli.md when the README was split, and a guard pinned to one filename would have gone quietly green against an empty haystack. The guarantee is unchanged -- a new command has to be written down somewhere a reader lands -- so the check follows the prose rather than the filename. DOC_FILES is asserted to exist and to yield a large command set before the coverage check runs, because "no file matched" and "every command is documented" produce the same pass otherwise. The test extracts: 1. Real command names from the CLI manifest (via buildCommandManifest) 2. Documented command references from the docs prose And asserts that every real top-level command (excluding subcommands like `worker start` to keep the check focused on user-facing surface) is mentioned somewhere in that set. */

import { existsSync, readFileSync } from 'fs'
import { resolve } from 'path'
import { describe, expect, it } from 'vitest'

import { buildProgram } from '../src/cli.js'
import { buildCommandManifest } from '../src/cli_commands.js'

/** Every page a reader of the docs actually lands on. */
const DOC_FILES = ['README.md', 'docs/cli.md', 'docs/install.md', 'docs/security.md']

describe('documentation command coverage', () => {
  /** Extract all command names mentioned across the docs as `token-goat <cmd>`. Captures both fully-qualified commands (e.g., `token-goat symbol`) and parameterized forms (e.g., `token-goat read "file::symbol"`). Returns only the base command name, lowercased and normalized. */
  function extractDocumentedCommands(docPaths: string[]): Set<string> {
    const documented = new Set<string>()

    for (const docPath of docPaths) {
      const text = readFileSync(resolve(process.cwd(), docPath), 'utf-8')

      // Match `token-goat <command>` patterns in backticks or plain text. Captures the command name (everything up to the first space or special char).
      const pattern = /`token-goat\s+([a-z-]+)/gi

      let match
      while ((match = pattern.exec(text)) !== null) {
        const cmd = match[1]!.toLowerCase()
        documented.add(cmd)
      }
    }

    return documented
  }

  it('reads a non-empty set of doc files, so an empty haystack cannot pass as full coverage', () => {
    for (const docPath of DOC_FILES) {
      expect(existsSync(resolve(process.cwd(), docPath)), `${docPath} exists`).toBe(true)
    }

    expect(extractDocumentedCommands(DOC_FILES).size).toBeGreaterThan(50)
  })

  it('documents every top-level CLI command', () => {
    const documentedCommands = extractDocumentedCommands(DOC_FILES)

    // Get all real top-level commands (exclude subcommands like `worker start`)
    const manifest = buildCommandManifest(buildProgram())
    const realCommands = manifest.map(e => e.name.toLowerCase())

    // Floor the needle as well as the haystack. `buildCommandManifest` reads `program.commands`, so a registration module that stopped running (or a refactor that moved commands onto a lazily built subprogram) yields an empty manifest, an empty `undocumented`, and a test that passes while checking nothing. 148 commands are registered today; the floor sits well below that so ordinary additions and removals do not trip it.
    expect(realCommands.length).toBeGreaterThan(100)
    expect(realCommands).toContain('symbol')
    expect(realCommands).toContain('read')

    // Find which real commands are NOT documented
    const undocumented = realCommands.filter(cmd => !documentedCommands.has(cmd))

    if (undocumented.length > 0) {
      const msg = `The following CLI commands are not mentioned in ${DOC_FILES.join(', ')}:\n  ${undocumented.sort().join('\n  ')}\n\nEither add them to the command table in docs/cli.md or mention them in prose with backticks (\`token-goat <cmd>\`).`
      expect.fail(msg)
    }
  })

  it('extracts documented commands correctly from the docs', () => {
    const documented = extractDocumentedCommands(DOC_FILES)

    // Sanity check: we should find common commands
    expect(documented.has('read')).toBe(true)
    expect(documented.has('symbol')).toBe(true)
    expect(documented.has('stats')).toBe(true)
    expect(documented.has('bash-output')).toBe(true)
  })
})

describe('documentation names only commands and flags that exist', () => {
  const manifest = buildCommandManifest(buildProgram())
  const byName = new Map<string, (typeof manifest)[number]>()
  for (const entry of manifest) {
    byName.set(entry.name.toLowerCase(), entry)
    for (const alias of entry.aliases) byName.set(alias.toLowerCase(), entry)
  }

  function docText(docPath: string): string {
    return readFileSync(resolve(process.cwd(), docPath), 'utf-8')
  }

  // HAND-DERIVED: the commands the docs mention are read out of the docs by the pattern the coverage test above uses; the registered set comes from the program the CLI builds.
  it('every `token-goat <cmd>` in the docs names a registered command', () => {
    const unknown = new Set<string>()
    for (const docPath of DOC_FILES) {
      for (const m of docText(docPath).matchAll(/`token-goat\s+([a-z][a-z-]*)/gi)) {
        const cmd = m[1]!.toLowerCase()
        if (!byName.has(cmd)) unknown.add(`${docPath}: ${cmd}`)
      }
    }
    expect([...unknown].sort()).toEqual([])
  })

  // HAND-DERIVED: a table row in docs/cli.md opens with the command in backticks; a flag named in that first cell must be one the command registers (or its own help flag).
  it('every flag in the first cell of a docs/cli.md command row is registered on that command', () => {
    const missing: string[] = []
    let flagsChecked = 0
    for (const line of docText('docs/cli.md').split('\n')) {
      const row = /^\|\s*`token-goat\s+([a-z][a-z-]*)([^`]*)`/i.exec(line)
      if (row === null) continue
      const entry = byName.get(row[1]!.toLowerCase())
      if (entry === undefined) continue
      const known = new Set<string>(['--help', '-h'])
      for (const o of entry.options) {
        for (const f of o.flags.split(/[\s,|]+/)) if (f.startsWith('-')) known.add(f)
      }
      for (const f of row[2]!.matchAll(/(?<![\w-])(--?[a-z][a-z-]*)/gi)) {
        flagsChecked += 1
        if (!known.has(f[1]!)) missing.push(`${entry.name}: ${f[1]}`)
      }
    }
    // Floor the needle: a row pattern that stopped matching would check nothing and pass.
    expect(flagsChecked).toBeGreaterThan(10)
    expect(missing.sort()).toEqual([])
  })
})
