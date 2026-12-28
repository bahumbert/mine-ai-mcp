// The move of a village agreement (collaboration S1, spec D6): the partner's land as the mover holds it, where the
// mover's house goes beside it, whether a house is the one of the move, and the places the work prompt names. The
// agreement itself (the note, its end) is the village state's: `VillageMoveState`.
import { MAX_CELLS } from "../../../src/actions/view-blocks/contract.ts";
import { meetsPlot, plotBox, plotGap, sameOwner, type PlotBox } from "../../../src/world/plots.ts";
import { placeText } from "../../../src/world/place-text.ts";
import { sameDimension as sameDimensionName } from "../bot-data-sql.ts";
import { groundedDoor, siteBox } from "../building/house-site.ts";
import type { HousePlan } from "../building/plan.ts";
import { resumeStep, TEMPLATES } from "../building/templates.ts";
import { lineOrder, namesPlot, placesLine, plotName, plotPlaces, ROOM_PLACES, unreadWork } from "../land/places.ts";
import { FREE_PLOT_LABEL, horizontal, landOutOfReach, nearestPlot, plotOf, sameCentre, sameDimension, spotKey, type Plot, type PlotPlace, type PlotSide } from "../land/plots.ts";
import { claimsOver, claimsToKeepOff, describeClaimBlocker, ignoreClaimsClause, overlapsOf, type Box } from "../protected-areas.ts";
import type { Position, ProtectedArea, SignClaimFact } from "../runtime-client.ts";
import type { HomeRecord, KnownPlace } from "../mind.ts";
import type { SkillContext, SkillResult, UnfinishedHouse } from "../skills.ts";
import { areaNamed } from "../skills/protected-areas.ts";
import { walkKeeping } from "../walks.ts";
import type { WarehouseLines } from "./build-as.ts";
import type { VillageFreeHouses } from "./free-house.ts";
import type { VillageWarehouse } from "./warehouse-build.ts";
import { isWarehouseDoor, villageLand, warehousePlots } from "./land.ts";
import type { BrainEvent } from "../brain-log.ts";
import type { HaulNote } from "./notes.ts";
import { oldLandStands } from "./old-land.ts";

/** The move this bot agreed to make and has not ended. `door`: the partner's home door when known from the agreement. */
export interface PendingVillageMove {
  readonly partner: string;
  readonly door: Position | null;
  /** False while the partner is away: the move is then not shown and picks no site; a house begun for it still counts. */
  readonly partnerOnline: boolean;
  /** The dimension `door` is in, when known. */
  readonly dimension?: string;
}

/** What the skills and the work prompt need of the village agreement. */
export interface VillageMoveState {
  /** The mover's pending move, null with none. */
  pendingMove(): PendingVillageMove | null;
  /** The claim of the house built for the move, on `door`, is written: the pending move ends. */
  moveDone(door: Position): void;
  /** Its part in the village's warehouse; absent in a village with none to build (S3, `build-as.ts`). */
  readonly warehouse?: VillageWarehouse;
  /** Its free houses (S3 D4); absent with no village. */
  readonly freeHouses?: VillageFreeHouses;
  /** The gifts of its members it scores (S3 D9): a take from the warehouse is told here; absent with no village. */
  readonly gifts?: Pick<import("./gifts.ts").VillageGifts, "took">;
  /** Its claims its village votes on (S4); absent with no village. */
  readonly claimVotes?: import("./claim-vote.ts").VillageClaimVotes;
  /** The haul note: the old house's door, what `move_things` carries and what it released (S2b D8); absent: none kept. */
  haulNote?(): HaulNote | null;
  saveHaul?(note: HaulNote): void;
  /** Writes a journal line of the move's haul (`hauled`, `old_land_released`); absent: no journal. */
  journalHaul?(event: Extract<BrainEvent, { kind: "village" }>): void;
}

/**
 * Whether the haul of an earlier move is still open when the moved home `previous` is left: the noted old house still has
 * land to give back. A land read that fails or is cut cannot tell, so the haul counts as open (its old door is kept).
 */
async function haulOpen(note: HaulNote | null, previous: HomeRecord, land: Pick<SkillContext, "runtime" | "self">): Promise<boolean> {
  const oldDoor = note?.oldDoor ?? null;
  if (oldDoor === null || land.self === undefined) return false;
  const read = await land.runtime.readProtectedRegions().catch(() => null);
  return read?.complete !== true || oldLandStands(read.values, land.self, previous, oldDoor);
}

/**
 * The move's house replaced the home `previous`: its door is noted as the old house `move_things` empties (S2b D8). A home
 * in another dimension than the new one's or on the same door leaves the note as it was. So does a moved house left while
 * the noted old house still has land to give back (a second house built while the move is pending, whose door is the new
 * land); once none is left, the move is over and the house it leaves is noted.
 */
export async function noteOldDoor(state: VillageMoveState | undefined, previous: HomeRecord | null, home: Pick<HomeRecord, "door" | "dimension">, land: Pick<SkillContext, "runtime" | "self">): Promise<void> {
  if (state?.saveHaul === undefined || previous === null) return;
  if (!sameDimensionName(previous.dimension, home.dimension) || sameCentre(previous.door, home.door)) return;
  if (previous.moved === true && await haulOpen(state.haulNote?.() ?? null, previous, land)) return;
  const note = state.haulNote?.() ?? null;
  state.saveHaul({ kind: "haul", oldDoor: previous.door, carried: note?.carried ?? [], released: note?.released ?? { doors: [], centres: [] } });
}

/**
 * The one change of home of a move (S1 D6), a house built beside the partner or a free house claimed: the old home is
 * noted for `move_things` (S2b D8), and the new one is marked moved.
 */
export async function moveHome(context: Pick<SkillContext, "villageMove" | "home" | "setHome" | "runtime" | "self">, home: HomeRecord): Promise<void> {
  await noteOldDoor(context.villageMove, context.home?.() ?? null, home, context);
  context.setHome?.({ ...home, moved: true });
}

/** What the partner's land is read from. */
export interface MoveFacts {
  readonly areas: readonly ProtectedArea[];
  readonly claims: readonly SignClaimFact[];
  readonly self: string;
  readonly dimension: string;
}

/** Where the model wants the house beside the partner: a plot of their land and a side of it; each part optional. */
export interface MoveWish {
  readonly beside?: string;
  readonly side?: PlotSide;
}

/** A build step's fields that a move refusal reads: the wish, and what the build is for. */
type MoveStep = MoveWish & {
  readonly skill?: string;
  readonly for?: string;
  readonly own?: boolean;
  readonly structure?: string;
  readonly template?: string;
  readonly as?: string;
  readonly ignore_claims?: boolean | undefined;
};

/** The refusal when a house for someone else asks for a beside: the step that builds the agreed house, and the step for the other one. */
function otherHouseWords(step: MoveStep, partner: string, requester: string | undefined): string {
  const who = step.for ?? requester ?? "";
  const agreed: Record<string, unknown> = { skill: "build", own: true };
  for (const [key, value] of Object.entries(step)) {
    if (value === undefined || ["skill", "for", "structure", "as", "own"].includes(key)) continue;
    agreed[key] = value;
  }
  return `"beside" and "side" place your own house beside ${partner}, and this build is for ${JSON.stringify(who)}. To build the house you agreed to move into, send ${JSON.stringify(agreed)}; to build for ${JSON.stringify(who)}, send it without "beside" and "side"`;
}

/** The partner's land as the mover holds it: its plots with each one's owner. */
interface PartnerLand {
  readonly partner: string;
  readonly plots: readonly Plot[];
  readonly owners: ReadonlyMap<number, string>;
  /** The partner's home when no row holds it (a temporary house is not written): a new home plot must not overlap it. */
  readonly keptClear: readonly PlotBox[];
}

/** The region id of the stand-in plot of a partner's home that has no row (no stored row has it). */
const UNWRITTEN_HOME = 0;

/** How close to a plot of the partner's land the walk there goes. */
const LAND_WALK_RANGE = 8;

const OTHER_WAY = `build elsewhere with "x","y","z" (the move stays agreed)`;

/**
 * The partner's land: the village land of its home row, else its plots and a stand-in for its home (on the door of its
 * claim, or of the agreement while no row of the partner lies in another dimension). Null when nothing tells where it is.
 */
function partnerLand(move: PendingVillageMove, known: MoveFacts): PartnerLand | null {
  const { areas, claims, self, dimension } = known;
  const { partner } = move;
  const owners = new Map(areas.map((area) => [area.regionId, area.owner]));
  const theirs = areas.filter((area) => area.village === true && sameOwner(area.owner, partner) && area.plot !== undefined);
  const here = theirs.filter((area) => sameDimension(area, dimension));
  // A free house it built is no home of its own.
  const home = here.find((area) => area.plot?.kind === "home" && area.label !== FREE_PLOT_LABEL)?.plot;
  if (home !== undefined) {
    const plots = villageLand(areas, self, dimension, home.centre).filter((plot) => !sameOwner(owners.get(plot.regionId) ?? "", self));
    return { partner, plots, owners, keptClear: [] };
  }
  // The agreement's door is their home, whatever else they signed; it is not read in another dimension.
  const agreed = theirs.length === here.length && (move.dimension === undefined || sameDimensionName(move.dimension, dimension)) ? move.door : null;
  const door = agreed ?? claims.find((claim) => claim.door !== undefined && sameOwner(claim.owner, partner) && sameDimensionName(claim.dimension, dimension) && !isWarehouseDoor(claim.door, warehousePlots(areas, dimension)))?.door ?? null;
  const plots = here.flatMap((area) => plotOf(area) ?? []);
  if (door === null) return plots.length === 0 ? null : { partner, plots, owners, keptClear: [] };
  const standIn: Plot = { regionId: UNWRITTEN_HOME, kind: "home", centre: door, landId: UNWRITTEN_HOME, ...plotBox("home", door) };
  return { partner, plots: [standIn, ...plots], owners: owners.set(UNWRITTEN_HOME, partner), keptClear: [standIn] };
}

/** The plots of the land that have the owner of `plot`. */
function sameOwnerPlots(land: PartnerLand, plot: Plot): Plot[] {
  const owner = land.owners.get(plot.regionId) ?? land.partner;
  return land.plots.filter((other) => sameOwner(land.owners.get(other.regionId) ?? land.partner, owner));
}

/**
 * `Ayla's home`, `"Theo"'s farm 2`: the owner and the plot's name among that owner's plots. The partner is a bot of the
 * village board; another member's name is a sign's first line, so it is quoted.
 */
function theirPlotName(land: PartnerLand, plot: Plot): string {
  const owner = land.owners.get(plot.regionId) ?? land.partner;
  return `${sameOwner(owner, land.partner) ? land.partner : JSON.stringify(owner)}'s ${plotName(plot, sameOwnerPlots(land, plot))}`;
}

/** Whether a `beside` names this plot, with its owner, quoted or not ("Ayla's farm 2"), or without ("farm 2"); "your ..." is the mover's own, never one of theirs. */
function namesTheirPlot(land: PartnerLand, plot: Plot, beside: string): boolean {
  const name = beside.trim();
  if (/^your /iu.test(name)) return false;
  const owner = land.owners.get(plot.regionId) ?? land.partner;
  const lead = [`${owner}'s `, `${JSON.stringify(owner)}'s `].find((words) => name.toLowerCase().startsWith(words.toLowerCase()));
  return namesPlot(plot, sameOwnerPlots(land, plot), lead === undefined ? name : name.slice(lead.length));
}

/** The places with room for a home plot touching the land, none over a home that is kept clear. */
function homePlaces(land: PartnerLand, known: MoveFacts, standing: Position): PlotPlace[] {
  return plotPlaces("home", land.plots, known.areas.filter((area) => sameDimension(area, known.dimension)), standing, known.self)
    .map((place) => ({ ...place, spots: place.spots.filter((spot) => !land.keptClear.some((box) => plotGap(box, plotBox("home", spot)) === -1)) }))
    .filter((place) => place.spots.length > 0);
}

/** The areas and sign claims of the dimension that overlap `box`. */
function blockersOf(known: MoveFacts, box: Box): { readonly areas: readonly ProtectedArea[]; readonly claims: readonly SignClaimFact[] } {
  return {
    areas: overlapsOf(known.areas.filter((area) => sameDimension(area, known.dimension)), box),
    claims: claimsOver(known.claims.filter((claim) => sameDimensionName(claim.dimension, known.dimension)), box),
  };
}

/** The box a house of `plan` and its levelled ground take with the door moved to `door`. */
function siteAtDoor(plan: HousePlan, door: Position): Box {
  const { min, max } = siteBox(plan);
  const from = plan.site.door;
  const moved = (cell: Position) => ({ x: cell.x + door.x - from.x, y: cell.y + door.y - from.y, z: cell.z + door.z - from.z });
  return { min: moved(min), max: moved(max) };
}

/** `box` at every height: what stands in its columns whatever the ground turns out to be. */
export function columnsOf({ min, max }: Box): Box {
  return { min: { ...min, y: Number.MIN_SAFE_INTEGER }, max: { ...max, y: Number.MAX_SAFE_INTEGER } };
}

/** The spots of the places, each once, nearest to `standing` first. */
function spotsNearestFirst(places: readonly PlotPlace[], standing: Position): Position[] {
  const spots = new Map(places.flatMap((place) => place.spots.map((spot): [string, Position] => [spotKey(spot), spot])));
  return [...spots.values()].sort((left, right) => horizontal(left, standing) - horizontal(right, standing) || left.x - right.x || left.z - right.z);
}

/** The first of the spots whose column is loaded, read in calls `view_blocks` takes. */
export async function firstLoaded(context: SkillContext, spots: readonly Position[]): Promise<Position | undefined> {
  for (let from = 0; from < spots.length && !context.signal.aborted; from += MAX_CELLS) {
    const chunk = spots.slice(from, from + MAX_CELLS);
    const cells = await context.runtime.cellsAt(chunk);
    const found = chunk.find((_, index) => cells[index]?.loaded === true);
    if (found !== undefined) return found;
  }
  return undefined;
}

/** Walks to the plot of the land nearest the bot, keeping the house's materials; the refusal when it cannot get there. */
async function walkToLand(context: SkillContext, land: PartnerLand, plan: HousePlan): Promise<string | null> {
  const status = await context.runtime.status();
  const target = nearestPlot(land.plots, status.position)!.centre;
  context.progress?.(`walking to ${land.partner}'s land to find a site for your house`);
  const bill = plan.bill.map((entry) => entry.item);
  const outcome = await walkKeeping(context, target, `Walk to ${land.partner}'s land to find a site for my house.`, { items: bill, reserve: [], scaffold: [] }, plan.bill, LAND_WALK_RANGE);
  return outcome.status === "succeeded" ? null : `could not reach ${land.partner}'s land at ${placeText(target)}: ${outcome.error ?? outcome.status}; send build again to try`;
}

/**
 * The grounded door on the nearest of the places' spots that is loaded, walking to the land first when it is far or none
 * is; null when none is loaded even then. The spots are already clear of every area and claim at every height.
 */
async function firstDoor(context: SkillContext, search: { land: PartnerLand; places: readonly PlotPlace[]; plan: HousePlan }): Promise<{ readonly door: Position | null } | { readonly refused: string }> {
  const { land, places, plan } = search;
  const status = await context.runtime.status();
  const far = landOutOfReach(land.plots, status, "") !== null;
  let spot = far ? undefined : await firstLoaded(context, spotsNearestFirst(places, status.position));
  if (spot === undefined) {
    const refused = await walkToLand(context, land, plan);
    if (refused !== null || context.signal.aborted) return { refused: refused ?? "stopped" };
    spot = await firstLoaded(context, spotsNearestFirst(places, (await context.runtime.status()).position));
  }
  const door = spot === undefined ? null : await groundedDoor(context.runtime, spot);
  return context.signal.aborted ? { refused: "stopped" } : { door };
}

/** The wish as a refusal says it: "south of Ayla's home", "on the south side of Ayla's land", "beside Ayla's land". */
function wishWords(land: PartnerLand, wish: MoveWish): string {
  const named = wish.beside === undefined ? [] : land.plots.filter((plot) => namesTheirPlot(land, plot, wish.beside!)).map((plot) => theirPlotName(land, plot));
  const plots = named.length > 0 ? named.join(" or ") : wish.beside;
  if (plots !== undefined) return wish.side === undefined ? `beside ${plots}` : `${wish.side} of ${plots}`;
  return wish.side === undefined ? `beside ${land.partner}'s land` : `on the ${wish.side} side of ${land.partner}'s land`;
}

/** What stands on the spots of the places: each area and claim once, and the way past claims when they alone are there. */
function inTheWay(known: MoveFacts, plan: HousePlan, places: readonly PlotPlace[]): string {
  const found = places.flatMap((place) => place.spots).map((spot) => blockersOf(known, columnsOf(siteAtDoor(plan, spot))));
  const areas = [...new Set(found.flatMap((blockers) => blockers.areas))];
  const claims = [...new Set(found.flatMap((blockers) => blockers.claims))];
  const named = [...areas.map((area) => areaNamed(area, known.self)), ...claims.map(describeClaimBlocker)];
  if (named.length === 0) return "";
  const more = named.length > ROOM_PLACES ? `, and ${named.length - ROOM_PLACES} more` : "";
  return `; in the way: ${named.slice(0, ROOM_PLACES).join(", ")}${more}${areas.length === 0 ? ignoreClaimsClause("build") : ""}`;
}

/** The refusal of a wish with no site: why, then the free places not read yet, else the other way on. */
function noSite(land: PartnerLand, wish: MoveWish, open: readonly PlotPlace[], why: string): string {
  const room = placesLine("room for your house", unreadWork(open), (plot) => theirPlotName(land, plot), () => " (unread)");
  return `no site for your house ${wishWords(land, wish)}: ${why}; ${room ?? `${OTHER_WAY}, or ask ${land.partner} to make room`}`;
}

/** The dimension the partner's land is known to be in: of a village row of theirs, of a claim, or of the agreement's door. */
function landDimension(move: PendingVillageMove, known: MoveFacts): string | undefined {
  // The agreement's door comes before a sign: a partner that moved has a sign on its old house too.
  return known.areas.find((area) => area.village === true && sameOwner(area.owner, move.partner))?.dimension
    ?? move.dimension
    ?? known.claims.find((claim) => claim.door !== undefined && sameOwner(claim.owner, move.partner))?.dimension;
}

/** Why the land of a pending move cannot be told from here. */
function unknownLand(move: PendingVillageMove, known: MoveFacts): string {
  const there = landDimension(move, known);
  if (there !== undefined && !sameDimensionName(there, known.dimension)) return `${move.partner}'s land is in ${there}: go there first, or ${OTHER_WAY}`;
  return `you do not know where ${move.partner}'s land is: it comes with what ${move.partner} says to you, so talk to them first, or ${OTHER_WAY}`;
}

/**
 * The door of the mover's house beside its partner's land (spec D6): of the places the wish names (none: every place),
 * the nearest spot, grounded, whose house is clear of every area and claim; a named place with no spot takes no other.
 * Walks there first when the ground cannot be read from where the bot stands. Else why not, with the places for a house.
 */
export async function moveSite(context: SkillContext, wish: MoveWish, plan: HousePlan, areas: readonly ProtectedArea[], claims: readonly SignClaimFact[]): Promise<{ readonly door: Position } | { readonly refused: string }> {
  const move = context.villageMove?.pendingMove() ?? null;
  if (move === null) return { refused: "you have no move to make" };
  const status = await context.runtime.status();
  const known: MoveFacts = { areas, claims, self: context.self ?? "", dimension: status.dimension };
  const land = partnerLand(move, known);
  if (land === null) return { refused: unknownLand(move, known) };
  const places = homePlaces(land, known, status.position);
  const names = [...land.plots].map((plot) => theirPlotName(land, plot)).join(", ");
  if (wish.beside !== undefined && !land.plots.some((plot) => namesTheirPlot(land, plot, wish.beside!))) {
    return { refused: `"${wish.beside}" is no plot of ${move.partner}'s land, only ${names}` };
  }
  const isWanted = (place: PlotPlace) => (wish.side === undefined || place.side === wish.side) && (wish.beside === undefined || namesTheirPlot(land, place.beside, wish.beside));
  // A spot with a row or a claim in its columns is judged without the ground.
  const isFree = (spot: Position) => {
    const { areas: over, claims: claimed } = blockersOf(known, columnsOf(siteAtDoor(plan, spot)));
    return over.length + claimed.length === 0;
  };
  const open = places.map((place) => ({ ...place, spots: place.spots.filter(isFree) })).filter((place) => place.spots.length > 0);
  if (!open.some(isWanted)) return { refused: noSite(land, wish, open, `every place there is taken or claimed${inTheWay(known, plan, places.filter(isWanted))}`) };
  const found = await firstDoor(context, { land, places: open.filter(isWanted), plan });
  if ("refused" in found) return found;
  return found.door === null ? { refused: noSite(land, wish, open, "the ground there is not loaded") } : { door: found.door };
}

/** Whether a home plot on `door` touches the partner's land, or lies over it. */
export function besideLand(move: PendingVillageMove, known: MoveFacts, door: Position): boolean {
  const box = plotBox("home", door);
  return partnerLand(move, known)?.plots.some((plot) => meetsPlot(box, plot)) === true;
}

/**
 * Whether a pending move keeps an old house untold, so that no text gives a step that builds there: the partner is here,
 * and the house is not the move's own. `house` null: no house of the move at all (a surveyed site, a bigger home of the
 * old land). Its own dimension is judged; a house with none, the bot's (`known`).
 */
export function hiddenByMove(move: PendingVillageMove | null | undefined, known: MoveFacts, house: { readonly door: Position; readonly dimension?: string | undefined } | null): boolean {
  if (move?.partnerOnline !== true) return false;
  return house === null || !besideLand(move, { ...known, dimension: house.dimension ?? known.dimension }, house.door);
}

/**
 * {@link hiddenByMove} for the unfinished note. Only an unfinished home of the bot's own is an old home: a wall, a
 * warehouse, a free house and a house for another player are work still to do, and stay told.
 */
export function unfinishedHiddenByMove(move: PendingVillageMove | null | undefined, known: MoveFacts, house: UnfinishedHouse | null | undefined): boolean {
  if (house === null || house === undefined || house.as !== undefined || (house.structure ?? "house") !== "house") return false;
  if (house.owner !== undefined && !sameOwner(house.owner, known.self)) return false;
  return hiddenByMove(move, known, { door: house.site.door, dimension: house.dimension });
}

/** {@link unfinishedHiddenByMove} for a skill's result, the land read only while a move is pending, in `dimension`. */
export async function unfinishedHiddenFromSkill(context: SkillContext, unfinished: UnfinishedHouse | null | undefined, dimension: string): Promise<boolean> {
  const pending = await pendingFromSkill(context, dimension);
  return pending !== null && unfinishedHiddenByMove(pending.move, pending.known, unfinished);
}

/**
 * The pending move that keeps `house` untold in a skill's result (`hiddenByMove`), else null: its partner, and the
 * dimension of the partner's land when the bot stands in another, else null.
 */
export async function moveHidingHouse(context: SkillContext, house: { readonly door: Position; readonly dimension?: string | undefined }, dimension: string): Promise<{ readonly partner: string; readonly landIn: string | null } | null> {
  const pending = await pendingFromSkill(context, dimension);
  if (pending === null || !hiddenByMove(pending.move, pending.known, house)) return null;
  const there = landDimension(pending.move, pending.known);
  return { partner: pending.move.partner, landIn: there !== undefined && !sameDimensionName(there, dimension) ? there : null };
}

/** The pending move and what its houses are read against for a skill, in `dimension`; null with none, and nothing is read. */
async function pendingFromSkill(context: SkillContext, dimension: string): Promise<{ readonly move: PendingVillageMove; readonly known: MoveFacts } | null> {
  const move = context.villageMove?.pendingMove() ?? null;
  if (move === null || context.self === undefined) return null;
  return { move, known: { areas: await context.runtime.protectedRegions(), claims: context.claims ?? [], self: context.self, dimension } };
}

/**
 * The house built for the move that already stands, whatever became the home since: the first of `houses` with its mark
 * whose home plot is beside the partner's land, judged in its own dimension (a bot away from it hears the same); else null.
 */
export function moveHouse(move: PendingVillageMove, known: MoveFacts, houses: readonly KnownPlace[]): NonNullable<KnownPlace["house"]> | null {
  return houses.find(({ house }) => house?.forMove === true && house.dimension !== undefined && besideLand(move, { ...known, dimension: house.dimension }, house.door))?.house ?? null;
}

/**
 * The `build` that hangs the door of the move's small home while none hangs, else null: no claim is written on a small
 * home before its door hangs, so that step comes before its sign.
 */
export function moveDoorStep(house: NonNullable<KnownPlace["house"]>): string | null {
  if (house.starter !== true || house.hung === true) return null;
  return resumeStep({ kind: "house", template: house.template, site: { door: house.door } }, TEMPLATES, { own: true });
}

/**
 * The pending move this house is built for, else null: a house of the bot's own whose door puts its home plot beside the
 * partner's land. A partner away changes nothing: the house begun is still the move's.
 */
export async function moveOfHouse(context: SkillContext, house: { readonly owner?: string; readonly door?: Position; readonly dimension?: string }): Promise<PendingVillageMove | null> {
  const move = context.villageMove?.pendingMove() ?? null;
  const { owner, door, dimension } = house;
  if (move === null || owner === undefined || door === undefined || dimension === undefined || context.self === undefined || !sameOwner(owner, context.self)) return null;
  const known = { areas: await context.runtime.protectedRegions(), claims: context.claims ?? [], self: context.self, dimension };
  return besideLand(move, known, door) ? move : null;
}

/**
 * The door of the move's house left unfinished in this dimension, which the next `build` of the bot's own house goes back
 * to (a house for another player does not); else null.
 */
export async function moveHouseLeft(context: SkillContext, step: { readonly own?: boolean | undefined; readonly for?: string | undefined }, unfinished: UnfinishedHouse | null | undefined, dimension: string): Promise<Position | null> {
  const asker = step.for ?? context.requester;
  if (step.own !== true && asker !== undefined && !sameOwner(asker, context.self ?? "")) return null;
  if (unfinished?.dimension === undefined || unfinished.as !== undefined || !sameDimensionName(unfinished.dimension, dimension)) return null;
  const { owner, site } = unfinished;
  return (await moveOfHouse(context, { owner, door: site.door, dimension: unfinished.dimension })) === null ? null : site.door;
}

/**
 * The site a new house takes beside the partner while a move is pending (spec D6): its door; the end of the step (refused,
 * or stopped on the way); or null when it builds as usual (no move to make, or an `x y z` site with no `beside` or `side`).
 * `homed`: the house is the bot's own, the only one a move places.
 */
export async function moveBuildSite(
  context: SkillContext,
  step: MoveStep,
  house: { readonly plan: HousePlan; readonly homed: boolean; readonly at: Position | null; readonly other: boolean },
): Promise<{ readonly door: Position } | SkillResult | null> {
  const wish = step.beside !== undefined || step.side !== undefined;
  const refused = (detail: string): SkillResult => ({ status: "failed", detail });
  const move = context.villageMove?.pendingMove() ?? null;
  if (move === null) return wish ? refused("beside and side are for moving next to someone you agreed to live with") : null;
  if (!house.homed) {
    if (!wish) return null;
    return refused(house.other && move.partnerOnline ? otherHouseWords(step, move.partner, context.requester) : `"beside" and "side" place your own house beside ${move.partner}: leave them out of this build`);
  }
  if (!move.partnerOnline) return wish ? refused(`${move.partner} is away: "beside" and "side" wait until they are back; leave them out to build where you are or at "x","y","z"`) : null;
  if (!wish && house.at !== null) return null;
  const status = await context.runtime.status();
  const areas = await context.runtime.protectedRegions();
  const claims = claimsToKeepOff(context, step.ignore_claims);
  const standing = moveHouse(move, { areas, claims, self: context.self ?? "", dimension: status.dimension }, context.ownHouses?.() ?? []);
  if (standing !== null) {
    const step = moveDoorStep(standing);
    const sign = "carry a sign and walk back to it from farther off: it is claimed when you arrive if the sign's spot is free";
    const left = step === null ? `it still needs its claim sign; ${sign}` : `it has no door yet: get a door, then send ${step}; its claim sign comes after that: ${sign}`;
    return refused(`your house beside ${move.partner} already stands, its door at ${placeText(standing.door)}: ${left}`);
  }
  const site = await moveSite(context, step, house.plan, areas, claims);
  if (context.signal.aborted) return { status: "stopped" };
  return "refused" in site ? refused(site.refused) : site;
}

/** What the work prompt says of a move to be made: whom it is beside, and the room line's places (null: none to name). */
export interface MoveLines {
  readonly partner: string;
  readonly room: string | null;
  /** The partner's own house is begun here, not built as a warehouse: a `build` for them goes on with it when near its door or inside it (build-house.ts `resumable`; plan 2026-12-23-collab-s1-move-in Task 9p). */
  readonly partnerBegun?: true;
}

/** The move's end of the `build` usage line, only while a move is pending with places to name (spec 2026-12-23-collab-s1-move-in D5). */
export function moveUsage(move: MoveLines | undefined): string {
  return move === undefined || move.room === null ? "" : ` Your own house beside ${move.partner}: "own":true, "beside", "side" of a room line, no x y z or go_to.`;
}

/**
 * The move's room line lead: a `build` step ready to send on its first place. The answers walked to the partner or to a
 * spot first, or gave x y z (bench 2026-12-24); the line is shed before the facts, so it can say more than the usage line.
 * The step holds no placeholder (`template` is a list of ids): without one `build` takes the persona's own small house.
 */
export function moveRoomLead(partner: string, beside: string, side: PlotSide): string {
  const step = JSON.stringify({ skill: "build", own: true, beside, side });
  return `room for your house, your own home beside "${partner}" as you agreed (one "build" step from here walks there itself: ${step}; "template" picks another of your houses; or take "beside" and "side" from another of these places)`;
}

/** The work input with the move's places (D5) and the warehouse's and free house's (S3) after the room line it has; unchanged with none to name. */
export function withVillageRooms<T extends { readonly room?: string; readonly villageMove?: MoveLines; readonly villageWarehouse?: WarehouseLines; readonly villageFree?: WarehouseLines }>(input: T): T {
  const rooms = [input.room, input.villageMove?.room, input.villageWarehouse?.room, input.villageFree?.room].filter((room) => typeof room === "string");
  const room = rooms.join("; ");
  return room === (input.room ?? "") ? input : { ...input, room };
}

/**
 * The places the work prompt names while a move is to be made: "room for your house, your own home beside "<partner>" as you agreed (one "build" step from here walks there itself: <step>; ...): south of Ayla's
 * home, ..." (places with no row and no claim in them; the ground is judged by the build). Undefined with no move to show: none pending,
 * the partner away, the house already standing, or begun (`unfinished`: a `build` then goes back to it).
 */
export function villageMoveLines(state: VillageMoveState | undefined, facts: MoveFacts & { readonly position: Position; readonly houses: readonly KnownPlace[]; readonly unfinished?: UnfinishedHouse | null | undefined }): MoveLines | undefined {
  const move = state?.pendingMove() ?? null;
  if (move === null || !move.partnerOnline || moveHouse(move, facts, facts.houses) !== null) return undefined;
  const begun = facts.unfinished;
  if (begun?.owner !== undefined && begun.as === undefined && sameOwner(begun.owner, facts.self) &&begun.dimension !== undefined && sameDimensionName(begun.dimension, facts.dimension) && besideLand(move, facts, begun.site.door)) return undefined;
  const partnerBegun = begun?.owner !== undefined && sameOwner(begun.owner, move.partner) && begun.as === undefined && begun.dimension !== undefined && sameDimensionName(begun.dimension, facts.dimension) ? { partnerBegun: true as const } : {};
  const land = partnerLand(move, facts);
  if (land === null) return { partner: move.partner, room: null, ...partnerBegun };
  const places = homePlaces(land, facts, facts.position)
    .map((place) => ({ ...place, spots: place.spots.filter((spot) => claimsOver(facts.claims.filter((claim) => sameDimensionName(claim.dimension, facts.dimension)), plotBox("home", spot)).length === 0) }))
    .filter((place) => place.spots.length > 0);
  const work = unreadWork(places);
  // The ready step names the partner's own plot when one has a place: another member's name is a sign's text.
  const ordered = lineOrder(work);
  const first = ordered.find((place) => sameOwner(land.owners.get(place.beside.regionId) ?? land.partner, land.partner)) ?? ordered[0];
  const room = first === undefined ? null : placesLine(moveRoomLead(move.partner, theirPlotName(land, first.beside), first.side), work, (plot) => theirPlotName(land, plot), () => "");
  return { partner: move.partner, room, ...partnerBegun };
}
