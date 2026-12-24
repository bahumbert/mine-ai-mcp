// Preparing the site of a house before its first stage: the ground under and round it levelled, its ends handed back.
import { DIG_CLEAR_BLOCK } from "#src/actions/build-structure/dig-clear.ts";
import { STRUCTURE_WORDS } from "../building/structures.ts";
import { buildAgain } from "../building/stage-progress.ts";
import { houseBox } from "../building/house-site.ts";
import type { MaterialCount } from "../building/blueprint.ts";
import type { HousePlan } from "../building/plan.ts";
import type { FirstStepChoices } from "../building/templates.ts";
import { earlierProtections } from "../protected-areas.ts";
import type { SkillContext, SkillResult } from "../skills.ts";
import { levelZone } from "./level-zone.ts";

/** How a build whose site cannot be made ready ends: what it holds given back, the house left for later or given up. */
export interface SiteEnds {
  readonly giveBack: () => Promise<void>;
  readonly giveUp: () => void;
  readonly leaveUnfinished: (part: number, prepared: boolean) => void;
}

/**
 * The site first, the first time only: everything above the floor in the house's box dug, holes under it filled, so
 * no part meets terrain, water or loose stone (live 2026-10-01/02). Null when it is ready (the caller records it as
 * prepared), else the result that ends the step. `plotId`: the home plot the site lies in, the house's own land.
 */
export async function prepareSite(context: SkillContext, site: { plan: HousePlan; what: string; remaining: readonly MaterialCount[]; regionId: number; plotId: number | undefined; again: FirstStepChoices }, { giveBack, giveUp, leaveUnfinished }: SiteEnds): Promise<SkillResult | null> {
  const { plan, what, remaining, regionId, plotId, again } = site;
  const box = houseBox(plan.batches.flat());
  // Clearing and levelling the site is reshaping ground, not building (spec 2026-10-04-activity-time-travel-terraforming).
  context.phase?.("terraforming");
  const prepared = await levelZone(context, { minX: box.min.x, maxX: box.max.x, minZ: box.min.z, maxZ: box.max.z }, plan.site.door.y, `the site of ${what}`, {
    // Blocks do not fall: a house needs its ring level and the water above its floor gone, not a pond filled under
    // it (live 2026-10-02: 258 cobblestone mined for a site over a pond). Its own floor goes in even over water.
    below: 1,
    placedLater: new Set(plan.batches.flat().filter((cell) => cell.block !== DIG_CLEAR_BLOCK).map((cell) => `${cell.x},${cell.y},${cell.z}`)),
  }, remaining, [regionId, ...(plotId === undefined ? [] : [plotId]), ...earlierProtections(context, plan.template.kind, plan.site.door, regionId, await context.runtime.protectedRegions())]);
  // Nothing of the house stands yet: its site is not kept protected (a resume protects it again).
  if (prepared.status === "stopped" || context.signal.aborted) {
    leaveUnfinished(0, false);
    await giveBack();
    return { status: "stopped" };
  }
  if (prepared.status === "failed") {
    // A site another protected area overlaps cannot be prepared later either: the unfinished house is forgotten, not
    // offered again and again (live 2026-10-07: Ayla's unfinished house overlapped her other house #12; she went
    // back to it, protected a "temp_house" over it, and tried again).
    if (/overlaps protected area/u.test(prepared.detail)) {
      giveUp();
      await giveBack();
      return { status: "failed", detail: `could not prepare the site of ${what}: ${prepared.detail}; that unfinished ${STRUCTURE_WORDS[plan.template.structure].noun} is given up: build a new one somewhere clear` };
    }
    await giveBack();
    leaveUnfinished(0, false);
    return { status: "failed", detail: `could not prepare the site of ${what}: ${prepared.detail}; ${buildAgain(plan, again)} tries again` };
  }
  context.phase?.("building");
  return null;
}
