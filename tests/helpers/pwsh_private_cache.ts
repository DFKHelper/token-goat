import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

// Runs `use` with an environment whose XDG_CACHE_HOME names a folder no other pwsh uses, and removes the folder afterwards. pwsh keeps its .NET start-up profile (StartupProfileData-NonInteractive) in that folder and rewrites it at exit without a lock, so two pwsh that share one folder and end together can leave a file the next pwsh start aborts on (FileLoadException, SIGABRT), and every later start of the same home keeps aborting. Windows pwsh keeps no such file there, so the variable is harmless on that platform.
export async function withPrivateCache<T>(use: (env: NodeJS.ProcessEnv) => Promise<T>): Promise<T> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-pwsh-cache-'))
  try {
    return await use({ ...process.env, XDG_CACHE_HOME: dir })
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
}
