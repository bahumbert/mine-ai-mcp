/** The dig context (water at the eyes, ground, Aqua Affinity, effects) the planner prices a dig with from a planning state. */
import { STANDING_EYE_HEIGHT } from "../../world/block-visibility.js";
import { type WaterCell, eyesInWater } from "../../world/eyes-in-water.js";
import type { GenerationContext, PlanningState } from "../movements/catalogue.js";
import type { DigContext } from "../movements/policy.js";
import { solidFloorUnder } from "../world/swimming.js";
import type { BlockObservation, WorldView } from "../world/world.js";

/** The water a cell holds for the eye rule: a water block with its flow level; any other block holds no water. */
function waterCellOf(block: BlockObservation): WaterCell | null {
  if (block.kind !== "loaded" || block.traits.liquid !== "water") return null;
  return { name: block.traits.liquid, properties: { level: block.traits.liquidSource ? 0 : (block.traits.liquidLevel ?? 0) } };
}

/**
 * Whether a body standing with its feet at `feet` has its eyes under water: the server's rule (`eyesInWater`), so a
 * flowing head at level 3 to 7 leaves the eyes dry. A dig from such a stance is priced as a wet dig, and no route
 * plans one longer than a breath (plan 2026-12-28-fix-water-body, D2).
 */
export function eyesWetStandingAt(read: WorldView["blockAt"], feet: { readonly x: number; readonly y: number; readonly z: number }): boolean {
  return eyesInWater((x, y, z) => waterCellOf(read(x, y, z)), feet.y + STANDING_EYE_HEIGHT, feet.x, feet.z);
}

/**
 * Where the bot will be standing when it swings, not where it is now.
 *
 * Digging underwater without Aqua Affinity is five times slower and digging
 * mid-air is five times slower again, and the estimator already models both.
 * Hardcoding "dry and grounded" at every call site made the planner price an
 * underwater excavation as if it were on land, so it chose routes it then had
 * to pay far more for.
 */
export function digContextAt(context: GenerationContext, state: PlanningState): DigContext {
  const { x, y, z } = state.node.feet;
  const read: WorldView["blockAt"] = (atX, atY, atZ) => state.overlay.blockAt(context.world, atX, atY, atZ);
  const head = read(x, y + 1, z);
  return {
    submergedAtEyes: head.kind === "loaded" && head.traits.liquid === "water",
    onGround: solidFloorUnder(read, state.node.feet),
    // Mining Fatigue is the dangerous direction: it makes a dig slower than
    // the route priced it, so confirmation windows and progress checks fire on
    // a movement that was always going to take longer.
    aquaAffinity: context.player.aquaAffinity,
    effects: context.player.effects,
    breathesUnderWater: context.player.breathesUnderWater,
    eyesWetStanding: eyesWetStandingAt(read, state.node.feet),
  };
}
