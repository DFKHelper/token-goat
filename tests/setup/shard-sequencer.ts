import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { BaseSequencer, type TestSpecification } from 'vitest/node'

// Refresh the neighbour table from CI logs: node scripts/test-durations.mjs --shard-table tests/setup/shard-seconds.json <linux|win32|darwin> <log...> Weight of a file the table does not list; under one second, so every listed file outweighs it.
export const DEFAULT_SECONDS = 0.5
export const SECONDS_TABLE_PATH = fileURLToPath(new URL('./shard-seconds.json', import.meta.url))

export interface SecondsTable {
  seconds: ReadonlyMap<string, number>
  problem: string | null
}

export function loadSeconds(file: string, platform: string): SecondsTable {
  const damaged = (problem: string): SecondsTable => ({ seconds: new Map(), problem })
  let raw: unknown
  try {
    raw = JSON.parse(readFileSync(file, 'utf8'))
  } catch (error) {
    return damaged(`cannot read ${file}: ${error instanceof Error ? error.message : String(error)}`)
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return damaged(`${file} is not a JSON object`)
  const set: unknown = new Map<string, unknown>(Object.entries(raw)).get(platform)
  if (set === undefined) return { seconds: new Map(), problem: null }
  if (typeof set !== 'object' || set === null || Array.isArray(set)) return damaged(`${file}: ${platform} is not an object`)
  const seconds = new Map<string, number>()
  for (const [name, value] of Object.entries(set)) {
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 1) return damaged(`${file}: ${name} is not a number of at least 1 s`)
    seconds.set(name, value)
  }
  return { seconds, problem: null }
}

export function relativeName(root: string, moduleId: string): string {
  return path.relative(root, moduleId).split(path.sep).join('/')
}

function byCodeUnit(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

// Longest first, each file into the lightest shard (ties to the lower index); equal weights go in path order.
export function assignShards(names: readonly string[], seconds: ReadonlyMap<string, number>, count: number): Map<string, number> {
  const weight = (name: string): number => seconds.get(name) ?? DEFAULT_SECONDS
  const longestFirst = [...names].sort((a, b) => weight(b) - weight(a) || byCodeUnit(a, b))
  const loads = Array.from({ length: count }, () => 0)
  const shardOf = new Map<string, number>()
  for (const name of longestFirst) {
    let lightest = 0
    for (let i = 1; i < count; i++) if (loads[i] < loads[lightest]) lightest = i
    loads[lightest] += weight(name)
    shardOf.set(name, lightest)
  }
  return shardOf
}

// index is 1-based, as vitest's --shard=N/M and config.shard are.
export function specsForShard<T extends { moduleId: string }>(specs: readonly T[], root: string, index: number, count: number, seconds: ReadonlyMap<string, number>): T[] {
  if (!Number.isInteger(count) || count < 1 || !Number.isInteger(index) || index < 1 || index > count) {
    throw new RangeError(`shard ${index} of ${count} is outside 1..count`)
  }
  const names = specs.map((spec) => relativeName(root, spec.moduleId))
  const shardOf = assignShards(names, seconds, count)
  return specs.filter((_, i) => shardOf.get(names[i]) === index - 1)
}

export class MeasuredSequencer extends BaseSequencer {
  override async shard(files: TestSpecification[]): Promise<TestSpecification[]> {
    const { root, shard } = this.ctx.config
    if (!shard) return files
    const table = loadSeconds(SECONDS_TABLE_PATH, process.platform)
    if (table.problem !== null) console.warn(`shard split uses the default seconds: ${table.problem}`)
    return specsForShard(files, root, shard.index, shard.count, table.seconds)
  }
}
