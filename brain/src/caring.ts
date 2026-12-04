// Weights caring needs for the goal prompt and attributes gains that answer them.
import { SLOT_OF_FAMILY } from "#src/actions/equip/contract.js";
import { feelingOf } from "./activity-draw.ts";
import { FIRST_TOOL_FAMILIES, WEAPON_FAMILIES, findCaringNeeds, type CaringFacts, type CaringKind, type CaringNeed, type RangedSources } from "./caring-finders.ts";
import { carried } from "./gathering/stacks.ts";
import { huntSources } from "./gathering/how-to-get.ts";
import type { Opportunity } from "./opportunities.ts";
import type { Persona } from "./persona.ts";
import type { BotRuntime, BotSnapshot } from "./runtime-client.ts";

export * from "./caring-finders.ts";

/** Look up each named ranged item independently so one failed source leaves the others usable. */
export async function rangedSources(runtime: BotRuntime, snapshot: BotSnapshot): Promise<RangedSources | null> {
  const combat = snapshot.combat;
  const items = combat?.rangedItems;
  if (!combat || !items) return null;
  const ingredients = async (item: string) => (await runtime.craftingNeeds([{ item, count: 1 }]).catch(() => null))?.inputs ?? [];
  const bow = items.bow === null ? null : { item: items.bow, ingredients: await ingredients(items.bow) };
  const arrow = items.arrow === null ? null : { item: items.arrow, ingredients: await ingredients(items.arrow), droppedBy: (await huntSources(runtime, items.arrow)).map((source) => source.mob) };
  return { bow, arrow, arrows: combat.arrows };
}

export interface WeightedNeed extends CaringNeed { readonly weighted: number; readonly shown: boolean }
export const CARING_SHOWN = 2;
export const CARING_SHOW_AT = 0.4;
const HOME_KINDS: ReadonlySet<CaringKind> = new Set(["home", "bed"]);
const BASIC_WORDS: Partial<Record<CaringKind, string>> = { weapon: "a weapon", ranged: "a bow and arrows", tools: "tools", food: "food" };
/** Family vocabulary answering each need; worn tools and empty armour slots are narrowed from the snapshot. */
export const ANSWERED_BY: Readonly<Record<CaringKind, readonly string[]>> = {
  weapon: WEAPON_FAMILIES, ranged: ["bow", "arrow"], tools: FIRST_TOOL_FAMILIES, food: ["food"],
  armour_unworn: ["helmet", "chestplate", "leggings", "boots"], bed: ["bed"], tool_wear: [], home: [], gear_craftable: [], tool_upgrade: [],
};

/** The feeling about caring relative to neutral, with a finite fallback for zero neutral. */
export function caringWeight(persona: Pick<Persona, "preferences" | "settings">): number {
  if (!persona.preferences) return 1;
  const multipliers = persona.settings.feelingMultipliers;
  const ratio = multipliers[feelingOf("caring", persona.preferences)] / (multipliers.neutral > 0 ? multipliers.neutral : 1);
  return Math.min(ratio, Number.MAX_VALUE);
}

/** Sort needs by safety and weight, then select the prompt's bounded set. */
export function caringNeeds(facts: CaringFacts, weight: number): WeightedNeed[] {
  const sorted = findCaringNeeds(facts).map((need) => ({ ...need, weighted: need.urgency * weight }))
    .sort((a, b) => Number(b.urgency === 1) - Number(a.urgency === 1)
      || Number(b.urgency === 1 && b.kind === "food") - Number(a.urgency === 1 && a.kind === "food")
      || b.weighted - a.weighted);
  let shown = 0;
  let homeShown = false;
  return sorted.map((need) => {
    const safety = need.urgency === 1;
    const joinsHome = HOME_KINDS.has(need.kind) && homeShown;
    const show = safety || (need.weighted >= CARING_SHOW_AT && (joinsHome || shown < CARING_SHOWN));
    if (show) {
      if (!joinsHome || safety) shown++;
      if (HOME_KINDS.has(need.kind)) homeShown = true;
    }
    return { ...need, shown: show };
  });
}

/** Convert selected needs to pressing caring opportunities. */
export function caringHints(needs: readonly WeightedNeed[]): Opportunity[] {
  const homeText = needs.filter((need) => need.shown && HOME_KINDS.has(need.kind)).map((need) => need.text).join("; ");
  let homeAdded = false;
  return needs.filter((need) => need.shown).flatMap((need) => {
    if (!HOME_KINDS.has(need.kind)) return [{ activities: ["caring"], text: need.text, pressing: true }];
    if (homeAdded) return [];
    homeAdded = true;
    return [{ activities: ["caring"], text: homeText, pressing: true }];
  });
}

/** Name each qualifying basic need, including those outside the shown cap. */
export function basicsMissing(needs: readonly WeightedNeed[]): string[] {
  const words = needs.filter((need) => need.basic && (need.urgency === 1 || need.weighted >= CARING_SHOW_AT))
    .map((need) => BASIC_WORDS[need.kind]).filter((word): word is string => word !== undefined);
  return [...new Set(words)];
}

/** Whether observed inventory gains of the step's `targets` answer a need present before the step. */
export function caringAnswer(before: BotSnapshot, after: Pick<BotSnapshot, "inventory">, ranged: boolean, ownHome: boolean, targets: ReadonlySet<string>, foodReserve?: number): boolean {
  const facts: CaringFacts = { snapshot: before, ownHome, unfinished: false, smallHouse: [], carriedBlocks: [], ranged: null, prefersRanged: ranged, foodReserve };
  const needs = caringNeeds(facts, 1);
  const families = new Set(needs.filter((need) => need.kind !== "armour_unworn").flatMap((need) => ANSWERED_BY[need.kind]));
  for (const [family, slot] of SLOT_OF_FAMILY) {
    if (ANSWERED_BY.armour_unworn.includes(family) && before.armour?.worn.some((worn) => worn.slot === slot && worn.item === null)) families.add(family);
  }
  if (needs.some((need) => need.kind === "tool_wear")) {
    for (const family of wornToolFamilies(facts)) families.add(family);
  }
  const gearNames = new Set([
    ...(needs.some((need) => need.kind === "gear_craftable") ? gearCraftableNames(before, needs.some((need) => need.kind === "weapon")) : []),
    ...(needs.some((need) => need.kind === "armour_unworn") ? gearBetterNames(before) : []),
    ...needs.flatMap((need) => need.kind === "tool_upgrade" && need.item !== undefined ? [need.item] : []),
  ]);
  return after.inventory.some((stack) => targets.has(stack.name) && (answersFamily(stack, families) || gearNames.has(stack.name)) && carried(after.inventory, stack.name) > carried(before.inventory, stack.name));
}

/** A stack answers a family it carries; an avoided food never answers the food need. */
function answersFamily(stack: BotSnapshot["inventory"][number], families: ReadonlySet<string>): boolean {
  const avoided = stack.families?.includes("avoided_food") ?? false;
  return stack.families?.some((family) => families.has(family) && !(avoided && family === "food")) ?? false;
}

/** The gear names the gear need offers, read from the same entries it lists (the hand is the weapon need's while that need is found). */
function gearCraftableNames(snapshot: BotSnapshot, weaponNeeded: boolean): string[] {
  return (snapshot.gearCraftable ?? []).filter((entry) => !(weaponNeeded && entry.slot === "hand")).map((entry) => entry.item);
}

/** The better carried gear names the armour need lists (the hand is the weapon's, as in the finder). */
function gearBetterNames(snapshot: BotSnapshot): string[] {
  return (snapshot.gearBetter ?? []).filter((entry) => entry.slot !== "hand").map((entry) => entry.item);
}

/** Ask the existing finders per stack so replacements share the hint's wear boundary. */
function wornToolFamilies(facts: CaringFacts): string[] {
  return facts.snapshot.inventory.flatMap((stack) => {
    const needs = findCaringNeeds({ ...facts, snapshot: { ...facts.snapshot, inventory: [stack] } });
    return needs.some((need) => need.kind === "tool_wear") ? stack.families ?? [] : [];
  });
}
