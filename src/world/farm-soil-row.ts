/** A block as every reader sees it: its name, whether it has no collision, whether it holds a liquid. */
export interface SoilRowBlock {
  readonly name: string;
  readonly open: boolean;
  readonly liquid: boolean;
}

/**
 * The row of a farm cell's soil (amendment a2 D3): the water's row W for the water cell and its four side cells; else
 * W - 1 when the block at W is open with no liquid and the block at W - 1 is soil (`isSoil`); else W. Null when a block
 * it needs is not loaded.
 */
export function soilRowOf(
  cell: { readonly x: number; readonly z: number },
  water: { readonly x: number; readonly y: number; readonly z: number },
  at: (y: number) => SoilRowBlock | null,
  isSoil: (name: string) => boolean,
): number | null {
  const row = water.y;
  if (Math.abs(cell.x - water.x) + Math.abs(cell.z - water.z) <= 1) return row;
  const above = at(row);
  if (above === null) return null;
  if (!above.open || above.liquid) return row;
  const below = at(row - 1);
  if (below === null) return null;
  return isSoil(below.name) ? row - 1 : row;
}
