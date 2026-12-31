// The skills the work prompt offers and their usage lines.
import { type SkillName, skillUsage } from "./actions.ts";
import { BUILT_IN_STANCES } from "./combat-stances.ts";
import { styleOrDefault } from "./building/plan.ts";
import { TEMPLATES } from "./building/templates.ts";
import type { WorkInput } from "./mind.ts";
import { personaSkills, type Persona } from "./persona.ts";
import { offeredLines, type OfferedLines } from "./prompt-parts.ts";

/** The skills the work prompt offers: the one filter behind its skill lines and behind the refusals that name a skill (plan 2026-12-19-animal-farm-pen-a4 f3). */
function offeredSkills(persona: Persona, improveHouse = true, hasHome = false, farmOffered = true, lines: OfferedLines = {}): SkillName[] {
  return personaSkills(persona, farmOffered).filter((skill) => (improveHouse || skill !== "improve_house") && (hasHome || skill !== "store_items") && (lines.useOn === true || skill !== "use_on") && (lines.pen === true || skill !== "pen") && (lines.breed === true || skill !== "breed"));
}

/** The usage line of one skill; `noFarm` (`OfferedLines.noFarm`) gives the farm line of a bot with no farm. */
function skillLine(skill: SkillName, persona: Persona, noFarm = false): string {
  return skillUsage(skill, styleOrDefault(persona.style).family, TEMPLATES, BUILT_IN_STANCES, noFarm);
}

/** The usage line of each skill the work prompt offers, by skill name: a refused field that names one of them is told its line (`describeStepError`). */
export function offeredSkillLines(input: WorkInput): Map<string, string> {
  const lines = offeredLines(input);
  return new Map(offeredSkills(input.persona, input.ownsTemporaryHouse === true, input.hasHome === true, input.farmOffered !== false, lines).map((skill): [string, string] => [skill, skillLine(skill, input.persona, lines.noFarm === true)]));
}

export function skillList(persona: Persona, improveHouse = true, hasHome = false, farmOffered = true, lines: OfferedLines = {}): string {
  return offeredSkills(persona, improveHouse, hasHome, farmOffered, lines).map((skill) => `- ${skillLine(skill, persona, lines.noFarm === true)}`).join("\n");
}
