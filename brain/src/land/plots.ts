// The brain's land (ADR-035): the plots a bot keeps and the rows they are kept in: which are its own, which lie near it, and
// which stored row a home plot's door clashes with. The plot rule itself is the store's (`src/world/plots.ts`); this file only
// asks it. Where a plot may go is `places.ts`, its reservation `reserve.ts`, its levelling `build-level.ts`.
import { decidePlot, insideColumns, plotBox, plotGap, plotHalfOf, plotsTouch, sameOwner, type LandRow, type PlotBox, type PlotKind } from "../../../src/world/plots.ts";
import type { BotSnapshot, Position, ProtectedArea } from "../runtime-client.ts";
import { HOME_LIGHT_RANGE } from "./light-range.ts";
import { sameDimension as sameDimensionName } from "../bot-data-sql.ts";
import { isLevelingMargin } from "../skills/protected-areas.ts";
import { placeText } from "../../../src/world/place-text.ts";
import { ZONE_KEEP_DISTANCE } from "../engine-settings.ts";
import { templateOfHouse, type Template } from "../building/templates.ts";

/** The eight sectors, clockwise from north (north is -z): the one list of side words; `PlotSide` and the step schemas take it. */
export const PLOT_SIDES = ["north", "north-east", "east", "south-east", "south", "south-west", "west", "north-west"] as const;

export type PlotSide = (typeof PLOT_SIDES)[number];

export interface Plot {
  readonly regionId: number;
  readonly kind: PlotKind;
  readonly centre: Position;
  /** The land's id: the region id of its first plot. */
  readonly landId: number;
  readonly min: Position;
  readonly max: Position;
  /** A home plot reserved for a free house ({@link FREE_PLOT_LABEL}): it is named so, never a home. */
  readonly free?: true;
  /** Its row is a village row: its contact is judged as a village's (`plotsTouch`). */
  readonly village?: true;
}

/** The label the store keeps for a free house's plot, the builder's own row and a member's alike (S3 D4). */
export const FREE_PLOT_LABEL = "free house";

/** A place beside one plot of the land: its spots in one of the 8 sectors around that plot, nearest to `standing` first, then x, z. */
export interface PlotPlace {
  readonly beside: Plot;
  readonly side: PlotSide;
  readonly spots: readonly Position[];
}

/** A place's judged ground (w2 Task 4b-2): its spot of least work and that work (dug + filled), or unread. */
export type PlaceWork = { readonly beside: Plot; readonly side: PlotSide } & ({ readonly spot: Position; readonly work: number } | { readonly unread: true });

/** The Minecraft dimension without its `minecraft:` prefix (the store keeps `overworld`, the snapshot says `minecraft:overworld`). */
export function bareDimension(dimension: string): string {
  return dimension.replace(/^minecraft:/u, "");
}

/** Whether a stored row lies in `dimension` (the snapshot's name; an absent row dimension is the bot's own). */
export function sameDimension(area: ProtectedArea, dimension: string): boolean {
  return sameDimensionName(area.dimension ?? dimension, dimension);
}

export function sameCentre(left: Position, right: Position): boolean {
  return left.x === right.x && left.y === right.y && left.z === right.z;
}

export function horizontal(left: Position, right: Position): number {
  return Math.hypot(left.x - right.x, left.z - right.z);
}

export const byRegionId = (left: Pick<Plot, "regionId">, right: Pick<Plot, "regionId">) => left.regionId - right.regionId;

export function spotKey(spot: Position): string {
  return `${spot.x},${spot.z}`;
}

/** A stored row as the plot rule reads it (an absent dimension is the bot's own, an absent land is null, a village flag is kept). */
export function ruleRow(area: ProtectedArea, dimension: string): LandRow {
  return {
    regionId: area.regionId,
    dimension: bareDimension(area.dimension ?? dimension),
    owner: area.owner,
    label: area.label,
    min: area.min,
    max: area.max,
    ...(area.plot !== undefined && { plot: area.plot }),
    landId: area.landId ?? null,
    ...(area.village === true && { village: true }),
    ...(area.seen === true && { seen: true }),
  };
}

/** The plot a stored row is, or undefined for a row that is no plot. */
export function plotOf(area: ProtectedArea): Plot | undefined {
  if (area.plot === undefined) return undefined;
  return { regionId: area.regionId, kind: area.plot.kind, centre: area.plot.centre, landId: area.landId ?? area.regionId, min: area.min, max: area.max, ...(area.label === FREE_PLOT_LABEL && { free: true as const }), ...(area.village === true && { village: true as const }) };
}

/** The bot's own plots in `dimension`, by region id; `landId` is the row's, else its own id. */
export function ownPlots(areas: readonly ProtectedArea[], self: string, dimension: string): Plot[] {
  const plots: Plot[] = [];
  for (const area of areas) {
    const plot = plotOf(area);
    if (plot !== undefined && sameOwner(area.owner, self) && sameDimension(area, dimension)) plots.push(plot);
  }
  return plots.sort(byRegionId);
}

/**
 * The stored row a home plot on `door` would overlap (the plot rule's `plot_overlap`), or undefined when it is free: the
 * home plot is 21 x 21 around the door (9 x 9 when `small`, a starter house's), and any plot, or another owner's box, in
 * its way refuses it. `self`, the storing bot, given when the home is another's: another's farm or pen is then not in
 * its way (`standsBeside`).
 */
export function homePlotClash(areas: readonly ProtectedArea[], owner: string, dimension: string, door: Position, small?: true, self?: string): ProtectedArea | undefined {
  // The rule answers an overlap only where a row's columns meet the plot, and it maps every row: a site search asks of tens of thousands of doors.
  const plot = plotBox("home", door, small);
  if (!areas.some((area) => plotGap(area, plot) === -1)) return undefined;
  const decision = homeDecision(areas, owner, dimension, door, small, self);
  if (decision.kind !== "plot_overlap") return undefined;
  return areas.find((area) => area.regionId === decision.row.regionId);
}

/**
 * The blocks a new home plot must be from a stored plot to clear it: the two halves and one block between (21 beside a
 * normal plot, 15 beside a small one, 9 when both are small). `small` is the new plot's.
 */
export function homeClearance(clashing: Pick<PlotBox, "min" | "max">, small?: true): number {
  return plotHalfOf(clashing) + plotHalfOf(plotBox("home", { x: 0, y: 0, z: 0 }, small)) + 1;
}

/** `true` when a template is a starter house (its home plot is 9 x 9; spec 2026-12-24-small-homes D7), else undefined. */
export function smallOf(template: Pick<Template, "starter">): true | undefined {
  return template.starter === true ? true : undefined;
}

/** `smallOf` of the template a house's record stands for, else undefined. */
export function starterPlot(house: Parameters<typeof templateOfHouse>[0] | undefined, templates?: ReadonlyMap<string, Template>): true | undefined {
  if (house === undefined) return undefined;
  const template = templateOfHouse(house, templates);
  return template === undefined ? undefined : smallOf(template);
}

/** The store's decision on a home plot on `door` for `owner`, run on the rows of `areas` in `dimension`. */
function homeDecision(areas: readonly ProtectedArea[], owner: string, dimension: string, door: Position, small?: true, self?: string): ReturnType<typeof decidePlot> {
  const rows = areas.filter((area) => sameDimension(area, dimension)).map((area) => ruleRow(area, dimension));
  return decidePlot(rows, { dimension: bareDimension(dimension), owner, kind: "home", centre: door, ...(small === true && { small: true }), ...(self !== undefined && { self }) });
}

/** The plot of `plots` nearest to `at` horizontally (the first one on a tie), or undefined when there is none. */
export function nearestPlot<Near extends Pick<Plot, "centre">>(plots: readonly Near[], at: Position): Near | undefined {
  let nearest: Near | undefined;
  let best = Infinity;
  for (const plot of plots) {
    const distance = horizontal(plot.centre, at);
    if (distance < best) {
      best = distance;
      nearest = plot;
    }
  }
  return nearest;
}

/** The plots of the land of the plot nearest to `at` (horizontally), in region id order. */
export function landNear(plots: readonly Plot[], at: Position): Plot[] {
  const nearest = nearestPlot(plots, at);
  if (nearest === undefined) return [];
  const landId = nearest.landId;
  return plots.filter((plot) => plot.landId === landId);
}

/** The plots of this home's land: the land of the home plot that holds `door`; none while this home has no plot. */
export function homeLand(plots: readonly Plot[], door: Position): Plot[] {
  const home = plots.find((plot) => plot.kind === "home" && insideColumns({ min: door, max: door }, plot));
  return home === undefined ? [] : plots.filter((plot) => plot.landId === home.landId);
}

/**
 * Why the bot is too far from `land` (plots of its dimension, `ownPlots`, not empty) for `works`, or null: within
 * HOME_LIGHT_RANGE blocks, horizontally, of the box of one of its plots (0 inside it). The text names the centre of the
 * plot nearest the bot, the place it goes to.
 */
export function landOutOfReach(land: readonly Plot[], status: Pick<BotSnapshot, "position" | "dimension">, works: string): string | null {
  const { x, z } = status.position;
  const distanceTo = (plot: Plot) => Math.hypot(Math.max(plot.min.x - x, x - plot.max.x, 0), Math.max(plot.min.z - z, z - plot.max.z, 0));
  const nearest = land.reduce((best, plot) => (distanceTo(plot) < distanceTo(best) ? plot : best));
  const away = distanceTo(nearest);
  return away > HOME_LIGHT_RANGE ? `your land is ${Math.round(away)} blocks away (${placeText(nearest.centre)}): ${works}; go there and send it there` : null;
}

/** Whether `inner` lies inside `outer` on all three axes. */
function contains(outer: PlotBox, inner: PlotBox): boolean {
  return inner.min.x >= outer.min.x && inner.max.x <= outer.max.x && inner.min.y >= outer.min.y && inner.max.y <= outer.max.y &&
    inner.min.z >= outer.min.z && inner.max.z <= outer.max.z;
}

/**
 * Whether a stored row blocks the candidate box `box` of an own plot. A plot of any owner, or another owner's row, blocks
 * wherever its columns meet the box (the store's rule, `blocksPlot`); an own plain box blocks unless it holds the whole box or is a leveling margin.
 */
export function blocked(areas: readonly ProtectedArea[], self: string, box: PlotBox): boolean {
  return areas.some((area) => {
    if (plotGap(area, box) !== -1) return false;
    if (area.plot !== undefined || !sameOwner(area.owner, self)) return true;
    return !contains(area, box) && !isLevelingMargin(area);
  });
}

/**
 * The bases a new farm or pen keeps its distance from (spec D8): the rows of others that are a plot row or a seen row, and a
 * neighbour's house, plot or box. Not a village row (a village's own land is not a zone), not a row joined to a village row
 * or to the bot's own home plot (`touchesKeptLand`: that land is the row's own), and not a plain unseen box or a levelling
 * margin.
 */
export function knownBases(areas: readonly ProtectedArea[], self: string): readonly ProtectedArea[] {
  return areas.filter((area) => !sameOwner(area.owner, self) && isBaseRow(area) && !touchesKeptLand(area, areas, self));
}

/** Whether a row of another is a base by its own kind: a neighbour's always, else a plot or seen row that is no village row. */
function isBaseRow(area: ProtectedArea): boolean {
  return area.neighbour === true || (area.village !== true && (area.seen === true || area.plot !== undefined));
}

/**
 * The bases a new house keeps its distance from: `bases` without the land of `partner`, a pending move's. The mover lives
 * beside them, and with them away the house is planned where the bot stands (live finds Task 4).
 */
export function basesApartFrom(bases: readonly ProtectedArea[], partner: string | undefined): readonly ProtectedArea[] {
  return partner === undefined ? bases : bases.filter((base) => !sameOwner(base.owner, partner));
}

/**
 * Whether `area` is joined by its sides (`plotsTouch`) to a village row (not a neighbour's) or to the bot's own home plot
 * row: a village home on its full 21 x 21 box, a small one too.
 */
function touchesKeptLand(area: ProtectedArea, areas: readonly ProtectedArea[], self: string): boolean {
  return areas.some((other) => other !== area && ((other.village === true && other.neighbour !== true) || (other.plot?.kind === "home" && sameOwner(other.owner, self))) && plotsTouch(other, area));
}

/**
 * The bases whose zone keeps the candidate box `box` out (spec D8): a base nearer than `ZONE_KEEP_DISTANCE` free blocks, and
 * nearer to the box than any box of `land` already is (a land that comes that close to a base already keeps the sides that
 * come no closer). With `land` empty the limit is the constant alone. An overlap of a land box and a base (-1) keeps nothing out.
 */
export function nearOthersZone(bases: readonly ProtectedArea[], box: PlotBox, land: readonly PlotBox[] = []): ProtectedArea[] {
  return bases.filter((base) => {
    const gap = plotGap(base, box);
    const limit = land.reduce((least, own) => Math.min(least, plotGap(base, own)), ZONE_KEEP_DISTANCE);
    return gap < limit;
  });
}
