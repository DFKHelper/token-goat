/** The package version stamped into a native hook client at build time, read through its `--selftest`. */
import { spawnSync } from 'node:child_process'
import * as fs from 'node:fs'

const BUILD = /^(\d+)\.(\d+)\.(\d+)$/

/** What a client's `--selftest` said: null when it gave no answer (absent, timed out, failed, unparseable), else an answer whose `build` is undefined when it carried no plain x.y.z build. */
export type BuildAnswer = { readonly build: string | undefined } | null

/** Asks a binary for its build; null is no answer, which is not the same as an answer without a build. */
export function nativeBuildAnswer(bin: string): BuildAnswer {
  if (!fs.existsSync(bin)) return null
  const res = spawnSync(bin, ['--selftest'], {
    encoding: 'utf8',
    timeout: 5000,
    killSignal: 'SIGKILL',
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'ignore'],
  })
  if (res.error !== undefined || res.status !== 0) return null
  try {
    const build = (JSON.parse(res.stdout) as { build?: unknown }).build
    return { build: typeof build === 'string' && BUILD.test(build) ? build : undefined }
  } catch {
    return null
  }
}

/** The `build` a binary's `--selftest` reports; undefined if absent, unstamped, or not a plain x.y.z. */
export function nativeBuildStamp(bin: string): string | undefined {
  return nativeBuildAnswer(bin)?.build
}

/** Whether build `a` is strictly newer than build `b`, both plain x.y.z versions. */
export function newerBuild(a: string, b: string): boolean {
  const x = BUILD.exec(a)
  const y = BUILD.exec(b)
  if (x === null || y === null) return false
  for (let i = 1; i <= 3; i++) {
    const d = Number(x[i]) - Number(y[i])
    if (d !== 0) return d > 0
  }
  return false
}
