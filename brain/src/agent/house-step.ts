// The words of a homeless bot's step question: the small home it can build now, and the step that builds it (spec 2026-12-27-fix-first-house).
import { styleOrDefault } from "../building/plan.ts";
import { BodyDown } from "../body-down.ts";
import { sameDimension } from "../bot-data-sql.ts";
import { starterStep, type StarterFacts } from "../caring-finders.ts";
import type { BotSnapshot, Position } from "../runtime-client.ts";
import type { Work } from "./work.ts";
import { freeBag, starterFacts, surveyFor, type OpportunitySource } from "./house-opportunities.ts";

/** A hostile this near (blocks) holds the step words: a fight comes first, the house after it. */
export const HOSTILE_NEAR_BLOCKS = 16;

/** The dig and liquid words of a build where the bot stands: none with no dig; `, N blocks to dig first`, then liquid. */
function digWords(dig: StarterFacts["dig"]): string {
  if (dig === undefined || dig === null || dig.blocks <= 0) return "";
  return `, ${dig.blocks} ${dig.blocks === 1 ? "block" : "blocks"} to dig first${dig.liquid ? " and liquid there to fill" : ""}`;
}

/** The step words without the `no home: ` head: covered (with the step, its walk and its dig), or short (the count it carries). */
export function houseStepWords(starter: StarterFacts, from: Position): string {
  if (starter.carried < starter.blocks) return `a small home takes ${starter.blocks} full blocks of any kind, you carry ${starter.carried}`;
  const step = starterStep(starter.template, starter.at);
  const covered = `you carry the ${starter.blocks} full blocks a small home takes (${starter.carried} usable, any kind): ${step}`;
  if (starter.at === null) return `${covered} builds it where you stand${digWords(starter.dig)}`;
  const blocks = Math.round(Math.hypot(starter.at.x - from.x, starter.at.z - from.z));
  return blocks === 0 ? `${covered} builds it` : `${covered} walks the ${blocks} blocks there and builds it`;
}

/** Whether the words can apply at all: a step of the bot's own, a homeless build-capable bot, in the overworld, by day, with no hostile close. */
function houseStepWanted(source: OpportunitySource, snapshot: BotSnapshot, work: Pick<Work, "objective" | "situation">, skills: readonly string[]): boolean {
  if (work.situation !== null || work.objective.requester !== null || !skills.includes("build")) return false;
  if (source.memory.hasOwnHome() || source.memory.building.unfinished !== null) return false;
  if (!sameDimension(snapshot.dimension, "overworld") || snapshot.clock?.phase === "night") return false;
  return !snapshot.mobs.some((mob) => mob.hostile && mob.distance <= HOSTILE_NEAR_BLOCKS);
}

/** The step words for the work question of a homeless bot, or undefined when they do not apply or a read fails (logged). */
export async function workHouseWords(source: OpportunitySource, snapshot: BotSnapshot, work: Pick<Work, "objective" | "situation">, skills: readonly string[]): Promise<string | undefined> {
  if (!houseStepWanted(source, snapshot, work, skills)) return undefined;
  try {
    const { sites } = await surveyFor(source).sites(source.runtime, snapshot, styleOrDefault(source.style), source.self);
    const starter = await starterFacts(source, { ...snapshot, inventory: freeBag(source, snapshot.inventory) }, sites[0]?.door ?? null);
    return starter === null ? undefined : houseStepWords(starter, snapshot.position);
  } catch (error) {
    if (error instanceof BodyDown) throw error;
    source.log(`could not work out the house step: ${String(error)}`);
    return undefined;
  }
}
