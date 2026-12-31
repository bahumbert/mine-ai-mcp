// Water-node admission shared by ordinary movement preparation and fall landings.
import type { MovementGenerationContext } from "./catalogue.js";
import { isHeadPassable, isWater } from "../world/block-geometry.js";
import { admitsDive } from "../world/swimming.js";
import { waterOccupancy } from "../world/water.js";
import { packKey } from "../world/world.js";

/** Water blocks a column needs from the landing cell down for a fall of any height to end in it unharmed. */
const WATER_LANDING_DEPTH = 2;

/** Whether the landing cell and the ones under it hold enough water to break a fall; `sourceOnly` (a fall past the dry reach): source water only. */
export function deepWaterLanding(
  context: MovementGenerationContext,
  x: number,
  landingY: number,
  z: number,
  { sourceOnly }: { sourceOnly: boolean },
): boolean {
  for (let depth = 0; depth < WATER_LANDING_DEPTH; depth += 1) {
    const block = context.cells.look(x, landingY - depth, z);
    if (block.kind !== "loaded" || !isWater(block)) return false;
    if (block.traits.liquidSource) continue;
    if (sourceOnly || !canOccupyWater(context, x, landingY - depth, z)) return false;
  }
  return true;
}

/** Admit ordinary water, or a start-region stop with dry headroom or a verified dive budget. */
export function canOccupyWater(context: MovementGenerationContext, x: number, y: number, z: number): boolean {
  if (!context.policy.allowSwimming) return false;
  const read = context.view.blockAt;
  const occupancy = waterOccupancy(read, x, y, z);
  if (occupancy === "unavailable") {
    if (!context.startWater?.has(packKey(x, y, z))) return false;
    const head = read(x, y + 1, z);
    if (head.kind !== "loaded") return false;
    if (head.traits.liquid === null) return isHeadPassable(head);
    return isWater(head) && context.policy.dive !== undefined && admitsDive(read, { x, y, z }, context.policy.dive);
  }
  if (occupancy === "submerged") return context.policy.dive !== undefined &&
    admitsDive(read, { x, y, z }, context.policy.dive);
  return true;
}
