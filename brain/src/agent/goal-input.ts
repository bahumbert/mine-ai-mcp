// Gather the facts shared by the activity draw, goal prompt and objective journal.
import { activityChances, availableActivities, drawTwo } from "../activity-draw.ts";
import { basicsMissing, caringWeight, type WeightedNeed } from "../caring.ts";
import type { GoalInput } from "../mind.ts";
import { personaSkills, type Persona } from "../persona.ts";
import { freeInventory } from "../relations/items.ts";
import type { BotSnapshot, Position } from "../runtime-client.ts";
import { lastOfPlay, minutesByActivity, minutesForDraw } from "../time-spent.ts";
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

/**
 * Prepare the goal's activity choices and hints from one set of house facts. `trade` is the agent's own draw (trading
 * is drawn only when a partner can be asked, and the opportunities know what a trade could do); the number of caring
 * needs is told to it, and, when it can name an acquaintance, the house's materials worth a trade. Without it the draw is
 * the plain one, with no trading facts. `caring` and `sites` (the surveyed house doors) are for the objective it leads to,
 * not for the goal prompt.
 */
export async function prepareGoalInput(source: OpportunitySource, snapshot: BotSnapshot, persona: Persona, random: () => number, trade?: GoalTrade): Promise<Pick<GoalInput, "opportunities" | "time" | "drawn" | "chances" | "basics" | "farmOffered"> & { readonly caring: readonly WeightedNeed[]; readonly sites: readonly Position[] }> {
  // No work stands yet: what is kept back is what she needs whatever she does next. What her trades owe is taken off the
  // bag before it is counted (`caringFor`), so it is not taken off again here.
  const shutIn = { boldness: persona.boldness, reserved: (current: BotSnapshot) => reservedKinds(current, { memory: source.memory, persona }) };
  const caring = await caringFor({ ...source, ...(personaSkills(persona).includes("dig_shelter") && { shutIn }) }, snapshot, caringWeight(persona), persona.foodReserve);
  const { smallHome, temporaryHouse } = caring.houseFacts;
  const house = trade?.asksHouse === true ? await houseTradeNeeds(source, snapshot, houseMaterials(freeInventory(snapshot.inventory, source.owed?.() ?? []), smallHome, temporaryHouse), drawPull(source, snapshot, persona, trade.partners, caring.needs.length)) : [];
  const answering = trade === undefined ? null : await answeringItems(source, snapshot, caring.needs);
  const own = await trade?.draw(caring.needs.length, house, answering);
  const hour = lastOfPlay(source.memory.times);
  const time = own?.time ?? minutesByActivity(hour);
  const spent = new Map(minutesForDraw(hour).map(({ activity, minutes }) => [activity, minutes]));
  const farmOffered = source.memory.farmOffered();
  const chances = own?.chances ?? activityChances(availableActivities(personaSkills(persona, farmOffered), snapshot, [], caring.needs.length), persona.preferences, persona.settings.feelingMultipliers, (activity) => spent.get(activity) ?? 0);
  const drawn = own?.drawn ?? drawTwo(chances, random);
  return { opportunities: opportunitiesFor(source, snapshot, drawn, caring, own?.trading), time, drawn, chances, basics: basicsMissing(caring.needs), caring: caring.needs, farmOffered, sites: caring.sites };
}
