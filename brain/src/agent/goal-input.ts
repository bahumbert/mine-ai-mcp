// Gather the facts shared by the activity draw, goal prompt and objective journal.
import { activityChances, availableActivities, drawTwo, withAgreed } from "../activity-draw.ts";
import { basicsMissing, caringWeight, type WeightedNeed } from "../caring.ts";
import { chestFactsOnce, type ChestFacts } from "../chest-facts.ts";
import type { GoalInput } from "../mind.ts";
import { personaSkills, type Persona } from "../persona.ts";
import type { ChestOffer } from "../relations/chest-asks.ts";
import { freeInventory } from "../relations/items.ts";
import type { BotSnapshot, ItemCount } from "../runtime-client.ts";
import { lastOfPlay, minutesByActivity, minutesForDraw } from "../time-spent.ts";
import { houseClaims } from "../village/land.ts";
import { readUsableNoChest } from "../village/warehouse.ts";
import type { AgentMemory } from "./agent-memory.ts";
import { houseMaterials, houseTradeNeeds, type DrawPull } from "./house-trade-needs.ts";
import { caringFor, opportunitiesFor, type OpportunitySource } from "./house-opportunities.ts";
import { reservedKinds } from "./reserved-kinds.ts";
import { answeringItems } from "./trade-held-back.ts";
import type { GoalTrade } from "./trade-work.ts";

/** The persona's pull as a trade's worth is judged: the chances without recency (spec 2026-12-24-wild-trade F6) and the hour's minutes. */
export function drawPull(source: OpportunitySource, snapshot: BotSnapshot, persona: Persona, partners: readonly string[], caringNeeds: number): DrawPull {
  const available = availableActivities(personaSkills(persona, source.memory.farmOffered()), snapshot, partners, caringNeeds);
  const { preferences, settings: { feelingMultipliers: multipliers } } = persona;
  return {
    preferences, multipliers,
    chances0: Object.fromEntries(activityChances(available, preferences, multipliers, () => 0).map(({ activity, chance }) => [activity, chance])),
    spent: Object.fromEntries(minutesForDraw(lastOfPlay(source.memory.times)).map(({ activity, minutes }) => [activity, minutes])),
  };
}

/** Whether the persona can use a chest offer: it names `ask_chest` and `get_items`, so a skill list lacking either gets none. */
export function canUseChestOffer(persona: Pick<Persona, "skills">): boolean {
  const skills = personaSkills(persona);
  return skills.includes("ask_chest") && skills.includes("get_items");
}

/** Whether the persona can use an offer of room: it names `ask_chest` and `store_items`. */
export function canUsePutOffer(persona: Pick<Persona, "skills">): boolean {
  const skills = personaSkills(persona);
  return skills.includes("ask_chest") && skills.includes("store_items");
}

/** What a chest line reads: the bot's chest relation, its data and the areas it remembers. */
type ChestSource = Pick<OpportunitySource, "chests" | "runtime" | "self"> & { readonly memory: Pick<AgentMemory, "areas"> };

/** The chest facts of one call of `source`, shared by every chest line of that call (`chestFactsOnce`). */
export function chestFactsFor(source: ChestSource, snapshot: BotSnapshot): () => Promise<ChestFacts | null> {
  return chestFactsOnce((sql) => source.runtime.queryBotData(sql), source.self, snapshot.dimension);
}

/**
 * The chest offer of this goal or work call (spec D6, D11): the claims are read from the database at each call (`read`),
 * never from memory (the areas that tell a warehouse's sign from a house's are its memory's). None of goods with nothing
 * lacked, none with the chest relation off or when the claims cannot be read.
 */
export async function chestOfferFor(source: ChestSource, snapshot: BotSnapshot, lacked: readonly string[], op: "take" | "put" = "take", read = chestFactsFor(source, snapshot)): Promise<ChestOffer | undefined> {
  if (!source.chests || (op === "take" && lacked.length === 0)) return undefined;
  const facts = await read();
  return facts === null ? undefined : source.chests.offer(houseClaims(facts.boxes, source.memory.areas, snapshot.dimension), snapshot, lacked, op);
}

/**
 * The work line of what this bot can ask back of the owners of the claims it knows, read as {@link chestOfferFor} reads
 * them; nothing is read where it left nothing.
 */
export async function chestLeftFor(source: ChestSource, snapshot: BotSnapshot, read = chestFactsFor(source, snapshot)): Promise<string | undefined> {
  if (!source.chests?.leftAny(snapshot.dimension)) return undefined;
  const facts = await read();
  return facts === null ? undefined : source.chests.leftLine(houseClaims(facts.boxes, source.memory.areas, snapshot.dimension), snapshot.dimension);
}

/**
 * The work line of whom can be asked for goods, of the owners of the claims this bot knows, read as {@link chestOfferFor}
 * reads them; none with the chest relation off or when the claims cannot be read.
 */
export async function chestAskableFor(source: ChestSource, snapshot: BotSnapshot, read = chestFactsFor(source, snapshot)): Promise<string | undefined> {
  if (!source.chests) return undefined;
  const facts = await read();
  return facts === null ? undefined : source.chests.askableLine(houseClaims(facts.boxes, source.memory.areas, snapshot.dimension), snapshot);
}

/**
 * The item names the goal call lacks: the trade needs list's and what its standing house lacks (`houseMaterials`: the
 * door or sign of its small home, else what its temporary house's swap takes; with no home standing: none), each once.
 */
function lackedItems(needs: readonly string[], house: readonly ItemCount[]): string[] {
  return [...new Set([...needs, ...house.map((short) => short.item)])];
}

/**
 * Prepare the goal's activity choices and hints from one set of house facts. `trade` is the agent's own draw (trading
 * is drawn only when a partner can be asked, and the opportunities know what a trade could do); the number of caring
 * needs is told to it, and, when it can name an acquaintance, the house's materials worth a trade. Without it the draw is
 * the plain one, with no trading facts.
 */
export async function prepareGoalInput(source: OpportunitySource, snapshot: BotSnapshot, persona: Persona, random: () => number, trade?: GoalTrade): Promise<Pick<GoalInput, "opportunities" | "time" | "drawn" | "chances" | "basics" | "farmOffered"> & { readonly caring: readonly WeightedNeed[] }> {
  // No work stands yet: what is kept back is what she needs whatever she does next. What her trades owe is taken off the
  // bag before it is counted (`caringFor`), so it is not taken off again here.
  const shutIn = { boldness: persona.boldness, reserved: (current: BotSnapshot) => reservedKinds(current, { memory: source.memory, persona }) };
  const caring = await caringFor({ ...source, ...(personaSkills(persona).includes("dig_shelter") && { shutIn }) }, snapshot, caringWeight(persona), persona.foodReserve, personaSkills(persona).includes("move_things"));
  const { smallHome, temporaryHouse } = caring.houseFacts;
  const houseLacks = houseMaterials(freeInventory(snapshot.inventory, source.owed?.() ?? []), smallHome, temporaryHouse);
  const chestOffer = canUseChestOffer(persona) ? await chestOfferFor(source, snapshot, lackedItems(source.lacking?.(snapshot.inventory) ?? [], houseLacks)) : undefined;
  const house = trade?.asksHouse === true ? await houseTradeNeeds(source, snapshot, houseLacks, drawPull(source, snapshot, persona, trade.partners, caring.needs.length)) : [];
  const answering = trade === undefined ? null : await answeringItems(source, snapshot, caring.needs);
  const own = await trade?.draw(caring.needs.length, house, answering);
  const hour = lastOfPlay(source.memory.times);
  const time = own?.time ?? minutesByActivity(hour);
  const spent = new Map(minutesForDraw(hour).map(({ activity, minutes }) => [activity, minutes]));
  const farmOffered = source.memory.farmOffered();
  const chances = own?.chances ?? activityChances(availableActivities(personaSkills(persona, farmOffered), snapshot, [], caring.needs.length), persona.preferences, persona.settings.feelingMultipliers, (activity) => spent.get(activity) ?? 0);
  const drawn = own?.drawn ?? withAgreed(drawTwo(chances, random, source.village?.coveredWork(snapshot)), chances, source.village?.agreedWork(snapshot) ?? null);
  const warehouseNoChest = await readUsableNoChest(source.runtime, source.village?.warehouse, { areas: source.memory.areas, dimension: snapshot.dimension, inventory: snapshot.inventory, chestItem: snapshot.chestItem, owed: source.owed?.() ?? [] });
  return { opportunities: opportunitiesFor(source, snapshot, drawn, caring, { ...own?.trading, warehouseNoChest }, personaSkills(persona, farmOffered).includes("wall"), chestOffer), time, drawn, chances, basics: basicsMissing(caring.needs), caring: caring.needs, farmOffered };
}
