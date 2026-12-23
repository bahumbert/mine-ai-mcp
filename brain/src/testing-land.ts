// The fake runtime's land (ADR-035): what the store answers for plots, built boxes and a land's successor, as pure
// functions of the fake's rows; moved out of testing.ts to keep it within its line budget. The plot rule is the store's
// own (`src/world/plots.ts`, `decidePlot`).
import { protectRegionOutcomes } from "../../src/actions/protect-region/contract.ts";
import { decidePlot, plotBox, type PlotKind } from "../../src/world/plots.ts";
import { describeProtectedRegion } from "../../src/world/protected-regions.ts";
import { insideColumns, sameOwner } from "../../src/world/plots.ts";
import { bareDimension, ruleRow, sameCentre, type Plot } from "./land/plots.ts";
import type { AreaOutcome, AreaRequest, PlotRequest, Position, ProtectedArea } from "./runtime-client.ts";

/** A plot row `seedLand` stored: the land module's own `Plot` (the land is the home's id, or its own id for the home). */
export type SeededPlot = Plot;

/** The refusals `refuseNextPlot` forces, with the store's texts (`protectRegionOutcomes`, land-3's contract). An overlap is never forced: its text names the row that blocks, so it comes from a real row. */
export type PlotRefusal = "PLOT_NOT_TOUCHING" | "LAND_LIMIT_REACHED";

/** The store's text for a refused plot, from the store's own builders; `blocking` is the stored row an overlap names (a forced refusal has none). */
export function refusalText(code: PlotRefusal | "PLOT_OVERLAP", kind: PlotKind, blocking?: ProtectedArea): string {
  switch (code) {
    case "PLOT_OVERLAP":
      if (blocking === undefined) throw new Error("a plot overlap names the row that blocks it");
      return protectRegionOutcomes.plotOverlap(kind, describeProtectedRegion({ regionId: blocking.regionId, label: blocking.label, owner: blocking.owner }), blocking.plot !== undefined, blocking.owner);
    case "PLOT_NOT_TOUCHING":
      return protectRegionOutcomes.plotNotTouching(kind);
    case "LAND_LIMIT_REACHED":
      return protectRegionOutcomes.landLimitReached();
  }
}

/** Whether a row lies in `dimension` (an absent dimension is the bot's own). */
function inDimension(area: ProtectedArea, dimension: string): boolean {
  return bareDimension(area.dimension ?? dimension) === dimension;
}

/** The row of the same box for the same owner in this dimension, as the store finds it (owner compared without case). */
export function existingBox(areas: readonly ProtectedArea[], request: AreaRequest, owner: string, dimension: string): ProtectedArea | undefined {
  return areas.find((area) => sameOwner(area.owner, owner) && inDimension(area, dimension) && sameCentre(area.min, request.min) && sameCentre(area.max, request.max));
}

/**
 * The land a built box joins: `land` must name a plot of the owner in this dimension and the box lie in its columns
 * (land-3's `protect_region` contract: `landNotPlot` and `builtBoxOutsidePlot`); the refusal text otherwise.
 */
export function builtBoxLand(areas: readonly ProtectedArea[], request: AreaRequest & { readonly land: number }, owner: string, dimension: string): { readonly landId: number } | { readonly error: string } {
  const plot = areas.find((area) => area.regionId === request.land);
  if (plot?.plot === undefined || !sameOwner(plot.owner, owner) || !inDimension(plot, dimension)) {
    return { error: protectRegionOutcomes.landNotPlot(request.land) };
  }
  if (!insideColumns(request, plotBox(plot.plot.kind, plot.plot.centre))) {
    return { error: protectRegionOutcomes.builtBoxOutsidePlot(request.land) };
  }
  return { landId: plot.landId ?? plot.regionId };
}

/**
 * The store's refusal of a village ask over the bot's own name (`protect-region.ts`, before any write): the fake's own name
 * is `self`, so a village ask with no owner or with `self` (any case) is refused. Undefined for any other ask.
 */
export function villageOwnNameRefusal(request: { readonly village?: true }, owner: string): AreaOutcome | undefined {
  if (request.village !== true || !sameOwner(owner, "self")) return undefined;
  return { status: "failed", error: protectRegionOutcomes.villageOwnName("self") };
}

/** The store's answer to a plot request: its refusal, the row it already holds, or the row to store (`created`). */
export function plotAnswer(areas: readonly ProtectedArea[], request: PlotRequest, owner: string, dimension: string, regionId: number, self: string): AreaOutcome {
  const village = request.village === true;
  const decision = decidePlot(areas.map((area) => ruleRow(area, dimension)), { dimension, owner, kind: request.kind, centre: request.centre, village, self });
  const stored = (id: number): ProtectedArea => {
    const area = areas.find((known) => known.regionId === id);
    if (area === undefined) throw new Error(`no protected area #${id} in the fake`);
    return area;
  };
  switch (decision.kind) {
    case "existing": {
      // The store sets the flag on an existing unflagged row of the same centre when the ask is a village one (setup.ts).
      const row = stored(decision.row.regionId);
      return { status: "succeeded", area: village && row.village !== true ? { ...row, village: true } : row, created: false };
    }
    case "plot_overlap":
      return { status: "failed", error: refusalText("PLOT_OVERLAP", request.kind, stored(decision.row.regionId)) };
    case "not_touching":
      return { status: "failed", error: refusalText("PLOT_NOT_TOUCHING", request.kind) };
    case "limit_reached":
      return { status: "failed", error: refusalText("LAND_LIMIT_REACHED", request.kind) };
    case "create":
      return {
        status: "succeeded",
        area: {
          regionId, label: request.label, owner, min: decision.box.min, max: decision.box.max,
          plot: { kind: request.kind, centre: request.centre }, landId: decision.landId, dimension,
          ...(village && { village: true }),
        },
        created: true,
      };
  }
}

/** The rows of one land as an earlier run left it: the home's plot first (no land id), then its farms and pens; ids from `firstId`. */
export function seededLand(
  land: { readonly home: Position; readonly farms?: readonly Position[]; readonly pens?: readonly Position[] },
  owner: string,
  dimension: string,
  firstId: number,
): { readonly rows: ProtectedArea[]; readonly plots: SeededPlot[] } {
  const rows: ProtectedArea[] = [];
  const plots: SeededPlot[] = [];
  const add = (kind: PlotKind, centre: Position, landId: number | null) => {
    const box = plotBox(kind, centre);
    const regionId = firstId + rows.length;
    rows.push({ regionId, label: kind, owner, min: box.min, max: box.max, plot: { kind, centre }, landId, dimension });
    plots.push({ regionId, kind, centre, landId: landId ?? regionId, min: box.min, max: box.max });
  };
  add("home", land.home, null);
  const landId = plots[0]?.regionId ?? null;
  for (const centre of land.farms ?? []) add("farm", centre, landId);
  for (const centre of land.pens ?? []) add("pen", centre, landId);
  return { rows, plots };
}

/**
 * The rows after `removed` left: a land whose first plot goes is handed to its successor, the first plot left, else the
 * built box with the least id (land-3's `setup.ts` SQL: `ORDER BY plot_kind IS NULL, region_id`).
 */
export function afterRemoval(rows: readonly ProtectedArea[], removed: ProtectedArea): readonly ProtectedArea[] {
  if (removed.plot === undefined) return rows;
  const land = removed.regionId;
  const members = rows.filter((area) => area.landId === land);
  const successor = [...members].sort((left, right) => Number(left.plot === undefined) - Number(right.plot === undefined) || left.regionId - right.regionId)[0];
  if (successor === undefined) return rows;
  return rows.map((area) => (area.landId === land ? { ...area, landId: area.regionId === successor.regionId ? null : successor.regionId } : area));
}
