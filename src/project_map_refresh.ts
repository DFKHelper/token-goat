/** Worker side of the saved project-map briefing: answers the request files the hooks leave. Builds at most one map per drain cycle, and only for a root isProjectMapRoot accepts (never a home folder or a drive root). This module imports the map builder, so only the worker loads it. */

import * as fs from 'node:fs'
import * as path from 'node:path'
import { buildProjectMap, formatProjectMap } from './baseline.js'
import { globalDbPath } from './constants.js'
import { readRegularFileBounded } from './handle_stat.js'
import { isIndexEmptyForProject } from './index_health.js'
import {
  PROJECT_MAP_FRESH_MS,
  isProjectMapRoot,
  loadSavedProjectMap,
  projectMapCacheDir,
  projectMapKey,
  pruneSavedProjectMaps,
  writeSavedProjectMap,
} from './project_map_briefing.js'

const REQUEST_NAME = /^([0-9a-f]{32})\.request\.json$/
const REQUEST_MAX_AGE_MS = 60 * 60 * 1000
// limit: 16 requests kept, the oldest dropped; revisit-when more than 16 projects are opened within an hour.
const REQUEST_KEEP = 16
// limit: request files over 32 KiB are refused, a request is a root of up to 4096 characters plus three fields; revisit-when: a root longer than 8192 characters is accepted.
const REQUEST_MAX_BYTES = 32 * 1024

interface ProjectMapRequest {
  file: string
  root: string
  requestedAt: number
}

function removeFile(file: string): void {
  try {
    fs.rmSync(file, { force: true })
  } catch {
    // A stray empty directory at a request path: rmSync refuses it, rmdirSync removes it.
    try {
      fs.rmdirSync(file)
    } catch {
      // a file another writer holds is removed on a later cycle
    }
  }
}

/** A request is valid only when its root hashes to the key in its file name; anything else is dropped. */
function readRequest(file: string, key: string): ProjectMapRequest | undefined {
  try {
    const text = readRegularFileBounded(file, REQUEST_MAX_BYTES)
    if (text === undefined) return undefined
    const parsed = JSON.parse(text) as { v?: unknown; root?: unknown; requestedAt?: unknown }
    if (parsed.v !== 1 || typeof parsed.root !== 'string' || typeof parsed.requestedAt !== 'number' || !Number.isFinite(parsed.requestedAt)) {
      return undefined
    }
    if (projectMapKey(parsed.root) !== key) return undefined
    return { file, root: parsed.root, requestedAt: parsed.requestedAt }
  } catch {
    return undefined
  }
}

/** Builds the map the oldest kept request asks for, then returns whether a build ran. Its request is removed before the build so no later cycle builds it twice. */
export function servePendingProjectMapRequests(dataRoot: string, clockMs: () => number = Date.now): boolean {
  const dir = projectMapCacheDir(dataRoot)
  let names: string[]
  try {
    names = fs.readdirSync(dir)
  } catch {
    return false
  }
  const now = clockMs()
  const pending: ProjectMapRequest[] = []
  for (const name of names) {
    const key = REQUEST_NAME.exec(name)?.[1]
    if (key === undefined) continue
    const file = path.join(dir, name)
    const req = readRequest(file, key)
    if (req === undefined || now < req.requestedAt || now - req.requestedAt > REQUEST_MAX_AGE_MS) {
      removeFile(file)
      continue
    }
    pending.push(req)
  }
  pending.sort((a, b) => b.requestedAt - a.requestedAt)
  for (const dropped of pending.slice(REQUEST_KEEP)) removeFile(dropped.file)
  const kept = pending.slice(0, REQUEST_KEEP)
  const oldest = kept[kept.length - 1]
  if (oldest === undefined) return false
  pruneSavedProjectMaps(dataRoot, now)
  removeFile(oldest.file)
  if (!isProjectMapRoot(oldest.root)) return false
  const saved = loadSavedProjectMap(dataRoot, oldest.root)
  if (saved !== undefined && now - saved.createdAt >= 0 && now - saved.createdAt < PROJECT_MAP_FRESH_MS) return false
  const map = buildProjectMap(oldest.root, { compact: true })
  const text = formatProjectMap(map, map.compact)
  // A failed symbol read is not stored, so the next request builds the map again.
  if (map.topSymbolsFailed === true) return true
  // A map built while nothing of the project was indexed says to index it, which a subagent would still read for days after the run; the next request builds it again.
  if (isIndexEmptyForProject(globalDbPath(), map.rootDir)) return true
  writeSavedProjectMap(dataRoot, oldest.root, { createdAt: clockMs(), text })
  return true
}
