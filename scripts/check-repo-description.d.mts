export interface DescriptionFigures {
  readonly readmeFilters: number
  readonly descriptionFilters?: number
  readonly descriptionOcr?: number
  readonly shippedOcr: number
}
export function readmeFilterCount(readme: string): number
export function findMismatches(figures: DescriptionFigures): string[]
