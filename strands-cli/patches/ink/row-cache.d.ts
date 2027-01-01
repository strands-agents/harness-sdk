export interface Cell {
  value: string
  columns: number
  width: number
  styles: readonly object[]
}

export function getCells(row: string): readonly Cell[]
export function cellsToString(row: readonly Cell[]): string
export function getRows(text: string): readonly string[]
export function getWidestRow(text: string): number
export function endFrame(): void
export function cachedRows(): number
