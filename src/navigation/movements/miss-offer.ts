// The fall a missed jump or drop could end in, weighed as its candidate row is offered (spec `2027-01-01-p5-routes`).
import { JUMP_APEX } from "../../survival/state/cover-obligation.js";
import { isHeadPassable, isPassable } from "../world/block-geometry.js";
import type { BlockPosition } from "../world/world.js";
import { look } from "./cell-preparation.js";
import type { MovementGenerationContext } from "./catalogue.js";
import type { MovementCandidates } from "./movement-candidates.js";
import {
  type BodyHarm, HARM_TICKS_PER_HP, type Miss, type MissColumn, lavaMiss, lavaPrice, missHarm, needsConsent, refusesRisk, worseMiss,
} from "./step-harm.js";

interface WeighedMove {
  readonly columns: readonly MissColumn[];
  readonly originY: number;
  readonly landing: BlockPosition;
  /** A jump whose landing touches lava: a miss near it ends in the lava. */
  readonly landingByLava: boolean;
  /** The blocks a step down goes; absent for a jump. */
  readonly stepDown?: number;
}

/** The column one past the landing, where a body that carries on can come down; none where a wall stands in the way. */
function overshootColumn(context: MovementGenerationContext, landing: BlockPosition, dx: number, dz: number): MissColumn[] {
  const x = landing.x + dx;
  const z = landing.z + dz;
  const open = isPassable(look(context, x, landing.y, z)) && isHeadPassable(look(context, x, landing.y + 1, z));
  return open ? [{ x, z, floor: landing.y }] : [];
}

/** Offer the open row of a gap jump: a miss falls down a column it crosses, past its landing, or into lava beside it. */
export function offerOverGap(
  context: MovementGenerationContext,
  out: MovementCandidates,
  landing: BlockPosition,
  dx: number,
  dz: number,
  distance: number,
): void {
  const body = context.policy.bodyHarm;
  if (!body) return out.offer();
  const from = context.state.node.feet;
  const crossed = Array.from({ length: distance - 1 }, (_, index) => ({ x: from.x + dx * (index + 1), z: from.z + dz * (index + 1), floor: from.y }));
  offerWeighed(context, out, body, {
    columns: [...crossed, ...overshootColumn(context, landing, dx, dz)],
    originY: from.y + JUMP_APEX,
    landing,
    landingByLava: touches(context, landing),
  });
}

/** Whether a body in `cell` can touch lava, as this search's overlay shows the world. */
function touches(context: MovementGenerationContext, cell: BlockPosition): boolean {
  return context.policy.touchesLava?.(cell.x, cell.y, cell.z, context.view) === true;
}

/** Offer the open row of a drop: a miss carries the body one column further than its landing. */
export function offerOverDrop(context: MovementGenerationContext, out: MovementCandidates, landing: BlockPosition, dx: number, dz: number): void {
  const body = context.policy.bodyHarm;
  if (!body) return out.offer();
  offerWeighed(context, out, body, {
    columns: overshootColumn(context, landing, dx, dz),
    originY: context.state.node.feet.y,
    landing,
    landingByLava: false,
    stepDown: Math.max(0, context.state.node.feet.y - landing.y),
  });
}

/** Refuse the row and report it, or offer it with what a miss costs. */
function offerWeighed(context: MovementGenerationContext, out: MovementCandidates, body: BodyHarm, move: WeighedMove): void {
  let miss: Miss = missHarm(context.view.blockAt, move.columns, move.originY, body);
  // One price a stretch: a step that starts or lands touching lava has its price already (`priceLavaStep`, where the route
  // entered the stretch), and so has a miss found only beside the landing. Any other miss into lava pays its own.
  const ownPrice = miss.kind === "lava" && !touches(context, context.state.node.feet) && !touches(context, move.landing);
  if (move.landingByLava && miss.kind !== "lava") miss = worseMiss(miss, lavaMiss(body, 0), body);
  const { blocks, damage, kind, fall } = miss;
  if (refusesRisk(kind, damage, body)) {
    const stepDown = move.stepDown !== undefined && { stepDown: move.stepDown };
    if (out.validRefusal()) context.refusedRisk?.({ blocks, damage, landing: move.landing, kind, ...stepDown });
    return;
  }
  if (damage === 0) return out.offer();
  const needsAccepted = needsConsent(kind, damage, body);
  const lavaTicks = ownPrice ? (context.policy.riskLavaPrice?.() ?? lavaPrice(body.lavaDamage)) : 0;
  out
    .risk({ blocks, damage, kind, ...(fall !== undefined && { fall }), ...(needsAccepted && { needsAccepted: true as const }) },
      lavaTicks + (needsAccepted ? HARM_TICKS_PER_HP * damage : 0))
    .offer();
}
