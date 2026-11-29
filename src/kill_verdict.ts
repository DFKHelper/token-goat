/** The one place that turns what a kill path learned about a pid into the single outcome the report states. Pure and import-free: it sits on the hook eager path, so it reads no process table and signals nothing. */

/** Who a pid is right now: this install's process, another program that reused the number, a process that has exited, or unproven because the query failed or the system hid its command line. */
export type Identity = 'ours' | 'reused' | 'exited' | 'unknown'

/** What happened to one pid: ended ('retired'), still alive after every signal ('survivor'), left unsignalled for the deadline ('notTried'), unprovable ('unconfirmed'), proven another program ('notOurs'), or gone before any signal ('skippedGone'). */
export type KillOutcome = 'retired' | 'survivor' | 'notTried' | 'unconfirmed' | 'notOurs' | 'skippedGone'

export interface KillFacts {
  /** Whether a signal was sent to this pid. */
  readonly signalled: boolean
  /** Whether the total deadline had passed when this pid's turn came, so it was not signalled. */
  readonly deadlinePassed: boolean
  /** The latest identity reading taken for this pid; 'ours' when none was needed. */
  readonly latest: Identity
  /** Whether the pid still ran once every wait had finished. */
  readonly aliveAfter: boolean
}

/** The one outcome of a pid. A signalled pid that is gone is retired unless a later reading proved another program; one still running is a survivor unless it is proven another program or unprovable. An unsignalled pid is never retired, and an unsignalled 'ours' (which no caller produces) fails to 'notTried', the outcome that reports it as left running. */
export function decideOutcome(facts: KillFacts): KillOutcome {
  if (facts.signalled) {
    if (facts.latest === 'reused') return 'notOurs'
    if (!facts.aliveAfter) return 'retired'
    return facts.latest === 'unknown' ? 'unconfirmed' : 'survivor'
  }
  if (facts.deadlinePassed) return 'notTried'
  switch (facts.latest) {
    case 'unknown':
      return 'unconfirmed'
    case 'reused':
      return 'notOurs'
    case 'exited':
      return 'skippedGone'
    case 'ours':
      return 'notTried'
  }
}
