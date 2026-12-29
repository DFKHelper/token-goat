/** The event and `--harness` value of a direct `token-goat hook <event> [--harness <name>]` call, or `undefined` for any other argument shape. */
export function parseDirectHookArgv(argv: readonly string[]): { event: string; harness?: string } | undefined {
  if (argv[2] !== 'hook' || argv[3] === undefined || argv[3].startsWith('-')) return undefined
  const rest = argv.slice(4)
  if (rest.length === 0) return { event: argv[3] }
  if (rest.length === 2 && rest[0] === '--harness' && rest[1] !== undefined && !rest[1].startsWith('-')) return { event: argv[3], harness: rest[1] }
  if (rest.length === 1 && rest[0] !== undefined && rest[0].startsWith('--harness=') && rest[0].length > '--harness='.length) return { event: argv[3], harness: rest[0].slice('--harness='.length) }
  return undefined
}
