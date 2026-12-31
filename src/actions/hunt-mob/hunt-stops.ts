// The outcome texts a hunt owes when its fight or pursuit stops.
import type { Bot } from "mineflayer";
import type { CombatOutcome } from "../../survival/index.js";
import type { HuntResult } from "../../navigation/processes/hunting/hunt-process.js";
import { carriesBoat, deepWaterOnTheWay } from "../navigate/boat-crossing.js";
import { huntMobOutcomes, type HuntMobRequest } from "./contract.js";

/** The next step an `observation_exhausted` stop owes the caller; a protected-area count replaces it with its own. */
export const HUNT_AGAIN_STEP = " Hunt somewhere else, or wait and hunt again.";

/** The stop a fight that ended without a verdict on the target owes the caller. */
export function fightStop(
  mob: string,
  outcome: Exclude<CombatOutcome, { kind: "died" | "target_lost" | "goal_met" }>,
  signal?: AbortSignal,
): string {
  switch (outcome.kind) {
    case "unreachable":
      return huntMobOutcomes.approachStopped(mob, outcome.observation);
    case "capability_blocked":
      return `[HUNT_CAPABILITY_BLOCKED] ${outcome.reason}: ${outcome.observation}`;
    case "defence_required":
    // Unreachable today: a hunt engages "pursue" and only a "hold" contact defence hands over for health.
    case "handed_over":
      return `[HUNT_DEFENCE_REQUIRED] ${outcome.observation}`;
    case "failed":
      return huntMobOutcomes.attackFailed(mob, outcome.observation);
    case "bot_died":
      return huntMobOutcomes.botDied(mob);
    case "cancelled":
    case "called_off":
      signal?.throwIfAborted();
      return huntMobOutcomes.combatStopped(mob);
  }
}

/**
 * A hunt that found no quarry says how many animals of its kind it left alone inside protected areas, and where to look
 * instead. Counted at the handoff's end beside the census, so the number matches `hunt.targets`. Only the two ends that mean "none loaded" are worded so; every other result keeps its own text.
 */
export function withProtectedAreasAnswer<R extends { readonly termination: string }>(result: R, mob: string, count: number): R {
  if (count === 0 || !("error" in result) || typeof result.error !== "string") return result;
  if (result.termination !== "no_loaded_targets" && result.termination !== "observation_exhausted") return result;
  const base = result.error.endsWith(HUNT_AGAIN_STEP) ? result.error.slice(0, -HUNT_AGAIN_STEP.length) : result.error;
  return { ...result, error: `${base.endsWith(".") ? base.slice(0, -1) : base} (${count} more inside protected areas). They are never hunted; look for ${mob} elsewhere.` };
}

/**
 * The water a timed-out walk to the last target met: when deep open water lies on the straight way from the bot to
 * that target, the line names where it starts and how to cross it (by boat when one is carried). Empty otherwise,
 * and for every stop that is not a timed-out walk with a known target.
 */
export function huntWaterWords(bot: Bot, result: HuntResult): string {
  if (result.status !== "unreachable" || result.at === undefined || !(result.reason ?? "").includes("search timed out")) return "";
  const water = deepWaterOnTheWay(bot, bot.entity.position, result.at);
  if (water === null) return "";
  const from = `about ${water.start.x}, ${water.start.z}`;
  const how = carriesBoat(bot)
    ? `go_to ${result.at.x} ${result.at.z} crosses it by boat`
    : "carry a boat to cross by boat, or choose a way over land";
  return `; deep open water lies on the straight way from ${from}: ${how}`;
}

/**
 * Why the hunt ended without the requested drop.
 *
 * A fight or a pickup that stopped already said so in its own words, and the
 * pursuit carried that reason out with the target's last position appended, so
 * it is passed through. Only the pursuit's own two verdicts are phrased here.
 */
export function pursuitStop(bot: Bot, request: HuntMobRequest, result: HuntResult, gained: number, onlyYoungLoaded = false): string {
  switch (result.status) {
    case "stopped":
    case "capability_blocked":
      return result.reason ?? huntMobOutcomes.combatStopped(request.mobName);
    case "unreachable":
      return huntMobOutcomes.approachStopped(request.mobName, result.reason ?? "no route reached it") + huntWaterWords(bot, result);
    default:
      return huntMobOutcomes.noLoadedTarget(request.mobName, request.dropName, gained, request.count, onlyYoungLoaded);
  }
}
