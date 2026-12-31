// The words of a homeless bot's step question: the small home it can build now, and the step that builds it (spec 2026-12-27-fix-first-house).
import { noHouseHereWords } from "../building/new-site.ts";
import { groundText, surveyFor, type HomeSite } from "../building/site-survey.ts";
import { styleOrDefault } from "../building/plan.ts";
import { starterBlockCount } from "../building/small-home.ts";
import { starterFor } from "../building/templates.ts";
import { BodyDown } from "../body-down.ts";
import { sameDimension } from "../bot-data-sql.ts";
import { starterStep, type StarterFacts, type SiteDig } from "../caring-finders.ts";
import type { BotSnapshot, Position } from "../runtime-client.ts";
import { isOwnGoal, type Work } from "./work.ts";
import { freeBag, starterFacts, untoldByMove, type OpportunitySource } from "./house-opportunities.ts";

/** A hostile this near (blocks) holds the step words: a fight comes first, the house after it. */
export const HOSTILE_NEAR_BLOCKS = 16;

/** The dig and liquid words of a build where the bot stands: none with no dig; `, N blocks to dig first`, then liquid. */
function digWords(dig: StarterFacts["dig"]): string {
  if (dig === undefined || dig === null || dig.blocks <= 0) return "";
  return `, ${blocksText(dig.blocks)} to dig first${dig.liquid ? " and liquid there to fill" : ""}`;
}

/** `1 block` or `N blocks`. */
function blocksText(count: number): string {
  return `${count} ${count === 1 ? "block" : "blocks"}`;
}

/** The build where the bot stands: its step, then the dig it needs first (`digWords`). */
function standWords(template: string, dig: SiteDig | null | undefined): string {
  return `${starterStep(template, null)} builds it where you stand${digWords(dig)}`;
}

/**
 * The step words without the `no home: ` head, or undefined: none for a short bot, none where the bot stands on ground
 * that cannot take a house with no known site. With a known site its step carries the site's coordinates; the bot's
 * own ground (`standWords`) is named beside it when it can take a house, and the site's distance and ground after it.
 */
export function houseStepWords(starter: StarterFacts, from: Position, site: HomeSite | null): string | undefined {
  if (starter.carried < starter.blocks) return undefined;
  const head = `you carry the ${starter.blocks} full blocks a small home takes (${starter.carried} usable, any kind): `;
  if (site === null) return starter.dig === null ? undefined : `${head}${standWords(starter.template, starter.dig)}`;
  const blocks = Math.round(Math.hypot(site.door.x - from.x, site.door.z - from.z));
  const atSite = `${starterStep(starter.template, site.door)} builds it`;
  if (blocks === 0) return `${head}${atSite}`;
  const bestSpot = `${atSite} at the best known spot, ${blocksText(blocks)} away, ${groundText(site)}`;
  return starter.dig === null ? `${head}${bestSpot}` : `${head}${standWords(starter.template, starter.dig)}, or ${bestSpot}`;
}

/** Whether the bag's items could cover the starter's blocks at all: a short bot makes no read, its words are dropped anyway. */
function bagCouldHoldStarter(source: OpportunitySource, snapshot: BotSnapshot): boolean {
  const template = starterFor(styleOrDefault(source.style).family);
  if (template === undefined) return false;
  const items = freeBag(source, snapshot.inventory).reduce((sum, stack) => sum + stack.count, 0);
  return items >= starterBlockCount(template);
}

/**
 * Whether the words can apply at all: a step of the bot's own (an errand for a member is not), a homeless build-capable bot,
 * no village move that keeps other sites untold, in the overworld, by day, with no hostile close.
 */
function houseStepWanted(source: OpportunitySource, snapshot: BotSnapshot, work: Pick<Work, "objective" | "situation">, skills: readonly string[]): boolean {
  if (!isOwnGoal(work) || !skills.includes("build")) return false;
  if (source.memory.hasOwnHome() || source.memory.building.unfinished !== null || untoldByMove(source, snapshot.dimension)(null)) return false;
  if (!sameDimension(snapshot.dimension, "overworld") || snapshot.clock?.phase === "night") return false;
  return !snapshot.mobs.some((mob) => mob.hostile && mob.distance <= HOSTILE_NEAR_BLOCKS);
}

/** The step words for the work question of a homeless bot, or undefined when they do not apply or a read fails (logged). */
export async function workHouseWords(source: OpportunitySource, snapshot: BotSnapshot, work: Pick<Work, "objective" | "situation">, skills: readonly string[]): Promise<string | undefined> {
  if (!houseStepWanted(source, snapshot, work, skills) || !bagCouldHoldStarter(source, snapshot)) return undefined;
  try {
    const partner = source.village?.pendingMove?.()?.partner;
    const { sites } = await surveyFor(source.runtime, source.log).sites(source.runtime, snapshot, styleOrDefault(source.style), source.self, partner);
    const site = sites[0] ?? null;
    const starter = await starterFacts(source, { ...snapshot, inventory: freeBag(source, snapshot.inventory) }, site?.door ?? null, false);
    if (starter === null) return undefined;
    // Too close to another's land, the build would not stand where the bot does: its own ground is not named, as in the goal hint.
    const tooNear = noHouseHereWords(source.memory.areas, source.self, snapshot.dimension, snapshot.position, partner) !== "";
    return houseStepWords(tooNear ? { ...starter, dig: null } : starter, snapshot.position, site);
  } catch (error) {
    if (error instanceof BodyDown) throw error;
    source.log(`could not work out the house step: ${String(error)}`);
    return undefined;
  }
}
