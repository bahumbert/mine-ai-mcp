// Gather the facts shared by the activity draw, goal prompt and objective journal.
import { activityChances, availableActivities, drawTwo } from "../activity-draw.ts";
import { basicsMissing, caringWeight, type WeightedNeed } from "../caring.ts";
import type { CombatStanceView } from "../combat-stances.ts";
import type { GoalInput } from "../mind.ts";
import { personaSkills, type Persona } from "../persona.ts";
import type { BotSnapshot } from "../runtime-client.ts";
import { lastOfPlay, minutesByActivity, minutesByPurpose } from "../time-spent.ts";
import { caringFor, opportunitiesFor, type OpportunitySource } from "./house-opportunities.ts";

/** Prepare the goal's activity choices and hints from one set of house facts. */
export async function prepareGoalInput(source: OpportunitySource, snapshot: BotSnapshot, persona: Persona, random: () => number, combatStance?: CombatStanceView): Promise<Pick<GoalInput, "opportunities" | "time" | "drawn" | "chances" | "basics"> & { readonly caring: readonly WeightedNeed[] }> {
  const caring = await caringFor(source, snapshot, caringWeight(persona), combatStance);
  const hour = lastOfPlay(source.memory.times);
  const time = minutesByActivity(hour);
  const spent = new Map(minutesByPurpose(hour).map(({ activity, minutes }) => [activity, minutes]));
  const chances = activityChances(availableActivities(personaSkills(persona), snapshot, caring.needs.length), persona.preferences, persona.settings.feelingMultipliers, (activity) => spent.get(activity) ?? 0);
  const drawn = drawTwo(chances, random);
  return { opportunities: opportunitiesFor(source, snapshot, drawn, caring), time, drawn, chances, basics: basicsMissing(caring.needs), caring: caring.needs };
}
