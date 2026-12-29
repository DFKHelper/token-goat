export function parseArgs(argv: string[]): { files: string[]; maxWorkers: number; printEnv: boolean }
export function changedTestFiles(): string[]
export function makeLinkedTemp(): { real: string; link: string; holder: string; remove: () => void }
export function main(argv: string[]): Promise<number>
