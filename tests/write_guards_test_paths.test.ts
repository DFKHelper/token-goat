import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { describe, expect, it, vi } from 'vitest'

import type * as ConstantsModule from '../src/constants.js'
import type { HookEvent } from '../src/hook_registry.js'

const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-test-paths-'))

vi.mock('../src/constants.js', async (importOriginal) => {
  const actual = await importOriginal<typeof ConstantsModule>()
  return { ...actual, dataDir: () => DATA_DIR, configPath: () => path.join(DATA_DIR, 'config.toml') }
})

const { findWriteSafetyViolation } = await import('../src/write_guards.js')
const { preWriteRewriteHandler } = await import('../src/hooks_write.js')
const { makeHookEvent } = await import('./helpers/hook-event.js')
const { normalizePayload } = await import('../src/hooks_cli.js')

// Provenance: HAND-DERIVED. The folder and file names are the conventions of xUnit and MSTest projects (a project folder `Foo.Tests` or `FooTests`), Python (`tests.py`), vitest and jest (`vitest.setup.ts`, `jest.setup.js`, `setupTests.ts`) and the shared list in src/util.ts (`spec/`, `test_` prefix); the content lines are made-up values of the form the existing write-guard tests use.
const CREDENTIAL = 'const API_KEY = "mock-placeholder";\n'
const MOQ = 'var mockOrders = new Mock<IOrders>();\n'
const DECLARATION = 'const mockUsers = [1, 2]\n'

const TEST_PATHS = [
  'src/Orders.Tests/OrderServiceTests.cs',
  'src/OrdersTests/OrderServiceTests.cs',
  'C:\\work\\Orders.Tests\\OrderServiceTests.cs',
  'pkg/app/tests.py',
  'src/test-utils/api.ts',
  'src/spec/api.ts',
  'pkg/test_api.py',
  'vitest.setup.ts',
  'config/jest.setup.js',
  'src/setupTests.ts',
]
const PRODUCTION_PATHS = ['src/Contests/Entry.cs', 'src/Contests.cs', 'src/latests/api.ts', 'src/Orders/OrderService.cs', 'src/setup.ts', 'src/utils/api.ts']

describe('a test file of any language may hold mock data', () => {
  for (const file of TEST_PATHS) {
    it(`passes ${file}`, () => {
      expect(findWriteSafetyViolation(file, MOQ), file).toBeNull()
      expect(findWriteSafetyViolation(file, CREDENTIAL), file).toBeNull()
    })
  }
  for (const file of PRODUCTION_PATHS) {
    it(`still refuses ${file}`, () => {
      expect(findWriteSafetyViolation(file, MOQ), file).toMatchObject({ rule: 'mock-data-leak' })
      expect(findWriteSafetyViolation(file, CREDENTIAL), file).toMatchObject({ rule: 'mock-data-leak' })
    })
  }
})

const claudeWrite = (file: string, content: string): HookEvent =>
  makeHookEvent({ eventName: 'pre_tool_use', toolName: 'Write', toolInput: { file_path: file, content }, sessionId: 'test' })

function copilotCreate(file: string, content: string): HookEvent {
  const wire = normalizePayload({ tool_name: 'create', tool_input: { path: file, file_text: content } }, 'copilot_cli') as { tool_name: string; tool_input: Record<string, unknown> }
  return makeHookEvent({ eventName: 'pre_tool_use', toolName: wire.tool_name, toolInput: wire.tool_input, sessionId: 'test' })
}

describe('a mock credential or declaration in ordinary source is refused once and an identical retry passes', () => {
  const hosts: Array<[string, (file: string, content: string) => HookEvent]> = [['Claude Code', claudeWrite], ['Copilot CLI', copilotCreate]]
  for (const [host, build] of hosts) {
    for (const [what, content] of [['credential', CREDENTIAL], ['declaration', DECLARATION]] as const) {
      it(`${host}: ${what}`, async () => {
        const file = path.join(DATA_DIR, `${host.replace(' ', '')}-${what}.ts`)
        const first = await preWriteRewriteHandler(build(file, content))
        expect(first.hookType).toBe('deny')
        if (first.hookType === 'deny') expect(first.message).toContain('an identical retry of this write passes')
        expect((await preWriteRewriteHandler(build(file, content))).hookType).toBe('pass')
        expect((await preWriteRewriteHandler(build(file, `${content}// changed\n`))).hookType).toBe('deny')
      })
    }
  }
})
