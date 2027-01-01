export function decidePublishCiGate(input: { repo: string; sha: string; api: (path: string) => string }): { ci_green: boolean; reason: string }
