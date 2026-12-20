import fs from 'node:fs'

/** True when /proc/<pid>/environ carries `token`. A pid that exits between the /proc readdir and the open fails with ESRCH (or ENOENT), and an unreadable one with EACCES or EPERM; none of them can be shown to carry the token, so each counts as not carrying it. */
export function environCarries(
  pid: number,
  token: string,
  readFile: (file: string) => string = (file) => fs.readFileSync(file, 'utf8'),
): boolean {
  try {
    return readFile(`/proc/${pid}/environ`).split('\0').includes(token)
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    if (code === 'ENOENT' || code === 'ESRCH' || code === 'EACCES' || code === 'EPERM') return false
    throw err
  }
}
