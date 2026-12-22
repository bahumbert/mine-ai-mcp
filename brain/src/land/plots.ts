// The brain's land (ADR-035): the plots a bot keeps, the places a new farm or pen plot may go (a plot of the land and one of
// 8 directions seen from it), and the calls that find, reserve and give back a plot. The plot rule itself is the store's
// (`src/world/plots.ts`); this file only asks it.
import { decidePlot, PLOT_CONTACT, plotBox, plotGap, plotHalf, sharedSide, type LandRow, type PlotBox, type PlotKind } from "../../../src/world/plots.ts";
import { sameOwner } from "../../../src/world/protected-regions.ts";
import type { AreaOutcome, BotSnapshot, Position, ProtectedArea } from "../runtime-client.ts";
import { HOME_LIGHT_RANGE } from "../skills/light-plan.ts";
import { sameDimension as sameDimensionName } from "../bot-data-sql.ts";
import type { SkillContext, SkillResult } from "../skills.ts";
import { isLevelingMargin, noteArea } from "../skills/protected-areas.ts";
import { homeWayOut } from "./way-out.ts";
import { placeText } from "../../../src/world/place-text.ts";
import type { LevelOptions, Zone } from "../building/terrain.ts";
import { farmPlot, type FarmSize } from "../farming/plot.ts";
import { isSoil as farmSoil, type TillFacts } from "../farming/site.ts";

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
}

/** A place beside one plot of the land: its spots in one of the 8 sectors around that plot, nearest to `standing` first, then x, z. */
export interface PlotPlace {
  readonly beside: Plot;
  readonly side: PlotSide;
  readonly spots: readonly Position[];
}

/** A place's judged ground (w2 Task 4b-2): its spot of least work and that work (dug + filled), or unread. */
export type PlaceWork = { readonly beside: Plot; readonly side: PlotSide } & ({ readonly spot: Position; readonly work: number } | { readonly unread: true });

/** The places the room line names, least work first; a place left out of the line is still accepted when named. */
export const ROOM_PLACES = 6;

/** Where the model or a player wants a new plot; each part optional (`beside` is a plot's name, `plotName`). */
export interface PlotWish {
  readonly beside?: string;
  readonly side?: PlotSide;
}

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

function horizontal(left: Position, right: Position): number {
  return Math.hypot(left.x - right.x, left.z - right.z);
}

const byRegionId = (left: Plot, right: Plot) => left.regionId - right.regionId;

export function spotKey(spot: Position): string {
  return `${spot.x},${spot.z}`;
}

function nearestFirst(list: readonly Position[], standing: Position): Position[] {
  return [...list].sort((left, right) => horizontal(left, standing) - horizontal(right, standing) || left.x - right.x || left.z - right.z);
}

/** A stored row as the plot rule reads it (an absent dimension is the bot's own, an absent land is null). */
export function ruleRow(area: ProtectedArea, dimension: string): LandRow {
  return {
    regionId: area.regionId,
    dimension: bareDimension(area.dimension ?? dimension),
    owner: area.owner,
    min: area.min,
    max: area.max,
    ...(area.plot !== undefined && { plot: area.plot }),
    landId: area.landId ?? null,
  };
}

/** The plot a stored row is, or undefined for a row that is no plot. */
function plotOf(area: ProtectedArea): Plot | undefined {
  if (area.plot === undefined) return undefined;
  return { regionId: area.regionId, kind: area.plot.kind, centre: area.plot.centre, landId: area.landId ?? area.regionId, min: area.min, max: area.max };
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
 * home plot is 21 x 21 around the door, and any plot, or another owner's box, in its way refuses it.
 */
export function homePlotClash(areas: readonly ProtectedArea[], owner: string, dimension: string, door: Position): ProtectedArea | undefined {
  const decision = homeDecision(areas, owner, dimension, door);
  if (decision.kind !== "plot_overlap") return undefined;
  return areas.find((area) => area.regionId === decision.row.regionId);
}

/** The store's decision on a home plot on `door` for `owner`, run on the rows of `areas` in `dimension`. */
function homeDecision(areas: readonly ProtectedArea[], owner: string, dimension: string, door: Position): ReturnType<typeof decidePlot> {
  const rows = areas.filter((area) => sameDimension(area, dimension)).map((area) => ruleRow(area, dimension));
  return decidePlot(rows, { dimension: bareDimension(dimension), owner, kind: "home", centre: door });
}

/** The plot of `plots` nearest to `at` horizontally (the first one on a tie), or undefined when there is none. */
function nearestPlot(plots: readonly Plot[], at: Position): Plot | undefined {
  let nearest: Plot | undefined;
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

/** Whether `box` lies in the columns of `outer` (x and z, whatever the rows): a built box inside its plot. */
export function insideColumns(box: { readonly min: Position; readonly max: Position }, outer: { readonly min: Position; readonly max: Position }): boolean {
  return box.min.x >= outer.min.x && box.max.x <= outer.max.x && box.min.z >= outer.min.z && box.max.z <= outer.max.z;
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
function blocked(areas: readonly ProtectedArea[], self: string, box: PlotBox): boolean {
  return areas.some((area) => {
    if (plotGap(area, box) !== -1) return false;
    if (area.plot !== undefined || !sameOwner(area.owner, self)) return true;
    return !contains(area, box) && !isLevelingMargin(area);
  });
}

/** The sector (8 of 45 degrees, north = -z; "north" on the centre) `at` lies in, seen from the plot's centre. */
export function sideOf(plot: Plot, at: Position): PlotSide {
  const dx = at.x - plot.centre.x;
  // Northward (-z) is the centre minus `at`: a zero difference is +0, so the centre itself reads north (atan2(0, -0) is south).
  const northward = plot.centre.z - at.z;
  const angle = (((Math.atan2(dx, northward) * 180) / Math.PI) + 360) % 360;
  return PLOT_SIDES[Math.round(angle / 45) % 8] ?? "north";
}

/** "home", "farm", "pen"; numbered by region id when the land has several of the kind: "pen 1", "pen 2". */
export function plotName(plot: Plot, land: readonly Plot[]): string {
  const sameKind = land.filter((other) => other.kind === plot.kind).sort(byRegionId);
  return sameKind.length === 1 ? plot.kind : `${plot.kind} ${sameKind.findIndex((other) => other.regionId === plot.regionId) + 1}`;
}

/** The centres a plot of half-width `half` has on the four faces of `plot`, one block beyond both halves (corners included). */
function faceCentres(plot: Plot, half: number): { readonly x: number; readonly z: number }[] {
  const reach = plotHalf(plot.kind) + half + 1;
  const centres: { readonly x: number; readonly z: number }[] = [];
  for (let x = plot.centre.x - reach; x <= plot.centre.x + reach; x += 1) {
    centres.push({ x, z: plot.centre.z - reach }, { x, z: plot.centre.z + reach });
  }
  for (let z = plot.centre.z - reach; z <= plot.centre.z + reach; z += 1) {
    centres.push({ x: plot.centre.x - reach, z }, { x: plot.centre.x + reach, z });
  }
  return centres;
}

/**
 * Every place with room: per plot of the land (by region id), the centres of a plot of `kind` that share at least
 * PLOT_CONTACT blocks of a side with THAT plot, on the row of the land's nearest plot, that no row of `areas` blocks,
 * grouped by `sideOf(plot, spot)` (sides clockwise from north). A spot touching two plots is in both places. A place
 * with no spot is not in the list.
 */
export function plotPlaces(kind: PlotKind, land: readonly Plot[], areas: readonly ProtectedArea[], standing: Position, self: string): readonly PlotPlace[] {
  const anchor = nearestPlot(land, standing);
  if (anchor === undefined) return [];
  const half = plotHalf(kind);
  const places: PlotPlace[] = [];
  for (const plot of [...land].sort(byRegionId)) {
    const groups = new Map<PlotSide, Position[]>();
    for (const { x, z } of faceCentres(plot, half)) {
      const centre: Position = { x, y: anchor.centre.y, z };
      const box = plotBox(kind, centre);
      if (sharedSide(box, plot) < PLOT_CONTACT || blocked(areas, self, box)) continue;
      const side = sideOf(plot, centre);
      groups.set(side, [...(groups.get(side) ?? []), centre]);
    }
    for (const side of PLOT_SIDES) {
      const spots = groups.get(side);
      if (spots !== undefined) places.push({ beside: plot, side, spots: nearestFirst(spots, standing) });
    }
  }
  return places;
}

/** The order places are named and taken in: least work first, ties in the list's order, unread last. */
export function lineOrder(work: readonly PlaceWork[]): PlaceWork[] {
  return [...work].sort((left, right) => {
    if ("unread" in left !== "unread" in right) return "unread" in left ? 1 : -1;
    return "unread" in left || "unread" in right ? 0 : left.work - right.work;
  });
}

/**
 * "room for a farm: south of your home (flat), north of your pen 1 (35 blocks to level), east of your home (unread)": the
 * places of `work` in {@link lineOrder}, a spot named once (by its first place), at most ROOM_PLACES; null when none.
 */
export function roomLine(kind: PlotKind, land: readonly Plot[], work: readonly PlaceWork[]): string | null {
  const named = new Set<string>();
  const parts: string[] = [];
  for (const place of lineOrder(work)) {
    if (parts.length === ROOM_PLACES) break;
    if ("spot" in place) {
      if (named.has(spotKey(place.spot))) continue;
      named.add(spotKey(place.spot));
    }
    const where = `${place.side} of your ${plotName(place.beside, land)}`;
    if ("unread" in place) parts.push(`${where} (unread)`);
    else parts.push(place.work === 0 ? `${where} (flat)` : `${where} (${place.work} blocks to level)`);
  }
  return parts.length === 0 ? null : `room for a ${kind}: ${parts.join(", ")}`;
}

/** Every place as unread work (what `findPlot` says before the ground is judged); a place whose spots an earlier place already holds is left out (a spot is named once). */
export function unreadWork(places: readonly PlotPlace[]): PlaceWork[] {
  const named = new Set<string>();
  const work: PlaceWork[] = [];
  for (const place of places) {
    const fresh = place.spots.some((spot) => !named.has(spotKey(spot)));
    for (const spot of place.spots) named.add(spotKey(spot));
    if (fresh) work.push({ beside: place.beside, side: place.side, unread: true });
  }
  return work;
}

const KEEP_HOME_REASON = "Keep my own digging out of my home.";

/**
 * The places a wish names: both parts, that place; `side` alone, that side of each plot (the land's first plot first); `beside` alone, any side of that
 * plot; none, every place. A bare kind with several plots of it ("pen") means any of them. `unknownName`: the wish names a
 * plot the land has not.
 */
function wishedPlaces(places: readonly PlotPlace[], land: readonly Plot[], wish: PlotWish): readonly PlotPlace[] | { readonly unknownName: string } {
  let wanted = places;
  if (wish.beside !== undefined) {
    const name = wish.beside.trim().toLowerCase();
    const plots = land.filter((plot) => {
      const own = plotName(plot, land);
      return own === name || own.split(" ")[0] === name;
    });
    if (plots.length === 0) return { unknownName: wish.beside };
    wanted = wanted.filter((place) => plots.some((plot) => plot.regionId === place.beside.regionId));
  }
  return wish.side === undefined ? wanted : wanted.filter((place) => place.side === wish.side);
}

/** `text`, followed by the room line when there is one. */
function withRoomLine(text: string, kind: PlotKind, land: readonly Plot[], work: readonly PlaceWork[]): string {
  const line = roomLine(kind, land, work);
  return line === null ? text : `${text}; ${line}`;
}

/** The order the spots of the wanted places are tried in; `plotByPlot`: `side` alone, the land's first plot first. */
type SpotOrder = (wanted: readonly PlotPlace[], plotByPlot: boolean) => readonly Position[];

/** The order without a survey: the spots nearest first (`side` alone: plot by plot, each nearest first already). */
function nearestOrder(standing: Position): SpotOrder {
  return (wanted, plotByPlot) => {
    const spots = new Map<string, Position>();
    for (const place of wanted) for (const spot of place.spots) spots.set(spotKey(spot), spot);
    return plotByPlot ? [...spots.values()] : nearestFirst([...spots.values()], standing);
  };
}

/** The spots a wish gets, or the refusal with the room line of every place; a named place without a spot takes no other. */
function spotsOf(
  kind: Exclude<PlotKind, "home">,
  places: readonly PlotPlace[],
  land: readonly Plot[],
  wish: PlotWish,
  order: SpotOrder,
  work: readonly PlaceWork[],
): { readonly spots: readonly Position[] } | { readonly refused: string } {
  const wanted = wishedPlaces(places, land, wish);
  const withLine = (head: string) => ({ refused: withRoomLine(head, kind, land, work) });
  if ("unknownName" in wanted) {
    return withLine(`you have no "${wanted.unknownName}" on this land, only ${[...land].sort(byRegionId).map((plot) => plotName(plot, land)).join(", ")}`);
  }
  if (wanted.length > 0) return { spots: order(wanted, wish.beside === undefined && wish.side !== undefined) };
  if (wish.beside !== undefined && wish.side !== undefined) return withLine(`no room for a ${kind} ${wish.side} of your ${wish.beside}`);
  if (wish.side !== undefined) return withLine(`no room for a ${kind} on the ${wish.side} side of your land`);
  if (wish.beside !== undefined) return withLine(`no room for a ${kind} beside your ${wish.beside}`);
  return { refused: `no room for a ${kind} touching your land` };
}

/**
 * The land's judged work and the order of its spots: from the context's survey (which judges a stale land first), else
 * every place unread and the spots nearest first.
 */
async function judgedPlaces(
  context: SkillContext,
  kind: Exclude<PlotKind, "home">,
  land: readonly Plot[],
  areas: readonly ProtectedArea[],
  places: readonly PlotPlace[],
  standing: Position,
): Promise<{ readonly work: () => readonly PlaceWork[]; readonly order: SpotOrder }> {
  const survey = context.landSurvey;
  const landId = land[0]?.landId;
  if (survey === undefined || landId === undefined) return { work: () => unreadWork(places), order: nearestOrder(standing) };
  if (survey.isStale(kind, landId)) await survey.judge(kind, context.runtime, land, areas, standing, context.self ?? "", { signal: context.signal, soil: context.soil });
  return {
    // A judge that failed left nothing of this land: the places are still named, unread.
    work: () => (survey.knows(kind, landId) ? survey.work(kind, landId, places) : unreadWork(places.filter((place) => !survey.held(kind, place)))),
    order: (wanted, plotByPlot) => survey.offer(kind, landId, wanted, plotByPlot, standing),
  };
}

/**
 * Finds a place, reserving nothing: the land (the home's land for a pen, the nearest for a farm), then the spots of the
 * wished place (none there: refused with the room line, no other place taken), or of every place, in the order of the
 * room line (nearest first without a survey). With no wish, an own farm plot with no farm note is offered first. An old
 * home with no plot gets its plot on its door first. `choose` judges the ground of the list; its refusal holds the place
 * of the first spot it passed.
 */
export async function findPlot(
  context: SkillContext,
  kind: Exclude<PlotKind, "home">,
  wish: PlotWish,
  choose: (spots: readonly Position[], land: readonly Plot[]) => Promise<{ readonly centre: Position } | { readonly refused: string }>,
): Promise<{ readonly centre: Position; readonly land: readonly Plot[] } | { readonly refused: string }> {
  const status = await context.runtime.status();
  const self = context.self ?? "";
  const home = context.home?.() ?? null;
  let areas = await context.runtime.protectedRegions();
  let own = ownPlots(areas, self, status.dimension);
  // A home of another dimension is no land here: its door is a cell of that dimension (the store keeps a plot where the bot is).
  const homeHere = home !== null && sameDimensionName(home.dimension, status.dimension) ? home : null;
  // A pen goes on this home's land, never another house's: its home gets a plot first, whatever other land the bot has.
  if (homeHere !== null && (kind === "pen" ? homeLand(own, homeHere.door).length === 0 : own.length === 0)) {
    const reserved = await protectPlot(context, "home", homeHere.door, homeHere.name, KEEP_HOME_REASON, context.self);
    if ("refused" in reserved) {
      const wayOut = homeWayOut(homePlotClash(areas, self, status.dimension, homeHere.door), self);
      return { refused: `your home has no plot: ${reserved.refused}${wayOut === null ? "" : `; ${wayOut}`}` };
    }
    areas = await context.runtime.protectedRegions();
    own = ownPlots(areas, self, status.dimension);
  }
  const land = kind === "pen" && homeHere !== null ? homeLand(own, homeHere.door) : landNear(own, status.position);
  if (land.length === 0) return { refused: "build a house first: a farm or a pen goes beside your land" };
  const here = areas.filter((area) => sameDimension(area, status.dimension));
  const places = plotPlaces(kind, land, here, status.position, self);
  const judged = await judgedPlaces(context, kind, land, here, places, status.position);

  const offered: Position[] = [];
  // With a named place nothing else is offered: the unnoted farm is another place, and the bot takes none by itself.
  if (kind === "farm" && wish.beside === undefined && wish.side === undefined) {
    const noted = context.farms ?? [];
    // Of this land only: a farm is made near the bot, and another land's farm is as far as that land.
    const unnoted = land.find((plot) => plot.kind === "farm" && !noted.some((farm) => sameCentre(farm.centre, plot.centre)));
    if (unnoted !== undefined) offered.push(unnoted.centre);
  }
  const wished = spotsOf(kind, places, land, wish, judged.order, judged.work());
  // No free spot: the unnoted farm plot is still offered.
  if ("refused" in wished && offered.length === 0) return wished;
  const spots = "refused" in wished ? [] : wished.spots;
  const chosen = await choose([...offered, ...spots], land);
  if ("refused" in chosen) {
    const [first] = spots;
    // A stopped step judged nothing: no place is held for it.
    if (first !== undefined && !context.signal.aborted) context.landSurvey?.hold(kind, land, first);
    return { refused: withRoomLine(chosen.refused, kind, land, judged.work()) };
  }
  return { centre: chosen.centre, land };
}

/** Reserves the plot on a chosen centre; `noteArea` on created or existing. */
export async function protectPlot(
  context: SkillContext,
  kind: PlotKind,
  centre: Position,
  label: string,
  reason: string,
  owner?: string,
): Promise<{ readonly plot: Plot; readonly created: boolean } | { readonly refused: string }> {
  const outcome = await context.runtime.protectPlot({ kind, centre, label, reason, ...(owner !== undefined && { owner }) });
  if (outcome.status === "failed") return { refused: outcome.error };
  const plot = plotOf(outcome.area);
  if (plot === undefined) return { refused: `the store kept no plot for ${label}` };
  if (outcome.created === true) context.landSurvey?.invalidate();
  noteArea(context, outcome.area);
  return { plot, created: outcome.created === true };
}

/**
 * Protects a built box in a plot (`protect_region` with corners and `land`); `noteArea`. A box stored earlier with no land
 * link (made before its plot) is given back and protected again in the plot's land, so the store links it.
 */
export async function protectBuilt(
  context: SkillContext,
  plot: Plot,
  box: { readonly min: Position; readonly max: Position },
  label: string,
  reason: string,
  owner?: string,
): Promise<AreaOutcome> {
  const request = { min: box.min, max: box.max, label, reason, land: plot.regionId, ...(owner !== undefined && { owner }) };
  let outcome = await context.runtime.protectRegion(request);
  if (outcome.status === "succeeded" && outcome.created === false && outcome.area.landId !== plot.landId) {
    // Protected again whatever the give-back answered: one cut before its answer may have removed the box, and the
    // store keeps one box for the same place and owner.
    await context.runtime.unprotectRegion(outcome.area.regionId);
    forgetArea(context, outcome.area.regionId);
    outcome = await context.runtime.protectRegion(request);
    // Refused with the land (the store keeps no box then): the box alone, as it was before the plot.
    if (outcome.status === "failed") {
      const { land: _land, ...alone } = request;
      outcome = await context.runtime.protectRegion(alone);
    }
  }
  if (outcome.status === "succeeded") noteArea(context, outcome.area);
  return outcome;
}

/** Forgets a region in `context.areas`, the protections this session knows of. */
function forgetArea(context: SkillContext, regionId: number): void {
  const index = context.areas?.findIndex((area) => area.regionId === regionId) ?? -1;
  if (index !== -1) context.areas?.splice(index, 1);
}

/**
 * Protects a house's box in the home plot `reserved` (`protectBuilt`); with no plot reserved (`refused`, the store's
 * text kept as `noPlot`) the box is protected alone, and with `undefined` (not a home) alone without a note. `noteArea` on success.
 */
export async function protectHouseBox(
  context: SkillContext,
  reserved: Awaited<ReturnType<typeof protectPlot>> | undefined,
  box: { readonly min: Position; readonly max: Position },
  label: string,
  reason: string,
  owner?: string,
): Promise<{ readonly outcome: AreaOutcome; readonly noPlot?: string }> {
  if (reserved === undefined) return { outcome: await protectAlone(context, box, label, reason, owner) };
  if ("refused" in reserved) return { outcome: await protectAlone(context, box, label, reason, owner), noPlot: reserved.refused };
  return { outcome: await protectBuilt(context, reserved.plot, box, label, reason, owner) };
}

/** A box protected with no plot (`protect_region` with its corners); `noteArea`. */
async function protectAlone(context: SkillContext, box: { readonly min: Position; readonly max: Position }, label: string, reason: string, owner?: string): Promise<AreaOutcome> {
  const outcome = await context.runtime.protectRegion({ min: box.min, max: box.max, label, reason, ...(owner !== undefined && { owner }) });
  if (outcome.status === "succeeded") noteArea(context, outcome.area);
  return outcome;
}

/** Forgets the areas `isGiven` names that are known here and no longer stored (a give-back cut before its answer). */
function forgetUnstored(context: SkillContext, rows: readonly ProtectedArea[], isGiven: (area: ProtectedArea) => boolean): void {
  for (const known of [...(context.areas ?? [])]) {
    if (isGiven(known) && !rows.some((row) => row.regionId === known.regionId)) forgetArea(context, known.regionId);
  }
}

/** Gives a plot and its built boxes back (`unprotect_region` each); removes them from `context.areas`. */
export async function releasePlot(context: SkillContext, plot: Plot): Promise<SkillResult> {
  const self = context.self ?? "";
  const { values: rows, complete } = await context.runtime.readProtectedRegions();
  const own = rows.find((area) => area.regionId === plot.regionId);
  // The land as the store holds it now: a land whose first plot was released was handed on, so the kept `plot.landId` may be stale.
  const landId = own === undefined ? plot.landId : own.landId ?? own.regionId;
  // Its built boxes first (no plot of their own, the plot's land, inside its columns), then the plot itself.
  const isBuilt = (area: ProtectedArea) => area.plot === undefined && (area.landId ?? area.regionId) === landId && sameOwner(area.owner, self) && insideColumns(area, plot);
  const built = rows.filter(isBuilt);
  const targets = own === undefined ? built : [...built, own];
  // A read cut short does not show that a row is gone.
  if (complete) forgetUnstored(context, rows, (area) => area.regionId === plot.regionId || isBuilt(area));
  if (own === undefined) context.landSurvey?.invalidate(plot.regionId);
  for (const target of targets) {
    const outcome = await context.runtime.unprotectRegion(target.regionId);
    if (outcome.status === "failed") return { status: "failed", detail: outcome.error };
    if (target.regionId === plot.regionId) context.landSurvey?.invalidate(plot.regionId);
    forgetArea(context, target.regionId);
  }
  return { status: "done", detail: `released the ${plot.kind} plot #${plot.regionId} and its ${built.length} built box${built.length === 1 ? "" : "es"}` };
}

/**
 * The one levelling call of a build on a plot, shared by the skill and the survey, so the work the model reads is the
 * work done. farm: the field `farmPlot(water, size)` gives (no border, as `farm-skill.ts`), level = water.y + 1, options
 * as today's farm call plus the lower rule on the water's row (amendment a2 D2; `isSoil` defaults to farmland or a block
 * of the `dirt` tag). pen: the 13 x 13 columns centred on the middle at size 9 (the fence box of `planPenAround` plus the
 * row outside it: `floor((size + 1) / 2) + 1` from the middle), level = middle.y, options `{ below: 1 }`.
 */
export function buildLevel(kind: "farm" | "pen", centre: Position, size: number, isSoil?: (name: string, tags: readonly string[]) => boolean): {
  readonly zone: Zone;
  readonly level: number;
  readonly options: LevelOptions & { readonly fillWith?: string };
} {
  if (kind === "farm") {
    const plot = farmPlot(centre, size as FarmSize);
    const water = plot.water;
    return {
      zone: { minX: plot.min.x, maxX: plot.max.x, minZ: plot.min.z, maxZ: plot.max.z },
      level: water.y + 1,
      options: {
        below: 1,
        placedLater: new Set([`${water.x},${water.y},${water.z}`]),
        fillWith: "dirt",
        oneLower: { water: { x: water.x, z: water.z }, newCells: true, isSoil: isSoil ?? farmSoilTest(undefined) },
      },
    };
  }
  const half = Math.floor((size + 1) / 2) + 1;
  return {
    zone: { minX: centre.x - half, maxX: centre.x + half, minZ: centre.z - half, maxZ: centre.z + half },
    level: centre.y,
    options: { below: 1 },
  };
}

/**
 * The farm's soil test for a cell that is not the water's: the site's rule (farmland, or a block a hoe tills), without the
 * blocks `facts` says a hoe failed on lately.
 */
export function farmSoilTest(facts: TillFacts | undefined): (name: string, tags: readonly string[]) => boolean {
  return (name, tags) => farmSoil(name, new Map([[name, tags]]), false, facts);
}
