// Preparing the site of a house before its first stage: the ground under and round it levelled, its ends handed back.
import { DIG_CLEAR_BLOCK } from "#src/actions/build-structure/dig-clear.ts";
import { STRUCTURE_WORDS } from "../building/structures.ts";
import { buildAgain } from "../building/stage-progress.ts";
import { houseBox } from "../building/house-site.ts";
import type { MaterialCount } from "../building/blueprint.ts";
import type { LevelOptions, Zone } from "../building/terrain.ts";
import type { SiteDig } from "../caring-finders.ts";
import type { BotRuntime } from "../runtime-client.ts";
import type { HousePlan } from "../building/plan.ts";
import type { FirstStepChoices } from "../building/templates.ts";
import { ownPlots } from "../land/plots.ts";
import { earlierProtections } from "../protected-areas.ts";
import type { SkillContext, SkillResult } from "../skills.ts";
import { levelZone, planLevelFor } from "./level-zone.ts";

/** How a build whose site cannot be made ready ends: what it holds given back, the house left for later or given up. */
export interface SiteEnds {
  readonly giveBack: () => Promise<void>;
  readonly giveUp: () => void;
  readonly leaveUnfinished: (part: number, prepared: boolean) => void;
}

/**
 * A house site refused for its ground or a claim: the places beside a home plot its door lies in are held out of the
 * normal house offer for a while, as a farm's and a pen's refused places are. A walk, a shortage or a stop holds nothing.
 * It never throws: a read that fails holds nothing and leaves the refusal to be said.
 */
export async function holdSite(context: SkillContext, plan: HousePlan): Promise<void> {
  if (plan.template.structure !== "house" || context.landSurvey === undefined) return;
  const read = await Promise.all([context.runtime.protectedRegions(), context.runtime.status()]).catch(() => null);
  if (read === null) return;
  const [areas, { dimension }] = read;
  context.landSurvey.hold("home", ownPlots(areas, context.self ?? "", dimension), plan.site.door);
}

/**
 * The zone, the walking level and the leveling options a house site is prepared with: one source for {@link prepareSite}
 * and {@link siteDig}, so a read of the dig plans what the preparation would.
 */
function siteLeveling(plan: HousePlan): { readonly zone: Zone; readonly level: number; readonly options: LevelOptions } {
  const box = houseBox(plan.batches.flat());
  const zone = { minX: box.min.x, maxX: box.max.x, minZ: box.min.z, maxZ: box.max.z };
  // Blocks do not fall: a house needs its ring level and the water above its floor gone, not a pond filled under
  // it (live 2026-10-02: 258 cobblestone mined for a site over a pond). Its own floor goes in even over water.
  const options = { below: 1, placedLater: new Set(plan.batches.flat().filter((cell) => cell.block !== DIG_CLEAR_BLOCK).map((cell) => `${cell.x},${cell.y},${cell.z}`)) };
  return { zone, level: plan.site.door.y, options };
}

/**
 * What a build at the plan's site digs first, as {@link prepareSite} would plan it (the same zone, level and options; read
 * at the bot's ground, a site elsewhere is read by a call of its own). Null when the ground is floating: no plan to count.
 */
export async function siteDig(runtime: BotRuntime, plan: HousePlan): Promise<SiteDig | null> {
  const { zone, level, options } = siteLeveling(plan);
  const { plan: dig, floating } = await planLevelFor(runtime, zone, level, options);
  if (floating) return null;
  return { blocks: dig.dug, layers: new Set(dig.phases.dig.flat().map((cell) => cell.y)).size, liquid: dig.phases.fillFirst.length > 0 };
}

/**
 * The site first, the first time only: everything above the floor in the house's box dug, holes under it filled, so
 * no part meets terrain, water or loose stone (live 2026-10-01/02). Null when it is ready (the caller records it as
 * prepared), else the result that ends the step. `plotId`: the home plot the site lies in, the house's own land.
 */
export async function prepareSite(context: SkillContext, site: { plan: HousePlan; what: string; remaining: readonly MaterialCount[]; regionId: number; plotId: number | undefined; again: FirstStepChoices }, { giveBack, giveUp, leaveUnfinished }: SiteEnds): Promise<SkillResult | null> {
  const { plan, what, remaining, regionId, plotId, again } = site;
  // Clearing and levelling the site is reshaping ground, not building (spec 2026-10-04-activity-time-travel-terraforming).
  context.phase?.("terraforming");
  const { zone, options } = siteLeveling(plan);
  const ownRegions = [regionId, ...(plotId === undefined ? [] : [plotId]), ...earlierProtections(context, plan.template.kind, plan.site.door, regionId, await context.runtime.protectedRegions())];
  const prepared = await levelZone(context, zone, plan.site.door.y, `the site of ${what}`, options, remaining, ownRegions);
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
      await holdSite(context, plan);
      return { status: "failed", detail: `could not prepare the site of ${what}: ${prepared.detail}; that unfinished ${STRUCTURE_WORDS[plan.template.structure].noun} is given up: build a new one somewhere clear` };
    }
    await giveBack();
    leaveUnfinished(0, false);
    // Read again rather than told from the text: a missing tool or fill is no refusal of the ground (nor is a failed read).
    if (await planLevelFor(context.runtime, zone, plan.site.door.y, options).then((level) => level.floating, () => false)) await holdSite(context, plan);
    return { status: "failed", detail: `could not prepare the site of ${what}: ${prepared.detail}; ${buildAgain(plan, again)} tries again` };
  }
  context.phase?.("building");
  return null;
}
