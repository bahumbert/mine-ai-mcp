// The skills the work prompt offers and their usage lines.
import { askChestUsage, moveThingsUsage, type SkillName, skillUsage, WALL_TAKE_DOWN_USAGE } from "./actions.ts";
import { BUILT_IN_STANCES } from "./combat-stances.ts";
import { styleOrDefault } from "./building/plan.ts";
import { TEMPLATES } from "./building/templates.ts";
import type { WorkInput } from "./mind.ts";
import { personaSkills, type Persona } from "./persona.ts";
import { offeredLines, type OfferedLines } from "./prompt-parts.ts";
import { freeUsage } from "./village/free-house.ts";
import { moveUsage } from "./village/move-lines.ts";
import { claimUsage } from "./village/offer.ts";
import { warehouseUsage } from "./village/warehouse-build.ts";
import { storeUsage } from "./village/warehouse.ts";

/**
 * `offeredLines`, what the `build` line says of the pending village move and the offered warehouse, the doors of the
 * `claim_house` line, and `sharedStore`: a shared warehouse the bot may store in, beside its `home` or as its only store.
 */
export type UsageLines = OfferedLines & Pick<WorkInput, "villageMove" | "villageWarehouse" | "villageFree" | "wallTakeDown" | "claimHouse" | "claimVote" | "oldHouseDoor"> & { readonly sharedStore?: { readonly home: boolean } | undefined };

export function usageLines(input: WorkInput): UsageLines {
  return { ...offeredLines(input), wallTakeDown: input.wallTakeDown, villageMove: input.villageMove, villageWarehouse: input.villageWarehouse, villageFree: input.villageFree, claimHouse: input.claimHouse, claimVote: input.claimVote, oldHouseDoor: input.oldHouseDoor, sharedStore: input.sharedWarehouse === undefined ? undefined : { home: input.hasHome === true } };
}

/** Whether there is somewhere to store: a home, or a shared warehouse in the call's input. */
export const hasStorage = (shown: WorkInput): boolean => shown.hasHome === true || shown.sharedWarehouse !== undefined;

/** The skills the work prompt offers: the one filter behind its skill lines and behind the refusals that name a skill (plan 2026-12-19-animal-farm-pen-a4 f3). */
function offeredSkills(persona: Persona, improveHouse = true, hasHome = false, farmOffered = true, lines: UsageLines = {}): SkillName[] {
  return personaSkills(persona, farmOffered).filter((skill) => (improveHouse || skill !== "improve_house") && (hasHome || skill !== "store_items") && (lines.useOn === true || skill !== "use_on") && (lines.pen === true || skill !== "pen") && (lines.breed === true || skill !== "breed") && (lines.askChest === true || skill !== "ask_chest") && skill !== "ask_help" && (lines.moveThings === true || skill !== "move_things") && (lines.wall === true || skill !== "wall") && ((lines.claimHouse?.length ?? 0) > 0 || skill !== "claim_house"));
}

/** The usage line of one skill, as `lines` calls for it; `noFarm` (`OfferedLines.noFarm`) gives the farm line of a bot with no farm. */
function skillLine(skill: SkillName, persona: Persona, lines: UsageLines = {}): string {
  if (skill === "ask_chest") return askChestUsage(lines.askOps);
  if (skill === "claim_house") return claimUsage(lines.claimHouse ?? [], lines.claimVote === true);
  if (skill === "move_things") return moveThingsUsage(lines.oldHouseDoor);
  const { family } = styleOrDefault(persona.style);
  const asHouse = skill === "build" ? `${warehouseUsage(lines.villageWarehouse, family, TEMPLATES)}${freeUsage(lines.villageFree)}` : "";
  const line = skillUsage(skill, family, TEMPLATES, BUILT_IN_STANCES, lines.noFarm === true, asHouse);
  if (skill === "store_items" && lines.sharedStore !== undefined) return storeUsage(persona, lines.sharedStore.home);
  if (skill === "wall" && lines.wallTakeDown === true) return `${line} ${WALL_TAKE_DOWN_USAGE}`;
  return skill === "build" ? `${line}${moveUsage(lines.villageMove)}` : line;
}

/** The usage line of each skill the work prompt offers, by skill name: a refused field that names one of them is told its line (`describeStepError`). */
export function offeredSkillLines(input: WorkInput): Map<string, string> {
  const lines = usageLines(input);
  return new Map(offeredSkills(input.persona, input.ownsTemporaryHouse === true, hasStorage(input), input.farmOffered !== false, lines).map((skill): [string, string] => [skill, skillLine(skill, input.persona, lines)]));
}

export function skillList(persona: Persona, improveHouse = true, hasHome = false, farmOffered = true, lines: UsageLines = {}): string {
  return offeredSkills(persona, improveHouse, hasHome, farmOffered, lines).map((skill) => `- ${skillLine(skill, persona, lines)}`).join("\n");
}
