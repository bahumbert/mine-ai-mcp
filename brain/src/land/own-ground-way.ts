// The way out a leveling refusal names when the zone is over the bot's own house: a farm or a pen levels its own ground
// beside her land, so the step that makes it is named (spec D4, plan 2026-12-24-r64-houses-and-pens T5).
import { BodyDown } from "../body-down.ts";
import { sameDimension as sameDimensionName } from "../bot-data-sql.ts";
import { newFarmRefusal } from "../farming/farm-take-up.ts";
import type { SkillContext } from "../skills.ts";
import { plotPlaces } from "./places.ts";
import { homeLand, landNear, landOutOfReach, ownPlots, sameDimension, type Plot } from "./plots.ts";

/** The words for the kinds that would lay new ground: none gives "", one or both name their own step. */
export function ownGroundWords(kinds: readonly ("farm" | "pen")[]): string {
  if (kinds.length === 0) return "";
  if (kinds.length === 2) return "; for a farm or a pen send the farm or pen step itself, not level_area: it levels its own ground beside your land";
  return `; for a ${kinds[0]} send the ${kinds[0]} step itself, not level_area: it levels its own ground beside your land`;
}

/**
 * The words naming the farm and the pen steps when either would lay new ground for the bot from where it stands; "" when
 * neither would, or when a read fails (a body that is down is rethrown: its own refusal goes on).
 */
export async function ownGroundWay(context: SkillContext): Promise<string> {
  try {
    const status = await context.runtime.status();
    const self = context.self ?? "";
    const areas = await context.runtime.protectedRegions();
    const inDimension = areas.filter((area) => sameDimension(area, status.dimension));
    const own = ownPlots(areas, self, status.dimension);
    const hasRoom = (kind: "farm" | "pen", land: readonly Plot[]) => plotPlaces(kind, land, inDimension, status.position, self).length > 0;
    const kinds: ("farm" | "pen")[] = [];
    const housed = (context.ownHouses?.() ?? []).length > 0;
    const farmLand = landNear(own, status.position);
    if (housed && (await newFarmRefusal(context, status)) === null && farmLand.length > 0 && hasRoom("farm", farmLand)) kinds.push("farm");
    const home = context.home?.() ?? null;
    const penLand = home !== null && sameDimensionName(home.dimension, status.dimension) ? homeLand(own, home.door) : [];
    if ((context.pen?.() ?? null) === null && housed && penLand.length > 0 && landOutOfReach(penLand, status, "") === null && hasRoom("pen", penLand)) kinds.push("pen");
    return ownGroundWords(kinds);
  } catch (error) {
    if (error instanceof BodyDown) throw error;
    return "";
  }
}
