export interface DescriptionFigures {
  readonly readmeFilters: number
  readonly descriptionFilters?: number
  readonly descriptionOcr?: number
  readonly shippedOcr: number
}
export function readmeFilterCount(readme: string): number
export function findMismatches(figures: DescriptionFigures): string[]
export interface EndTreeRun {
  (command: string, args: readonly string[], options: object): { status: number | null; error?: { code?: string; message: string } }
}
export function endTree(
  child: { readonly pid?: number; kill(signal?: string): unknown },
  options?: { platform?: string; run?: EndTreeRun },
): string | null
export interface RepoView {
  readonly ok: boolean
  readonly stdout?: string
  readonly reason?: string
}
export function runGhRepoView(options?: {
  spawnImpl?: (command: string, args: readonly string[], options: object) => unknown
  endTreeImpl?: typeof endTree
}): Promise<RepoView>
export function main(options?: { viewRepo?: () => Promise<RepoView> }): Promise<number>
