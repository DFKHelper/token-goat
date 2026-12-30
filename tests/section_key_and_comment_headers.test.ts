// Headings of key files and Python files: a quoted YAML key is a key, and a comment line that holds a triple quote opens no string.
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { readSection } from '../src/section_reader.js'

let dir: string

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-sec-key-'))
})

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 })
})

describe('a quoted YAML key is a heading', () => {
  // Fixture provenance: FORMAT-DERIVED from YAML 1.2.2 section 7.4 (a quoted scalar may be a mapping key) and from GitHub's workflow syntax, where `'on':` is the usual way to keep the key a string; the file shape is the p50 finding for a workflow file.
  const WORKFLOW = "name: CI\n'on':\n  push:\n    branches: [main]\n\"jobs\":\n  build:\n    runs-on: ubuntu-latest\nenv:\n  A: 1\n"

  it('opens the block of a single-quoted key, asked for without or with its quotes', () => {
    const file = path.join(dir, 'ci.yml')
    fs.writeFileSync(file, WORKFLOW)
    for (const asked of ['on', "'on'"]) {
      const result = readSection(file, asked)
      expect(result?.heading, asked).toBe('on')
      expect(result?.content, asked).toContain('branches: [main]')
      expect(result?.content, asked).not.toContain('name: CI')
    }
  })

  it('opens the block of a double-quoted key, asked for without or with its quotes', () => {
    const file = path.join(dir, 'ci.yml')
    fs.writeFileSync(file, WORKFLOW)
    for (const asked of ['jobs', '"jobs"']) {
      const result = readSection(file, asked)
      expect(result?.heading, asked).toBe('jobs')
      expect(result?.content, asked).toContain('runs-on: ubuntu-latest')
      expect(result?.content, asked).not.toContain('A: 1')
    }
  })

  it('does not end the key before it at the quoted key', () => {
    const file = path.join(dir, 'ci.yml')
    fs.writeFileSync(file, WORKFLOW)
    expect(readSection(file, 'name')?.content).not.toContain('push:')
  })

  it('reads a quoted list item or a quoted text value that holds a colon as no key', () => {
    // Provenance: HAND-DERIVED, a column-zero quoted scalar with a colon inside and no colon after the closing quote, and a list item.
    const file = path.join(dir, 'plain.yml')
    fs.writeFileSync(file, "top:\n  a: 1\n'note: text'\n- 'item: x'\nnext: 2\n")
    expect(readSection(file, 'note')).toBeNull()
    expect(readSection(file, 'item')).toBeNull()
    expect(readSection(file, 'top')?.content).toContain("'note: text'")
  })
})

describe('a comment line with a triple quote opens no string', () => {
  // Provenance: HAND-DERIVED from the Python lexical rules (docs.python.org reference 2.1.3 comments): a `#` outside a string starts a comment that runs to the line end, so a `"""` after it is text.
  const COMMENTED = ['# say """ here', 'def first():', '    return 1', '', 'def second():', '    return 2', ''].join('\n')

  it('finds every later def', () => {
    const file = path.join(dir, 'm.py')
    fs.writeFileSync(file, COMMENTED)
    expect(readSection(file, 'first')?.content).toContain('return 1')
    expect(readSection(file, 'second')?.content).toContain('return 2')
  })

  it('still treats a # line inside an open triple-quoted string as text', () => {
    const file = path.join(dir, 's.py')
    fs.writeFileSync(file, ['TEXT = """', '# text, then the closer: """', 'def real():', '    return 3', ''].join('\n'))
    expect(readSection(file, 'real')?.content).toContain('return 3')
    const hidden = path.join(dir, 'h.py')
    fs.writeFileSync(hidden, ['TEXT = """', '# a line of the string', 'def hidden():', '"""', 'def real():', '    return 3', ''].join('\n'))
    expect(readSection(hidden, 'hidden')).toBeNull()
    expect(readSection(hidden, 'real')?.content).toContain('return 3')
  })
})
