// The old land of a bot that moved (collaboration S2b, spec D8): the own plots joined to the replaced home's door, outside
// the land it works now, and the boxes it built on them. `move_things` carries what their chests hold to the new home.
import { holds } from "../../../src/world/chest-owner.ts";
import { insideColumns, isLevelingMargin, plotBox, plotGap, plotsTouch, sameOwner, type PlotKind } from "../../../src/world/plots.ts";
import { sameDimension as sameDimensionName } from "../bot-data-sql.ts";
import { ownChests, plotBoxesIn, readChestFacts } from "../chest-facts.ts";
import { type Plot, plotOf, sameCentre, sameDimension } from "../land/plots.ts";
import type { HomeRecord } from "../mind.ts";
import type { BotRuntime, KnownContainer, Position, ProtectedArea } from "../runtime-client.ts";
import type { UnfinishedHouse } from "../skills.ts";
import { joinedPlots, workedPlots } from "./land.ts";
import type { HaulNote } from "./notes.ts";

/**
 * The old chests: the containers it knows near each old plot that lie in an old row and are not another owner's, each
 * once. Read from the bot's store. Every read must succeed and be complete (it throws otherwise): a cut-short list would
 * miss a chest.
 */
export async function readOldChests(runtime: Pick<BotRuntime, "readKnownContainers" | "queryBotData">, old: readonly ProtectedArea[], areas: readonly ProtectedArea[], self: string, dimension: string): Promise<KnownContainer[]> {
  const found = new Map<string, KnownContainer>();
  // A leveling margin is given back with the old land and holds nothing of its own: it runs past its zone, and a chest
  // only it holds may be a neighbour's.
  const boxes = old.filter((area) => !isLevelingMargin(area));
  for (const area of old) {
    if (area.plot === undefined) continue;
    const within = Math.ceil(Math.hypot(area.max.x - area.min.x, area.max.z - area.min.z));
    const read = await runtime.readKnownContainers(self, area.plot.centre, within, dimension);
    if (!read.complete) throw new Error("the chests on your land could not be read in full");
    for (const chest of read.values) {
      if (boxes.some((box) => holds(box, chest))) found.set(`${chest.x},${chest.y},${chest.z}`, chest);
    }
  }
  const facts = await readChestFacts((sql) => runtime.queryBotData(sql), self, dimension);
  if (facts === null) throw new Error("the claims on your land could not be read");
  return [...ownChests([...found.values()], facts, plotBoxesIn(areas, dimension))];
}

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
  // A warehouse is never old land: it stays protected, and a box on it is not carried either (`warehouse` plots are kept out).
  const plots = own.flatMap((area) => plotOf(area) ?? []).filter((plot) => plot.kind !== "warehouse");
  const start = plots.find((plot) => plot.kind === "home" && insideColumns({ min: oldDoor, max: oldDoor }, plot));
  if (start === undefined) return [];
  const old = joinedPlots(plots, start).filter((plot) => !worked.some((other) => other.regionId === plot.regionId));
  const oldIds = new Set(old.map((plot) => plot.regionId));
  return own.filter((area) => oldIds.has(area.regionId) || (area.plot === undefined && old.some((plot) => plotGap(area, plot) === -1) && !worked.some((plot) => plotGap(area, plot) === -1)));
}

/**
 * Whether the old house of `oldDoor` still has land to give back, seen from the moved home `home`: false once no own home
 * plot stands on that door (all released, the door's plot last) or {@link oldLand} finds none of it left to give back. A home
 * on no plot, or in another dimension than the old house, says nothing of that land: a plot standing on the door keeps it.
 */
export function oldLandStands(areas: readonly ProtectedArea[], self: string, home: Pick<HomeRecord, "door" | "dimension" | "moved">, oldDoor: Position): boolean {
  const doorPlots = areas.filter((area) => area.village !== true && area.seen !== true && sameOwner(area.owner, self) && atDoor(area, oldDoor));
  if (doorPlots.length === 0) return false;
  if (!doorPlots.every((area) => sameDimension(area, home.dimension)) || workedPlots(areas, self, home.dimension, home).length === 0) return true;
  return oldLand(areas, self, home.dimension, home, oldDoor).length > 0;
}

/** Whether `area` is the home plot the replaced door stands on (the old land's start, joined to all the others). */
export function atDoor(area: ProtectedArea, oldDoor: Position): boolean {
  return area.plot?.kind === "home" && insideColumns({ min: oldDoor, max: oldDoor }, area);
}

/** The plots in the order a walk from `start` reaches them, by the rule of `joinedPlots` (one land, or sides in contact). */
function walkOrder(plots: readonly Plot[], start: Plot): Plot[] {
  const order: Plot[] = [start];
  const reached = new Set<number>([start.regionId]);
  for (let at = 0; at < order.length; at++) {
    const from = order[at]!;
    for (const plot of plots) {
      if (reached.has(plot.regionId) || !(plot.landId === from.landId || plotsTouch(from, plot))) continue;
      reached.add(plot.regionId);
      order.push(plot);
    }
  }
  return order;
}

/**
 * The order the old land is given back in (spec D8 step 4): its built boxes, then its plots the farthest from the door's
 * first (a walk from the door's plot, reversed), the door's plot last, so a give-back cut midway leaves the door's plot to find
 * the rest by. A plot the walk does not reach is given back after them.
 */
export function releaseOrder(old: readonly ProtectedArea[], oldDoor: Position): ProtectedArea[] {
  const plots = old.flatMap((area) => plotOf(area) ?? []);
  const doorArea = old.find((area) => atDoor(area, oldDoor));
  const doorPlot = doorArea === undefined ? undefined : plotOf(doorArea);
  const byId = new Map(old.map((area) => [area.regionId, area]));
  const walked = doorPlot === undefined ? [] : walkOrder(plots, doorPlot).reverse().map((plot) => byId.get(plot.regionId)!);
  const ordered = [...old.filter((area) => area.plot === undefined), ...walked];
  return [...ordered, ...old.filter((area) => !ordered.includes(area))];
}

/** The places a give-back released, as the haul note keeps them: the old doors and the plot centres. */
export interface ReleasedPlaces {
  readonly doors: readonly Position[];
  readonly centres: readonly Position[];
}

/** Whether a box lies in the columns of a released plot of `kind` (the plot's own box, from the rule around its centre). */
function onReleased(box: { readonly min: Position; readonly max: Position }, released: ReleasedPlaces, kind: PlotKind): boolean {
  return released.centres.some((centre) => insideColumns(box, plotBox(kind, centre)));
}

/** Whether the house on `door` stood on land the haul note released, and no own land stands there again (`standing`). */
function isHouseReleased(door: Position, released: ReleasedPlaces, standing: readonly ProtectedArea[]): boolean {
  const at = { min: door, max: door };
  return (released.doors.some((doorOf) => sameCentre(doorOf, door)) || onReleased(at, released, "home")) && !standing.some((area) => insideColumns(at, area));
}

/**
 * Whether a house of the bot's own on a door is one its move left behind: the old door's, one on the old land still held
 * (`oldLand`), or one on land the haul note released. None with no haul note.
 */
export function housesLeftBehind(areas: readonly ProtectedArea[], self: string, home: Pick<HomeRecord, "door" | "dimension" | "moved"> | null, haul: HaulNote | null): (door: Position) => boolean {
  if (haul === null) return () => false;
  const old = home === null ? [] : oldLand(areas, self, home.dimension, home, haul.oldDoor);
  const own = ownStanding(areas, self);
  return (door) => (haul.oldDoor !== null && sameCentre(haul.oldDoor, door)) || old.some((area) => insideColumns({ min: door, max: door }, area)) || isHouseReleased(door, haul.released, own);
}

/** An unfinished note, or the one it keeps as `previous`. */
type Begun = Omit<UnfinishedHouse, "previous">;

/** Whether `house` is a home of `self`'s own on released land: not a wall, a warehouse, a free house or one for another. */
function isHomeReleased(house: Begun, self: string, released: ReleasedPlaces, standing: readonly ProtectedArea[]): boolean {
  if (house.as !== undefined || (house.structure ?? "house") !== "house") return false;
  return (house.owner === undefined || sameOwner(house.owner, self)) && isHouseReleased(house.site.door, released, standing);
}

/**
 * The unfinished note with the bot's own half-built homes on released land left out, the one kept as `previous` too: it
 * takes the slot when the noted one goes. The same note when none goes. With `dimension`, one of another dimension stays.
 */
export function withoutReleasedHomes(note: UnfinishedHouse | null, self: string, released: ReleasedPlaces, standing: readonly ProtectedArea[], dimension?: string): UnfinishedHouse | null {
  if (note === null) return null;
  const gone = (house: Begun): boolean => (dimension === undefined || house.dimension === undefined || sameDimensionName(house.dimension, dimension)) && isHomeReleased(house, self, released, standing);
  const { previous, ...rest } = note;
  const kept = previous !== undefined && gone(previous) ? undefined : previous;
  if (gone(note)) return kept ?? null;
  return kept === previous ? note : rest;
}

/** The parts of a recall {@link forgetReleased} reads and filters. */
export interface Recallable {
  readonly haul: { readonly released: ReleasedPlaces } | null;
  readonly home: { readonly door: Position } | null;
  readonly places: readonly { readonly house?: { readonly door: Position } }[];
  readonly farms: readonly { readonly centre: Position }[];
  readonly pens: readonly { readonly box: { readonly min: Position; readonly max: Position } }[];
  readonly unfinished?: UnfinishedHouse | null;
}

/**
 * The recalled notes that name released land are dropped at restart (spec D8 step 4): a farm by its middle on a farm plot,
 * a pen by its box on a pen plot, the home and the own houses by their door on a home plot or at a released door, an
 * unfinished home of `self`'s own as those ({@link withoutReleasedHomes}). A note counts on its own plot kind only, since
 * the note keeps no kind of released plot. A note lying in the columns of a land of the bot's own still standing
 * (`standing`: its own plots and boxes, not village rows) is kept: the bot built there again. Nothing is dropped when no
 * haul note released a place.
 */
export function forgetReleased<R extends Recallable>(recalled: R, standing: readonly ProtectedArea[] = [], self = ""): R {
  const released = recalled.haul?.released;
  if (released === undefined || (released.doors.length === 0 && released.centres.length === 0)) return recalled;
  const lost = (box: { readonly min: Position; readonly max: Position }, kind: PlotKind): boolean => onReleased(box, released, kind) && !standing.some((area) => insideColumns(box, area));
  const home = recalled.home;
  return {
    ...recalled,
    home: home !== null && isHouseReleased(home.door, released, standing) ? null : home,
    places: recalled.places.filter((place) => place.house === undefined || !isHouseReleased(place.house.door, released, standing)),
    farms: recalled.farms.filter((farm) => !lost({ min: farm.centre, max: farm.centre }, "farm")),
    pens: recalled.pens.filter((pen) => !lost(pen.box, "pen")),
    ...(recalled.unfinished !== undefined && { unfinished: withoutReleasedHomes(recalled.unfinished, self, released, standing) }),
  };
}

/**
 * {@link forgetReleased} for the recall at start: the own land the world still holds is read first (a failed read keeps
 * nothing standing, so the released notes are dropped as before). Nothing is read when no haul note released a place.
 */
export async function forgetReleasedAt<R extends Recallable>(recalled: R, runtime: Pick<BotRuntime, "readProtectedRegions">, self: string): Promise<R> {
  const released = recalled.haul?.released;
  if (released === undefined || (released.doors.length === 0 && released.centres.length === 0)) return recalled;
  const read = await runtime.readProtectedRegions().then((regions) => regions.values, () => []);
  return forgetReleased(recalled, ownStanding(read, self), self);
}

/**
 * The rows that say the bot's own land still stands on a spot: its own plots and built boxes, not a village or seen row,
 * and not a leveling margin, which is no ground.
 */
export function ownStanding(areas: readonly ProtectedArea[], self: string): ProtectedArea[] {
  return areas.filter((area) => area.village !== true && area.seen !== true && sameOwner(area.owner, self) && !isLevelingMargin(area));
}
