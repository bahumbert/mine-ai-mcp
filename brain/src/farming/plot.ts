import type { Position } from "../building/blueprint.ts";

/** Odd sizes, so the water sits in the middle: 9 x 9 keeps every cell within 4 blocks of it, all hydrated. */
export const FARM_SIZES = [3, 5, 7, 9] as const;
export type FarmSize = (typeof FARM_SIZES)[number];

/** One farm: a square of soil at `centre.y` around a single water cell, the way a player starts a wheat farm. */
export interface FarmPlot {
  /** The middle cell, at soil level; the water goes there. */
  readonly centre: Position;
  readonly water: Position;
  readonly size: FarmSize;
  readonly min: { readonly x: number; readonly z: number };
  readonly max: { readonly x: number; readonly z: number };
}

/**
 * The largest size of `FARM_SIZES` above `from` that the seeds can plant the new cells of (size x size minus the
 * `from` x `from` already planted), or null when none fits. Spec D2: growing a farm takes the crop item it carries.
 */
export function growSize(seeds: number, from: FarmSize): FarmSize | null {
  let grown: FarmSize | null = null;
  for (const size of FARM_SIZES) {
    if (size > from && size * size - from * from <= seeds) grown = size;
  }
  return grown;
}

export function farmPlot(centre: Position, size: FarmSize): FarmPlot {
  const half = (size - 1) / 2;
  const middle = { x: Math.floor(centre.x), y: Math.floor(centre.y), z: Math.floor(centre.z) };
  return {
    centre: middle,
    water: middle,
    size,
    min: { x: middle.x - half, z: middle.z - half },
    max: { x: middle.x + half, z: middle.z + half },
  };
}

/**
 * The box a new farm protects and must keep clear of other protected areas: the plot plus one ring around it, from
 * one block under the soil to two above it (the crops and the head room over them).
 */
export function farmBox(plot: FarmPlot): { readonly min: Position; readonly max: Position } {
  return {
    min: { x: plot.min.x - 1, y: plot.water.y - 1, z: plot.min.z - 1 },
    max: { x: plot.max.x + 1, y: plot.water.y + 2, z: plot.max.z + 1 },
  };
}
