/** The one inside rule for an animal and a pen's box: the box grown by half a block on x and z (a fence's centre line). */

/** Half a block: a fence stands on the cell's edge, so its centre line lies this far outside the box's cells. */
export const FENCE_HALF_BLOCK = 0.5;

/** A box of whole cells, corners included: `min` is the lowest cell and `max` the highest one. */
export interface PenInsideBox {
  readonly min: { readonly x: number; readonly y: number; readonly z: number };
  readonly max: { readonly x: number; readonly y: number; readonly z: number };
}

/**
 * Whether a point (an animal's feet) is inside the box. On x and z the box is grown by half a block on each side, both
 * ends inclusive: an animal pressed on the fence from inside (0.05 past the cell line) is inside. On y it is the cells:
 * from `min.y` up to, not including, `max.y + 1`.
 */
export function insideFenceLine(position: { readonly x: number; readonly y: number; readonly z: number }, box: PenInsideBox): boolean {
  return (
    position.x >= box.min.x - FENCE_HALF_BLOCK &&
    position.x <= box.max.x + 1 + FENCE_HALF_BLOCK &&
    position.y >= box.min.y &&
    position.y < box.max.y + 1 &&
    position.z >= box.min.z - FENCE_HALF_BLOCK &&
    position.z <= box.max.z + 1 + FENCE_HALF_BLOCK
  );
}
