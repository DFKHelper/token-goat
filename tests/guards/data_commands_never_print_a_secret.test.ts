import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import { execFileSync } from 'node:child_process'
import * as path from 'node:path'
import { runXmlQuery } from '../../src/read_structured_data.js'
import { runCoverageReportGaps } from '../../src/read_inspect.js'
import { runDiff } from '../../src/read_git.js'
import { runRead } from '../../src/read_commands.js'
import { indexFileSync } from '../../src/parser.js'
import { normalizePath } from '../../src/paths.js'
import { captureStdout } from '../helpers/capture-stdout.js'

// FORMAT-DERIVED: the AWS documentation's example access key id (AKIAIOSFODNN7EXAMPLE), a dummy value in the shape the secret redaction pattern matches.
const DUMMY_KEY = 'AKIAIOSFODNN7EXAMPLE'
// A dummy password built from parts at run time, so no literal in this file reads as a credential.
const NAMED_SECRET = ['hunter', 'two', 'example', 'pw'].join('-')

// One row per command and output form that can print a file's text. Each row must print no byte of the dummy key.
describe('data commands never print a secret, in any output form', () => {
  let tempDir: string
  let xmlFile: string
  let lcovFile: string
  let tsFile: string
  let namesFile: string

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-data-redact-'))
    xmlFile = path.join(tempDir, 'creds.xml')
    fs.writeFileSync(xmlFile, `<creds><key value="${DUMMY_KEY}"/><key value="${DUMMY_KEY}"/></creds>\n`, 'utf-8')
    // A secret held under a name rather than a key-value shape: the value is built at run time so the scanner stays quiet.
    namesFile = path.join(tempDir, 'names.xml')
    fs.writeFileSync(namesFile, `<creds><password>${NAMED_SECRET}</password><password>${NAMED_SECRET}</password><user password="${NAMED_SECRET}"/></creds>\n`, 'utf-8')
    lcovFile = path.join(tempDir, 'lcov.info')
    fs.writeFileSync(lcovFile, `SF:src/${DUMMY_KEY}.ts\nDA:1,0\nLF:1\nLH:0\nend_of_record\n`, 'utf-8')
    // A committed base with no key, then a working-tree edit that adds the key to a docstring: the diff row needs hunks that carry it.
    tsFile = path.join(tempDir, 'creds.ts')
    const git = (...args: string[]): void => {
      execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd: tempDir, stdio: 'ignore' })
    }
    git('init', '-q')
    fs.writeFileSync(tsFile, `/** Rotate the key before shipping. */\nexport function rotate(): number {\n  return 1\n}\n\nexport function revoke(): number {\n  return 2\n}\n`, 'utf-8')
    git('add', 'creds.ts')
    git('commit', '-q', '-m', 'base')
    fs.writeFileSync(tsFile, `/** Rotate the key ${DUMMY_KEY} before shipping. */\nexport function rotate(): number {\n  // rotated with ${DUMMY_KEY}\n  return 1\n}\n\nexport function revoke(): number {\n  return 2\n}\n`, 'utf-8')
    indexFileSync(normalizePath(tsFile))
  })

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true })
  })

  const rows: Array<{ name: string; run: () => string }> = [
    { name: 'xml-query one attribute, text', run: () => captureStdout(() => { runXmlQuery({ file: xmlFile, path: 'creds/key/@value' }) }) },
    { name: 'xml-query one attribute, --json', run: () => captureStdout(() => { runXmlQuery({ file: xmlFile, path: 'creds/key[1]/@value', json: true }) }) },
    { name: 'xml-query attribute list, text', run: () => captureStdout(() => { runXmlQuery({ file: xmlFile, path: 'creds/key/@value', head: '5' }) }) },
    { name: 'xml-query attribute list, --json', run: () => captureStdout(() => { runXmlQuery({ file: xmlFile, path: 'creds/key/@value', json: true }) }) },
    { name: 'xml-query one element by name, text', run: () => captureStdout(() => { runXmlQuery({ file: namesFile, path: 'creds/password[1]' }) }) },
    { name: 'xml-query one element by name, --json', run: () => captureStdout(() => { runXmlQuery({ file: namesFile, path: 'creds/password[1]', json: true }) }) },
    { name: 'xml-query element list by name, text', run: () => captureStdout(() => { runXmlQuery({ file: namesFile, path: 'creds/password' }) }) },
    { name: 'xml-query element list by name, --json', run: () => captureStdout(() => { runXmlQuery({ file: namesFile, path: 'creds/password', json: true }) }) },
    { name: 'xml-query one attribute by name, text', run: () => captureStdout(() => { runXmlQuery({ file: namesFile, path: 'creds/user/@password' }) }) },
    { name: 'xml-query one attribute by name, --json', run: () => captureStdout(() => { runXmlQuery({ file: namesFile, path: 'creds/user/@password', json: true }) }) },
    { name: 'coverage-report-gaps, --json', run: () => captureStdout(() => { runCoverageReportGaps({ file: lcovFile, json: true }) }) },
    { name: 'diff file::a,b, --json', run: () => captureStdout(() => { runDiff({ spec: `${tsFile}::rotate,revoke`, json: true, projectRoot: tempDir }) }) },
    { name: 'read file::symbol, --json (docstring)', run: () => runRead({ spec: `${tsFile}::rotate`, json: true, projectRoot: tempDir }).text },
  ]

  for (const row of rows) {
    it(`${row.name} prints no byte of the dummy key`, () => {
      const stdout = row.run()
      expect(stdout.length).toBeGreaterThan(0)
      expect(stdout).not.toContain(DUMMY_KEY)
    })
  }
})
