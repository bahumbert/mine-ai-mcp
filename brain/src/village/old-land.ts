// The old land of a bot that moved (collaboration S2b, spec D8): the own plots joined to the replaced home's door, outside
// the land it works now, and the boxes it built on them. `move_things` carries what their chests hold to the new home.
import { insideColumns, plotGap, sameOwner } from "../../../src/world/plots.ts";
import { sameDimension as sameDimensionName } from "../bot-data-sql.ts";
import { plotOf, sameCentre, sameDimension } from "../land/plots.ts";
import type { HomeRecord } from "../mind.ts";
import type { Position, ProtectedArea } from "../runtime-client.ts";
import { joinedPlots, workedPlots } from "./land.ts";

/**
 * The old rows in `dimension`: the own non-village plots joined to the plot holding `oldDoor`, those the bot works left
 * out, then each own built box (no plot) over one of them and over no worked plot. None unless the home moved
 * (`moved`), stands on a plot of this dimension and is not back on `oldDoor`.
 */
export function oldLand(
  areas: readonly ProtectedArea[],
  self: string,
  dimension: string,
  home: Pick<HomeRecord, "door" | "dimension" | "moved"> | null,
  oldDoor: Position | null,
): ProtectedArea[] {
  if (home?.moved !== true || oldDoor === null || sameCentre(home.door, oldDoor) || !sameDimensionName(home.dimension, dimension)) return [];
  const worked = workedPlots(areas, self, dimension, home);
  if (worked.length === 0) return [];
  const own = areas.filter((area) => area.village !== true && area.seen !== true && sameOwner(area.owner, self) && sameDimension(area, dimension));
  const plots = own.flatMap((area) => plotOf(area) ?? []);
  const start = plots.find((plot) => plot.kind === "home" && insideColumns({ min: oldDoor, max: oldDoor }, plot));
  if (start === undefined) return [];
  const old = joinedPlots(plots, start).filter((plot) => !worked.some((other) => other.regionId === plot.regionId));
  const oldIds = new Set(old.map((plot) => plot.regionId));
  return own.filter((area) => oldIds.has(area.regionId) || (area.plot === undefined && old.some((plot) => plotGap(area, plot) === -1) && !worked.some((plot) => plotGap(area, plot) === -1)));
}
