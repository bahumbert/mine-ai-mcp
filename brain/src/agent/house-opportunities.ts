// The things a character could do now, with the facts about a house of its own that the goal tier needs to choose among them.
import type { Activity } from "../activities.ts";
import { animalMobs } from "../animals-nearby.ts";
import { sameDimension } from "../bot-data-sql.ts";
import type { KnownPlace } from "../mind.ts";
import { noHouseHereWords } from "../building/new-site.ts";
import { planTemplate, chooseSite, siteAt, styleOrDefault } from "../building/plan.ts";
import { countStarter, groundUnder, unusedItems } from "../building/small-home.ts";
import { temporaryHouseLack } from "../building/house-facts.ts";
import { swapToday } from "../building/house-swap.ts";
import { surveyFor, SURVEY_CACHE_MS, SURVEY_MOVE_BLOCKS, type HomeSurveyRead } from "../building/site-survey.ts";
import { carriedParts } from "../building/pen-parts.ts";
import { houseDoor, houseSign } from "../building/temporary-door.ts";
import { resumeStep, starterFor, templateOfHouse, type Template } from "../building/templates.ts";
import { bedSources, caringNeeds, rangedSources, type WeightedNeed } from "../caring.ts";
import { bedNeedFires, prefersRanged, rangedNeedFires, type BedSources, type CaringFacts, type ChestFacts, type CraftOffer, type SiteDig, type SmallHomeFacts, type StarterFacts } from "../caring-finders.ts";
import { BodyDown } from "../body-down.ts";
import { siteDig } from "../skills/site-prep.ts";
import { DOORS_TAG, SIGN_BLOCK_TAGS } from "../skills/house-parts.ts";
import { halfBuiltStarter } from "../skills/small-home-build.ts";
import { STORAGE_FAMILY, carriesFamily } from "../inventory-room.ts";
import { farmMember, leftByMove, villageFarms } from "../land/farm-land.ts";
import { monotonicNow } from "../monotonic-clock.ts";
import { findOpportunities, type Opportunity, type OpportunityFacts } from "../opportunities.ts";
import type { BlockCell, BotRuntime, BotSnapshot, Position } from "../runtime-client.ts";
import type { ChestAsks, ChestOffer } from "../relations/chest-asks.ts";
import { hiddenByMove, unfinishedHiddenByMove } from "../village/move-hides.ts";
import type { PendingVillageMove } from "../village/move.ts";
import type { MoveFacts } from "../village/partner-land.ts";
import { usableWarehouse } from "../village/warehouse.ts";
import type { VillageWarehouse } from "../village/warehouse-build.ts";
import type { HaulNote } from "../village/notes.ts";
import { isReplacedWarehouse } from "../village/replaced-warehouse.ts";
import { housesLeftBehind, oldLand, readOldChests } from "../village/old-land.ts";
import type { AgentMemory } from "./agent-memory.ts";
import type { GameFacts } from "./game-facts.ts";
import { refreshPen } from "./pen-census.ts";
import { writeHomeHung } from "./reserved-kinds.ts";
import { heldCount, moveInOf, normalHouseOffer, oldBedOf, type NormalHouseRead } from "./normal-house-offer.ts";
import type { LandSurvey } from "../land/survey.ts";
import { supplyOf, supplyReadsOf } from "../building/supply.ts";
import { shutInLayout } from "./situation-options.ts";
import { breachWords, shutRefusal } from "../shelter/home-shut.ts";
import { shelterNightOf } from "./situations.ts";
import type { BoldnessValue } from "../../../src/world/risk-score.ts";
import { freeInventory, type OwedItem } from "../relations/items.ts";

/** What the opportunities are worked out from: what the agent knows, the game facts, the runtime, the persona's style. */
export interface OpportunitySource {
  readonly memory: AgentMemory;
  readonly facts: GameFacts;
  readonly runtime: BotRuntime;
  readonly style: string | undefined;
  /**
   * Set when the persona may `dig_shelter`, so shut itself in its small home at night: its boldness and the carried kinds
   * the step keeps back. Absent: no night ending.
   */
  readonly shutIn?: { readonly boldness: BoldnessValue; reserved(snapshot: BotSnapshot): ReadonlySet<string> };
  /** Whether a shut-in failed this night (`FailedSteps.homeShutInFailed`): the door line then names the plain dig too. */
  readonly shutInFailed?: (snapshot: BotSnapshot) => boolean;
  /** The items its trades still owe; absent without relations. */
  readonly owed?: () => readonly OwedItem[];
  /** The bot's own name: its home plots are its own (the survey drops a site whose home plot another's plot blocks). */
  readonly self: string;
  readonly log: (line: string) => void;
  /** The agent's land survey (farms, pens and the normal house offer judge their spots with it), and the run's stop signal. */
  readonly landSurvey?: LandSurvey;
  readonly signal?: AbortSignal;
  /** The chest board: the offer of a chest for a goal call that lacks something (spec D6); null or absent with the chest relation off. */
  readonly chests?: ChestAsks | null;
  /** The item names this bot lacks by its trade needs list (`trade-work.ts`): the lacking the chest offer is made of. */
  readonly lacking?: (inventory: BotSnapshot["inventory"]) => readonly string[];
  /** Its part in the village: the move's offer or agreement the goal tier is hinted of, the work a member covers for it (never drawn), the move it has still to make, the haul note and the shared warehouse; absent without one. */
  readonly village?: { opportunityFacts(snapshot: BotSnapshot): OpportunityFacts["village"]; coveredWork(snapshot: BotSnapshot): ReadonlySet<Activity>; agreedWork(snapshot: BotSnapshot): Activity | null; pendingMove?(): PendingVillageMove | null; haulNote?(): HaulNote | null; memberNeeds?(): CaringFacts["memberNeeds"]; readonly warehouse?: VillageWarehouse } | null;
}

/** The door of the old house while a moved home still leaves land of it in this dimension, so that `move_things` has something to do; else undefined. */
export function oldHouseToEmpty(memory: AgentMemory, self: string, dimension: string, haul: HaulNote | null | undefined): Position | undefined {
  const door = haul?.oldDoor ?? null;
  return door !== null && oldLand(memory.areas, self, dimension, memory.home, door).length > 0 ? door : undefined;
}

/**
 * The old house's facts for its need: whether land is left, and what the old chests (`readOldChests`) held when last
 * opened, summed. Read from its store, never the world; a failed read names no things.
 */
async function oldHomeFacts(source: OpportunitySource, dimension: string): Promise<Pick<CaringFacts, "oldLandLeft" | "oldThings" | "claimedHome">> {
  const home = source.memory.home;
  const old = oldLand(source.memory.areas, source.self, dimension, home, source.village?.haulNote?.()?.oldDoor ?? null);
  if (home === null || old.length === 0) return {};
  const claimedHome = templateOfHouse(home.house) === undefined;
  try {
    const things = new Map<string, number>();
    for (const chest of await readOldChests(source.runtime, old, source.memory.areas, source.self, dimension)) {
      for (const { item, count } of chest.items ?? []) things.set(item, (things.get(item) ?? 0) + count);
    }
    return { oldLandLeft: true, claimedHome, oldThings: [...things].map(([item, count]) => ({ item, count })) };
  } catch (error) {
    source.log(`could not read the chests of your old house: ${String(error)}`);
    return { oldLandLeft: true, claimedHome };
  }
}

/** The fences and fence gates she carries, read only while no pen is kept and an animal is near (spec 2026-12-23-r62-fixes D4). */
export interface CarriedPen { readonly fences: number; readonly gates: number }

/** The fences and gates for the no-pen line; a failed read gives none and a log line (the hint then names the whole bill). */
async function carriedPen(source: OpportunitySource, snapshot: BotSnapshot): Promise<CarriedPen> {
  if (source.memory.pens.length > 0 || animalMobs(snapshot.mobs).length === 0) return { fences: 0, gates: 0 };
  try {
    const parts = await carriedParts((names) => source.runtime.blockKinds(names), snapshot.inventory);
    return { fences: parts.fence?.count ?? 0, gates: parts.gate?.count ?? 0 };
  } catch (error) {
    source.log(`could not work out what pen parts it carries: ${String(error)}`);
    return { fences: 0, gates: 0 };
  }
}

/** The caring needs, weighted by the persona's feeling, and the house facts read once for the hints; `movesThings`: the persona may take the `move_things` step. */
export async function caringFor(source: OpportunitySource, snapshot: BotSnapshot, weight: number, foodReserve?: number, movesThings = true): Promise<{ readonly needs: WeightedNeed[]; readonly houseFacts: HouseFacts; readonly carriedPen: CarriedPen }> {
  const { memory } = source;
  await memory.refreshHome(source.runtime, snapshot, monotonicNow());
  await refreshPen(memory, source.runtime, snapshot, source.log);
  const ownHome = memory.hasOwnHome();
  const unfinished = memory.building.unfinished;
  // A move beside a partner who is here: the build picks its site beside them, so no site or house of the old land is told
  const untold = untoldByMove(source, snapshot.dimension);
  const moving = untold(null);
  // With them away the new house is planned where the bot stands, beside them or not: no site is kept from their land.
  const partner = source.village?.pendingMove?.()?.partner;
  const halfBuilt = halfBuiltStep(source, snapshot.dimension, untold);
  let starter: StarterFacts | null = null;
  let smallHome: SmallHomeFacts | null = null;
  let temporaryHouse: OpportunityFacts["temporaryHouse"] = null;
  let normalHouse: NormalHouseRead | null = null;
  let homeRead: HomeSurveyRead = { sites: [], here: null };
  // The houses count only what no trade is owed, as their steps do.
  const free = { ...snapshot, inventory: freeBag(source, snapshot.inventory) };
  const leftBehind = housesLeftBehind(memory.areas, source.self, memory.home, source.village?.haulNote?.() ?? null);
  try {
    // Read only while the no-house hint offers a new home: a house of her own (a small home or not) has none, a half-built
    // small home is finished instead, an unfinished normal house does.
    if (!ownHome && halfBuilt === null) {
      if (!moving) homeRead = await surveyFor(source.runtime, source.log).sites(source.runtime, snapshot, styleOrDefault(source.style), source.self, partner);
      starter = await starterFacts(source, free, homeRead.sites[0]?.door ?? null, moving);
    }
    smallHome = await smallHomeFacts(source, free, untold);
    temporaryHouse = await temporaryHouseFacts(source, untold);
    if (!moving) normalHouse = await normalHouseFacts(source, free, smallHome, leftBehind);
  } catch (error) {
    source.log(`could not work out what a house of its own needs: ${String(error)}`);
  }
  // A finished house is the move's own only with its mark: the build beside the partner wrote it.
  const moveIn = moveInOf(memory, memory.home, leftBehind, ({ house }) => !untold(house?.forMove === true ? house : null));
  const oldBed = oldBedOf(memory, memory.home, free);
  const houseFacts: HouseFacts = { smallHome, temporaryHouse };
  const rangedPreference = prefersRanged(snapshot);
  const ranged = rangedNeedFires(snapshot, rangedPreference) ? await rangedSources(source.runtime, snapshot) : null;
  const bed = await bedFor(source, snapshot);
  const chest = await chestFor(source, snapshot);
  const pen = await carriedPen(source, snapshot);
  // With no known site the hint's step builds where the bot stands, which may be too close to another's land.
  const noHouseHere = !moving && homeRead.sites.length === 0 ? noHouseHereWords(memory.areas, source.self, snapshot.dimension, snapshot.position, partner) : "";
  const oldHouse = movesThings ? await oldHomeFacts(source, snapshot.dimension) : {};
  return { needs: caringNeeds({ snapshot, ownHome, unfinished: unfinished !== null, halfBuiltStep: halfBuilt, starter, smallHome, ranged, prefersRanged: rangedPreference, foodReserve, bed, homeSites: homeRead.sites, noHouseHere, homeHere: homeRead.here, chest, homeLight: memory.homeLight(), normalHouse, moveIn, oldBed, memberNeeds: source.village?.memberNeeds?.(), spareInventory: freeBag(source, snapshot.inventory), ...oldHouse }, weight), houseFacts, carriedPen: pen };
}

/** The bag less what trades are owed (`freeInventory`). */
export const freeBag = (source: OpportunitySource, inventory: BotSnapshot["inventory"]): BotSnapshot["inventory"] => freeInventory(inventory, source.owed?.() ?? []);

/** The chest need's fact, read only while the need can fire: an own home with no chest in its box, no storage container carried, and a chest item from the status. Null (no need) when the craft lookup fails. */
async function chestFor(source: OpportunitySource, snapshot: BotSnapshot): Promise<ChestFacts | null> {
  const item = snapshot.chestItem;
  if (!item || !source.memory.hasOwnHome() || carriesFamily(snapshot.inventory, STORAGE_FAMILY)) return null;
  const home = source.memory.homeStoreRoom(snapshot);
  if (home === null || home.chests > 0) return null;
  try {
    const craft = await source.runtime.craftingNeeds([{ item, count: 1 }]);
    const offer: CraftOffer = craft.status === "ready" ? { status: "ready" } : craft.status === "missing_materials" ? { status: "missing_materials", missing: craft.missing } : { status: "other" };
    const shared = usableWarehouse(source.village?.warehouse, source.memory.areas, snapshot.dimension) !== null;
    return { item, homeChests: home.chests, craft: offer, ...(shared && { shared }) };
  } catch (error) {
    source.log(`could not work out what a chest takes: ${String(error)}`);
    return null;
  }
}

/** The bed recipe facts for the bed need, read only while the need fires; a failed lookup leaves the need's old text. */
async function bedFor(source: OpportunitySource, snapshot: BotSnapshot): Promise<BedSources | null> {
  if (!bedNeedFires(snapshot)) return null;
  try {
    return await bedSources(source.runtime, snapshot);
  } catch (error) {
    source.log(`could not work out what a bed takes: ${String(error)}`);
    return null;
  }
}

type HouseFacts = Pick<OpportunityFacts, "temporaryHouse"> & { readonly smallHome: SmallHomeFacts | null };

/**
 * Reuse the house and caring facts gathered before the activity draw, with what a trade could do (`trading`: what she would
 * trade for and whom she could ask, what partners said they need).
 */
export function opportunitiesFor(source: OpportunitySource, snapshot: BotSnapshot, drawn: readonly Activity[], caring: { readonly needs: readonly WeightedNeed[]; readonly houseFacts: HouseFacts; readonly carriedPen: CarriedPen }, told: Pick<OpportunityFacts, "tradeNeeds" | "tradeHint" | "heardNeeds" | "warehouseNoChest"> = {}, wallSkill = false, chestOffer?: ChestOffer): Opportunity[] {
  const { memory } = source;
  const pens = memory.pens;
  const village = source.village?.opportunityFacts(snapshot);
  // No hint names a farm a moved home left; another member's is told as theirs.
  const farms = memory.farms.filter((farm) => !leftByMove(farm, memory.areas, memory.username, memory.home));
  const pen = { made: pens.length > 0, animalNear: animalMobs(snapshot.mobs).length > 0, home: memory.home !== null, fences: caring.carriedPen.fences, gates: caring.carriedPen.gates };
  // The unfinished old home gives no line while a move hides it (`unfinishedHiddenByMove`).
  const unfinished = unfinishedHiddenByMove(source.village?.pendingMove?.(), moveFacts(source, snapshot.dimension), memory.building.unfinished) ? null : memory.building.unfinished;
  const unfinishedReplaced = isReplacedWarehouse(unfinished, memory.username, memory.villagePlaces, memory.areas);
  return findOpportunities({ now: Date.now(), snapshot, chestOffer, farms, farmMember: (farm) => farmMember(memory.areas, memory.username, farm), villageFarms: villageFarms(memory.areas, memory.username, snapshot.dimension, memory.home), nearMinutes: (farm) => memory.nearMinutes(farm), unfinished, unfinishedReplaced, self: memory.username, ownHome: memory.hasOwnHome(), pen, penNotes: pens, ...(village !== undefined && { village }), wall: { member: memory.wall.member, skill: wallSkill, wall: memory.wall.facts }, ...caring.houseFacts, ...told }, drawn, caring.needs);
}

/**
 * The small home a bot with no house of its own would start (spec 2026-12-24-small-homes D2): the starter of its style's
 * family, the full blocks it takes and the carried ones it may use (`countStarter`), at the first surveyed site's door
 * (`at`), else where the bot stands. It reads the ground under that door, and the dig of a house where the bot stands
 * (`digAt`; not while `moving`: the house then goes beside the partner). None when no starter is shipped for
 * the family.
 */
export async function starterFacts(source: OpportunitySource, snapshot: BotSnapshot, at: Position | null, moving: boolean): Promise<StarterFacts | null> {
  const template = starterFor(styleOrDefault(source.style).family);
  if (template === undefined) return null;
  const site = at === null ? chooseSite(snapshot.position, null) : siteAt(at, null);
  const cells = planTemplate(template, site).cells;
  const carried = new Map<string, number>();
  for (const stack of snapshot.inventory) carried.set(stack.name, (carried.get(stack.name) ?? 0) + stack.count);
  const ground = await groundUnder(source.runtime, site.door);
  const kinds = await source.facts.kindsOf([...carried.keys(), ...(ground === null ? [] : [ground])]);
  const unused = await unusedItems(source.runtime);
  const { blocks, usable } = countStarter(cells, carried, ground, (name) => kinds.get(name), unused);
  const dig = moving ? undefined : await digAt(source, snapshot, template);
  return { template: template.id, blocks, carried: usable, at, dig };
}

/**
 * The last dig read of one bot: kept 60 s and while the bot stays within 16 blocks, as the site survey is (`site-survey.ts`),
 * and within 1 block of its height, since the house is planned at the bot's own y (review 2026-12-25 vg1 r2 #6).
 */
interface DigRead { readonly at: Position; readonly dimension: string; readonly when: number; readonly dig: SiteDig | null }
const digReads = new WeakMap<BotRuntime, DigRead>();
const DIG_KEPT_HEIGHT_BLOCKS = 1;

/** Whether a kept read still tells the dig where the bot stands now. */
function digReadHolds(kept: DigRead, { dimension, position }: BotSnapshot, now: number): boolean {
  if (kept.dimension !== dimension || now - kept.when >= SURVEY_CACHE_MS || Math.abs(kept.at.y - position.y) > DIG_KEPT_HEIGHT_BLOCKS) return false;
  return Math.hypot(kept.at.x - position.x, kept.at.z - position.z) < SURVEY_MOVE_BLOCKS;
}

/**
 * What a build where the bot stands digs first (`siteDig`), read for the starter's home line. A failed read leaves it out
 * (undefined) so the starter still counts; a body lost mid-read is thrown on (`BodyDown`).
 */
export async function digAt(source: OpportunitySource, snapshot: BotSnapshot, template: Template): Promise<SiteDig | null | undefined> {
  const kept = digReads.get(source.runtime);
  const now = monotonicNow();
  if (kept !== undefined && digReadHolds(kept, snapshot, now)) return kept.dig;
  try {
    const dig = await siteDig(source.runtime, planTemplate(template, chooseSite(snapshot.position, null)));
    digReads.set(source.runtime, { at: snapshot.position, dimension: snapshot.dimension, when: now, dig });
    return dig;
  } catch (error) {
    if (error instanceof BodyDown) throw error;
    source.log(`could not read what a house here digs: ${String(error)}`);
    return undefined;
  }
}

/** What a pending move's own house is read against: the land as the memory knows it, in `dimension`. */
function moveFacts({ memory, self }: OpportunitySource, dimension: string): MoveFacts {
  return { areas: memory.areas, claims: memory.claims, self, dimension };
}

/** Whether the pending move keeps a house of the bot's own untold (`hiddenByMove`), judged from `dimension`. */
type Untold = (house: Parameters<typeof hiddenByMove>[2]) => boolean;

export function untoldByMove(source: OpportunitySource, dimension: string): Untold {
  const move = source.village?.pendingMove?.();
  return (house) => hiddenByMove(move, moveFacts(source, dimension), house);
}

/**
 * The step that finishes a small home of the bot's own that stands half built in this dimension (`halfBuiltStarter`), else
 * null, or when the move hides it.
 */
function halfBuiltStep(source: OpportunitySource, dimension: string, untold: Untold): string | null {
  const house = halfBuiltStarter(source.memory.building.unfinished, source.memory.username, dimension);
  if (house === null || untold({ door: house.site.door, dimension: house.dimension })) return null;
  return resumeStep(house, undefined, { own: true });
}

/**
 * Whether a cell holds one of the tags: a loaded cell decides; an unloaded one keeps the record's answer (spec D2: the
 * record is corrected by a read of its cells only when they are loaded).
 */
async function cellHolds(runtime: BotRuntime, cell: BlockCell | undefined, tags: readonly string[], recorded: boolean): Promise<boolean> {
  if (cell?.loaded !== true) return recorded;
  const kind = (await runtime.blockKinds([cell.name]))[cell.name];
  return (kind?.tags ?? []).some((tag) => tags.includes(tag));
}

/**
 * The record of the bot's own small home in the dimension it is in: the home's house, else (no home record) the newest
 * note of one. Null in another dimension: the cells at its coordinates there are not its own, and a build there would
 * start a second home.
 */
function smallHomeHere(memory: AgentMemory, dimension: string): NonNullable<KnownPlace["house"]> | null {
  const house = memory.home?.house ?? [...memory.places].reverse().find((place) => place.own === true && place.house?.starter === true)?.house;
  if (house?.starter !== true) return null;
  const standsIn = memory.home?.dimension ?? house.dimension;
  return standsIn === undefined || sameDimension(standsIn, dimension) ? house : null;
}

/**
 * The bot's own small home, when its record is one (spec D2, D5): the door it still lacks (the item to get, read from the
 * record and the planner), and the sign it lacks once the door hangs. The door cell and the claim's sign cell are read in
 * one call; a loaded cell decides whether the door hangs and whether a sign stands, an unloaded one keeps the record's
 * answer. The step builds at the home's door.
 */
async function smallHomeFacts(source: OpportunitySource, snapshot: BotSnapshot, untold: Untold): Promise<SmallHomeFacts | null> {
  const { runtime } = source;
  const house = smallHomeHere(source.memory, snapshot.dimension);
  if (house === null || untold(house)) return null;
  const template = templateOfHouse(house);
  if (template === undefined) return null;
  const claim = house.claim?.position;
  const [doorCell, claimCell] = await runtime.cellsAt(claim === undefined ? [house.door] : [house.door, claim]);
  const hung = await cellHolds(runtime, doorCell, [DOORS_TAG], house.hung === true);
  // The move's hint reads the record of the house built for it (`moveDoorStep`): it follows this read, so both say one thing.
  if (house.forMove === true && hung !== (house.hung === true)) writeHomeHung(source.memory, house.door, snapshot.dimension, hung);
  const door = hung ? null : ((await houseDoor(runtime, house.materials.door ?? template.palette.door, snapshot)) ?? null);
  // The sign is asked for only once the door hangs: the sign hint does not show before it (spec D2). With nothing carried,
  // craftable or near, the line still names the family's first sign (spec D2: a line always names one).
  const signStands = await cellHolds(runtime, claimCell, SIGN_BLOCK_TAGS, house.claim !== undefined);
  const sign = door !== null || signStands ? null : ((await houseSign(runtime, snapshot)) ?? (await runtime.itemFamily("sign"))[0] ?? null);
  return { template: template.id, at: house.door, door, sign, free: snapshot.inventory, ...(door !== null && await tonight(source, snapshot)), shutInFailed: source.shutInFailed?.(snapshot) === true };
}

/**
 * What tonight means for a small home with no door, by the night menu's own tests (`shutInLayout`, `shutRefusal`), so the
 * door line and the offer agree: the blocks still missing to shut its doorway (0 when it can be shut), or the wall open
 * with what fills it. Neither by day, for a home the menu would not offer (a door found, someone inside; a far one is not
 * read), and when the read fails.
 */
async function tonight(source: OpportunitySource, snapshot: BotSnapshot): Promise<Pick<SmallHomeFacts, "tonightShort" | "openWall">> {
  if (source.shutIn === undefined || !shelterNightOf(snapshot)) return {};
  const layout = shutInLayout(source.memory.knownPlaces(), snapshot, source.shutIn.boldness);
  if (layout === null) return {};
  try {
    const refusal = await shutRefusal(source.runtime, layout, snapshot, snapshot.inventory, source.shutIn.reserved(snapshot));
    if (refusal === null) return { tonightShort: 0 };
    if (refusal.why === "wall") {
      const { open, fill } = breachWords(layout, refusal.at);
      return { openWall: `${open}; ${fill}` };
    }
    return refusal.why === "blocks" ? { tonightShort: refusal.short } : {};
  } catch (error) {
    source.log(`could not read my small home's doorway: ${String(error)}`);
    return {};
  }
}

/** The normal house offer, read only for a small home with its door and sign hung (spec D4; the reads are kept per bot). */
async function normalHouseFacts(source: OpportunitySource, snapshot: BotSnapshot, smallHome: SmallHomeFacts | null, leftBehind: (door: Position) => boolean): Promise<NormalHouseRead | null> {
  const home = source.memory.home;
  if (home === null) return null;
  const signed = smallHome !== null && smallHome.door === null && smallHome.sign === null;
  const { runtime, memory, self, landSurvey, signal } = source;
  return normalHouseOffer({ runtime, memory, self, family: styleOrDefault(source.style).family, data: source.facts.data, landSurvey, signal, owed: source.owed?.(), leftBehind }, snapshot, home, signed);
}

/** The house `improve_house` works on (`houseToImprove`), which roles are temporary, and what improving them needs beyond what it carries. */
async function temporaryHouseFacts(source: OpportunitySource, untold: Untold): Promise<OpportunityFacts["temporaryHouse"]> {
  const house = source.memory.houseToImprove()?.house;
  if (house === undefined || untold(house)) return null;
  const status = await source.runtime.status();
  const inventory = freeBag(source, status.inventory);
  const lack = temporaryHouseLack(house, inventory, await swapToday(source.runtime, house, status.dimension));
  if (lack === null) return null;
  // The shortfall items no source is seen near for are said as `not seen near` (a failed read says none, not all). The supply
  // read takes the whole bill, so what is carried counts once, as an item and as what an item is made of.
  const supply = await supplyOf(lack.bill, supplyReadsOf(source.runtime, status.position, heldCount(inventory, source.memory), source.facts.data));
  const notSeen = (supply?.missing ?? []).filter((item) => lack.missing.some((line) => line.item === item));
  return { door: lack.door, roles: lack.roles, ...(lack.step !== undefined && { step: lack.step }), shortfall: await source.facts.withActivities(lack.missing), notSeen };
}
