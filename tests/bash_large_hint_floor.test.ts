/** The post hook's large-output hint stays quiet below 8 KB, so 4 to 8 KB of output is left stored and recallable instead of being told to compress. FIXTURE PROVENANCE: HAND-DERIVED. The bodies are repeated build lines sized from the byte floor, never read back off the hook. The PostToolUse payload shape is FORMAT-DERIVED from `src/hook_registry.ts::serializeOutput`. The piped command is what stops the pre hook wrapping the build for compression, so the hint is the only thing under test. */
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'

import { beforeEach, describe, expect, it } from 'vitest'

import { postBashHandler } from '../src/hooks_bash_post.js'
import { clearModuleCaches } from '../src/reset.js'
import type { HookOutput } from '../src/types.js'
import { makeHookEvent } from './helpers/hook-event.js'

const REPO = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')

function body(bytes: number): string {
  const lines: string[] = []
  for (let i = 0; Buffer.byteLength(lines.join('\n'), 'utf-8') < bytes; i++) lines.push(`   Compiling writer-part${i} v0.1.0`)
  return lines.join('\n')
}

async function post(output: string, sid: string, tail: number): Promise<string> {
  const command = `cargo build 2>&1 | tail -n ${tail}`
  const out: HookOutput = await postBashHandler(
    makeHookEvent({
      eventName: 'post_tool_use',
      toolName: 'Bash',
      toolInput: { command },
      sessionId: sid,
      raw: { cwd: REPO, tool_name: 'Bash', tool_input: { command }, tool_response: { stdout: output, exitCode: 0 } },
    }),
  )
  return JSON.stringify(out)
}

describe('the large-output hint floor', () => {
  beforeEach(() => clearModuleCaches())

  it('says nothing about 6 KB of output', async () => {
    expect(await post(body(6_000), 'hint-floor-a', 901)).not.toContain('KB uncompressed')
  })

  it('still fires past 8 KB, so the floor moved and the hint did not go away', async () => {
    expect(await post(body(9_000), 'hint-floor-b', 902)).toContain('KB uncompressed')
  })
})
