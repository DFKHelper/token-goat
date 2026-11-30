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
