// The objective a situation question is asked under: what the model is deciding, by the kind of event.
import { hungerObjective } from "./hunger-watch.ts";
import type { SituationInfo } from "./situations.ts";

/** The event objective tells the model what it is deciding, without choosing its response. */
export function objectiveText(info: SituationInfo): string {
  if (info.kind === "bedtime") return "beds work now: decide what to do until day";
  if (info.kind === "night") return "night has fallen: decide what to do until day";
  if (info.kind === "respawn") return "you died and respawned: decide what to do now";
  if (info.kind === "hungry") return hungerObjective({ food: info.food ?? 0 });
  if (info.kind === "hit") return "someone hit you: decide what to do now";
  return `your health is low (${info.health}/20): decide what to do now`;
}
