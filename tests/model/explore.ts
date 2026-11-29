/** A breadth-first search over every interleaving of a state machine, to a depth bound, with visited-state hashing. No dependency and no framework: a model supplies its start, its successors, a key that names a state, and the invariants every reachable state must satisfy. The first violation found is the shortest, because the search is breadth-first. */

export interface ExploreModel<S> {
  readonly initial: S
  readonly key: (s: S) => string
  readonly successors: (s: S) => ReadonlyArray<{ readonly label: string; readonly next: S }>
  readonly invariants: ReadonlyArray<{ readonly id: string; readonly check: (s: S) => string | null }>
}

export interface Violation {
  readonly invariant: string
  readonly reason: string
  /** One line per step from the initial state to the violating state, numbered. */
  readonly trace: readonly string[]
}

export interface ExploreResult {
  /** Distinct states reached, the violating one included. */
  readonly states: number
  /** The deepest level the search expanded. */
  readonly depth: number
  /** True when the search ran out of new states before the depth bound: every reachable state was seen, none cut off. */
  readonly exhaustive: boolean
  readonly violation: Violation | null
}

export function explore<S>(model: ExploreModel<S>, maxDepth: number): ExploreResult {
  const states: S[] = [model.initial]
  const parent: number[] = [-1]
  const via: string[] = ['']
  const seen = new Set<string>([model.key(model.initial)])

  const traceTo = (index: number): string[] => {
    const labels: string[] = []
    for (let i = index; parent[i]! >= 0; i = parent[i]!) labels.push(via[i]!)
    return labels.reverse().map((label, n) => `${n + 1}. ${label}`)
  }
  const violationAt = (index: number): Violation | null => {
    for (const inv of model.invariants) {
      const reason = inv.check(states[index]!)
      if (reason !== null) return { invariant: inv.id, reason, trace: traceTo(index) }
    }
    return null
  }

  const first = violationAt(0)
  if (first !== null) return { states: 1, depth: 0, exhaustive: false, violation: first }

  let frontier = [0]
  let depth = 0
  while (frontier.length > 0 && depth < maxDepth) {
    const next: number[] = []
    for (const index of frontier) {
      for (const step of model.successors(states[index]!)) {
        const k = model.key(step.next)
        if (seen.has(k)) continue
        seen.add(k)
        states.push(step.next)
        parent.push(index)
        via.push(step.label)
        const at = states.length - 1
        const v = violationAt(at)
        if (v !== null) return { states: states.length, depth: depth + 1, exhaustive: false, violation: v }
        next.push(at)
      }
    }
    frontier = next
    if (next.length > 0) depth++
  }
  return { states: states.length, depth, exhaustive: frontier.length === 0, violation: null }
}
