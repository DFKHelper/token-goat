// A YAML file that uses local tags (`!Ref`, `!Sub`, `!GetAtt`, `!reference`, `!secret`) is read with the tag ignored and the value kept, for a scalar, a sequence and a mapping; a standard `!!` tag keeps its meaning and a value under a local tag is masked by its key name as an untagged one is. Provenance: FORMAT-DERIVED; the CloudFormation short forms from the AWS CloudFormation User Guide "Intrinsic function reference" (`!Ref`, `!Sub`, `!GetAtt`), GitLab's `!reference [job, script]` from its CI YAML docs, `!secret` from Home Assistant's secrets docs.
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { run } from '../src/cli.js'
import { runAdapter } from '../src/hook_adapters.js'
import { FILE_TYPE_THRESHOLDS } from '../src/hints/file_type_handler.js'
import { preReadHandler } from '../src/hooks_read.js'
import { relayInProcess } from '../src/relay.js'
import { makeHookEvent } from './helpers/hook-event.js'
import { spyOnWrite, type WriteSpy } from './setup/spy-stdio.js'

let dir: string
let out: string[]
let err: string[]
let outSpy: WriteSpy
let errSpy: WriteSpy

beforeEach(() => {
  dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-yaml-local-tag-')))
  out = []
  err = []
  outSpy = spyOnWrite(process.stdout, out)
  errSpy = spyOnWrite(process.stderr, err)
})

afterEach(() => {
  outSpy.mockRestore()
  errSpy.mockRestore()
  fs.rmSync(dir, { recursive: true, force: true })
})

async function runCli(args: string[]): Promise<number> {
  const prev = process.exitCode
  process.exitCode = 0
  try {
    await run(['node', 'token-goat', ...args])
    return Number(process.exitCode ?? 0)
  } finally {
    process.exitCode = prev
  }
}

function yamlFile(body: string, name = 'a.yaml'): string {
  const file = path.join(dir, name)
  fs.writeFileSync(file, body)
  return file
}

const CFN = [
  'AWSTemplateFormatVersion: "2010-09-09"',
  'Resources:',
  '  Bucket:',
  '    Type: AWS::S3::Bucket',
  '    Properties:',
  '      BucketName: !Sub "${AWS::StackName}-data"',
  '      Tags: !Ref TagList',
  '      Arn: !GetAtt [Other, Arn]',
  '      Policy: !Custom {mode: strict}',
  '      Joined: !Join',
  '        - "-"',
  '        - [a, b]',
  'Outputs:',
  '  Name:',
  '    Value: !Ref Bucket',
  '',
].join('\n')

describe('a YAML file with local tags', () => {
  it('yaml-outline lists the keys', async () => {
    const rc = await runCli(['yaml-outline', yamlFile(CFN)])
    expect(err.join('')).not.toContain('Failed to parse')
    expect(rc).toBe(0)
    expect(out.join('')).toContain('Resources')
  })

  it('yaml-query keeps a scalar, a sequence and a mapping under a tag', async () => {
    const file = yamlFile(CFN)
    expect(await runCli(['yaml-query', file, 'Resources.Bucket.Properties.BucketName'])).toBe(0)
    expect(out.join('')).toContain('${AWS::StackName}-data')
    out.length = 0
    expect(await runCli(['yaml-query', file, 'Resources.Bucket.Properties.Arn'])).toBe(0)
    expect(out.join('')).toContain('Other')
    out.length = 0
    expect(await runCli(['yaml-query', file, 'Resources.Bucket.Properties.Policy.mode'])).toBe(0)
    expect(out.join('')).toContain('strict')
    out.length = 0
    expect(await runCli(['yaml-query', file, 'Resources.Bucket.Properties.Tags'])).toBe(0)
    expect(out.join('')).toContain('TagList')
  })

  it('config-get reads a value under a tag and another key', async () => {
    const file = yamlFile(CFN)
    expect(await runCli(['config-get', file, 'Resources.Bucket.Properties.BucketName'])).toBe(0)
    expect(out.join('')).toContain('${AWS::StackName}-data')
    expect(err.join('')).not.toContain('Failed to parse')
  })

  it('keeps a standard tag meaning', async () => {
    const file = yamlFile('a: !!str 123\nb: !Ref x\n')
    expect(await runCli(['yaml-query', file, 'a', '--json'])).toBe(0)
    expect(out.join('')).toContain('"123"')
  })

  it('masks a value under a local tag by its key name as an untagged one', async () => {
    const tagged = yamlFile('db:\n  password: !secret hunter2-marker-value\n  token: !Sub "tok-${X}-marker-value"\n')
    const plain = yamlFile('db:\n  password: hunter2-marker-value\n  token: "tok-${X}-marker-value"\n', 'plain.yaml')
    const rows: string[] = []
    for (const key of ['db.password', 'db.token', 'db']) {
      for (const cmd of ['yaml-query', 'config-get']) {
        out.length = 0
        const taggedRc = await runCli([cmd, tagged, key])
        const taggedOut = out.join('')
        out.length = 0
        const plainRc = await runCli([cmd, plain, key])
        const plainOut = out.join('')
        expect(taggedRc).toBe(plainRc)
        expect(taggedOut).toBe(plainOut)
        expect(taggedOut).not.toContain('marker-value')
        rows.push(`${cmd} ${key}: ${taggedOut.trim()}`)
      }
    }
    expect(rows).toHaveLength(6)
  })

  it('a file that is broken YAML still fails', async () => {
    expect(await runCli(['yaml-query', yamlFile('a: !Ref [1, 2\nb: : :\n'), 'a'])).toBe(1)
  })
})

describe('the large YAML read hint on a file with local tags', () => {
  function bigTagged(): string {
    const filler = Array.from({ length: 700 }, (_, i) => `  Item${i}:\n    Value: !Sub "\${AWS::StackName}-${i}"\n    Ref: !Ref Item${Math.max(0, i - 1)}\n`).join('')
    return `Resources:\n${filler}`
  }

  it('names a yaml-outline that runs on it, for the Claude Code and the Copilot CLI payload', async () => {
    const body = bigTagged()
    expect(body.length).toBeGreaterThan(FILE_TYPE_THRESHOLDS.yaml)
    const file = yamlFile(body, 'stack.yaml')

    const claude = JSON.stringify(preReadHandler(makeHookEvent({ toolName: 'Read', toolInput: { file_path: file }, sessionId: 'yaml-tag-claude' })))
    expect(claude).toContain('yaml-outline')

    const input = JSON.stringify({ sessionId: 'yaml-tag-copilot', workingDirectory: dir, toolName: 'view', toolArgs: JSON.stringify({ path: file }) })
    const result = await runAdapter('copilot_cli', { event: 'preToolUse', input }, { early: () => 0, relay: (event, payload, harnessWaitMs) => relayInProcess(event, payload, harnessWaitMs) })
    expect(result.stdout).toContain('yaml-outline')

    expect(await runCli(['yaml-outline', file])).toBe(0)
    expect(err.join('')).not.toContain('Failed to parse')
    expect(out.join('')).toContain('Resources')
  })
})
