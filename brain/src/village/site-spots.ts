// What a village site search reads of its spots, beside a partner and for a warehouse or a free house alike: the whole
// columns of a box, and the first spot that is loaded and holds no house.
import { MAX_CELLS } from "../../../src/actions/view-blocks/contract.ts";
import { groundedDoor, siteBox } from "../building/house-site.ts";
import { houseStands } from "../building/house-standing.ts";
import type { HousePlan } from "../building/plan.ts";
import { overlapsBox, type Box } from "../protected-areas.ts";
import type { Position } from "../runtime-client.ts";
import type { SkillContext } from "../skills.ts";

/** `box` at every height: what stands in its columns whatever the ground turns out to be. */
export function columnsOf({ min, max }: Box): Box {
  return { min: { ...min, y: Number.MIN_SAFE_INTEGER }, max: { ...max, y: Number.MAX_SAFE_INTEGER } };
}

/** The box a house of `plan` and its levelled ground take with the door moved to `door`. */
export function siteAtDoor(plan: HousePlan, door: Position): Box {
  const { min, max } = siteBox(plan);
  const from = plan.site.door;
  const moved = (cell: Position) => ({ x: cell.x + door.x - from.x, y: cell.y + door.y - from.y, z: cell.z + door.z - from.z });
  return { min: moved(min), max: moved(max) };
}

/**
 * The grounded door on the first loaded spot with no house. A house is looked for at the grounded height and at the spot's
 * own: the column of a doorway under a roof grounds on the roof. A spot whose house would take columns of one seen is
 * passed over too. Without a door, `built` says whether a house was seen (else no spot is loaded).
 */
export async function firstFreeDoor(context: SkillContext, spots: readonly Position[], plan: HousePlan): Promise<{ readonly door: Position } | { readonly built: boolean }> {
  const { dimension } = await context.runtime.status();
  const stands = (door: Position) => houseStands(context.runtime, dimension, door, { template: plan.template, site: { door, facing: plan.site.facing } });
  let left = spots;
  let built = false;
  for (let spot = await firstLoaded(context, left); spot !== undefined; spot = await firstLoaded(context, left)) {
    const door = await groundedDoor(context.runtime, spot);
    if (!await stands(door) && (door.y === spot.y || !await stands(spot))) return { door };
    built = true;
    const taken = columnsOf(siteAtDoor(plan, spot));
    left = left.filter((other) => !overlapsBox(taken, siteAtDoor(plan, other)));
  }
  return { built };
}

/** The first of the spots whose column is loaded, read in calls `view_blocks` takes. */
async function firstLoaded(context: SkillContext, spots: readonly Position[]): Promise<Position | undefined> {
  for (let from = 0; from < spots.length && !context.signal.aborted; from += MAX_CELLS) {
    const chunk = spots.slice(from, from + MAX_CELLS);
    const cells = await context.runtime.cellsAt(chunk);
    const found = chunk.find((_, index) => cells[index]?.loaded === true);
    if (found !== undefined) return found;
  }
  return undefined;
}
