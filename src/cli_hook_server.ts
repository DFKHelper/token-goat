/** `token-goat hook-server`: start, inspect and stop the resident hook servers in `hook_server.ts`. */
import { CliError, out, run } from './cli.js'
import { sweepServers } from './hook_client.js'
import { SERVER_SLOTS, touchMarker, type ServerStatus } from './hook_ipc.js'
import { displaySafeJson } from './paths.js'
import { formatAge } from './skill_cache.js'

export async function cmdHookServerRun(opts: { slot?: string }): Promise<void> {
  const slot = Number(opts.slot ?? '0')
  // Loaded here, not at module scope: it pulls in the whole hook graph, which only a server needs.
  const { runHookServer } = await import('./hook_server.js')
  try {
    await runHookServer(slot, (argv) => run(argv))
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e)
    // Started in the background with nowhere to print, so this is the only record `doctor` can show.
    touchMarker('failed', `slot ${slot}: ${message}`)
    throw new CliError(message)
  }
}

export function formatHookServerStatus(s: ServerStatus, now: number = Date.now()): string {
  // Shown only when a flush failed, so a healthy server's line is unchanged; the count is the one place a dropped stats row surfaces.
  const dropped = (s.statRowsDropped ?? 0) > 0 ? `, ${s.statRowsDropped} stats rows dropped` : ''
  return `slot ${s.slot}: pid ${s.pid}, v${s.version}, up ${formatAge(now - s.startedAt)}, served ${s.served}, errors ${s.errors}, idle ${formatAge(now - s.lastUsedAt)}${dropped}`
}

export async function cmdHookServerStatus(opts: { json?: boolean }): Promise<void> {
  const { replies, unanswered } = await sweepServers('status')
  const statuses = replies.flatMap(({ reply }) => (reply.ok && 'info' in reply ? [reply.info] : []))
  if (opts.json === true) {
    // The plain list stays the shape when every slot answered; a slot that did not turns it into an object that says so.
    out(displaySafeJson(unanswered === 0 ? statuses : { statuses, conclusive: false, unansweredSlots: unanswered }))
    if (unanswered > 0) reportUnansweredSlots(unanswered)
    return
  }
  if (statuses.length === 0 && unanswered === 0) {
    out('No hook server is running. The next hook call starts one.')
    return
  }
  for (const s of statuses) out(formatHookServerStatus(s))
  if (unanswered > 0) reportUnansweredSlots(unanswered)
}

/** Says on stderr how many slots did not answer and what to run next, and fails the command: a slot that did not answer may hide a live server, so "none is running" would be a guess. */
function reportUnansweredSlots(unanswered: number): never {
  throw new CliError(`${unanswered} of ${SERVER_SLOTS} hook server slots did not answer (busy for over 10 seconds or refusing the call), so a hook server may still be running; run \`token-goat hook-server status\` again in a moment, or \`token-goat doctor\`.`)
}

export async function cmdHookServerStop(): Promise<void> {
  const { replies: stopped, unanswered } = await sweepServers('stop')
  if (stopped.length > 0) out(`Stopped ${stopped.length} hook server${stopped.length === 1 ? '' : 's'}.`)
  else if (unanswered === 0) out('No hook server is running.')
  if (unanswered > 0) reportUnansweredSlots(unanswered)
}
