// Cave policy transport: retain the persona trait until the runtime reads its current gear.
import type { BoldnessValue } from "../../src/world/risk-score.ts";

export type CavePolicy =
  | { readonly caveBoldness: BoldnessValue; readonly caveCaution?: never }
  | { readonly caveCaution: number; readonly caveBoldness?: never };

/** Resolve a model choice without freezing the gear-dependent weight in the brain. */
export function resolveCavePolicy(boldness: BoldnessValue, choice?: "avoid" | "accept"): CavePolicy {
  if (choice === undefined) return { caveBoldness: boldness };
  return { caveCaution: choice === "avoid" ? 1 : 0 };
}
