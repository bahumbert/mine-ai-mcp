// `abandon_house`: giving up the unfinished house for good (plan 2026-11-09-house-templates Task 4c).
import { earlierProtections, ownLevelingOver } from "../protected-areas.ts";
import { unfinishedName } from "./house-facts.ts";
import { STRUCTURE_NOUNS } from "./structures.ts";
import type { SkillContext, SkillResult } from "../skills.ts";
import { noteUnfinished } from "../skills/build-house.ts";
import { houseInPlot, releaseArea } from "../skills/protect-area.ts";

/**
 * Gives up the unfinished house for good: its record is forgotten and the areas that protect it are released (the
 * region of the house, and any leveling region of hers left over it), so the site is free for a new house. What
 * stands stays. A release that fails (or a body that is down: it throws) keeps the record, so the same step asks again.
 * Its home plot goes with it, after its box, unless the door of a known house or of the note it kept lies in the plot
 * (as a build that gives a house up); the note it kept of the house it replaced (`previous`) comes back in the slot.
 */
export async function abandonHouse(context: SkillContext): Promise<SkillResult> {
  const unfinished = context.building?.unfinished;
  if (context.building === undefined || unfinished === null || unfinished === undefined) return { status: "failed", detail: `you have no unfinished ${STRUCTURE_NOUNS} to give up` };
  const { door } = unfinished.site;
  const regions = await context.runtime.protectedRegions();
  const previous = unfinished.previous ?? null;
  const plotOf = (regionId: number) => regions.find((area) => area.regionId === regionId && area.plot !== undefined);
  const labelled = earlierProtections(context, unfinished.kind, door, -1, regions);
  // The plot is kept when another house's door lies in it, and released after the boxes built in it.
  const plots = labelled.filter((regionId) => {
    const plot = plotOf(regionId);
    return plot !== undefined && houseInPlot({ ...context, building: { unfinished: previous } }, plot, unfinished.dimension) === null;
  });
  const house = [...labelled.filter((regionId) => plotOf(regionId) === undefined), ...plots];
  const around = regions.filter((area) => house.includes(area.regionId));
  const leveling = [...new Set(around.flatMap((held) => ownLevelingOver(context, regions, held).map((area) => area.regionId)))];
  // Leveling regions first: they are found through the house region, so a retry after a release that failed still finds them.
  const released: number[] = [];
  for (const regionId of [...leveling, ...house]) {
    const outcome = await releaseArea(context, regionId);
    if (outcome.status === "failed") return { status: "failed", detail: `could not release area #${regionId}: ${outcome.detail}; ${unfinishedName(unfinished, context.self)} is still on record: abandon_house again` };
    released.push(regionId);
  }
  noteUnfinished(context, previous);
  // The plot of a house built "as" went with the boxes: its note goes and its end is told (another may build the warehouse).
  if (unfinished.as === "warehouse") context.villageMove?.warehouse?.released(door);
  else if (unfinished.as === "free") context.villageMove?.freeHouses?.released(door);
  const areas = released.sort((a, b) => a - b).map((regionId) => `#${regionId}`).join(", ");
  return { status: "done", detail: `gave up ${unfinishedName(unfinished, context.self)} at ${door.x} ${door.y} ${door.z}: it is no longer tracked${released.length === 0 ? "" : ` and its area${released.length === 1 ? "" : "s"} ${areas} ${released.length === 1 ? "is" : "are"} released`}; what stands stays` };
}
