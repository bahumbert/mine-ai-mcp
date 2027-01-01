// Where a house goes: the box it protects, the box its site touches, and the nearest clear site when a protected area or
// another's sign claim is in the way (also used by farm plots through `nearestClearSpot`).
import { PLOT_SIDE } from "../../../src/world/plots.ts";
import { isCanopy } from "../block-kinds.ts";
import { ZONE_KEEP_DISTANCE } from "../engine-settings.ts";
import type { Facing } from "./blueprint.ts";
import { areaKey, type BotRuntime, type Position } from "../runtime-client.ts";
import { overlapsBox, type Box } from "../protected-areas.ts";
import { planTemplate, siteAt, type HousePlan, type Site } from "./plan.ts";
import { levelBox } from "./terrain.ts";
import { housesOf, TEMPLATES, type Template } from "./templates.ts";

/**
 * A house's protected box: its cells, a one-block ring around them and the layer under them, so gathering beside it
 * cannot undermine a wall or take the doorstep (live 2026-10-01: dirt dug under Tom's doorway).
 */
export function houseBox(cells: readonly Position[]): { readonly min: Position; readonly max: Position } {
  const xs = cells.map((cell) => cell.x);
  const ys = cells.map((cell) => cell.y);
  const zs = cells.map((cell) => cell.z);
  return {
    min: { x: Math.min(...xs) - 1, y: Math.min(...ys) - 1, z: Math.min(...zs) - 1 },
    max: { x: Math.max(...xs) + 1, y: Math.max(...ys), z: Math.max(...zs) + 1 },
  };
}

let footprint: Box | undefined;

/**
 * The columns (and rows) the normal houses cover with their door at `door`: the union of every house's protected box, as
 * a build step with no `facing` builds it (facing north, spec 2026-12-24-small-homes D4's offered step).
 */
export function normalHouseFootprint(door: Position): Box {
  footprint ??= houseBox(housesOf(TEMPLATES).flatMap((template) => planTemplate(template, { door: { x: 0, y: 0, z: 0 }, facing: "north" }).batches.flat()));
  const { min, max } = footprint;
  return { min: { x: door.x + min.x, y: door.y + min.y, z: door.z + min.z }, max: { x: door.x + max.x, y: door.y + max.y, z: door.z + max.z } };
}

/** How far around a refused house site the nearest clear one is looked for. */
export const SITE_SEARCH = 32;

/**
 * How far it is looked for when the house is the bot's own and another's land is known: past a zone that runs three
 * plots out from its home, at the distance kept from it (spec 2026-12-23-collab-s1c-zone-known D8). Arithmetic on rows
 * already read: no call is added.
 */
export const OWN_SITE_SEARCH = ZONE_KEEP_DISTANCE + PLOT_SIDE.home + 3 * PLOT_SIDE.pen;

/** Everything a new house touches: its protected box and the box its site leveling digs and fills. */
export function siteBox(plan: HousePlan): { readonly min: Position; readonly max: Position } {
  const house = houseBox(plan.batches.flat());
  const level = levelBox({ minX: house.min.x, maxX: house.max.x, minZ: house.min.z, maxZ: house.max.z }, plan.site.door.y);
  return {
    min: { x: house.min.x, y: Math.min(house.min.y, level.min.y), z: house.min.z },
    max: { x: house.max.x, y: Math.max(house.max.y, level.max.y), z: house.max.z },
  };
}

/**
 * The door of the nearest house site, at the same height, whose house and leveling overlap none of `blockers` (the
 * protected areas' boxes, and others' sign claims' unless the step ignores them), as `build` at those coordinates would
 * plan it (facing whoever it is for); null when none lies within `reach` blocks. Geometry only: the ground
 * there is leveled by the build as usual. `fits` (when given) must accept the door too: a bot's own house needs its home
 * plot free there.
 */
export function nearestClearSite(blockers: readonly Box[], template: Template, refused: Site, toward: Position | null, given?: Facing, fits?: (door: Position) => boolean, reach = SITE_SEARCH): Position | null {
  // One plan per facing, then moved: the box of a door elsewhere is the same box shifted.
  const boxes = new Map<string, { readonly min: Position; readonly max: Position }>();
  const boxFor = (door: Position) => {
    const facing = siteAt(door, toward, given).facing;
    let box = boxes.get(facing);
    if (box === undefined) {
      box = siteBox(planTemplate(template, { door: refused.door, facing }));
      boxes.set(facing, box);
    }
    const [dx, dz] = [door.x - refused.door.x, door.z - refused.door.z];
    return { min: { x: box.min.x + dx, y: box.min.y, z: box.min.z + dz }, max: { x: box.max.x + dx, y: box.max.y, z: box.max.z + dz } };
  };
  return nearestClearSpot(blockers, refused.door, boxFor, fits, reach);
}

/** How far above and below a suggested site the ground of its column is looked for. */
const GROUND_SEARCH = 16;

/**
 * `door` moved to the walking level of its column: the feet cell over the highest solid block (canopy is not ground)
 * within {@link GROUND_SEARCH} of its height, as the walk to the site needs a cell to stand on (live 2026-10-11: a
 * door suggested at 70 over ground at 66, and the `go to` there failed NAVIGATION_TARGET_UNSUPPORTED). Unchanged when
 * the column shows no ground in that range.
 */
export async function groundedDoor(runtime: BotRuntime, door: Position): Promise<Position> {
  const top = await highestGround(runtime, door);
  return top === null ? door : { ...door, y: top + 1 };
}

/**
 * The walking level of `door`'s column as {@link groundedDoor} finds it, or null when it cannot be told: no ground in the
 * range (a column not read shows none), or ground at the top cell searched, which may go on higher.
 */
export async function standingDoor(runtime: BotRuntime, door: Position): Promise<Position | null> {
  const top = await highestGround(runtime, door);
  return top === null || top === door.y + GROUND_SEARCH ? null : { ...door, y: top + 1 };
}

/** The height of the highest solid block (canopy is not ground) of `door`'s column within {@link GROUND_SEARCH} of it, or null. */
async function highestGround(runtime: BotRuntime, door: Position): Promise<number | null> {
  const area = await runtime.blocksIn({ x: door.x, y: door.y - GROUND_SEARCH, z: door.z }, { x: door.x, y: door.y + GROUND_SEARCH, z: door.z });
  const solid = (y: number) => {
    const block = area.blocks.get(areaKey(door.x, y, door.z));
    return block !== undefined && area.kinds[block]?.solid === true && !isCanopy(area.kinds[block]);
  };
  for (let y = door.y + GROUND_SEARCH; y >= door.y - GROUND_SEARCH; y -= 1) {
    if (solid(y)) return y;
  }
  return null;
}

/**
 * The spot nearest `origin`, at its height, whose box (`boxAt`) overlaps none of `blockers` and that `fits` (when given)
 * accepts, within `reach` blocks; null when none. Shared by houses (their door) and farm plots (their middle).
 */
export function nearestClearSpot(blockers: readonly Box[], origin: Position, boxAt: (spot: Position) => Box, fits?: (spot: Position) => boolean, reach = SITE_SEARCH): Position | null {
  for (let ring = 1; ring <= reach; ring += 1) {
    const clear = spotsOnRing(origin, ring).find((spot) => {
      if (fits?.(spot) === false) return false;
      const box = boxAt(spot);
      return !blockers.some((blocker) => overlapsBox(blocker, box));
    });
    if (clear !== undefined) return clear;
  }
  return null;
}

/** The spots exactly `ring` blocks (in the larger axis) from `origin`, at its height, the nearest first. */
function spotsOnRing(origin: Position, ring: number): Position[] {
  const spots: Position[] = [];
  for (let dx = -ring; dx <= ring; dx += 1) {
    for (let dz = -ring; dz <= ring; dz += 1) {
      if (Math.max(Math.abs(dx), Math.abs(dz)) === ring) spots.push({ x: origin.x + dx, y: origin.y, z: origin.z + dz });
    }
  }
  return spots.sort((a, b) => Math.hypot(a.x - origin.x, a.z - origin.z) - Math.hypot(b.x - origin.x, b.z - origin.z));
}
