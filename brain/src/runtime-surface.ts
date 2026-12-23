// The surface reads of the land: the columns of a box in tiles through `view_blocks` (surface), one answer per column.
import { viewBoxSchema } from "./runtime-schemas.ts";
import { columnKey, type SurfaceArea, type SurfaceColumn } from "./runtime-types.ts";

/** `view_blocks` surface limit (`MAX_SURFACE_SIDE`, src/actions/view-blocks/contract.ts): columns a side per read. */
const SURFACE_TILE = 64;

/** A corner of a column box (x and z only; the box includes both corners). */
export interface ColumnCorner {
  readonly x: number;
  readonly z: number;
}

export interface SurfaceReadsRuntime {
  /**
   * The surface of every column between two corners (inclusive, x and z only), read in tiles of at most 64 by 64 columns
   * (`view_blocks` surface): a column's chunk not loaded answers null.
   */
  surfaceIn(min: ColumnCorner, max: ColumnCorner): Promise<SurfaceArea>;
}

/** The surface of the columns of a box; `view` makes the `view_blocks` read of one tile and answers its raw result. */
export async function readSurface(min: ColumnCorner, max: ColumnCorner, view: (tile: { min: ColumnCorner; max: ColumnCorner }) => Promise<unknown>): Promise<SurfaceArea> {
  const columns = new Map<string, SurfaceColumn | null>();
  for (let x = min.x; x <= max.x; x += SURFACE_TILE) for (let z = min.z; z <= max.z; z += SURFACE_TILE) {
    const tile = { min: { x, z }, max: { x: Math.min(max.x, x + SURFACE_TILE - 1), z: Math.min(max.z, z + SURFACE_TILE - 1) } };
    const read = viewBoxSchema.parse(await view(tile)).result.blocks?.surface;
    for (const row of read?.rows ?? []) row.columns.forEach((column, index) => {
      const key = columnKey(tile.min.x + index, row.z);
      if (column === null) columns.set(key, null);
      else {
        const [groundY, surfaceY, topY, flags] = column;
        columns.set(key, { groundY, surfaceY, topY, wet: flags.includes("wet"), lava: flags.includes("lava"), tree: flags.includes("tree") });
      }
    });
  }
  return columns;
}
