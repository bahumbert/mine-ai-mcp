// The asks and rows the protected-region store's test files share.
import type { PlotRegionRequest, RegionRequest } from "../bot-data/protected-regions.js";
import type { SqlBotData } from "../bot-data/sql-bot-data.js";

export const house: RegionRequest = {
  dimension: "overworld", min: { x: -6, y: 63, z: -3 }, max: { x: 0, y: 70, z: 3 },
  owner: "Ayla", label: "small medieval house", reason: "My own house.", createdBy: "Ayla",
};

export const homePlot: PlotRegionRequest = {
  dimension: "overworld", kind: "home", centre: { x: 0, y: 64, z: 0 },
  owner: "Ayla", label: "Ayla's home", reason: "My own home.", createdBy: "Ayla",
};

/** A box `index` x 100 blocks away from the origin, the same size as `house`: a land of its own. */
export const farBox = (index: number): RegionRequest => ({
  ...house, min: { ...house.min, x: index * 100 }, max: { ...house.max, x: index * 100 },
});

/** Sets a stored row's seen flag the way the zone pass will (no protect call writes it in this task). */
export function markSeen(data: SqlBotData, regionId: number, seen: 0 | 1 = 1): void {
  data.transaction(
    (database) => database.prepare("UPDATE protected_regions SET seen = ? WHERE region_id = ?").run(seen, regionId),
    { name: "mark-seen" },
  );
}
