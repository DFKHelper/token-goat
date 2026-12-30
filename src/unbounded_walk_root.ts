/** Filesystem root and home-folder spellings, split out of unbounded_walk_words.ts so the write guard can judge a delete without loading the walk scanner. */

/** True for a filesystem root or the home directory as a start path. A wildcard directly under a drive root (`C:\*.log`) counts when `glob` is set, because `dir /s` and `findstr /s` take it as a search spec. A lone `/x` is a Windows option, not an MSYS drive root, when `winOptions` is set. */
export function isRoot(spelled: string, glob = false, winOptions = false): boolean {
  if (winOptions && /^\/[A-Za-z]$/.test(spelled)) return false
  const text = spelled.replace(PS_PROVIDER, '')
  return isRootSpelling(text, glob) || (hasDotSegment(text) && isRootAfterDots(text, glob))
}

// A PowerShell provider prefix names the same path: Windows PowerShell 5.1 listed C:\ for `Get-ChildItem FileSystem::C:\` (94506acf0).
const PS_PROVIDER = /^(?:Microsoft\.PowerShell\.Core[\\/])?FileSystem::/i

const hasDotSegment = (text: string): boolean => /(^|[\\/])\.\.?([\\/]|$)/.test(text)

const HOME_NAMES =
  String.raw`~[A-Za-z0-9_.-]*|~[+]|\$\{?HOME\}?|\$(?:env:)?(?:USERPROFILE|HOME)|%USERPROFILE%|` +
  String.raw`%HOME(?:DRIVE|PATH)%(?:%HOMEPATH%)?|\$(?:env:)?HOME(?:DRIVE|PATH)(?:\$(?:env:)?HOMEPATH)?`
const HOME_PREFIX = HOME_NAMES + String.raw`|[A-Za-z]:`
// A glob in the first segment under `/` or a home path stands for every entry there (`/*/`, `/[!.]*`, `~/*`); under a drive it is a root only when it can name nothing but directories (`C:/*/`, `/c/*/`).
const GLOB_SEGMENT = String.raw`[^\\/*?[]*[*?[][^\\/]*`
const GLOB_UNDER_ROOT = new RegExp(String.raw`^(?![\\/]{2}[?.][\\/])(?:/+|(?:${HOME_NAMES})[\\/]+)${GLOB_SEGMENT}(?:[\\/].*)?$`, 'i')
const GLOB_DIR_UNDER_DRIVE = new RegExp(
  String.raw`^(?:/(?:mnt|cygdrive)/+[A-Za-z]|/[A-Za-z]|[A-Za-z]:)[\\/]+${GLOB_SEGMENT}[\\/].*$`,
  'i',
)
const DOTTED_PATH = new RegExp(String.raw`^(?:(/)(.*)|(${HOME_PREFIX})(?:[\\/](.*))?)$`, 'i')

/** A path naming a root once `.` and `..` are resolved (`/.`, `/usr/..`, `~/..`); `..` above home counts. */
function isRootAfterDots(text: string, glob: boolean): boolean {
  const m = DOTTED_PATH.exec(text)
  if (m === null) return false
  const prefix = m[1] ?? m[3]!
  const kept: string[] = []
  for (const part of (m[2] ?? m[4] ?? '').split(/[\\/]+/)) {
    if (part === '' || part === '.') continue
    if (part !== '..') kept.push(part)
    else if (kept.length > 0) kept.pop()
    else if (prefix !== '/' && !/^[A-Za-z]:$/.test(prefix)) return true
  }
  return isRootSpelling(prefix === '/' ? '/' + kept.join('/') : prefix + '/' + kept.join('/'), glob)
}

function isRootSpelling(text: string, glob: boolean): boolean {
  if (/^\/+\*?$/.test(text) || /^\/[A-Za-z]\/*$/.test(text)) return true
  if (/^\/(mnt|cygdrive)\/+[A-Za-z]\/*$/i.test(text)) return true
  // `/mnt` and `/cygdrive` hold every drive; a UNC share and `//?/C:/` name a volume; `C:.` is a drive dir.
  if (/^\/(mnt|cygdrive)\/*$/i.test(text) || /^[\\/]{2}[?.][\\/]+[A-Za-z]:[\\/]*$/.test(text)) return true
  if (/^[\\/]{2}[^\\/?.][^\\/]*[\\/]+[^\\/]+[\\/]*$/.test(text) || /^[A-Za-z]:(\.{1,2})?[\\/]*$/.test(text)) {
    return true
  }
  // `/proc/<pid>/root` is the root itself, `//?/UNC/host/share` a share, `/mnt/wsl` and `/Volumes` mounts.
  if (/^\/proc\/+(self|thread-self|[0-9]+)\/+root\/*$/i.test(text)) return true
  if (/^\/mnt\/+wsl\/*$/i.test(text)) return true
  if (/^\/Volumes(\/+[^/]+)?\/*$/i.test(text)) return true
  // `/home` and `/Users` (also under a drive) hold every user's home directory.
  if (/^\/+(home|Users)\/*$/i.test(text)) return true
  const drive = String.raw`^(?:[A-Za-z]:|\/(?:mnt|cygdrive)\/+[A-Za-z]|\/[A-Za-z])`
  if (new RegExp(drive + String.raw`[\\/]+(home|Users)[\\/]*$`, 'i').test(text)) return true
  return /^[\\/]{2}[?.][\\/]+UNC[\\/]+[^\\/]+[\\/]+[^\\/]+[\\/]*$/i.test(text) || isHomeOrGlobRoot(text, glob)
}

function isHomeOrGlobRoot(text: string, glob: boolean): boolean {
  if (GLOB_UNDER_ROOT.test(text) || GLOB_DIR_UNDER_DRIVE.test(text)) return true
  // `~` is home and `~name` is that user's home, which the shell expands before the tool sees it.
  if (/^~[A-Za-z0-9_.-]*[\\/]*$/.test(text) || /^\$\{?HOME\}?[\\/]*$/.test(text)) return true
  if (/^\$(env:)?(USERPROFILE|HOME)[\\/]*$/i.test(text) || /^%USERPROFILE%[\\/]*$/i.test(text)) return true
  // The system drive, the profile path, and the two together.
  if (/^%HOME(DRIVE|PATH)%(%HOMEPATH%)?[\\/]*$/i.test(text)) return true
  if (/^\$(env:)?HOME(DRIVE|PATH)(\$(env:)?HOMEPATH)?[\\/]*$/i.test(text)) return true
  // A wildcard right after a UNC share is the share root as `C:\*.log` is the drive root.
  return glob && (/^[A-Za-z]:[\\/]+[^\\/*?]*[*?][^\\/]*$/.test(text) || /^[\\/]{2}[^\\/?.][^\\/]*[\\/]+[^\\/*]+[\\/]+\*$/.test(text))
}
