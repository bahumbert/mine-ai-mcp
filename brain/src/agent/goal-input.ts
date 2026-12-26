// Gather the facts shared by the activity draw, goal prompt and objective journal.
import { activityChances, availableActivities, drawTwo, withAgreed } from "../activity-draw.ts";
import { basicsMissing, caringWeight, type WeightedNeed } from "../caring.ts";
import { readChestFacts } from "../chest-facts.ts";
import type { GoalInput } from "../mind.ts";
import { personaSkills, type Persona } from "../persona.ts";
import type { ChestOffer } from "../relations/chest-asks.ts";
import type { BotSnapshot } from "../runtime-client.ts";
import type { Shortfall } from "../opportunities.ts";
import { lastOfPlay, minutesByActivity, minutesForDraw } from "../time-spent.ts";
import { houseClaims } from "../village/land.ts";
import type { AgentMemory } from "./agent-memory.ts";
import { caringFor, opportunitiesFor, type OpportunitySource } from "./house-opportunities.ts";
import type { GoalDraw } from "./trade-work.ts";

/** Whether the persona can use a chest offer: it names `ask_chest` and `get_items`, so a skill list lacking either gets none. */
export function canUseChestOffer(persona: Pick<Persona, "skills">): boolean {
  const skills = personaSkills(persona);
  return skills.includes("ask_chest") && skills.includes("get_items");
}

/**
 * The chest offer of this goal or work call (spec D6): the claims are read from the database at each call, never from memory
 * (the areas that tell a warehouse's sign from a house's are its memory's). None with nothing lacked, with the chest relation
 * off, or when the claims cannot be read.
 */
export async function chestOfferFor(source: Pick<OpportunitySource, "chests" | "runtime" | "self"> & { readonly memory: Pick<AgentMemory, "areas"> }, snapshot: BotSnapshot, lacked: readonly string[]): Promise<ChestOffer | undefined> {
  if (!source.chests || lacked.length === 0) return undefined;
  const facts = await readChestFacts((sql) => source.runtime.queryBotData(sql), source.self, snapshot.dimension);
  return facts === null ? undefined : source.chests.offer(houseClaims(facts.boxes, source.memory.areas, snapshot.dimension), snapshot, lacked);
}

/** The item names the goal call lacks: the trade needs list's and the house shortfall's, each once. */
function lackedItems(needs: readonly string[], houseShortfall: readonly Shortfall[]): string[] {
  return [...new Set([...needs, ...houseShortfall.map((short) => short.item)])];
}

/**
 * Prepare the goal's activity choices and hints from one set of house facts. `draw` is the agent's own draw (trading
 * is drawn only when a partner can be asked, and the opportunities know what a trade could do); the number of caring
 * needs is told to it. Without it the draw is the plain one, with no trading facts.
 */
export async function prepareGoalInput(source: OpportunitySource, snapshot: BotSnapshot, persona: Persona, random: () => number, draw?: (caringNeeds: number) => Promise<GoalDraw>): Promise<Pick<GoalInput, "opportunities" | "time" | "drawn" | "chances" | "basics" | "farmOffered"> & { readonly caring: readonly WeightedNeed[] }> {
  const caring = await caringFor(source, snapshot, caringWeight(persona), persona.foodReserve, personaSkills(persona).includes("move_things"));
  const chestOffer = canUseChestOffer(persona) ? await chestOfferFor(source, snapshot, lackedItems(source.lacking?.(snapshot.inventory) ?? [], caring.houseFacts.houseShortfall)) : undefined;
  const own = await draw?.(caring.needs.length);
  const hour = lastOfPlay(source.memory.times);
  const time = own?.time ?? minutesByActivity(hour);
  const spent = new Map(minutesForDraw(hour).map(({ activity, minutes }) => [activity, minutes]));
  const farmOffered = source.memory.farmOffered();
  const chances = own?.chances ?? activityChances(availableActivities(personaSkills(persona, farmOffered), snapshot, [], caring.needs.length), persona.preferences, persona.settings.feelingMultipliers, (activity) => spent.get(activity) ?? 0);
  const drawn = own?.drawn ?? withAgreed(drawTwo(chances, random, source.village?.coveredWork(snapshot)), chances, source.village?.agreedWork(snapshot) ?? null);
  return { opportunities: opportunitiesFor(source, snapshot, drawn, caring, own?.trading, personaSkills(persona, farmOffered).includes("wall"), chestOffer), time, drawn, chances, basics: basicsMissing(caring.needs), caring: caring.needs, farmOffered };
}
