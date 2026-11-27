/** The persona's risk trait, ordered from low to high; shown to the model as a fact in a situation event (spec 2026-11-15-p4-18 D7), never turned into a sentence. */
export const BOLDNESS = ["cautious", "steady", "bold"] as const;
export type Boldness = (typeof BOLDNESS)[number];

/** The ordinal factor used by the night and cave risk calculations. */
export const boldnessLevel = (boldness: Boldness): number => BOLDNESS.indexOf(boldness) + 1;

/** The night risk score for a persona and its current gear exposure. */
export const riskScore = (boldness: Boldness, exposure?: number): number =>
  Math.round(boldnessLevel(boldness) * (1 - (exposure ?? 1)) * 100) / 100;

/** Cave caution inherited from the same rounded score as the night choices. */
export const inheritedCaveCaution = (boldness: Boldness, exposure?: number): number =>
  1 - riskScore(boldness, exposure) / BOLDNESS.length;
