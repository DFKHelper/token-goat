// A pwsh that the .NET runtime aborts before it runs the command has told nothing about the command, so a row comparing exit codes may run that child again. Only that evidence counts: a death by a signal or exit 134 AND a .NET "Unhandled exception. System." report AND nothing of the command's own output before it. A wrong exit code or wrong output, a signal without that report, and a crash that follows output never count.
export const MAX_PWSH_RUNS = 3

const BANNER = 'An error has occurred that was not properly handled. Additional information is shown below. The PowerShell process will exit.'
const UNHANDLED = /Unhandled exception\. System\./

// Whatever came before the runtime's own report, with the report banner removed.
function outputBeforeReport(text: string): string | null {
  const at = text.search(UNHANDLED)
  if (at < 0) return null
  return text.slice(0, at).replace(BANNER, '').trim()
}

function crashLine(who: string, how: string, text: string): string {
  const first = text.slice(text.search(UNHANDLED)).split(/\r?\n/)[0] ?? ''
  return `${who}: pwsh was aborted by the .NET runtime (${how}) before it ran the command: ${first.slice(0, 160)}`
}

/** The crash line for a direct pwsh run that the .NET runtime aborted before the command ran, or null for any other end. */
export function directRuntimeCrash(r: { status: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string }): string | null {
  if (r.signal === null && r.status !== 134) return null
  if (outputBeforeReport(r.stderr) !== '') return null
  if (r.stdout.replace(BANNER, '').trim() !== '') return null
  return crashLine('direct run', r.signal ?? `exit ${r.status}`, r.stderr)
}

/** The crash line for a run through the wrapper, read only from its captured output: exit 134 (the wrapper's code for SIGABRT) and the runtime's report with nothing of the command before it. The wrapper folds the child's stderr into the text it delivers, so that is the only evidence it has. */
export function wrappedRuntimeCrash(code: number | null, captured: string): string | null {
  if (code !== 134) return null
  if (outputBeforeReport(captured) !== '') return null
  return crashLine('wrapped run', 'exit 134', captured)
}

/** Runs `attempt` until it ends without a runtime crash, at most MAX_PWSH_RUNS times, logging one line per crash; the last result is returned as it is, so a third crash fails the row with its text. */
export async function runPastRuntimeCrash<T>(attempt: () => Promise<T>, crash: (result: T) => string | null, log: (line: string) => void = (line) => console.warn(line)): Promise<T> {
  let result = await attempt()
  for (let run = 1; run < MAX_PWSH_RUNS; run++) {
    const line = crash(result)
    if (line === null) return result
    log(`${line} (run ${run} of ${MAX_PWSH_RUNS}, running it again)`)
    result = await attempt()
  }
  return result
}
