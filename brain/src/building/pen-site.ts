// Choosing where a pen stands among the spots of its plot: the facing toward the land, the flat, dry ground.
import { isAir } from "../../../src/world/block-classification.ts";
import type { Plot } from "../land/plots.ts";
import { areaKey, type BlockArea, type Position } from "../runtime-client.ts";
import { FACING_VECTOR, type Facing } from "./blueprint.ts";
import { planPen, planPenAround, type PenPlan } from "./pen.ts";

/** How far above and below an unjudged spot's row its ground is looked for. */
const PEN_SITE_RISE = 2;

/** Which spots the survey judged: their ground is levelled after the reserve, so no flat test refuses them. */
export type IsJudged = (spot: Position) => boolean;

type Box = { min: Position; max: Position };

/** A known dry, replaceable cell (shared with the `pen` skill's ring read). */
export function isFree(area: BlockArea, cell: Position): boolean {
  const name = area.blocks.get(areaKey(cell.x, cell.y, cell.z));
  if (name === undefined) return false;
  const kind = area.kinds[name];
  return kind !== undefined && kind.known !== false && kind.fluid !== true
    && (isAir({ name }) || kind.tags?.includes("replaceable") === true);
}

/** A known full, dry support, not leaves. */
function hasGround(area: BlockArea, cell: Position): boolean {
  const name = area.blocks.get(areaKey(cell.x, cell.y - 1, cell.z));
  const kind = name === undefined ? undefined : area.kinds[name];
  return kind !== undefined && kind.known !== false && kind.fullCube === true
    && kind.fluid !== true && kind.tags?.includes("leaves") !== true;
}

/** The cell outside a gate: the one the bot stands in to shut it. */
function outsideOf(plan: PenPlan, gate: Position): Position {
  const [dx, dz] = FACING_VECTOR[plan.facing];
  return { x: gate.x - dx, y: gate.y, z: gate.z - dz };
}

/** Every footprint column is flat and free; the ring cells and the outside of each gate also have headroom. */
export function isFlatSite(area: BlockArea, plan: PenPlan): boolean {
  const ring = new Set(plan.ring.map(({ x, y, z }) => areaKey(x, y, z)));
  for (let x = plan.box.min.x; x <= plan.box.max.x; x++) {
    for (let z = plan.box.min.z; z <= plan.box.max.z; z++) {
      const cell = { x, y: plan.gate.y, z };
      if (!hasGround(area, cell) || !isFree(area, cell)) return false;
      if (ring.has(areaKey(x, cell.y, z)) && !isFree(area, { ...cell, y: cell.y + 1 })) return false;
    }
  }
  return plan.gates.every((gate) => {
    const outside = outsideOf(plan, gate);
    return hasGround(area, outside) && isFree(area, outside) && isFree(area, { ...outside, y: outside.y + 1 });
  });
}

/** From the nearest plot of the land toward the middle, on the larger axis (a tie: the x axis). */
export function penFacing(land: readonly Plot[], middle: Position): Facing {
  const from = (plot: Plot) => Math.hypot(plot.centre.x - middle.x, plot.centre.z - middle.z);
  const [nearest] = [...land].sort((left, right) => from(left) - from(right));
  const dx = middle.x - (nearest?.centre.x ?? middle.x);
  const dz = middle.z - (nearest?.centre.z ?? middle.z);
  if (Math.abs(dx) >= Math.abs(dz)) return dx > 0 ? "east" : "west";
  return dz > 0 ? "south" : "north";
}

/** The pen of `size` around `middle`, its gates on the side of the land. */
export function penPlanBeside(land: readonly Plot[], middle: Position, size: number): PenPlan {
  return planPenAround(middle, penFacing(land, middle), size);
}

/** The box a flat test of these plans reads: each pen's box and its gates' outside cells (undefined for no plan). */
export function penSitesBox(plans: readonly PenPlan[]): Box | undefined {
  if (plans.length === 0) return undefined;
  const cells = plans.flatMap((plan) => [plan.box.min, plan.box.max, ...plan.gates.map((gate) => outsideOf(plan, gate))]);
  // The outside cells are on the gate's row; the box's rows (one below, one above) cover their ground and headroom.
  const xs = cells.map((cell) => cell.x);
  const ys = cells.map((cell) => cell.y);
  const zs = cells.map((cell) => cell.z);
  return { min: { x: Math.min(...xs), y: Math.min(...ys), z: Math.min(...zs) }, max: { x: Math.max(...xs), y: Math.max(...ys), z: Math.max(...zs) } };
}

/** The plans an unjudged spot is tried as: each row from `PEN_SITE_RISE` under it to as far over it, lowest first. */
function rowPlans(land: readonly Plot[], spot: Position, size: number): PenPlan[] {
  const rows = Array.from({ length: 2 * PEN_SITE_RISE + 1 }, (_, index) => spot.y - PEN_SITE_RISE + index);
  return rows.map((y) => penPlanBeside(land, { ...spot, y }, size));
}

/** The box to read before choosing: the unjudged spots ahead of the first judged one, at every row; null when none is. */
export function penSpotsReadBox(spots: readonly Position[], land: readonly Plot[], size: number, isJudged: IsJudged): Box | null {
  const firstJudged = spots.findIndex(isJudged);
  const unjudged = firstJudged === -1 ? spots : spots.slice(0, firstJudged);
  return penSitesBox(unjudged.flatMap((spot) => rowPlans(land, spot, size))) ?? null;
}

/**
 * The first of the spots, in the order given, that takes a pen: a judged one at its own level, with no flat test; an
 * unjudged one at the lowest of its rows where `area` shows flat, dry, clear ground. `middle` is the spot at that row.
 */
export function choosePenSite(spots: readonly Position[], land: readonly Plot[], size: number, area: BlockArea, isJudged: IsJudged): { plan: PenPlan; middle: Position; judged: boolean } | { refused: string } {
  planPen({ x: 0, y: 0, z: 0 }, "north", size); // a size no pen has throws, spots or none
  for (const spot of spots) {
    if (isJudged(spot)) return { plan: penPlanBeside(land, spot, size), middle: spot, judged: true };
    const plan = rowPlans(land, spot, size).find((candidate) => isFlatSite(area, candidate));
    if (plan !== undefined) return { plan, middle: { ...spot, y: plan.gate.y }, judged: false };
  }
  return { refused: "the ground at the places tried is not flat, dry, clear and loaded" };
}
