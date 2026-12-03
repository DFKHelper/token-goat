/** The reasons a baseline entry may carry, and the checks the scan can make of a reason against the site it labels. A reason that names a category the site does not have fails the guard, so a label cannot stay true by being copied from a neighbour. */
import type { WaitSite } from './fixed_wait_sites.js'

export const FIXED_WAIT_REASON = 'fixed-wait: unreviewed'

/** poll: a loop or recursive retry that ends on the awaited event or a count, and sleeps between looks. failure-deadline: a clock that fires only when the event did not, to end a hang. modelled-stall: the test models a slow producer and waits on its own timer to do so. yield: a zero-delay turn of the event loop. self-test: a test of the sleep helper itself. */
export const LEGITIMATE_CATEGORIES = ['poll', 'failure-deadline', 'modelled-stall', 'yield', 'self-test'] as const
export type LegitimateCategory = (typeof LEGITIMATE_CATEGORIES)[number]

const MIN_WHY_LENGTH = 20
const LEGITIMATE_PREFIX = 'legitimate: '

export type ParsedReason = { readonly category: LegitimateCategory | 'fixed-wait'; readonly why: string } | { readonly problem: string }

/** Reads a baseline reason: exactly `fixed-wait: unreviewed`, or `legitimate: <category>: <why>` with a category from the fixed list and a why of at least 20 characters. */
export function parseReason(reason: string): ParsedReason {
  if (reason === FIXED_WAIT_REASON) return { category: 'fixed-wait', why: '' }
  if (!reason.startsWith(LEGITIMATE_PREFIX)) return { problem: `a reason is \`${LEGITIMATE_PREFIX}<category>: <why>\` or exactly \`${FIXED_WAIT_REASON}\`` }
  const rest = reason.slice(LEGITIMATE_PREFIX.length)
  const colon = rest.indexOf(': ')
  const category = colon < 0 ? rest : rest.slice(0, colon)
  const why = colon < 0 ? '' : rest.slice(colon + 2)
  if (!(LEGITIMATE_CATEGORIES as readonly string[]).includes(category)) return { problem: `category \`${category}\` is not one of ${LEGITIMATE_CATEGORIES.join(', ')}` }
  if (why.trim().length < MIN_WHY_LENGTH) return { problem: `the why after \`${category}:\` is shorter than ${MIN_WHY_LENGTH} characters` }
  return { category: category as LegitimateCategory, why }
}

/** What the scan can check mechanically of a site labelled `category`; null when the site has the shape the category claims. It checks shape and not intent: a pass here does not make the label true, a failure makes it false. */
export function categoryProblem(site: WaitSite, category: LegitimateCategory): string | null {
  switch (category) {
    case 'poll':
      if (site.loop === 'clock') return 'its loop ends on a clock comparison alone, so elapsed time decides when it stops: that is a deadline or a fixed wait, not a poll'
      if (site.loop === 'none') return 'it sits in no loop and no recursive retry, so nothing is polled'
      if (site.loop === 'open' && !site.loopHasExit) return 'its loop has no condition and no break, return or throw'
      return null
    case 'failure-deadline':
      if (site.timerCallbackSettles || site.raced || (site.loop === 'clock' && site.loopHasExit)) return null
      return 'a deadline ends a wait on the failure path: its timer callback must reject, throw, kill, clear an interval or settle a value, or it must race the event with Promise.race, or bound a loop that the event leaves with a break or return'
    case 'modelled-stall':
      if (site.loop !== 'none') return 'a modelled stall is one wait that stands in for a slow producer, and this one sits in a loop'
      if (site.delayMs === undefined || site.delayMs <= 0) return 'a modelled stall has a positive delay'
      return null
    case 'yield':
      return site.delayMs === 0 ? null : 'a yield has a delay of exactly 0'
    case 'self-test': {
      const callee = site.callee ?? ''
      if (site.kind !== 'sleep' || !site.enclosing.startsWith('it(')) return 'a self-test is a sleep helper called directly in a test body'
      return site.titles.some((t) => t.toLowerCase().includes(callee.toLowerCase())) ? null : `no test or suite title names the helper \`${callee}\` it tests`
    }
  }
}

/** Baseline entries whose keys differ only by the `#n` ordinal are one call text in one place; deleting one slides the next onto its ordinal, so they must agree on a category or a reason could land on the wrong site. */
export function ordinalGroupProblems(baseline: Readonly<Record<string, string>>): string[] {
  const categories = new Map<string, Set<string>>()
  for (const [key, reason] of Object.entries(baseline)) {
    const parsed = parseReason(reason)
    const group = key.replace(/#\d+$/, '')
    const set = categories.get(group) ?? new Set<string>()
    set.add('problem' in parsed ? 'invalid' : parsed.category)
    categories.set(group, set)
  }
  return [...categories].filter(([, set]) => set.size > 1).map(([group, set]) => `${group}: ${[...set].join(' and ')}`)
}
