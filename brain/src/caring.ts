// Weights and selects caring needs for the goal prompt.
import { feelingOf } from "./activity-draw.ts";
import { findCaringNeeds, type CaringFacts, type CaringKind, type CaringNeed } from "./caring-finders.ts";
import type { Opportunity } from "./opportunities.ts";
import type { Persona } from "./persona.ts";

export * from "./caring-finders.ts";

export interface WeightedNeed extends CaringNeed { readonly weighted: number; readonly shown: boolean }
export const CARING_SHOWN = 2;
export const CARING_SHOW_AT = 0.4;
const HOME_KINDS: ReadonlySet<CaringKind> = new Set(["home", "bed"]);
const BASIC_WORDS: Partial<Record<CaringKind, string>> = { weapon: "a weapon", ranged: "a bow and arrows", tools: "tools", food: "food" };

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
    .sort((a, b) => Number(b.urgency === 1) - Number(a.urgency === 1) || b.weighted - a.weighted);
  let shown = 0;
  let homeShown = false;
  return sorted.map((need) => {
    const safety = need.urgency === 1;
    const show = safety || (shown < CARING_SHOWN && need.weighted >= CARING_SHOW_AT && !(homeShown && HOME_KINDS.has(need.kind)));
    if (show) {
      shown++;
      if (HOME_KINDS.has(need.kind)) homeShown = true;
    }
    return { ...need, shown: show };
  });
}

/** Convert selected needs to pressing caring opportunities. */
export function caringHints(needs: readonly WeightedNeed[]): Opportunity[] {
  return needs.filter((need) => need.shown).map((need) => ({ activities: ["caring"], text: need.text, pressing: true }));
}

/** Name each qualifying basic need, including those outside the shown cap. */
export function basicsMissing(needs: readonly WeightedNeed[]): string[] {
  const words = needs.filter((need) => need.basic && (need.urgency === 1 || need.weighted >= CARING_SHOW_AT))
    .map((need) => BASIC_WORDS[need.kind]).filter((word): word is string => word !== undefined);
  return [...new Set(words)];
}
