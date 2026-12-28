// The fake runtime's land (ADR-035): what the store answers for plots, built boxes and a land's successor, as pure
// functions of the fake's rows; moved out of testing.ts to keep it within its line budget. The plot rule is the store's
// own (`src/world/plots.ts`, `decidePlot`).
import { protectRegionOutcomes } from "../../src/actions/protect-region/contract.ts";
import { decidePlot, plotBox, plotGap, standsBeside, type PlotKind } from "../../src/world/plots.ts";
import { describeProtectedRegion, ownerWords } from "../../src/world/protected-regions.ts";
import { insideColumns, sameOwner } from "../../src/world/plots.ts";
import { bareDimension, ruleRow, sameCentre, type Plot } from "./land/plots.ts";
import type { AreaOutcome, AreaRequest, PlotRequest, Position, ProtectedArea } from "./runtime-client.ts";

/** A plot row `seedLand` stored: the land module's own `Plot` (the land is the home's id, or its own id for the home). */
export type SeededPlot = Plot;

/**
 * A village's rows as the store of the bot `self` holds them: another owner's row is a village row, its own never is (the
 * store refuses one, VILLAGE_OWN_NAME), so a test built on these cannot hold that impossible row.
 */
export function villageRowsSeenBy(self: string, rows: readonly ProtectedArea[]): ProtectedArea[] {
  return rows.map(({ village: _, ...row }) => (sameOwner(row.owner, self) ? row : { ...row, village: true as const }));
}

/** The refusals `refuseNextPlot` forces, with the store's texts (`protectRegionOutcomes`, land-3's contract). An overlap is never forced: its text names the row that blocks, so it comes from a real row. */
export type PlotRefusal = "PLOT_NOT_TOUCHING" | "LAND_LIMIT_REACHED";

/** The store's text for a refused plot, from the store's own builders; `blocking` is the stored row an overlap names (a forced refusal has none). */
export function refusalText(code: PlotRefusal | "PLOT_OVERLAP", kind: PlotKind, blocking?: ProtectedArea): string {
  switch (code) {
    case "PLOT_OVERLAP":
      if (blocking === undefined) throw new Error("a plot overlap names the row that blocks it");
      return protectRegionOutcomes.plotOverlap(kind, describeProtectedRegion({ regionId: blocking.regionId, label: blocking.label, owner: blocking.owner, ...(blocking.seen === true && { seen: true as const }), ...(blocking.village === true && { village: true }) }), blocking.plot !== undefined, ownerWords(blocking));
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
function existingBox(areas: readonly ProtectedArea[], request: AreaRequest, owner: string, dimension: string): ProtectedArea | undefined {
  return areas.find((area) => sameOwner(area.owner, owner) && inDimension(area, dimension) && sameCentre(area.min, request.min) && sameCentre(area.max, request.max));
}

/**
 * The land a built box joins: `land` must name a plot of the owner in this dimension and the box lie in its columns
 * (land-3's `protect_region` contract: `landNotPlot` and `builtBoxOutsidePlot`); the refusal text otherwise.
 */
function builtBoxLand(areas: readonly ProtectedArea[], request: AreaRequest & { readonly land: number }, owner: string, dimension: string): { readonly landId: number } | { readonly error: string } {
  const plot = areas.find((area) => area.regionId === request.land);
  if (plot?.plot === undefined || !sameOwner(plot.owner, owner) || !inDimension(plot, dimension)) {
    return { error: protectRegionOutcomes.landNotPlot(request.land) };
  }
  // The stored row's own box (a small home's 9 x 9, a normal home's 21 x 21): never the kind's box.
  if (!insideColumns(request, plot)) {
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

/**
 * The row an existing answer hands back for a plot ask: a seen row is told now (the store sets `seen = 0` on it, Task 1b
 * step 2; a brain ask never carries `seen`), and a village ask sets the village flag on an unflagged row (setup.ts).
 */
function toldRow(row: ProtectedArea, village: boolean): ProtectedArea {
  const { seen: _seen, ...ordinary } = row;
  return village && row.village !== true ? { ...ordinary, village: true } : ordinary;
}

/** The rows left once `replaced` went, each plot's land handed on. */
function without(areas: readonly ProtectedArea[], replaced: readonly ProtectedArea[]): readonly ProtectedArea[] {
  return replaced.reduce((rows, removed) => afterRemoval(rows.filter((area) => area.regionId !== removed.regionId), removed), areas);
}

/** Whether two boxes share a block, on all three axes (`boxesOverlap`, setup.ts). */
function shareABlock(left: Pick<ProtectedArea, "min" | "max">, right: Pick<ProtectedArea, "min" | "max">): boolean {
  return (["x", "y", "z"] as const).every((axis) => left.min[axis] <= right.max[axis] && right.min[axis] <= left.max[axis]);
}

/**
 * The store's answer to a box request (`decideBox`, setup.ts) and the rows after it: the same box is the row already held (a
 * seen one is told now, and takes a village ask's flag); else a new row. A box for another owner first removes the seen rows
 * it shares a block with, but the plot it is built in and a farm or pen it stands beside, and tells that plot.
 */
export function boxAnswer(
  areas: readonly ProtectedArea[], request: AreaRequest, owner: string, dimension: string, regionId: number, self: string,
): { readonly answer: AreaOutcome; readonly areas: readonly ProtectedArea[] } {
  const existing = existingBox(areas, request, owner, dimension);
  if (existing !== undefined) {
    const row = existing.seen === true ? toldRow(existing, request.village === true) : existing;
    return { answer: { status: "succeeded", area: row, created: false }, areas: areas.map((area) => (area === existing ? row : area)) };
  }
  const replaced = sameOwner(owner, self) ? [] : areas.filter((area) => area.seen === true && area.regionId !== request.land
    && inDimension(area, dimension) && !standsBeside(ruleRow(area, dimension), { owner, self }) && shareABlock(area, request));
  let kept = without(areas, replaced);
  let landId: number | undefined;
  if (request.land !== undefined) {
    const joined = builtBoxLand(kept, { ...request, land: request.land }, owner, dimension);
    if ("error" in joined) return { answer: { status: "failed", error: joined.error }, areas };
    landId = joined.landId;
    kept = kept.map((area) => (area.regionId === request.land && area.seen === true ? toldRow(area, false) : area));
  }
  const area: ProtectedArea = { regionId, label: request.label, owner, min: request.min, max: request.max, ...(landId !== undefined && { landId }), ...(request.village === true && { village: true }) };
  return { answer: { status: "succeeded", area }, areas: [...kept, area] };
}

/**
 * The seen rows a told plot replaces: this dimension's seen rows the plot's box overlaps (`plotGap` -1), as the store
 * finds them (`decidePlotRow`, Task 1b step 2), but no farm or pen for a house, nor the reverse (`standsBeside`). Only a
 * plot of an owner other than the bot's own replaces any.
 */
function seenReplaced(areas: readonly ProtectedArea[], dimension: string, owner: string, self: string, request: PlotRequest): readonly ProtectedArea[] {
  if (sameOwner(owner, self)) return [];
  const askBox = plotBox(request.kind, request.centre, request.small);
  return areas.filter((area) => area.seen === true && inDimension(area, dimension)
    && !standsBeside(ruleRow(area, dimension), { kind: request.kind, owner, self }) && plotGap(ruleRow(area, dimension), askBox) === -1);
}

/**
 * The store's answer to a plot request (`answer`) and the rows after it (`areas`): the refusal, the row it already holds
 * (told), or the row to store (`created`, appended). A told plot first removes the seen rows it overlaps, with the land
 * hand-on, and only when it is created: a refusal changes nothing.
 */
export function plotAnswer(
  areas: readonly ProtectedArea[], request: PlotRequest, owner: string, dimension: string, regionId: number, self: string,
): { readonly answer: AreaOutcome; readonly areas: readonly ProtectedArea[] } {
  const village = request.village === true;
  const ask = { dimension, owner, kind: request.kind, centre: request.centre, village, self, ...(request.small === true && { small: true as const }) };
  const rulesOf = (rows: readonly ProtectedArea[]) => rows.map((area) => ruleRow(area, dimension));
  const first = decidePlot(rulesOf(areas), ask);
  const replaced = first.kind === "existing" ? [] : seenReplaced(areas, dimension, owner, self, request);
  const survivors = areas.filter((area) => !replaced.includes(area));
  const decision = replaced.length === 0 ? first : decidePlot(rulesOf(survivors), ask);
  const stored = (id: number): ProtectedArea => {
    const area = areas.find((known) => known.regionId === id);
    if (area === undefined) throw new Error(`no protected area #${id} in the fake`);
    return area;
  };
  switch (decision.kind) {
    case "existing": {
      const row = toldRow(stored(decision.row.regionId), village);
      return { answer: { status: "succeeded", area: row, created: false }, areas: areas.map((area) => (area.regionId === row.regionId ? row : area)) };
    }
    case "plot_overlap":
      return { answer: { status: "failed", error: refusalText("PLOT_OVERLAP", request.kind, stored(decision.row.regionId)) }, areas };
    case "not_touching":
      return { answer: { status: "failed", error: refusalText("PLOT_NOT_TOUCHING", request.kind) }, areas };
    case "limit_reached":
      return { answer: { status: "failed", error: refusalText("LAND_LIMIT_REACHED", request.kind) }, areas };
    case "create": {
      const kept = without(areas, replaced);
      // Decided again on the rows left: a land may have moved to its successor when its head row went (as the store reads).
      const landed = decidePlot(rulesOf(kept), ask);
      if (landed.kind !== "create") throw new Error("A plot was refused after its replaced rows were removed.");
      const area: ProtectedArea = {
        regionId, label: request.label, owner, min: landed.box.min, max: landed.box.max,
        plot: { kind: request.kind, centre: request.centre }, landId: landed.landId, dimension,
        ...(village && { village: true }),
      };
      return { answer: { status: "succeeded", area, created: true }, areas: [...kept, area] };
    }
  }
}

/** The rows of one land as an earlier run left it: the home's plot first (no land id), then its farms and pens; ids from `firstId`. `seen` marks every row seen (collaboration S1c). */
export function seededLand(
  land: { readonly home: Position; readonly farms?: readonly Position[]; readonly pens?: readonly Position[]; readonly seen?: boolean },
  owner: string,
  dimension: string,
  firstId: number,
): { readonly rows: ProtectedArea[]; readonly plots: SeededPlot[] } {
  const rows: ProtectedArea[] = [];
  const plots: SeededPlot[] = [];
  const add = (kind: PlotKind, centre: Position, landId: number | null) => {
    const box = plotBox(kind, centre);
    const regionId = firstId + rows.length;
    rows.push({ regionId, label: kind, owner, min: box.min, max: box.max, plot: { kind, centre }, landId, dimension, ...(land.seen === true && { seen: true }) });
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
