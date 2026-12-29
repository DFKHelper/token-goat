import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import { execFileSync } from 'node:child_process'
import * as path from 'node:path'
import { runHtmlOutline, runJsonOutline, runJsonQuery, runXmlOutline, runXmlQuery, runYamlOutline, runYamlQuery } from '../../src/read_structured_data.js'
import { runCoverageReportGaps } from '../../src/read_inspect.js'
import { runDiff } from '../../src/read_git.js'
import { runRead } from '../../src/read_commands.js'
import { cmdMcpOutput } from '../../src/cli_cached_output.js'
import { indexFileSync } from '../../src/parser.js'
import { normalizePath } from '../../src/paths.js'
import { captureStdout } from '../helpers/capture-stdout.js'

// FORMAT-DERIVED: the AWS documentation's example access key id (AKIAIOSFODNN7EXAMPLE), a dummy value in the shape the secret redaction pattern matches.
const DUMMY_KEY = 'AKIAIOSFODNN7EXAMPLE'
// A dummy password built from parts at run time, so no literal in this file reads as a credential.
const NAMED_SECRET = ['hunter', 'two', 'example', 'pw'].join('-')
// One dummy per redaction line of redactXmlNodeSecrets, so removing a line leaks exactly its own value.
const ATTR_SECRET = ['attr', 'held', 'example', 'pw'].join('-')
const CHILD_SECRET = ['child', 'held', 'example', 'pw'].join('-')
const MIXED_SECRET = ['mixed', 'held', 'example', 'pw'].join('-')
// One dummy for the json, yaml and html files the lone-value query and outline rows read.
const DOC_SECRET = ['doc', 'held', 'example', 'pw'].join('-')

// One row per command and output form that can print a file's text. Each row must print no byte of the dummy key.
describe('data commands never print a secret, in any output form', () => {
  let tempDir: string
  let xmlFile: string
  let lcovFile: string
  let tsFile: string
  let namesFile: string
  let shapesFile: string
  let jsonFile: string
  let yamlFile: string
  let htmlFile: string
  let mcpFile: string

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-data-redact-'))
    // HAND-DERIVED: a database config with one password under a named table and one under each row of a table list; the value is a made-up one.
    mcpFile = path.join(tempDir, 'mcp.json')
    fs.writeFileSync(mcpFile, JSON.stringify({ connection: { host: 'db.internal.example', password: DOC_SECRET }, tables: [{ name: 'alpha', password: DOC_SECRET }, { name: 'beta', password: DOC_SECRET }] }), 'utf-8')
    xmlFile = path.join(tempDir, 'creds.xml')
    fs.writeFileSync(xmlFile, `<creds><key value="${DUMMY_KEY}"/><key value="${DUMMY_KEY}"/></creds>\n`, 'utf-8')
    // A secret held under a name rather than a key-value shape: the value is built at run time so the scanner stays quiet.
    namesFile = path.join(tempDir, 'names.xml')
    fs.writeFileSync(namesFile, `<creds><password>${NAMED_SECRET}</password><password>${NAMED_SECRET}</password><user password="${NAMED_SECRET}"/></creds>\n`, 'utf-8')
    // A user element holding a password attribute, a wrapper whose child element is a password, and a password element mixing text with a child element.
    shapesFile = path.join(tempDir, 'shapes.xml')
    fs.writeFileSync(shapesFile, `<creds><user password="${ATTR_SECRET}"/><wrap><password>${CHILD_SECRET}</password></wrap><password><i>x</i>${MIXED_SECRET}</password></creds>\n`, 'utf-8')
    jsonFile = path.join(tempDir, 'doc.json')
    fs.writeFileSync(jsonFile, JSON.stringify({ a: { password: DOC_SECRET, list: [DOC_SECRET, 1] } }), 'utf-8')
    yamlFile = path.join(tempDir, 'doc.yaml')
    fs.writeFileSync(yamlFile, `a:\n  password: ${DOC_SECRET}\n  list: [${DOC_SECRET}, 1]\n`, 'utf-8')
    htmlFile = path.join(tempDir, 'doc.html')
    fs.writeFileSync(htmlFile, `<html><head><title>password: ${DOC_SECRET}</title></head><body><h1>password: ${DOC_SECRET}</h1><form method="post" action="/go?password=${DOC_SECRET}"><input name="x"></form></body></html>`, 'utf-8')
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

  const rows: Array<{ name: string; run: () => string; secret?: string }> = [
    { name: 'xml-query one attribute, text', run: () => captureStdout(() => { runXmlQuery({ file: xmlFile, path: 'creds/key/@value' }) }) },
    { name: 'xml-query one attribute, --json', run: () => captureStdout(() => { runXmlQuery({ file: xmlFile, path: 'creds/key[1]/@value', json: true }) }) },
    { name: 'xml-query attribute list, text', run: () => captureStdout(() => { runXmlQuery({ file: xmlFile, path: 'creds/key/@value', head: '5' }) }) },
    { name: 'xml-query attribute list, --json', run: () => captureStdout(() => { runXmlQuery({ file: xmlFile, path: 'creds/key/@value', json: true }) }) },
    { name: 'xml-query one element by name, text', run: () => captureStdout(() => { runXmlQuery({ file: namesFile, path: 'creds/password[1]' }) }), secret: NAMED_SECRET },
    { name: 'xml-query one element by name, --json', run: () => captureStdout(() => { runXmlQuery({ file: namesFile, path: 'creds/password[1]', json: true }) }), secret: NAMED_SECRET },
    { name: 'xml-query element list by name, text', run: () => captureStdout(() => { runXmlQuery({ file: namesFile, path: 'creds/password' }) }), secret: NAMED_SECRET },
    { name: 'xml-query element list by name, --json', run: () => captureStdout(() => { runXmlQuery({ file: namesFile, path: 'creds/password', json: true }) }), secret: NAMED_SECRET },
    { name: 'xml-query one attribute by name, text', run: () => captureStdout(() => { runXmlQuery({ file: namesFile, path: 'creds/user/@password' }) }), secret: NAMED_SECRET },
    { name: 'xml-query one attribute by name, --json', run: () => captureStdout(() => { runXmlQuery({ file: namesFile, path: 'creds/user/@password', json: true }) }), secret: NAMED_SECRET },
    { name: 'xml-query element holding an attribute secret, text', run: () => captureStdout(() => { runXmlQuery({ file: shapesFile, path: 'creds/user' }) }), secret: ATTR_SECRET },
    { name: 'xml-query element holding an attribute secret, --json', run: () => captureStdout(() => { runXmlQuery({ file: shapesFile, path: 'creds/user', json: true }) }), secret: ATTR_SECRET },
    { name: 'xml-query wrapper holding a child secret, text', run: () => captureStdout(() => { runXmlQuery({ file: shapesFile, path: 'creds/wrap' }) }), secret: CHILD_SECRET },
    { name: 'xml-query wrapper holding a child secret, --json', run: () => captureStdout(() => { runXmlQuery({ file: shapesFile, path: 'creds/wrap', json: true }) }), secret: CHILD_SECRET },
    { name: 'xml-query mixed content secret, text', run: () => captureStdout(() => { runXmlQuery({ file: shapesFile, path: 'creds/password' }) }), secret: MIXED_SECRET },
    { name: 'xml-query mixed content secret, --json', run: () => captureStdout(() => { runXmlQuery({ file: shapesFile, path: 'creds/password', json: true }) }), secret: MIXED_SECRET },
    { name: 'json-query one value by key name, text', run: () => captureStdout(() => { runJsonQuery({ file: jsonFile, path: 'a.password' }) }), secret: DOC_SECRET },
    { name: 'json-query one value by key name, --json', run: () => captureStdout(() => { runJsonQuery({ file: jsonFile, path: 'a.password', json: true }) }), secret: DOC_SECRET },
    { name: 'mcp-output --file --json-query one value by key name, text', run: () => captureStdout(() => { cmdMcpOutput(undefined, { file: mcpFile, jsonQuery: 'connection.password' }) }), secret: DOC_SECRET },
    { name: 'mcp-output --file --json-query one value by key name, --json', run: () => captureStdout(() => { cmdMcpOutput(undefined, { file: mcpFile, jsonQuery: 'connection.password', json: true }) }), secret: DOC_SECRET },
    { name: 'mcp-output --file --json-query one table, text', run: () => captureStdout(() => { cmdMcpOutput(undefined, { file: mcpFile, jsonQuery: 'connection' }) }), secret: DOC_SECRET },
    { name: 'mcp-output --file --json-query one table, --json', run: () => captureStdout(() => { cmdMcpOutput(undefined, { file: mcpFile, jsonQuery: 'connection', json: true }) }), secret: DOC_SECRET },
    { name: 'mcp-output --file --json-query a wildcard over tables, text', run: () => captureStdout(() => { cmdMcpOutput(undefined, { file: mcpFile, jsonQuery: 'tables[*]' }) }), secret: DOC_SECRET },
    { name: 'mcp-output --file --json-query a wildcard over tables, --json', run: () => captureStdout(() => { cmdMcpOutput(undefined, { file: mcpFile, jsonQuery: 'tables[*]', json: true }) }), secret: DOC_SECRET },
    { name: 'mcp-output --file --json-query a wildcard over password keys, text', run: () => captureStdout(() => { cmdMcpOutput(undefined, { file: mcpFile, jsonQuery: 'tables[*].password' }) }), secret: DOC_SECRET },
    { name: 'mcp-output --file --json-query a wildcard over password keys, --json', run: () => captureStdout(() => { cmdMcpOutput(undefined, { file: mcpFile, jsonQuery: 'tables[*].password', json: true }) }), secret: DOC_SECRET },
    { name: 'yaml-query one value by key name, text', run: () => captureStdout(() => { runYamlQuery({ file: yamlFile, path: 'a.password' }) }), secret: DOC_SECRET },
    { name: 'yaml-query one value by key name, --json', run: () => captureStdout(() => { runYamlQuery({ file: yamlFile, path: 'a.password', json: true }) }), secret: DOC_SECRET },
    { name: 'json-outline, text', run: () => captureStdout(() => { runJsonOutline({ file: jsonFile }) }), secret: DOC_SECRET },
    { name: 'json-outline, --json', run: () => captureStdout(() => { runJsonOutline({ file: jsonFile, json: true }) }), secret: DOC_SECRET },
    { name: 'yaml-outline, text', run: () => captureStdout(() => { runYamlOutline({ file: yamlFile }) }), secret: DOC_SECRET },
    { name: 'yaml-outline, --json', run: () => captureStdout(() => { runYamlOutline({ file: yamlFile, json: true }) }), secret: DOC_SECRET },
    { name: 'xml-outline attribute by name, text', run: () => captureStdout(() => { runXmlOutline({ file: shapesFile }) }), secret: ATTR_SECRET },
    { name: 'xml-outline attribute by name, --json', run: () => captureStdout(() => { runXmlOutline({ file: shapesFile, json: true }) }), secret: ATTR_SECRET },
    { name: 'html-outline title, heading and form action, text', run: () => captureStdout(() => { runHtmlOutline({ file: htmlFile }) }), secret: DOC_SECRET },
    { name: 'html-outline title, heading and form action, --json', run: () => captureStdout(() => { runHtmlOutline({ file: htmlFile, json: true }) }), secret: DOC_SECRET },
    { name: 'coverage-report-gaps, --json', run: () => captureStdout(() => { runCoverageReportGaps({ file: lcovFile, json: true }) }) },
    { name: 'diff file::a,b, --json', run: () => captureStdout(() => { runDiff({ spec: `${tsFile}::rotate,revoke`, json: true, projectRoot: tempDir }) }) },
    { name: 'read file::symbol, --json (docstring)', run: () => runRead({ spec: `${tsFile}::rotate`, json: true, projectRoot: tempDir }).text },
  ]

  it('mcp-output --file --json-query keeps the exact output of a harmless key', () => {
    expect(captureStdout(() => { cmdMcpOutput(undefined, { file: mcpFile, jsonQuery: 'connection.host' }) })).toContain('db.internal.example')
    expect(captureStdout(() => { cmdMcpOutput(undefined, { file: mcpFile, jsonQuery: 'tables[*].name', json: true }) })).toContain('"alpha"')
  })

  for (const row of rows) {
    it(`${row.name} prints no byte of its dummy secret`, () => {
      const stdout = row.run()
      expect(stdout.length).toBeGreaterThan(0)
      expect(stdout).not.toContain(row.secret ?? DUMMY_KEY)
    })
  }
})
