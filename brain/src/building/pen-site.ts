// Choosing a flat, dry site for a pen beside a home.
import { isAir } from "../../../src/world/block-classification.ts";
import type { HomeRecord } from "../mind.ts";
import { areaKey, type BlockArea, type Position, type ProtectedArea } from "../runtime-client.ts";
import { blockingRegions, HOME_AREA_REACH, isInHomeArea } from "../skills/light-plan.ts";
import { boxesOverlap } from "../skills/protected-areas.ts";
import { FACING_VECTOR, type Facing } from "./blueprint.ts";
import { planPen, type PenPlan } from "./pen.ts";

export const PEN_HOME_GAP = HOME_AREA_REACH;
const PEN_SITE_RISE = 2;

/** The complete survey, including ground and headroom outside the gate. */
export function penReadBox(home: HomeRecord, size: number): { min: Position; max: Position } {
  const reach = PEN_HOME_GAP + size + 2;
  return {
    min: { x: home.min.x - reach, y: home.door.y - 3, z: home.min.z - reach },
    max: { x: home.max.x + reach, y: home.door.y + 3, z: home.max.z + reach },
  };
}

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

/** Every footprint column is flat and free; the ring cells and the outside of each gate also have headroom. */
function isFlatSite(area: BlockArea, plan: PenPlan): boolean {
  const ring = new Set(plan.ring.map(({ x, y, z }) => areaKey(x, y, z)));
  for (let x = plan.box.min.x; x <= plan.box.max.x; x++) {
    for (let z = plan.box.min.z; z <= plan.box.max.z; z++) {
      const cell = { x, y: plan.gate.y, z };
      if (!hasGround(area, cell) || !isFree(area, cell)) return false;
      if (ring.has(areaKey(x, cell.y, z)) && !isFree(area, { ...cell, y: cell.y + 1 })) return false;
    }
  }
  const [dx, dz] = FACING_VECTOR[plan.facing];
  return plan.gates.every((gate) => {
    const outside = { x: gate.x - dx, y: gate.y, z: gate.z - dz };
    return hasGround(area, outside) && isFree(area, outside) && isFree(area, { ...outside, y: outside.y + 1 });
  });
}

/** A candidate points away from the face of the home on which its gate stands. */
function facesAway(home: HomeRecord, gate: Position, facing: Facing): boolean {
  switch (facing) {
    case "north": return gate.z < home.min.z;
    case "south": return gate.z > home.max.z;
    case "west": return gate.x < home.min.x;
    case "east": return gate.x > home.max.x;
  }
}

/** The refusal's cause, by the furthest check a candidate passed: 0 the facing or the area, 1 the home or a region, 2 the ground. */
const REFUSAL_CAUSES = [
  `no spot within ${PEN_HOME_GAP} blocks of your home lies inside its area`,
  `every spot within ${PEN_HOME_GAP} blocks of your home is covered by your home or a protected area`,
  `the ground within ${PEN_HOME_GAP} blocks of your home is not flat, dry, clear and loaded`,
] as const;

/** Choose the nearest safe pen gate, breaking horizontal distance ties by x, z, then y. A region of `self` that holds the home box is the home's own area and blocks nothing. */
export function choosePenSite(home: HomeRecord, size: number, area: BlockArea, regions: readonly ProtectedArea[], self: string | undefined): { plan: PenPlan } | { refused: string } {
  planPen(home.door, "north", size);
  const blocking = blockingRegions(home, regions, self);
  const bounds = penReadBox(home, size);
  const gates: Position[] = [];
  for (let x = bounds.min.x; x <= bounds.max.x; x++) {
    for (let z = bounds.min.z; z <= bounds.max.z; z++) {
      for (let y = home.door.y - PEN_SITE_RISE; y <= home.door.y + PEN_SITE_RISE; y++) gates.push({ x, y, z });
    }
  }
  const distance = (gate: Position) => (gate.x - home.door.x) ** 2 + (gate.z - home.door.z) ** 2;
  gates.sort((a, b) => distance(a) - distance(b) || a.x - b.x || a.z - b.z || a.y - b.y);
  const facings: readonly Facing[] = ["north", "south", "east", "west"];
  let furthest = 0;
  for (const gate of gates) for (const facing of facings) {
    if (!facesAway(home, gate, facing)) continue;
    const plan = planPen(gate, facing, size);
    if (!isInHomeArea(home, plan.box)) continue;
    if (boxesOverlap(home, plan.box) || blocking.some((region) => boxesOverlap(region, plan.box))) {
      furthest = Math.max(furthest, 1);
      continue;
    }
    if (isFlatSite(area, plan)) return { plan };
    furthest = 2;
  }
  return { refused: REFUSAL_CAUSES[furthest]! };
}
