// Gather the facts shared by the activity draw, goal prompt and objective journal.
import { activityChances, availableActivities, drawTwo, withAgreed } from "../activity-draw.ts";
import { basicsMissing, caringWeight, type WeightedNeed } from "../caring.ts";
import type { GoalInput } from "../mind.ts";
import { personaSkills, type Persona } from "../persona.ts";
import type { BotSnapshot } from "../runtime-client.ts";
import { lastOfPlay, minutesByActivity, minutesForDraw } from "../time-spent.ts";
import { caringFor, opportunitiesFor, type OpportunitySource } from "./house-opportunities.ts";
import type { GoalDraw } from "./trade-work.ts";

/**
 * Prepare the goal's activity choices and hints from one set of house facts. `draw` is the agent's own draw (trading
 * is drawn only when a partner can be asked, and the opportunities know what a trade could do); the number of caring
 * needs is told to it. Without it the draw is the plain one, with no trading facts.
 */
export async function prepareGoalInput(source: OpportunitySource, snapshot: BotSnapshot, persona: Persona, random: () => number, draw?: (caringNeeds: number) => Promise<GoalDraw>): Promise<Pick<GoalInput, "opportunities" | "time" | "drawn" | "chances" | "basics" | "farmOffered"> & { readonly caring: readonly WeightedNeed[] }> {
  const caring = await caringFor(source, snapshot, caringWeight(persona), persona.foodReserve, personaSkills(persona).includes("move_things"));
  const own = await draw?.(caring.needs.length);
  const hour = lastOfPlay(source.memory.times);
  const time = own?.time ?? minutesByActivity(hour);
  const spent = new Map(minutesForDraw(hour).map(({ activity, minutes }) => [activity, minutes]));
  const farmOffered = source.memory.farmOffered();
  const chances = own?.chances ?? activityChances(availableActivities(personaSkills(persona, farmOffered), snapshot, [], caring.needs.length), persona.preferences, persona.settings.feelingMultipliers, (activity) => spent.get(activity) ?? 0);
  const drawn = own?.drawn ?? withAgreed(drawTwo(chances, random, source.village?.coveredWork(snapshot)), chances, source.village?.agreedWork(snapshot) ?? null);
  return { opportunities: opportunitiesFor(source, snapshot, drawn, caring, own?.trading, personaSkills(persona, farmOffered).includes("wall")), time, drawn, chances, basics: basicsMissing(caring.needs), caring: caring.needs, farmOffered };
}
