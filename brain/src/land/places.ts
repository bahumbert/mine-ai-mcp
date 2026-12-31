// Where a new farm, pen or warehouse plot goes (any non-home kind): the places beside each plot of a land, their judged work and the room line, and `findPlot`,
// which picks the spot a wish names. The plot rows and lands are `plots.ts`, the farm's land and whose it is `farm-land.ts`;
// the reservation is `reserve.ts`.
import { PLOT_CONTACT, plotBox, plotHalf, plotHalfOf, sameOwner, sharedSide, type PlotBox, type PlotKind } from "../../../src/world/plots.ts";
import { ZONE_KEEP_DISTANCE } from "../engine-settings.ts";
import { claimsOver, describeClaimBlocker } from "../protected-areas.ts";
import type { Position, ProtectedArea, SignClaimFact } from "../runtime-client.ts";
import { areaNamed } from "../skills/protected-areas.ts";
import { cutText, saidText } from "../said-text.ts";
import type { SkillContext } from "../skills.ts";
import { sameDimension as sameDimensionName } from "../bot-data-sql.ts";
import { plotField } from "../farming/field.ts";
import { farmLand, homeUnplotted, ownerWords, type LandPlot } from "./farm-land.ts";
import { areaKey } from "../runtime-types.ts";
import { isPosition, plotSaid } from "./plot-said.ts";
import { homeWayOut } from "./way-out.ts";
import { protectPlot } from "./reserve.ts";
import {
  blocked,
  byRegionId,
  FREE_PLOT_LABEL,
  homeLand,
  homePlotClash,
  horizontal,
  knownBases,
  landNear,
  nearestPlot,
  nearOthersZone,
  ownPlots,
  PLOT_SIDES,
  sameCentre,
  starterPlot,
  sameDimension,
  spotKey,
  type PlaceWork,
  type Plot,
  type PlotPlace,
  type PlotSide,
} from "./plots.ts";

/**
 * Where the model or a player wants a new plot; each part optional (`beside` is a plot's name, `plotName`). `isSideAlone`: a
 * side alone names one place of one plot, the one the room line names on that side; with several plots named there, the
 * refusal names them.
 */
export interface PlotWish {
  readonly beside?: string;
  readonly side?: PlotSide;
  readonly isSideAlone?: boolean;
}

/** The places the room line names, least work first; a place left out of the line is still accepted when named. */
export const ROOM_PLACES = 6;

/** A `beside` without the "your" the room line puts before the bot's own plots. */
const withoutYour = (beside: string): string => beside.trim().replace(/^your /iu, "");

/**
 * Whether a `beside` names this plot: its name, its first word (a bare "farm" names any farm plot), or `<kind> 1` for the
 * only plot of a kind; the bot's own with or without "your" in front, a member's with or without its owner in front, quoted
 * or not ("Theo's farm"). Case and spaces at the ends do not count.
 */
export function namesPlot(plot: LandPlot, land: readonly LandPlot[], beside: string): boolean {
  let name = beside.trim().toLowerCase();
  if (plot.member !== undefined) {
    const lead = [`${plot.member}'s `, `${JSON.stringify(plot.member)}'s `].find((words) => name.startsWith(words.toLowerCase()));
    if (lead !== undefined) name = name.slice(lead.length);
  } else name = withoutYour(name);
  const own = kindName(plot, land);
  return own === name || own.split(" ")[0] === name || (own === plot.kind && name === `${plot.kind} 1`);
}

/** The plots a `beside` names: the bot's own when one of them has that name, else the members'. */
export function plotsNamed(land: readonly LandPlot[], beside: string): readonly LandPlot[] {
  const named = land.filter((plot) => namesPlot(plot, land, beside));
  const own = named.filter((plot) => plot.member === undefined);
  return own.length > 0 ? own : named;
}

/** Another member's home plot: its house is theirs, and no new farm or pen of the bot's is placed by it; the village warehouse or a free house may be. */
function isMemberHome(plot: LandPlot, placed: PlotKind): boolean {
  return (placed === "farm" || placed === "pen") && plot.kind === "home" && plot.member !== undefined;
}

/** The words of a place as the room line names it: "south-west of your home" (a member's plot is named without "your": `roomLine`). */
export function placeWords(side: PlotSide, plot: string): string {
  return `${side} of your ${plot}`;
}

/**
 * The wish as the words of `beside` read it: a `beside` that names no plot of the land but is a side ("west") or a place
 * in the room line's words ("north of your pen 2") is that side, or that side of that plot, and the words win over a
 * `side` given with them. Any other wish, and the same object back.
 */
export function readWish(land: readonly Plot[], wish: PlotWish): PlotWish {
  const beside = wish.beside;
  if (beside === undefined || land.some((plot) => namesPlot(plot, land, beside))) return wish;
  const text = beside.trim().toLowerCase();
  if (isPlotSide(text)) return { side: text };
  const at = text.indexOf(" of your ");
  if (at <= 0) return wish;
  const side = text.slice(0, at);
  const plot = text.slice(at + " of your ".length).trim();
  if (!isPlotSide(side) || !land.some((candidate) => namesPlot(candidate, land, plot))) return wish;
  return { beside: plot, side };
}

/**
 * A `beside` that names a plot of the bot's own area (a number, a label, a box or a point, `plotSaid`) is that plot's name, so
 * the wish reads as the plot's name: any plot for every kind but a farm; for a farm a pen's or the home's plot, never a farm's (that stays
 * refused as today) nor a position (a farm's position is its own farm, `namedFarm`). A `beside` naming a plot of the land, or no plot
 * the bot's areas say, is the same wish back.
 */
export function besideSaid(kind: PlotKind, wish: PlotWish, land: readonly Plot[], here: readonly ProtectedArea[], self: string): PlotWish {
  const beside = wish.beside;
  if (beside === undefined || land.some((plot) => namesPlot(plot, land, beside))) return wish;
  if (kind === "farm" && isPosition(beside)) return wish;
  const plot = plotSaid(land, here, self, beside);
  if (plot === undefined || (kind === "farm" && plot.kind === "farm")) return wish;
  return { ...wish, beside: plotName(plot, land) };
}

function isPlotSide(text: string): text is PlotSide {
  return (PLOT_SIDES as readonly string[]).includes(text);
}

function nearestFirst(list: readonly Position[], standing: Position): Position[] {
  return [...list].sort((left, right) => horizontal(left, standing) - horizontal(right, standing) || left.x - right.x || left.z - right.z);
}

/** The sector (8 of 45 degrees, north = -z; "north" on the centre) `at` lies in, seen from the plot's centre. */
export function sideOf(plot: Plot, at: Position): PlotSide {
  const dx = at.x - plot.centre.x;
  // Northward (-z) is the centre minus `at`: a zero difference is +0, so the centre itself reads north (atan2(0, -0) is south).
  const northward = plot.centre.z - at.z;
  const angle = (((Math.atan2(dx, northward) * 180) / Math.PI) + 360) % 360;
  return PLOT_SIDES[Math.round(angle / 45) % 8] ?? "north";
}

/** "home", "farm", "pen", "free house"; numbered by region id when its owner has several of the name on the land: "pen 1", "pen 2". */
function kindName(plot: LandPlot, land: readonly LandPlot[]): string {
  const nameOf = (of: LandPlot) => (of.free === true ? FREE_PLOT_LABEL : of.kind);
  const name = nameOf(plot);
  const sameName = land.filter((other) => nameOf(other) === name && other.member === plot.member).sort(byRegionId);
  return sameName.length === 1 ? name : `${name} ${sameName.findIndex((other) => other.regionId === plot.regionId) + 1}`;
}

/** The plot's name on the land: the bot's own by its kind ("pen 2"), a member's led by its owner (`"Theo"'s farm`). */
export function plotName(plot: LandPlot, land: readonly LandPlot[]): string {
  // The plot as the land holds it now (a survey's place may keep an older copy of the plot).
  const held = land.find((other) => other.regionId === plot.regionId) ?? plot;
  return held.member === undefined ? kindName(held, land) : `${ownerWords(held.member)} ${kindName(held, land)}`;
}

/** A plot as a sentence names it: the bot's own with "your" ("your pen 2"), a member's by its owner ({@link plotName}). */
export function plotWords(plot: LandPlot, land: readonly LandPlot[]): string {
  const held = land.find((other) => other.regionId === plot.regionId) ?? plot;
  return held.member === undefined ? `your ${plotName(plot, land)}` : plotName(plot, land);
}

/** The centres a plot of half-width `half` has on the four faces of `plot`, one block beyond both halves (corners included). The stored plot's half is its own box's (a small home's is 4). */
function faceCentres(plot: Plot, half: number): { readonly x: number; readonly z: number }[] {
  const reach = plotHalfOf(plot) + half + 1;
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
 * Every place with room: per plot of the land (by region id; never another member's home plot), the centres of a plot of
 * `kind` that share at least PLOT_CONTACT blocks of a side with THAT plot, on the row of the land's nearest plot, that no
 * row of `areas` blocks, grouped by `sideOf(plot, spot)` (sides clockwise from north). A spot touching two plots is in
 * both places. A place with no spot is not in the list.
 */
export function plotPlaces(kind: PlotKind, land: readonly LandPlot[], areas: readonly ProtectedArea[], standing: Position, self: string): readonly PlotPlace[] {
  const anchor = nearestPlot(land, standing);
  if (anchor === undefined) return [];
  const half = plotHalf(kind);
  const bases = knownBases(areas, self);
  // Each plot's stored box: a small home's is 9 x 9, not its kind's side.
  const landBoxes = land.map((other): PlotBox => ({ min: other.min, max: other.max }));
  const places: PlotPlace[] = [];
  for (const plot of land.filter((other) => !isMemberHome(other, kind)).sort(byRegionId)) {
    const groups = new Map<PlotSide, Position[]>();
    for (const { x, z } of faceCentres(plot, half)) {
      const centre: Position = { x, y: anchor.centre.y, z };
      const box = plotBox(kind, centre);
      if (sharedSide(box, plot) < PLOT_CONTACT || blocked(areas, self, box)) continue;
      if (kind !== "home" && nearOthersZone(bases, box, landBoxes).length > 0) continue;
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

/** What leaves a land no place for a plot of `kind`: the rows of others that block a centre touching it, and the boxes of those centres. */
export interface RoomBlockers {
  readonly areas: readonly ProtectedArea[];
  readonly boxes: readonly PlotBox[];
  /** The bases (another's plot or seen row) whose zone keeps a box out, where no overlapping row blocks it (spec D8). */
  readonly zones: readonly ProtectedArea[];
}

/** {@link RoomBlockers} of a land, read as {@link plotPlaces} reads its places: an own row in the way is the bot's to move, and is not named. */
export function roomBlockers(kind: PlotKind, land: readonly Plot[], areas: readonly ProtectedArea[], standing: Position, self: string): RoomBlockers {
  const anchor = nearestPlot(land, standing);
  const found = new Map<number, ProtectedArea>();
  const zoned = new Map<number, ProtectedArea>();
  const boxes: PlotBox[] = [];
  const bases = knownBases(areas, self);
  // Each plot's stored box: a small home's is 9 x 9, not its kind's side.
  const landBoxes = land.map((other): PlotBox => ({ min: other.min, max: other.max }));
  if (anchor === undefined) return { areas: [], boxes, zones: [] };
  for (const plot of land.filter((other) => !isMemberHome(other, kind))) {
    for (const { x, z } of faceCentres(plot, plotHalf(kind))) {
      const box = plotBox(kind, { x, y: anchor.centre.y, z });
      if (sharedSide(box, plot) < PLOT_CONTACT) continue;
      const others = areas.filter((area) => !sameOwner(area.owner, self) && blocked([area], self, box));
      if (others.length > 0) boxes.push(box);
      for (const area of others) found.set(area.regionId, area);
      if (others.length > 0 || kind === "home") continue;
      for (const base of nearOthersZone(bases, box, landBoxes)) zoned.set(base.regionId, base);
    }
  }
  return {
    areas: [...found.values()].sort(byRegionId),
    boxes,
    zones: [...zoned.values()].sort(byRegionId),
  };
}

/**
 * What is in the way of a land with no place for a plot, as the refusal's last words: the areas of others over the places
 * touching it, and the sign claims over those same places (main's farm refusal named both; a claim alone leaves the places,
 * and the ground check names it). No `ignore_claims` is offered: it would not lift the area.
 */
export function noRoomWhy(self: string | undefined, inTheWay: RoomBlockers, claims: readonly SignClaimFact[]): string {
  const parts: string[] = [];
  if (inTheWay.areas.length > 0) {
    const claimed = claims.filter((claim) => inTheWay.boxes.some((box) => claimsOver([claim], box).length > 0));
    const named = [`protected area${inTheWay.areas.length === 1 ? "" : "s"} ${inTheWay.areas.map((area) => areaNamed(area, self)).join(", ")}`, ...claimed.map(describeClaimBlocker)];
    parts.push(`in the way beside your land: ${named.join(" and ")}`);
  }
  if (inTheWay.zones.length > 0) {
    const owners = inTheWay.zones.filter((base, index) => inTheWay.zones.findIndex((other) => sameOwner(other.owner, base.owner)) === index).map((base) => `${JSON.stringify(base.owner)}'s land`);
    parts.push(`too close to ${owners.join(" and ")} (a new farm, pen or warehouse keeps ${ZONE_KEEP_DISTANCE} free blocks from it)`);
  }
  return parts.length === 0 ? "" : `; ${parts.join("; ")}`;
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
export function roomLine(kind: PlotKind, land: readonly LandPlot[], work: readonly PlaceWork[]): string | null {
  return placesLine(`room for a ${kind}`, work, (plot) => plotWords(plot, land), (place) => {
    if ("unread" in place) return " (unread)";
    return place.work === 0 ? " (flat)" : ` (${place.work} blocks to level)`;
  });
}

/**
 * "<lead>: south of <plot>, ...": the places of `work` in {@link lineOrder}, each named by `words` and followed by its
 * `note`, a spot named once (by its first place), at most ROOM_PLACES; null when none.
 */
export function placesLine(lead: string, work: readonly PlaceWork[], words: (plot: Plot) => string, note: (place: PlaceWork) => string): string | null {
  const parts = linePlaces(work).map((place) => `${place.side} of ${words(place.beside)}${note(place)}`);
  return parts.length === 0 ? null : `${lead}: ${parts.join(", ")}`;
}

/** The places a room line names, in its order: {@link lineOrder}, a spot named once (by its first place), at most ROOM_PLACES. */
function linePlaces(work: readonly PlaceWork[]): PlaceWork[] {
  const named = new Set<string>();
  const kept: PlaceWork[] = [];
  for (const place of lineOrder(work)) {
    if (kept.length === ROOM_PLACES) break;
    if ("spot" in place) {
      if (named.has(spotKey(place.spot))) continue;
      named.add(spotKey(place.spot));
    }
    kept.push(place);
  }
  return kept;
}

/**
 * The plots a side alone means: those with a place on `side` among the places the room line names (with none of those on
 * the side, among all the places). The model reads that line, so a plot it does not name is not offered.
 */
function sideAlonePlots(work: readonly PlaceWork[], side: PlotSide): ReadonlySet<number> {
  const onSide = (places: readonly PlaceWork[]) => places.filter((place) => place.side === side);
  const inLine = onSide(linePlaces(work));
  return new Set((inLine.length > 0 ? inLine : onSide(work)).map((place) => place.beside.regionId));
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

/** A `beside` a wish cannot take: a name the land lacks, or another member's home plot. */
type Unwished = { readonly unknownName: string } | { readonly memberHome: string };

/**
 * The places a wish names: both parts, that place; `side` alone, that side of each plot (the land's first plot first); `beside` alone, any side of that
 * plot; none, every place. A bare kind with several plots of it ("pen") means any of them.
 */
function wishedPlaces(kind: PlotKind, places: readonly PlotPlace[], land: readonly LandPlot[], wish: PlotWish): readonly PlotPlace[] | Unwished {
  let wanted = places;
  const beside = wish.beside;
  if (beside !== undefined) {
    const plots = plotsNamed(land, beside);
    if (plots.length === 0) return { unknownName: beside };
    if (plots.every((plot) => isMemberHome(plot, kind))) return { memberHome: plotName(plots[0]!, land) };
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

/** The step that makes room for a kind with no place touching its land (the refusal names it unless `short`). */
const NO_ROOM_STEP: Record<PlotKind, string> = {
  home: "build a house on open ground, a free house goes beside a plot of your land, then send this again there",
  farm: "no farm can be made beside your land for now",
  pen: "build a house on open ground and set_home it, a pen goes beside your home's land, then send this again",
  warehouse: "build a house on open ground, a warehouse goes beside a plot of your land, then send this again there",
};

/** Said in place of a farm refusal and its room line when the ground is all that stands against every place. */
const NO_FARM_GROUND = `no ground for a farm on any place touching your land: each was judged (water, stone or no soil), so ${NO_ROOM_STEP.farm}`;

/**
 * Whether {@link NO_FARM_GROUND} is true of a farm step's refusal: the survey judged this land, its places leave the room
 * line empty, and nothing of another's is the cause: not an area over a spot beside the land or this refusal
 * (`byOthers`), nor a live hold on the land. `short`: a caller whose text names no step.
 */
function noFarmGround(
  context: SkillContext,
  kind: PlotKind,
  land: readonly Plot[],
  places: readonly PlotPlace[],
  work: readonly PlaceWork[],
  short: boolean,
  byOthers: boolean,
): boolean {
  const survey = context.landSurvey;
  const landId = land[0]?.landId;
  if (kind !== "farm" || short || byOthers || places.length === 0) return false;
  if (survey === undefined || landId === undefined || !survey.knows(kind, landId) || survey.heldForOther(kind, land)) return false;
  return roomLine(kind, land, work) === null;
}

/** The spots a wish gets, or the refusal with the room line of every place; a named place without a spot takes no other. */
function spotsOf(
  kind: PlotKind,
  places: readonly PlotPlace[],
  land: readonly LandPlot[],
  wish: PlotWish,
  order: SpotOrder,
  work: readonly PlaceWork[],
  style: { readonly short: boolean; readonly unknownEnd?: string },
): { readonly spots: readonly Position[] } | { readonly refused: string } {
  const wanted = wishedPlaces(kind, places, land, wish);
  const withLine = (head: string) => ({ refused: withRoomLine(head, kind, land, work) });
  if ("unknownName" in wanted) {
    const told = withLine(`you have no ${saidText(wanted.unknownName, 96)} on this land, only ${[...land].sort(byRegionId).map((plot) => plotName(plot, land)).join(", ")}`);
    return style.unknownEnd === undefined ? told : { refused: `${told.refused}; ${style.unknownEnd}` };
  }
  if ("memberHome" in wanted) return withLine(`${wanted.memberHome} is theirs: a new ${kind} goes beside a farm or pen plot, or your own home, named as "beside"`);
  if (wish.isSideAlone === true && wish.beside === undefined && wish.side !== undefined) {
    const ids = sideAlonePlots(work, wish.side);
    const plots = land.filter((plot) => ids.has(plot.regionId)).sort(byRegionId);
    if (plots.length > 1) {
      const names = plots.map((plot) => plotWords(plot, land));
      return withLine(`${names.join(" and ")} ${plots.length === 2 ? "both have" : "each have"} a place on the ${wish.side} side: name one as "beside" with "side": "${wish.side}"`);
    }
    if (plots.length === 1) return { spots: order(wanted.filter((place) => place.beside.regionId === plots[0]!.regionId), true) };
  }
  if (wanted.length > 0) return { spots: order(wanted, wish.beside === undefined && wish.side !== undefined) };
  const named = wish.beside === undefined ? undefined : plotsNamed(land, wish.beside)[0];
  const at = named?.member === undefined ? `your ${cutText(withoutYour(wish.beside ?? ""), 96)}` : plotName(named, land);
  if (wish.beside !== undefined && wish.side !== undefined) return withLine(`no room for a ${kind} ${wish.side} of ${at}`);
  if (wish.side !== undefined) return withLine(`no room for a ${kind} on the ${wish.side} side of your land`);
  if (wish.beside !== undefined) return withLine(`no room for a ${kind} beside ${at}`);
  return { refused: style.short ? `no room for a ${kind} touching your land` : `no room for a ${kind} touching your land: ${NO_ROOM_STEP[kind]}` };
}

/**
 * The land's judged work and the order of its spots: from the context's survey (which judges a stale land first), else
 * every place unread and the spots nearest first.
 */
async function judgedPlaces(
  context: SkillContext,
  kind: PlotKind,
  land: readonly Plot[],
  areas: readonly ProtectedArea[],
  places: readonly PlotPlace[],
  standing: Position,
): Promise<{ readonly work: () => readonly PlaceWork[]; readonly order: SpotOrder }> {
  const survey = context.landSurvey;
  const landId = land[0]?.landId;
  // The survey judges ground for farms, pens and warehouses: a free house's places are named unread, nearest first.
  if (survey === undefined || landId === undefined || kind === "home") return { work: () => unreadWork(places), order: nearestOrder(standing) };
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
 * of the first spot it passed (none when it says `groundUnjudged`, and then no room line either; `byOthers`: another's
 * area or claim kept it off, which the hold keeps). A farm with no place left for the ground's sake is told so
 * ({@link noFarmGround}). `short`: the no-room refusal names no step (a caller whose text ends a success). `noRoom`:
 * the last words of a refusal for a land with no place at all, from what is in the way (not with `short`). `unknownEnd`:
 * the words ending the refusal of a name the land has not, when the land holds no farm plot (a first farm: the step
 * finds the place itself), only while the room line names a place; the ground's text alone when no place is left.
 */
export async function findPlot(
  context: SkillContext,
  kind: PlotKind,
  wish: PlotWish,
  choose: (spots: readonly Position[], land: readonly Plot[]) => Promise<{ readonly centre: Position } | { readonly refused: string; readonly groundUnjudged?: true; readonly byOthers?: true }>,
  short = false,
  noRoom?: (inTheWay: RoomBlockers) => string,
  unknownEnd?: string,
): Promise<{ readonly centre: Position; readonly land: readonly LandPlot[] } | { readonly refused: string }> {
  const status = await context.runtime.status();
  const self = context.self ?? "";
  const home = context.home?.() ?? null;
  let areas = await context.runtime.protectedRegions();
  let own = ownPlots(areas, self, status.dimension);
  // A home of another dimension is no land here: its door is a cell of that dimension (the store keeps a plot where the bot is).
  const homeHere = home !== null && sameDimensionName(home.dimension, status.dimension) ? home : null;
  // A pen goes on this home's land, never another house's: its home gets a plot first, whatever other land the bot has.
  // A moved home on no plot gets one first too: the land it left is none of its, and the store's refusal is the reason.
  if (homeHere !== null && (own.length === 0 || (kind === "pen" ? homeLand(own, homeHere.door).length === 0 : homeUnplotted(areas, self, status.dimension, homeHere)))) {
    // A starter house's plot is its own 9 x 9 (spec 2026-12-24-small-homes D7): asked for small, and its clash judged so.
    const small = starterPlot(homeHere.house, context.templates);
    const reserved = await protectPlot(context, "home", homeHere.door, homeHere.name, KEEP_HOME_REASON, context.self, { small });
    if ("refused" in reserved) {
      const wayOut = homeWayOut(homePlotClash(areas, self, status.dimension, homeHere.door, small), self, small);
      return { refused: `your home has no plot: ${reserved.refused}${wayOut === null ? "" : `; ${wayOut}`}` };
    }
    areas = await context.runtime.protectedRegions();
    own = ownPlots(areas, self, status.dimension);
  }
  // A farm is worked on the worked land (after a move, the land of the new door); a pen stays on its home's land.
  const penLand = () => (homeHere === null ? landNear(own, status.position) : homeLand(own, homeHere.door));
  const land: readonly LandPlot[] = kind === "pen" ? penLand() : farmLand(areas, self, status.dimension, homeHere, status.position);
  if (land.length === 0) return { refused: `build a house first: ${kind === "home" ? "a free house" : "a farm or a pen"} goes beside your land` };
  const here = areas.filter((area) => sameDimension(area, status.dimension));
  const places = plotPlaces(kind, land, here, status.position, self);
  const judged = await judgedPlaces(context, kind, land, here, places, status.position);
  const read = readWish(land, besideSaid(kind, wish, land, here, self));

  const offered: Position[] = [];
  // With a named place nothing else is offered: the unnoted farm is another place, and the bot takes none by itself.
  if (kind === "farm" && read.beside === undefined && read.side === undefined) {
    const noted = context.farms ?? [];
    // Of this land only: a farm is made near the bot, and another land's farm is as far as that land. The bot's own plots come
    // first; another member's farm is offered only with its farmland standing (a bare plot of theirs is not the bot's to make a farm on).
    for (const plot of [...land].sort((a, b) => Number(a.member !== undefined) - Number(b.member !== undefined))) {
      if (plot.kind !== "farm" || noted.some((farm) => sameCentre(farm.centre, plot.centre))) continue;
      if (plot.member === undefined || (await tendableFarm(context.runtime, plot.centre))) {
        offered.push(plot.centre);
        break;
      }
    }
  }
  // The ending sends the bot to a place the room line names: with no room line there is none, so no ending.
  const firstFarmEnd = land.some((plot) => plot.kind === "farm") || roomLine(kind, land, judged.work()) === null ? undefined : unknownEnd;
  const wished = spotsOf(kind, places, land, read, judged.order, judged.work(), { short, unknownEnd: firstFarmEnd });
  // Others' areas over spots beside the land, or the zone of another's land, took places before any ground was judged.
  const inTheWay = roomBlockers(kind, land, here, status.position, self);
  const taken = inTheWay.areas.length > 0 || inTheWay.zones.length > 0;
  // No free spot: the unnoted farm plot is still offered.
  if ("refused" in wished && offered.length === 0) {
    if (noFarmGround(context, kind, land, places, judged.work(), short, taken)) return { refused: NO_FARM_GROUND };
    return places.length > 0 || short || noRoom === undefined ? wished : { refused: `${wished.refused}${noRoom(inTheWay)}` };
  }
  const spots = "refused" in wished ? [] : wished.spots;
  const chosen = await choose([...offered, ...spots], land);
  if ("refused" in chosen) {
    // A refusal that judged no ground (a claim over every spot, spec 2026-12-24-small-homes D7a): no place is held, no room line.
    if (chosen.groundUnjudged === true) return { refused: chosen.refused };
    const [first] = spots;
    // A stopped step judged nothing: no place is held for it.
    if (first !== undefined && !context.signal.aborted && kind !== "home") context.landSurvey?.hold(kind, land, first, chosen.byOthers);
    const work = judged.work();
    if (noFarmGround(context, kind, land, places, work, short, taken || chosen.byOthers === true)) return { refused: NO_FARM_GROUND };
    return { refused: withRoomLine(chosen.refused, kind, land, work) };
  }
  return { centre: chosen.centre, land };
}

/** Whether a member's farm can be tended as it stands: farmland around its middle, and water in the middle (the bot waters none of theirs). */
async function tendableFarm(runtime: SkillContext["runtime"], centre: Position): Promise<boolean> {
  const { area, field } = await plotField(runtime, centre);
  return field !== null && field !== "unloaded" && area.blocks.get(areaKey(centre.x, centre.y, centre.z)) === "water";
}
