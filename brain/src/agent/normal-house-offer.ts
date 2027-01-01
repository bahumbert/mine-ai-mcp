// The normal house a small home's bot may build beside its land, and moving in to a finished one (spec 2026-12-24-small-homes
// D4 "Which" and "Where"). The choice and the words are pure; the reads (supply, plots, claims, ground) are in `normalHouseOffer`.
import { templateOfHouse, TEMPLATES, housesOf, type Template } from "../building/templates.ts";
import { planTemplate, type HousePlan, type Site } from "../building/plan.ts";
import type { BlockRole, MaterialCount, Position } from "../building/blueprint.ts";
import { supplyOf, supplyReadsOf } from "../building/supply.ts";
import type { FixedGameData } from "../gathering/fixed-game-data.ts";
import { normalHouseFootprint } from "../building/house-site.ts";
import { homeLand, landOutOfReach, ownPlots, sameDimension, spotKey } from "../land/plots.ts";
import { plotPlaces } from "../land/places.ts";
import type { LandSurvey } from "../land/survey.ts";
import { claimsOver } from "../protected-areas.ts";
import { carried } from "../gathering/stacks.ts";
import { carriesFamily } from "../inventory-room.ts";
import { monotonicNow } from "../monotonic-clock.ts";
import type { BotRuntime, BotSnapshot } from "../runtime-client.ts";
import type { HomeRecord, KnownPlace } from "../mind.ts";
import type { OwedItem } from "../relations/items.ts";
import type { AgentMemory } from "./agent-memory.ts";
import { insideHome } from "./home-view.ts";
import { boxOfHouse } from "../building/house-facts.ts";

/** At most this many houses are named as offers (spec D4). */
export const NORMAL_HOUSE_MAX = 2;
/** The offer is kept this long per bot (monotonic ms), so its reads are not repeated on every hint (spec D4). */
export const OFFER_KEPT_MS = 60_000;
/** The roles a house can leave open (`air`) when their block is not supplied; the house is then built without them. */
const OPTIONAL_ROLES: readonly BlockRole[] = ["window", "accent", "railing"];

/** One house read for the offer: its id, family, the items it still lacks (null: the supply read failed), and blocks short. */
export interface OfferCandidate { readonly id: string; readonly family: string; readonly missing: readonly string[] | null; readonly short: number }
/** A qualifying house with the materials it needs and its build step (at the spot, or with no place when there is none). */
export interface OfferStep { readonly id: string; readonly materials: readonly string[]; readonly step: string }

/**
 * The houses to name: those with nothing missing, the style's family first, then fewest blocks short, then id, at most two.
 * With none qualifying, the best one (the same order over the houses with a read) names what it still lacks. `complete` is
 * false when a read failed: with none qualifying, the line is then not said at all (spec D4: a failed read gives no line).
 */
export function pickOffers(candidates: readonly OfferCandidate[], family: string): { qualifying: OfferCandidate[]; best: OfferCandidate | null; complete: boolean } {
  const read = candidates.filter((candidate) => candidate.missing !== null);
  const ordered = [...read].sort((left, right) => familyRank(left, family) - familyRank(right, family) || left.short - right.short || left.id.localeCompare(right.id));
  const qualifying = ordered.filter((candidate) => candidate.missing?.length === 0).slice(0, NORMAL_HOUSE_MAX);
  return { qualifying, best: qualifying.length > 0 ? null : (ordered[0] ?? null), complete: read.length === candidates.length };
}

function familyRank(candidate: OfferCandidate, family: string): number {
  return candidate.family === family ? 0 : 1;
}

/** The offer line for the qualifying houses: each named with what it needs and its step, and a new land as the other way. */
export function offerLine(offers: readonly OfferStep[], beside = true): string {
  const named = offers.map((offer) => `${offer.id} (needs ${offer.materials.join(", ")}: all can be got from what you carry, keep at home, know of or can make): ${offer.step}`).join(", or ");
  return `you can build your normal house${beside ? " beside your land" : ""}: ${named}; anywhere else clear also works and starts a new land`;
}

/** The line when no house qualifies: the best one's missing items, which no source is seen near for. */
export function noHouseLine(best: OfferCandidate): string {
  return `no normal house can be had from what you know yet: ${best.id} still lacks ${(best.missing ?? []).join(", ")}, not seen near: explore`;
}

/** What the old bed's line says: the small home's door, the new home's kind, the bed she can craft (null: none) and whether she carries one. */
export interface OldBed { readonly at: Position; readonly kind: string; readonly item: string | null; readonly carried: boolean }

/**
 * Her bed after the move (spec D4 "The bed"): her home is a finished normal house while her respawn point is still a bed
 * in a small home of her own; null otherwise. `inventory`: the bag less what trades are owed.
 */
export function oldBedOf(memory: AgentMemory, home: HomeRecord | null, { respawn, bedItem, inventory }: Pick<BotSnapshot, "respawn" | "bedItem" | "inventory">): OldBed | null {
  const template = home === null ? undefined : templateOfHouse(home.house);
  if (respawn?.kind !== "bed" || template === undefined || template.starter === true) return null;
  const small = memory.places.find(({ own, house }) => own === true && house !== undefined && templateOfHouse(house)?.starter === true && insideHome(boxOfHouse(house), respawn.position));
  return small?.house === undefined ? null : { at: small.house.door, kind: template.id, item: bedItem ?? null, carried: carriesFamily(inventory, "bed") };
}

/** The move-in line: a finished house of her own, its position, and the step that makes it her home (spec D4). */
export function moveInLine(kind: string, at: Position): string {
  return `your ${kind} stands at ${at.x} ${at.y} ${at.z}: {"skill":"set_home"} there makes it your home`;
}

/** The read the normal house offer gives a hint: the qualifying houses with their steps, else the best one; `beside`: a spot was found. */
export interface NormalHouseRead { readonly qualifying: readonly OfferStep[]; readonly best: OfferCandidate | null; readonly beside: boolean }

/**
 * What the reads need from the bot: the runtime, its memory, its name, the style's family, the game's recipes and drops,
 * and the land survey farms and pens use (none: no place is named) with the run's stop signal for its judge. `owed`: what
 * trades are promised, which the caller's bag is already free of: a new promise is a new read. `leftBehind`: whether a house
 * on a door is one a move left (`housesLeftBehind`), which counts as no finished house.
 */
export interface OfferSource { readonly runtime: BotRuntime; readonly memory: AgentMemory; readonly self: string; readonly family: string; readonly data: FixedGameData; readonly landSurvey?: LandSurvey | undefined; readonly signal?: AbortSignal | undefined; readonly owed?: readonly OwedItem[] | undefined; readonly leftBehind?: ((door: Position) => boolean) | undefined }

const offerKept = new WeakMap<BotRuntime, { readonly key: string; readonly at: number; readonly value: NormalHouseRead | null }>();

/**
 * The normal house offer for a small home (spec D4): null unless the home is a starter with its door and sign, no house
 * is unfinished, and no finished normal house of her own stands yet (then the move-in line is said instead). Kept per bot
 * for {@link OFFER_KEPT_MS}; a failed read gives null and no line.
 */
export async function normalHouseOffer(source: OfferSource, snapshot: BotSnapshot, home: HomeRecord, signed: boolean): Promise<NormalHouseRead | null> {
  if (!signed || source.memory.building.unfinished) return null;
  if (templateOfHouse(home.house)?.starter !== true || finishedNormalPlace(source.memory, source.leftBehind) !== null) return null;
  // A place held since the last read (a build refused there) is taken out of the offer at once.
  const promised = (source.owed ?? []).map(({ item, count }) => `${count} ${item}`).sort().join();
  const key = `${spotKey(home.door)}|${source.landSurvey?.holdsTaken ?? 0}|${promised}`;
  const kept = offerKept.get(source.runtime);
  if (kept !== undefined && kept.key === key && monotonicNow() - kept.at < OFFER_KEPT_MS) return kept.value;
  const value = await readOffer(source, snapshot, home);
  offerKept.set(source.runtime, { key, at: monotonicNow(), value });
  return value;
}

async function readOffer(source: OfferSource, snapshot: BotSnapshot, home: HomeRecord): Promise<NormalHouseRead | null> {
  const spot = await placeOf(source, snapshot, home);
  // The bill is the same at any site: with no spot the houses are planned at the home's door and the step carries no place.
  const door = spot ?? home.door;
  const held = heldCount(snapshot.inventory, source.memory);
  const reads = supplyReadsOf(source.runtime, snapshot.position, held, source.data);
  const plans = await Promise.all(housesOf(TEMPLATES).map((template) => planFor(template, door, reads, held)));
  const read = pickOffers(plans.map((plan) => plan.candidate), source.family);
  if (read.qualifying.length === 0 && !read.complete) return null;
  const qualifying = read.qualifying.map((candidate) => {
    const plan = plans.find((entry) => entry.candidate.id === candidate.id)!;
    return { id: candidate.id, materials: plan.bill, step: stepOf(plan.template, spot, plan.air) };
  });
  return { qualifying, best: read.best, beside: spot !== null };
}

/**
 * What the bot holds of an item for a supply read: what it carries, and what its home's chests hold of it, counted exactly
 * (`homeStoreRoom`'s stored counts; none when no inside chest was read). Nothing is consumed: a bill is compared per line.
 */
export function heldCount(inventory: Parameters<typeof carried>[0], memory: AgentMemory): (item: string) => number {
  return (item) => carried(inventory, item) + (memory.homeStoreRoom()?.stored.get(item) ?? 0);
}

/** A house's plan at the door, with its supply read: an unsupplied optional role is left open (`air`) and the read is made again. */
async function planFor(template: Template, door: Position, reads: ReturnType<typeof supplyReadsOf>, held: (item: string) => number) {
  // The offered step gives no facing, so the build faces north.
  const site: Site = { door, facing: "north" };
  let plan: HousePlan = planTemplate(template, site);
  let read = await supplyOf(plan.bill, reads);
  const air = optionalAir(template, read?.missing ?? []);
  if (air !== null) {
    plan = planTemplate(template, site, air);
    read = await supplyOf(plan.bill, reads);
  }
  const bill = [...new Set(plan.bill.map((line) => line.item))];
  return { template, air, bill, candidate: { id: template.id, family: template.family, missing: read?.missing ?? null, short: blocksShort(plan.bill, held) } satisfies OfferCandidate };
}

/** The blocks of a bill still to get: each item's count less what is held of it, summed over the items. */
function blocksShort(bill: readonly MaterialCount[], held: (item: string) => number): number {
  const counts = new Map<string, number>();
  for (const line of bill) counts.set(line.item, (counts.get(line.item) ?? 0) + line.count);
  return [...counts].reduce((sum, [item, count]) => sum + Math.max(0, count - held(item)), 0);
}

/** The materials that leave the missing optional roles open, or null when none of them is missing. */
function optionalAir(template: Template, missing: readonly string[]): Record<string, string> | null {
  const air = Object.fromEntries(OPTIONAL_ROLES.filter((role) => template.palette[role] !== undefined && missing.includes(template.palette[role]!)).map((role) => [role, "air"]));
  return Object.keys(air).length === 0 ? null : air;
}

function stepOf(template: Template, spot: Position | null, air: Record<string, string> | null): string {
  const place = spot === null ? {} : { x: spot.x, y: spot.y, z: spot.z };
  return JSON.stringify({ skill: "build", template: template.id, own: true, ...place, ...(air === null ? {} : { materials: air }) });
}

/**
 * The spot the house goes: beside her land at the home door, as the land survey farms and pens use judges it (dry ground,
 * least levelling, then nearest), with no other's claim over the houses' footprint and no build refused there lately (`holdSite`).
 * Null with no such spot, no home plot or no survey.
 */
async function placeOf(source: OfferSource, snapshot: BotSnapshot, home: HomeRecord): Promise<Position | null> {
  const { landSurvey: survey, memory, self, signal } = source;
  if (survey === undefined) return null;
  const areas = (await source.runtime.protectedRegions()).filter((area) => sameDimension(area, snapshot.dimension));
  const land = homeLand(ownPlots(areas, self, snapshot.dimension), home.door);
  const landId = land[0]?.landId;
  if (landId === undefined) return null;
  // A land out of its reach is not judged from far off (as `land/room-survey.ts`): the record answers, stale or not.
  const near = landOutOfReach(land, snapshot, "home") === null;
  if (near && survey.isStale("home", landId) && !survey.resting("home", landId)) await survey.judge("home", source.runtime, land, areas, snapshot.position, self, { ...(signal !== undefined && { signal }) });
  // The places as they are now: a plot reserved or a region protected since the judge takes its spots away.
  const open = new Set(plotPlaces("home", land, areas, snapshot.position, self).flatMap((place) => place.spots.map(spotKey)));
  const free = (spot: Position): boolean => open.has(spotKey(spot)) && !survey.heldSpot("home", land, spot) && claimsOver(memory.claims, normalHouseFootprint(spot)).length === 0;
  return survey.spotsByWork("home", landId, snapshot.position).find(free) ?? null;
}

/**
 * The finished normal house of her own (a non-starter house, written only once its build finished), or null. A house a
 * move left (`leftBehind`) is none: its land is being given up.
 */
function finishedNormalPlace(memory: AgentMemory, leftBehind: (door: Position) => boolean = () => false, isTold: (place: KnownPlace) => boolean = () => true): KnownPlace | null {
  return memory.places.find((known) => known.own === true && known.house !== undefined && templateOfHouse(known.house)?.starter !== true
    && !leftBehind(known.house.door) && isTold(known)) ?? null;
}

/** The finished house of her own to move into, when the home is a small home and such a house stands: its name and door. `isTold` leaves out a house a pending move keeps untold. */
export function moveInOf(memory: AgentMemory, home: HomeRecord | null, leftBehind?: (door: Position) => boolean, isTold?: (place: KnownPlace) => boolean): { readonly kind: string; readonly at: Position } | null {
  if (home === null || templateOfHouse(home.house)?.starter !== true) return null;
  const place = finishedNormalPlace(memory, leftBehind, isTold);
  if (place?.house === undefined) return null;
  return { kind: templateOfHouse(place.house)?.id ?? place.name, at: place.house.door };
}
