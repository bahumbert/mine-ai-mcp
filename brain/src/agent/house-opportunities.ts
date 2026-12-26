// The things a character could do now, with the facts about a house of its own that the goal tier needs to choose among them.
import type { Activity } from "../activities.ts";
import { MAX_LISTED_BLOCKS } from "../actions.ts";
import { animalMobs } from "../animals-nearby.ts";
import { shortfall } from "../building/blueprint.ts";
import { ownSmallHouse, rolesOf, temporaryHouseLack } from "../building/house-facts.ts";
import { cheapHouseBlocks } from "../building/materials.ts";
import { noHouseHereWords } from "../building/new-site.ts";
import { styleOrDefault } from "../building/plan.ts";
import { HomeSurvey, type HomeSurveyRead } from "../building/site-survey.ts";
import { classicTemplate } from "../building/templates.ts";
import { bedSources, caringNeeds, rangedSources, type WeightedNeed } from "../caring.ts";
import { bedNeedFires, prefersRanged, rangedNeedFires, type BedSources, type CaringFacts, type ChestFacts, type CraftOffer } from "../caring-finders.ts";
import { STORAGE_FAMILY, carriesFamily } from "../inventory-room.ts";
import { farmMember, leftByMove, villageFarms } from "../land/farm-land.ts";
import { monotonicNow } from "../monotonic-clock.ts";
import { findOpportunities, type Opportunity, type OpportunityFacts, type Shortfall } from "../opportunities.ts";
import type { BotRuntime, BotSnapshot, Position } from "../runtime-client.ts";
import type { ChestAsks, ChestOffer } from "../relations/chest-asks.ts";
import type { HaulNote } from "../village/notes.ts";
import { oldLand, readOldChests } from "../village/old-land.ts";
import type { AgentMemory } from "./agent-memory.ts";
import type { GameFacts } from "./game-facts.ts";
import { refreshPen } from "./pen-census.ts";

/** Carried full blocks named to the goal tier as materials a house could use. */
const MAX_CARRIED_BLOCKS = 5;

/** What the opportunities are worked out from: what the agent knows, the game facts, the runtime, the persona's style. */
export interface OpportunitySource {
  readonly memory: AgentMemory;
  readonly facts: GameFacts;
  readonly runtime: BotRuntime;
  readonly style: string | undefined;
  /** The bot's own name: its home plots are its own (the survey drops a site whose home plot another's plot blocks). */
  readonly self: string;
  readonly log: (line: string) => void;
  /** The chest board: the offer of a chest for a goal call that lacks something (spec D6); null or absent with the chest relation off. */
  readonly chests?: ChestAsks | null;
  /** The item names this bot lacks by its trade needs list (`trade-work.ts`): the lacking the chest offer is made of. */
  readonly lacking?: (inventory: BotSnapshot["inventory"]) => readonly string[];
  /** Its part in the village: the move's offer or agreement the goal tier is hinted of, the work a member covers for it (never drawn), and the haul note; absent without one. */
  readonly village?: { opportunityFacts(snapshot: BotSnapshot): OpportunityFacts["village"]; coveredWork(snapshot: BotSnapshot): ReadonlySet<Activity>; agreedWork(snapshot: BotSnapshot): Activity | null; haulNote?(): HaulNote | null } | null;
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
async function oldHomeFacts(source: OpportunitySource, dimension: string): Promise<Pick<CaringFacts, "oldLandLeft" | "oldThings">> {
  const old = oldLand(source.memory.areas, source.self, dimension, source.memory.home, source.village?.haulNote?.()?.oldDoor ?? null);
  if (old.length === 0) return {};
  try {
    const things = new Map<string, number>();
    for (const chest of await readOldChests(source.runtime, old, source.memory.areas, source.self, dimension)) {
      for (const { item, count } of chest.items ?? []) things.set(item, (things.get(item) ?? 0) + count);
    }
    return { oldLandLeft: true, oldThings: [...things].map(([item, count]) => ({ item, count })) };
  } catch (error) {
    source.log(`could not read the chests of your old house: ${String(error)}`);
    return { oldLandLeft: true };
  }
}

/** One site survey per bot: its 60 s cache must not be shared between bots. */
const surveys = new WeakMap<BotRuntime, HomeSurvey>();

function surveyFor(source: OpportunitySource): HomeSurvey {
  const existing = surveys.get(source.runtime);
  if (existing !== undefined) return existing;
  const created = new HomeSurvey(source.log);
  surveys.set(source.runtime, created);
  return created;
}

/** Forgets the home survey of this runtime's bot: a row written or dropped changes the sites, so the next hint reads them again. */
export function dropHomeSurvey(runtime: BotRuntime): void {
  surveys.delete(runtime);
}

/** The caring needs, weighted by the persona's feeling, and the house facts read once for the hints; `movesThings`: the persona may take the `move_things` step. */
export async function caringFor(source: OpportunitySource, snapshot: BotSnapshot, weight: number, foodReserve?: number, movesThings = true): Promise<{ readonly needs: WeightedNeed[]; readonly houseFacts: HouseFacts }> {
  const { memory } = source;
  await memory.refreshHome(source.runtime, snapshot, monotonicNow());
  await refreshPen(memory, source.runtime, snapshot, source.log);
  const ownHome = memory.hasOwnHome();
  const unfinished = memory.building.unfinished;
  let houseShortfallFacts: Shortfall[] = [];
  let smallHouse: OpportunityFacts["smallHouse"] = [];
  let carriedBlockFacts: OpportunityFacts["carriedBlocks"] = [];
  let cheapHouse: OpportunityFacts["cheapHouse"];
  let temporaryHouse: OpportunityFacts["temporaryHouse"] = null;
  let homeRead: HomeSurveyRead = { sites: [], here: null };
  try {
    if (!ownHome && unfinished === null) {
      houseShortfallFacts = await houseShortfall(source, snapshot);
      smallHouse = rolesOf(ownSmallHouse(source.style, snapshot.position));
      carriedBlockFacts = await carriedBlocks(source, snapshot);
      cheapHouse = await cheapHouseFacts(source, snapshot);
      // Read only while the home hint can fire (a house of her own or an unfinished one has none).
      homeRead = await surveyFor(source).sites(source.runtime, snapshot, styleOrDefault(source.style), source.self);
    }
    temporaryHouse = await temporaryHouseFacts(source);
  } catch (error) {
    source.log(`could not work out what a house of its own needs: ${String(error)}`);
  }
  const houseFacts = { houseShortfall: houseShortfallFacts, smallHouse, carriedBlocks: carriedBlockFacts, cheapHouse, temporaryHouse };
  const rangedPreference = prefersRanged(snapshot);
  const ranged = rangedNeedFires(snapshot, rangedPreference) ? await rangedSources(source.runtime, snapshot) : null;
  const bed = await bedFor(source, snapshot);
  const chest = await chestFor(source, snapshot);
  // With no known site the hint's step builds where the bot stands, which may be too close to another's land.
  const noHouseHere = homeRead.sites.length === 0 ? noHouseHereWords(memory.areas, source.self, snapshot.dimension, snapshot.position) : "";
  const oldHouse = movesThings ? await oldHomeFacts(source, snapshot.dimension) : {};
  return { needs: caringNeeds({ snapshot, ownHome, unfinished: unfinished !== null, smallHouse, carriedBlocks: carriedBlockFacts, cheapHouse, ranged, prefersRanged: rangedPreference, foodReserve, bed, homeSites: homeRead.sites, noHouseHere, homeHere: homeRead.here, chest, homeLight: memory.homeLight(), ...oldHouse }, weight), houseFacts };
}

/** The chest need's fact, read only while the need can fire: an own home with no chest in its box, no storage container carried, and a chest item from the status. Null (no need) when the craft lookup fails. */
async function chestFor(source: OpportunitySource, snapshot: BotSnapshot): Promise<ChestFacts | null> {
  const item = snapshot.chestItem;
  if (!item || !source.memory.hasOwnHome() || carriesFamily(snapshot.inventory, STORAGE_FAMILY)) return null;
  const home = source.memory.homeStoreRoom(snapshot);
  if (home === null || home.chests > 0) return null;
  try {
    const craft = await source.runtime.craftingNeeds([{ item, count: 1 }]);
    const offer: CraftOffer = craft.status === "ready" ? { status: "ready" } : craft.status === "missing_materials" ? { status: "missing_materials", missing: craft.missing } : { status: "other" };
    return { item, homeChests: home.chests, craft: offer };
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

type HouseFacts = Pick<OpportunityFacts, "houseShortfall" | "smallHouse" | "carriedBlocks" | "cheapHouse" | "temporaryHouse">;

/**
 * Reuse the house and caring facts gathered before the activity draw, with what a trade could do (`trading`: items she
 * could not get and partners to ask, what partners said they need).
 */
export function opportunitiesFor(source: OpportunitySource, snapshot: BotSnapshot, drawn: readonly Activity[], caring: { readonly needs: readonly WeightedNeed[]; readonly houseFacts: HouseFacts }, trading: Pick<OpportunityFacts, "tradeNeeds" | "heardNeeds"> = {}, wallSkill = false, chestOffer?: ChestOffer): Opportunity[] {
  const { memory } = source;
  const pens = memory.pens;
  const village = source.village?.opportunityFacts(snapshot);
  // No hint names a farm a moved home left; another member's is told as theirs.
  const farms = memory.farms.filter((farm) => !leftByMove(farm, memory.areas, memory.username, memory.home));
  return findOpportunities({ now: Date.now(), snapshot, chestOffer, farms, farmMember: (farm) => farmMember(memory.areas, memory.username, farm), villageFarms: villageFarms(memory.areas, memory.username, snapshot.dimension, memory.home), nearMinutes: (farm) => memory.nearMinutes(farm), unfinished: memory.building.unfinished, self: memory.username, ownHome: memory.hasOwnHome(), pen: { made: pens.length > 0, animalNear: animalMobs(snapshot.mobs).length > 0, home: memory.home !== null }, penNotes: pens, ...(village !== undefined && { village }), wall: { member: memory.wall.member, skill: wallSkill, wall: memory.wall.facts },...caring.houseFacts, ...trading }, drawn, caring.needs);
}

/**
 * The cheap house the carried blocks can build: every full block carried that does not fall (the game's `fullCube` and
 * `falls`), most first, and the shortest prefix of them (the step lists at most {@link MAX_LISTED_BLOCKS}) that
 * `rolesFromBlocks` covers. When none covers: the biggest structural part, its cells and the most carried full block.
 * None when her style ships no small house (nothing to build from a list).
 */
async function cheapHouseFacts(source: OpportunitySource, snapshot: BotSnapshot): Promise<OpportunityFacts["cheapHouse"]> {
  const template = classicTemplate(source.style, "small");
  if (template === undefined) return undefined;
  const kinds = await source.facts.kindsOf(snapshot.inventory.map((stack) => stack.name));
  return cheapHouseBlocks(template, snapshot.inventory, (name) => kinds.get(name), MAX_LISTED_BLOCKS);
}

/** The most carried blocks that fill a whole cell (what `build` may use for a wall, floor or roof), at most five. */
async function carriedBlocks(source: OpportunitySource, snapshot: BotSnapshot): Promise<OpportunityFacts["carriedBlocks"]> {
  const kinds = await source.facts.kindsOf(snapshot.inventory.map((stack) => stack.name));
  const counts = new Map<string, number>();
  for (const stack of snapshot.inventory) if (kinds.get(stack.name)?.fullCube === true) counts.set(stack.name, (counts.get(stack.name) ?? 0) + stack.count);
  return [...counts].map(([name, count]) => ({ name, count })).sort((a, b) => b.count - a.count).slice(0, MAX_CARRIED_BLOCKS);
}

/** Its temporary own house, which roles are temporary, and what improving them needs beyond what it carries. */
async function temporaryHouseFacts(source: OpportunitySource): Promise<OpportunityFacts["temporaryHouse"]> {
  const place = source.memory.houseToImprove();
  const house = place?.house;
  if (house === undefined) return null;
  const lack = temporaryHouseLack(house, (await source.runtime.status()).inventory);
  return lack === null ? null : { door: lack.door, roles: lack.roles, shortfall: await source.facts.withActivities(lack.missing) };
}

/** What her small house needs beyond what she carries, each with the work that gets it. */
async function houseShortfall(source: OpportunitySource, snapshot: BotSnapshot): Promise<Shortfall[]> {
  const bill = ownSmallHouse(source.style, snapshot.position)?.bill ?? [];
  return source.facts.withActivities(shortfall(bill, snapshot.inventory));
}
