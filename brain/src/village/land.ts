// The village (collaboration S1): the members whose houses stand on a host's land, the land a bot works on, and the rows
// that keep a member's house. A house is its owner's home plot flagged `village` (the store's "another member's, on the
// shared land"); when the rule refuses that plot because another row is in its way, the claim's box is kept instead.
// Nothing here releases a row of a house that still stands: only the row of the same door, when its claim changes.
import { boxClearOf, contactBox, insideColumns, isBoxOf, isLevelingMargin, meetsPlot, ownGroundBefore, plotBox, plotGap, plotsTouch, sameOwner, standsBeside, type PlotBox } from "../../../src/world/plots.ts";
import { placeText } from "../../../src/world/place-text.ts";
import { sameDimension as sameDimensionName } from "../bot-data-sql.ts";
import { byRegionId, homeLand, ownPlots, plotOf, sameCentre, sameDimension, type Plot } from "../land/plots.ts";
import { protectPlot } from "../land/reserve.ts";
import { plotBoxesFor } from "../../../src/world/protected-regions.ts";
import type { BotRuntime, Position, ProtectedArea, SignClaimFact } from "../runtime-client.ts";
import type { HomeRecord, KnownPlace } from "../mind.ts";
import { noteArea } from "../skills/protected-areas.ts";
import { isHomeHouse } from "../skills/set-home.ts";

/** What a house write works with: the runtime, the rows held beside it (kept in step), the bot's name and dimension. */
export interface LandWriter {
  readonly runtime: BotRuntime;
  readonly areas: ProtectedArea[];
  readonly self: string;
  readonly dimension: string;
  readonly log: (line: string) => void;
  /** The sign claims the bot reads: a village row whose owner has a claim at its door was written from that claim (S3 D2). */
  readonly claims?: readonly SignClaimFact[];
  /** The homes that belong with the bot's already ({@link claimMeetsLand}); absent: only its village rows do. */
  readonly kin?: KinHomes | undefined;
}

/** A home of another as a member's card lists it, by its owner, door and dimension. */
export interface ListedHome {
  readonly owner: string;
  readonly door: Position;
  readonly dimension: string;
}

/** The homes that belong with the bot's besides the village rows it holds: a pending move's partner's, and those cards list. */
export interface KinHomes {
  readonly partner: string | null;
  readonly listed: readonly ListedHome[];
}

/** What says whether a signed home belongs with the bot's already: the village rows held, and the {@link KinHomes}. */
type KinSources = KinHomes & { readonly areas: readonly ProtectedArea[] };

/** A member's house: its claim's owner and door, and the box its claim gives (the house as built). */
export interface HouseSeen {
  readonly owner: string;
  readonly door: Position;
  readonly min: Position;
  readonly max: Position;
}

export type HouseWritten = "kept" | "plot" | "box" | "refused";

export interface HouseOutcome {
  readonly owner: string;
  readonly door: Position;
  readonly written: HouseWritten;
}

/**
 * The houses among `claims` in the bot's dimension: a claim with a door whose home stands on `land`
 * ({@link claimMeetsLand}; `kin` absent: no home belongs yet). The bot's own name is never a member's house, in any case.
 * A door inside one of the `warehouses` boxes is no house (a warehouse is a plot of its own, S3 D2).
 */
export function memberHouses(options: { readonly land: readonly Plot[]; readonly claims: readonly SignClaimFact[]; readonly self: string; readonly dimension: string; readonly warehouses: readonly PlotBox[]; readonly kin?: KinSources }): HouseSeen[] {
  const houses: HouseSeen[] = [];
  for (const claim of options.claims) {
    if (claim.door === undefined || sameOwner(claim.owner, options.self) || !sameDimensionName(claim.dimension, options.dimension)) continue;
    const door = claim.door;
    if (isWarehouseDoor(door, options.warehouses)) continue;
    const kin = options.kin !== undefined && isKinHome(claim.owner, door, options.dimension, options.kin);
    if (claimMeetsLand(door, options.land, kin)) houses.push({ owner: claim.owner, door, min: claim.min, max: claim.max });
  }
  return houses;
}

/**
 * Whether the home of a signed door stands on one of `plots`. The one place that says which contact holds (2026-12-27): a
 * home that belongs with the bot's already (`kin`) is judged on the full 21 x 21 box round each home's door (`meetsPlot`);
 * every other one on the stored boxes (spec S1: a signed house that touches the land), so no stranger joins from farther.
 */
export function claimMeetsLand(door: Position, plots: readonly Plot[], kin: boolean): boolean {
  const home = plotBox("home", door);
  return plots.some((plot) => meetsPlot(home, kin ? plot : { min: plot.min, max: plot.max }));
}

/** Whether `owner`'s home on `door` belongs with the bot's already: the pending partner's, one held as a village row, or one a card lists. */
function isKinHome(owner: string, door: Position, dimension: string, { areas, partner, listed }: KinSources): boolean {
  return (partner !== null && sameOwner(owner, partner))
    || areas.some((area) => area.village === true && area.seen !== true && sameOwner(area.owner, owner) && sameDimension(area, dimension) && isDoorRow(area, door))
    || listed.some((home) => sameOwner(home.owner, owner) && sameCentre(home.door, door) && sameDimensionName(home.dimension, dimension));
}

/** Writes each house's row (see the file's note); returns what was written for each, in order. Releases only a held row of the same door. */
export async function writeHouses(writer: LandWriter, houses: readonly HouseSeen[]): Promise<HouseOutcome[]> {
  const outcomes: HouseOutcome[] = [];
  for (const house of houses) outcomes.push({ owner: house.owner, door: house.door, written: await writeHouse(writer, house) });
  return outcomes;
}

/** Whether a learned place is the house of a home record (the rule of `set_home`: the same door in the same dimension, none counting as the home's). */
export function isHomePlace(place: KnownPlace, home: HomeRecord): boolean {
  return place.house !== undefined && isHomeHouse(home, place.house.door, place.house.dimension);
}

/**
 * Whether the home's claim sign is placed: the newest learned copy of the home's house (claim-visit learns the claim once the
 * sign is written, after the home record was set), else the home record's own.
 */
export function homeSigned(places: readonly KnownPlace[], home: HomeRecord): boolean {
  const learned = [...places].reverse().find((place) => isHomePlace(place, home));
  return (learned?.house ?? home.house).claim?.placed === true;
}

/**
 * Writes the village rows of the members whose houses stand on the land of the bot's home, in the home's dimension (none
 * elsewhere), once the home is signed (`homeSigned` over `places`). Releases no row. Never rejects: a failure is logged.
 */
export async function writeMemberHouses(writer: LandWriter, claims: readonly SignClaimFact[], home: HomeRecord | null, places: readonly KnownPlace[]): Promise<void> {
  if (home === null || !homeSigned(places, home) || !sameDimensionName(home.dimension, writer.dimension)) return;
  try {
    const kin = { partner: null, listed: [], ...writer.kin, areas: writer.areas };
    const houses = memberHouses({ land: workedPlots(writer.areas, writer.self, writer.dimension, home), claims, self: writer.self, dimension: writer.dimension, warehouses: warehousePlots(writer.areas, writer.dimension), kin });
    if (houses.length > 0) await writeHouses(writer, houses);
  } catch (error) {
    writer.log(`could not write the village houses: ${String(error)}`);
  }
}

/**
 * The plots of the land around `door`: the home plot holding it, then every own or village plot that shares a land id
 * with one joined, or touches one (`plotsTouch`). Empty while no home plot holds the door.
 */
export function villageLand(areas: readonly ProtectedArea[], self: string, dimension: string, door: Position): Plot[] {
  const plots = landRows(areas, self, dimension);
  const home = plots.find((plot) => plot.kind === "home" && insideColumns({ min: door, max: door }, plot));
  return home === undefined ? [] : joinedPlots(plots, home);
}

/**
 * Whether a home plot or house box of `owner`, a neighbour's too, is in contact with the village land of the bot's home:
 * their house already touches it (players-in-villages D1). A row of theirs elsewhere is no house here.
 */
export function houseOnLand(areas: readonly ProtectedArea[], owner: string, self: string, home: { readonly dimension: string; readonly door: Position }): boolean {
  const land = villageLand(areas, self, home.dimension, home.door);
  return areas.some((area) => area.village === true && sameOwner(area.owner, owner) && (area.plot === undefined || area.plot.kind === "home")
    && sameDimension(area, home.dimension) && land.some((plot) => meetsPlot(area, plot)));
}

/** The plots of `plots` joined to `start`, in their order: by a shared land id, or by their sides (`plotsTouch`). */
export function joinedPlots<Joined extends Plot>(plots: readonly Joined[], start: Plot): Joined[] {
  const joined = new Set<number>([start.regionId]);
  const queue: Plot[] = [start];
  for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
    for (const plot of plots) {
      if (joined.has(plot.regionId) || !(plot.landId === next.landId || plotsTouch(next, plot))) continue;
      joined.add(plot.regionId);
      queue.push(plot);
    }
  }
  return plots.filter((plot) => joined.has(plot.regionId));
}

/**
 * The plots a bot works: after a move (`moved`), the village land of its home's door only; else its own plots and the
 * village plots it can see (with no village row, the own plots alone).
 */
export function workedPlots(areas: readonly ProtectedArea[], self: string, dimension: string, home: { readonly door: Position; readonly moved?: true }): Plot[] {
  return home.moved === true ? villageLand(areas, self, dimension, home.door) : landRows(areas, self, dimension);
}

/** A box the wall line is drawn around: a plot of the village land (`house` false), or a plain village row touching one (`house` true). */
export type LandBox = PlotBox & { readonly house: boolean };

/**
 * The boxes of the village land around `door`: the contact box of each plot of `villageLand` (a home's full one, so every
 * member draws one line whatever size it holds of a home), then each plain village row (a house as its claim's box, no
 * plot) that meets one of them. A box listed twice is kept once.
 */
export function landBoxes(areas: readonly ProtectedArea[], self: string, dimension: string, door: Position): LandBox[] {
  const land = villageLand(areas, self, dimension, door);
  const boxes: LandBox[] = land.map((plot) => ({ ...contactBox(plot), house: false }));
  for (const area of areas) {
    if (!isMemberRow(area) || area.plot !== undefined || !sameDimension(area, dimension)) continue;
    if (boxes.some((box) => sameCentre(box.min, area.min) && sameCentre(box.max, area.max))) continue;
    const box: PlotBox = { min: area.min, max: area.max };
    if (land.some((plot) => meetsPlot(box, plot))) boxes.push({ min: area.min, max: area.max, house: true });
  }
  return boxes;
}

/**
 * The plots a bot lights on its home's land: with a village row on that land, the land's plots the bot owns (a member's
 * farm joined to the host's home by contact is lit by its owner only); with none, the bot's home land as before
 * (`homeLand(ownPlots(...))`), so a village-free bot reads what it read before. The village's plots are read only when
 * one of the bot's own home plots covers the door; else nothing is lit (a member's farm with no home of its own on the
 * door is not the bot's ground to light).
 */
export function litPlots(areas: readonly ProtectedArea[], self: string, dimension: string, door: Position): Plot[] {
  const land = villageLand(areas, self, dimension, door);
  if (!land.some((plot) => isVillagePlot(areas, plot))) return homeLand(ownPlots(areas, self, dimension), door);
  const mine = land.filter((plot) => sameOwner(rowOf(areas, plot.regionId)?.owner ?? "", self));
  return mine.some((plot) => plot.kind === "home" && insideColumns({ min: door, max: door }, plot)) ? mine : [];
}

/**
 * Whether a village row is on the land of `door`: a plot `villageLand` joins to the home on it, or a member's house kept as
 * its claim box (no plot) beside that land (`landBoxes`). A village row is always another member's, so this is whether the
 * bot is a member there.
 */
export function onVillageLand(areas: readonly ProtectedArea[], self: string, dimension: string, door: Position): boolean {
  return villageLand(areas, self, dimension, door).some((plot) => isVillagePlot(areas, plot)) || landBoxes(areas, self, dimension, door).some((box) => box.house);
}

/** Whether a plot is a village row (its stored row carries the village flag, and it is no neighbour's). */
export function isVillagePlot(areas: readonly ProtectedArea[], plot: Plot): boolean {
  const row = rowOf(areas, plot.regionId);
  return row !== undefined && isMemberRow(row);
}

/** The stored row of a region id, or undefined when none has it. */
function rowOf(areas: readonly ProtectedArea[], regionId: number): ProtectedArea | undefined {
  return areas.find((area) => area.regionId === regionId);
}

/**
 * The members who hold a village home or house on the land: the distinct owners of the village rows that are a home plot
 * or a box (no plot), in row order. The bot's own name and a village farm's or pen's owner are never listed.
 */
export function villageMembers(areas: readonly ProtectedArea[], self: string): string[] {
  const members: string[] = [];
  for (const area of areas) {
    if (!isMemberRow(area) || sameOwner(area.owner, self) || (area.plot !== undefined && area.plot.kind !== "home")) continue;
    if (!members.some((member) => sameOwner(member, area.owner))) members.push(area.owner);
  }
  return members;
}

/**
 * The bot's own plots and the village's, in `dimension`, by region id. A member's plot whose land id a neighbour's row
 * shares may have it through that row (the store gives a new plot the id of the first one it touches): it gets an id of
 * its own that no row has, so it joins by its sides only.
 */
export function landRows(areas: readonly ProtectedArea[], self: string, dimension: string): Plot[] {
  const neighbourLands = new Set(areas.filter((area) => area.neighbour === true).map((area) => area.landId ?? area.regionId));
  const plots: Plot[] = [];
  for (const area of areas) {
    const plot = plotOf(area);
    const own = sameOwner(area.owner, self);
    if (plot === undefined || !sameDimension(area, dimension) || !(own || isMemberRow(area))) continue;
    plots.push(!own && neighbourLands.has(plot.landId) ? { ...plot, landId: -plot.regionId } : plot);
  }
  return plots.sort(byRegionId);
}

async function writeHouse(writer: LandWriter, house: HouseSeen): Promise<HouseWritten> {
  const held = writer.areas.filter((area) => area.village === true && area.seen !== true && sameDimension(area, writer.dimension) && isDoorRow(area, house.door));
  // A claim box is cut clear of the bot's own ground: another's row over it locks it out (review 2026-12-28 B1). A
  // leveling margin is no ground: it cuts no member's box and refuses no house.
  const own = writer.areas.filter((area) => area.holder === undefined && sameOwner(area.owner, writer.self) && !isLevelingMargin(area) && sameDimension(area, writer.dimension));
  const replaced = held.length === 0 ? undefined : Math.min(...held.map((area) => area.regionId));
  const box = boxClearOf(house, house.door, ownGroundBefore(own, replaced));
  if (held.length > 0 && held.every((area) => holdsHouse(area, house, box))) return "kept";
  for (const area of held) {
    const refused = await releaseRow(writer, area);
    if (refused !== null) return refuseHouse(writer, house, refused);
  }
  const home = plotBox("home", house.door);
  const ask = { kind: "home" as const, owner: house.owner, self: writer.self };
  const clash = writer.areas.some((area) => area.seen !== true && !isLevelingMargin(area) && !isBoxOf(area, writer.self) && !standsBeside(area, ask)
    && sameDimension(area, writer.dimension) && plotGap(home, area) === -1);
  if (!clash) return await writePlot(writer, house);
  if (box !== null) return await writeBox(writer, { ...house, min: box.min, max: box.max });
  return refuseHouse(writer, house, "its door is on your own land");
}

/** The house refusals already logged, by the runtime (one bot's) they were asked of. */
const loggedRefusals = new WeakMap<BotRuntime, Set<string>>();

/** Logs a house's refusal, once per house and reason since a refresh of the claims asks again; answers "refused". */
function refuseHouse(writer: LandWriter, house: HouseSeen, reason: string): "refused" {
  const line = `${house.owner}'s house at ${placeText(house.door)} is refused: ${reason}`;
  const logged = loggedRefusals.get(writer.runtime) ?? new Set<string>();
  loggedRefusals.set(writer.runtime, logged);
  const key = `${writer.dimension} ${line}`;
  if (!logged.has(key)) writer.log(line);
  logged.add(key);
  return "refused";
}

/** The house as its owner's home plot, flagged village; a refusal is logged. */
async function writePlot(writer: LandWriter, house: HouseSeen): Promise<HouseWritten> {
  const write = await protectPlot(writer, "home", house.door, `${house.owner}'s home`, "a house on the village land", house.owner, { village: true });
  if ("refused" in write) return refuseHouse(writer, house, write.refused);
  return "plot";
}

/** The house as its claim's box, flagged village, for a house whose home plot another row blocks; a refusal is logged. */
async function writeBox(writer: LandWriter, house: HouseSeen): Promise<HouseWritten> {
  const outcome = await writer.runtime.protectRegion({ min: house.min, max: house.max, owner: house.owner, label: `house of ${house.owner}`, reason: "a village member's house", village: true });
  if (outcome.status === "failed") return refuseHouse(writer, house, outcome.error);
  noteArea(writer, outcome.area);
  return "box";
}

/**
 * Whether a held row already keeps this house: the same owner, and the same home plot on its door or the box it would be
 * written as (`box`; null: none would).
 */
function holdsHouse(area: ProtectedArea, house: HouseSeen, box: PlotBox | null): boolean {
  if (!sameOwner(area.owner, house.owner)) return false;
  if (area.plot !== undefined) return area.plot.kind === "home" && sameCentre(area.plot.centre, house.door);
  return box !== null && sameCentre(area.min, box.min) && sameCentre(area.max, box.max);
}

/** The boxes of the warehouse rows (own or village) in `dimension`: a door inside one is a warehouse's, not a house's. */
export function warehousePlots(areas: readonly ProtectedArea[], dimension: string): readonly PlotBox[] {
  return plotBoxesFor(areas.filter((area) => sameDimension(area, dimension))).stores;
}

/** Whether a door lies in one of the warehouse `boxes` (of its dimension): a door there is a warehouse's, never a house's (S3 D1). */
export function isWarehouseDoor(door: Position, boxes: readonly PlotBox[]): boolean {
  return boxes.some((box) => insideColumns({ min: door, max: door }, box));
}

/** `claims` less the warehouses': a warehouse's sign is in its builder's name, and it is no member's house (S3 D1). */
export function houseClaims<Claim extends { readonly door?: Position | null }>(claims: readonly Claim[], areas: readonly ProtectedArea[], dimension: string): readonly Claim[] {
  const warehouses = warehousePlots(areas, dimension);
  return claims.filter(({ door }) => door === undefined || door === null || !isWarehouseDoor(door, warehouses));
}

/**
 * Releases one row in the store and drops it from `writer.areas`; returns the store's refusal, or null when it is released.
 * The one release of a village row (a house, a warehouse, a farm or pen) that the writers share.
 */
export async function releaseRow(writer: Pick<LandWriter, "runtime" | "areas">, area: ProtectedArea): Promise<string | null> {
  const outcome = await writer.runtime.unprotectRegion(area.regionId);
  if (outcome.status === "failed") return outcome.error;
  const at = writer.areas.findIndex((known) => known.regionId === area.regionId);
  if (at !== -1) writer.areas.splice(at, 1);
  return null;
}

/**
 * Whether a village row is the row of `door`: a home plot centred on it, or (with no plot) a claim box holding it. A farm,
 * a pen, or another door's home plot is never the row of `door`, however close its box comes.
 */
export function isDoorRow(area: ProtectedArea, door: Position): boolean {
  if (area.plot !== undefined) return area.plot.kind === "home" && sameCentre(area.plot.centre, door);
  return containsPoint(area, door);
}

/**
 * Whether a village row at `door` in `dimension` is of another than `owner`: the house there is that other's now (S3 D6), so
 * no word of `owner`'s house at that door is written over it.
 */
export function isHeldByAnother(areas: readonly ProtectedArea[], door: Position, owner: string, dimension: string): boolean {
  return areas.some((area) => area.village === true && !sameOwner(area.owner, owner) && sameDimension(area, dimension) && isDoorRow(area, door));
}

/** Whether a row is a village row the land counts: not a neighbour's (`neighbour-mark.ts`). */
function isMemberRow(area: ProtectedArea): boolean {
  return area.village === true && area.neighbour !== true;
}

/** Whether a row's box holds a point (the door), in all three axes. */
function containsPoint(area: ProtectedArea, point: Position): boolean {
  return point.x >= area.min.x && point.x <= area.max.x && point.y >= area.min.y && point.y <= area.max.y && point.z >= area.min.z && point.z <= area.max.z;
}
