// Which land a farm is worked on, and whose a plot or a noted farm is: the bot's own, or a village member's, which is only
// tended. Where a new plot goes on that land is `places.ts`.
import { insideColumns, sameOwner } from "../../../src/world/plots.ts";
import { sameDimension as sameDimensionName } from "../bot-data-sql.ts";
import type { KnownFarm } from "../memory.ts";
import type { HomeRecord } from "../mind.ts";
import type { Position, ProtectedArea } from "../runtime-client.ts";
import { isVillagePlot, joinedPlots, landRows, villageLand, workedPlots } from "../village/land.ts";
import { nearestPlot, ownPlots, sameCentre, sameDimension, type Plot } from "./plots.ts";

/** A plot of the land a farm is worked on; `member`: the owner of another member's plot (absent: the bot's own). */
export type LandPlot = Plot & { readonly member?: string };

/** The home a farm's land is read from. */
export type FarmHome = Pick<HomeRecord, "door" | "dimension" | "moved"> | null;

/** Whose something is, as the texts say it: "your", or a member's name, quoted as the words of its sign are. */
export function ownerWords(member: string | undefined): string {
  return member === undefined ? "your" : `${JSON.stringify(member)}'s`;
}

/**
 * Whether a moved home of this dimension stands on no plot, the store having refused it one (`claim-house.ts`): it has no
 * worked land of its own, so nothing says which of the bot's farms the move left.
 */
export function homeUnplotted(areas: readonly ProtectedArea[], self: string, dimension: string, home: FarmHome): boolean {
  return home?.moved === true && sameDimensionName(home.dimension, dimension) && workedPlots(areas, self, dimension, home).length === 0;
}

/**
 * The plots a farm is worked on: the worked land of the home (`workedPlots`: after a move, the village land of its new door;
 * else the bot's own and the village's), or, with no home of this dimension, the same rows of the dimension. A moved home
 * on no plot ({@link homeUnplotted}) works the bot's own plots only, so no place of a village is offered on the land it
 * left. A member's plot carries its owner.
 */
export function workedFarmPlots(areas: readonly ProtectedArea[], self: string, dimension: string, home: FarmHome): LandPlot[] {
  const plots = home === null || !sameDimensionName(home.dimension, dimension) ? landRows(areas, self, dimension)
    : homeUnplotted(areas, self, dimension, home) ? ownPlots(areas, self, dimension) : workedPlots(areas, self, dimension, home);
  return plots.map((plot) => {
    const owner = areas.find((area) => area.regionId === plot.regionId)?.owner;
    return owner === undefined || sameOwner(owner, self) ? plot : { ...plot, member: owner };
  });
}

/**
 * The village farm plots on the land of the home's door (`villageLand`), each with its member: the shared farms the bot
 * may tend, by their rows alone. None with no home of this dimension; a mover that has not moved holds the host's rows
 * off its land.
 */
export function villageFarms(areas: readonly ProtectedArea[], self: string, dimension: string, home: FarmHome): LandPlot[] {
  if (home === null || !sameDimensionName(home.dimension, dimension)) return [];
  const land = villageLand(areas, self, dimension, home.door).filter((plot) => plot.kind === "farm" && isVillagePlot(areas, plot));
  return land.map((plot) => ({ ...plot, member: areas.find((area) => area.regionId === plot.regionId)!.owner }));
}

/** The land a farm step works from `at`: the worked plots joined (`joinedPlots`) to the one nearest `at`, by region id. */
export function farmLand(areas: readonly ProtectedArea[], self: string, dimension: string, home: FarmHome, at: Position): LandPlot[] {
  const plots = workedFarmPlots(areas, self, dimension, home);
  const nearest = nearestPlot(plots, at);
  return nearest === undefined ? [] : joinedPlots(plots, nearest);
}

/** The own plots of the bot that its farm work is on (`workedFarmPlots`), by region id. */
export function workedOwnPlots(areas: readonly ProtectedArea[], self: string, dimension: string, home: FarmHome): Plot[] {
  const worked = new Set(workedFarmPlots(areas, self, dimension, home).map((plot) => plot.regionId));
  return ownPlots(areas, self, dimension).filter((plot) => worked.has(plot.regionId));
}

/** Whether a farm note is of land a moved home left: no plot it works holds the farm's middle. A note of another dimension than the home's is not judged. */
export function leftByMove(farm: Pick<KnownFarm, "centre" | "dimension">, areas: readonly ProtectedArea[], self: string, home: FarmHome): boolean {
  if (home?.moved !== true || (farm.dimension !== undefined && !sameDimensionName(farm.dimension, home.dimension))) return false;
  const middle = { min: farm.centre, max: farm.centre };
  return !workedFarmPlots(areas, self, home.dimension, home).some((plot) => insideColumns(middle, plot));
}

/** The member whose farm plot a noted farm stands on; undefined for the bot's own, and for a note on no plot. */
export function farmMember(areas: readonly ProtectedArea[], self: string, farm: Pick<KnownFarm, "centre" | "dimension">): string | undefined {
  const row = areas.find((area) => area.plot?.kind === "farm" && sameCentre(area.plot.centre, farm.centre) && (farm.dimension === undefined || sameDimension(area, farm.dimension)));
  return row === undefined || sameOwner(row.owner, self) ? undefined : row.owner;
}
