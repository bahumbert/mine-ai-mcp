// The stay line of the work and goal tiers' user messages as a part with shrink levels: split out of prompt-parts.ts.
import { STAY_RADIUS, type StayView, type StayTry } from "./agent/stay.ts";
import { boatMaterials } from "./boats.ts";
import { carriesFamily } from "./inventory-room.ts";
import { cut, type PromptPart } from "./prompt-budget.ts";
import type { BotSnapshot } from "./runtime-client.ts";

/** Recipe quantities, unlike wood-source matching, are synchronous prompt facts (the newest registry, read by boats.ts). */
const BOAT_MATERIALS = boatMaterials();
/** The tried entries each level keeps: its first entry is level 0. */
const STAY_TRIES_SHOWN = [6, 3, 1];

/** Only a recorded deep-water refusal and an absent carried boat warrant the recipe fact. */
function stayBoatClause(view: StayView, carried: BotSnapshot["inventory"]): string {
  if (!view.tried.some((entry) => (entry.codes.NAVIGATION_DEEP_WATER ?? 0) > 0)
    || carriesFamily(carried, "boat") || carried.some((stack) => stack.count > 0 && BOAT_MATERIALS.boats.has(stack.name))) return "";
  const counts = [...BOAT_MATERIALS.counts].sort((a, b) => a - b).join(" or ");
  if (counts === "") return "";
  const planks = carried.filter((stack) => BOAT_MATERIALS.planks.has(stack.name)).reduce((total, stack) => total + stack.count, 0);
  return ` No boat carried; a boat needs ${counts} planks of one wood (carried planks: ${planks}).`;
}

/** Each step's result remains data, quoted so a result cannot create another prompt paragraph. */
function describeStayTry(entry: StayTry): string {
  const outcomes: string[] = [];
  if (entry.done > 0) outcomes.push(`done ${entry.done}`);
  if (entry.unchanged > 0) outcomes.push(`inventory unchanged${entry.unchanged === entry.done ? "" : ` ${entry.unchanged}`}: ${JSON.stringify(cut(entry.lastUnchangedDetail ?? "", 80))}`);
  const codes = Object.entries(entry.codes).map(([code, count]) => `${code} ${count}`).join(", ");
  if (entry.failed > 0) outcomes.push(`failed ${entry.failed}${codes === "" ? "" : `: ${codes}`}`);
  const interrupted = entry.count - entry.done - entry.failed;
  if (interrupted > 0) outcomes.push(`interrupted ${interrupted}`);
  return `${JSON.stringify(entry.step)} ${entry.count}x (${outcomes.join(", ")})`;
}

/** Facts about this stay across objectives, shortened by tried-entry count only. */
export function stayPart(view: StayView, carried: BotSnapshot["inventory"]): PromptPart {
  const shown = (level: number): number => STAY_TRIES_SHOWN[Math.min(level, STAY_TRIES_SHOWN.length - 1)]!;
  const render = (level: number): string => {
    const tried = view.tried.slice(0, shown(level)).map(describeStayTry).join("; ");
    return `- You have stayed within ${STAY_RADIUS} blocks of ${Math.floor(view.x)} ${Math.floor(view.y)} ${Math.floor(view.z)} for ${view.minutes} min across ${view.objectives} objectives. Tried here: ${tried || "none"}.${stayBoatClause(view, carried)}`;
  };
  return { key: "stay", maxLevel: 2, render, label: (level) => `stay: ${Math.min(view.tried.length, shown(level))} of ${view.tried.length} tried entries`, before: "\n" };
}
