/** The ceilings around a step-up's takeoff cell, read from the live world. */
import type { PlannedStep } from "../movements/movement.js";
import type { Position3 } from "../world/world.js";

export type CeilingBlock = { readonly boundingBox?: string; readonly name?: string } | null;

const PASSABLE = new Set(["water", "ladder", "vine"]);

/**
 * Ceilings around a step-up's takeoff, at head height two above the feet.
 *
 * `headBonkClear` is false for a ceiling over the run-up or the tread, for any neighbour of a diagonal step (it can
 * overlap a corner of the previous cell) or an unloaded cell: the jump then waits for the aligned takeoff. A straight
 * step-up's lateral cells are only a `sideCeiling`, which needs the body well inside its lane. Measurement and
 * evidence: facts `navigation-route-search-and-stalls.md`, 2026-12-14 B4 round 2.
 */
export function stepUpCeilings(
  step: PlannedStep,
  blockAt: (cell: Position3) => CeilingBlock,
): { headBonkClear: boolean; sideCeiling: boolean } {
  const y = step.from.y + 2;
  const alongX = step.to.z === step.from.z;
  const alongZ = step.to.x === step.from.x;
  let headBonkClear = true;
  let sideCeiling = false;
  for (let dx = -1; dx <= 1; dx += 1) {
    for (let dz = -1; dz <= 1; dz += 1) {
      const block = blockAt({ x: step.from.x + dx, y, z: step.from.z + dz });
      if (!block) {
        headBonkClear = false;
        continue;
      }
      if (block.boundingBox === "empty" || PASSABLE.has(block.name ?? "")) continue;
      if ((alongX && dz !== 0) || (alongZ && dx !== 0)) sideCeiling = true;
      else headBonkClear = false;
    }
  }
  return { headBonkClear, sideCeiling };
}
