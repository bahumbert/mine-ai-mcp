// What a candidate row costs beyond the movement itself, and the columns the rows are kept in.
import { hasUnstableFallingSupport } from "../world/block-geometry.js";
import type { MovementGenerationContext } from "./catalogue.js";
import type { Dig } from "./excavation.js";

/**
 * What standing in this cell costs beyond the movement itself: the policy's
 * own penalty plus whatever the supplied field prices there, or null when the
 * policy refuses the cell outright.
 *
 * The field is only ever an addition. Somewhere the policy will not go stays
 * somewhere the route will not go, however cheap the field says it is.
 */
export function stepHazard(context: MovementGenerationContext, x: number, y: number, z: number): number | null {
  const penalty = context.cells.stepPenalty(x, y, z, context.policy);
  if (penalty === null) return null;
  if (hasUnstableFallingSupport(context.view.blockAt, x, y - 1, z)) return null;
  return penalty + (context.stepField?.costAt(x, y, z) ?? 0) + (context.darkPrice?.costAt(x, y, z) ?? 0);
}

/** Whether a dig earlier in the list clears the same cell as the one at `index`: the cell is dug once, so it is charged once. */
export function duplicatesEarlierDig(digs: readonly Dig[], index: number): boolean {
  const { x, y, z } = digs[index]!.position;
  for (let earlier = 0; earlier < index; earlier += 1) {
    const at = digs[earlier]!.position;
    if (at.x === x && at.y === y && at.z === z) return true;
  }
  return false;
}

export function grown<T extends Int32Array | Int8Array | Uint8Array | Float64Array>(column: T, capacity: number): T {
  const wider = new (column.constructor as new (length: number) => T)(capacity);
  wider.set(column);
  return wider;
}
