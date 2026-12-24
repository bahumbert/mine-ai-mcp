/** A new word is one entry: its number is 0 to 4; between two whole levels the chance is between their columns (`CAUTION_ANCHORS`). Its trait phrase (null: the default). The word is shown to the model as a fact (the Weigh part) and as a trait phrase (`brain/src/llm-mind.ts`, `boldnessPhrase`). */
export const BOLDNESS_SETTING = {
  byDefault: "steady", min: 0, max: 4,
  words: {
    timid: { number: 0, phrase: "very timid about danger" },
    cautious: { number: 1, phrase: "cautious about danger" },
    steady: { number: 2, phrase: null },
    bold: { number: 3, phrase: "bold in danger" },
    reckless: { number: 4, phrase: "reckless" },
  },
} as const;
export type Boldness = keyof typeof BOLDNESS_SETTING.words;
export type BoldnessValue = Boldness | number;

/** The persona's risk words, lowest number first: shown to the model as a fact in a situation event (spec 2026-11-15-p4-18 D7). */
export const BOLDNESS = (Object.keys(BOLDNESS_SETTING.words) as Boldness[]).sort(
  (a, b) => BOLDNESS_SETTING.words[a].number - BOLDNESS_SETTING.words[b].number,
);

/** A list of words as a sentence reads it: "a, b or c" (the one joiner of the boldness texts). */
export const wordsOr = (words: readonly string[]): string => `${words.slice(0, -1).join(", ")} or ${words[words.length - 1]}`;

export const OVERWORLD_CAVE_DANGER = 1;
// ADR-030 (owner 2026-12-04): the night chance equals the cave chance.
export const NIGHT_FACTOR = 1;
export const CAUTION_CURVE_VERSION = "overworld-v1";

export type CautionDraw = Readonly<{
  curveVersion: typeof CAUTION_CURVE_VERSION;
  danger: number;
  factor: number;
  chance: number;
  draw: number;
  playSafe: boolean;
}>;

/** One row per exposure anchor: the exposure, then the chance of each whole level 0 to 4. The outer columns (0 timid, 4 reckless) are one more step of the inner ones (spec section 6). */
const CAUTION_ANCHORS = [
  [0.19, 0, 0, 0, 0, 0],
  [0.24, 0.25, 0.15, 0.05, 0, 0],
  [0.52, 0.90, 0.60, 0.30, 0.05, 0],
  [0.84, 1, 0.80, 0.50, 0.20, 0],
  [0.89, 1, 0.90, 0.75, 0.50, 0.25],
  [1, 1, 0.95, 0.90, 0.85, 0.80],
] as const;

/** Normalize curve probabilities so a draw at an approved decimal boundary is off (master 392432a1, 2026-11-28). */
const roundChance = (chance: number): number => Math.round(chance * 1e9) / 1e9;

/** A level clamped to the table's range; a number between two whole levels takes the columns of both. */
const clampLevel = (level: number): number => Math.min(BOLDNESS_SETTING.max, Math.max(BOLDNESS_SETTING.min, level));

/** The anchor row's chance at a level: the two whole-level columns around it, by the fraction between them. */
const chanceAtLevel = (row: readonly number[], level: number): number => {
  const lower = Math.floor(level);
  const upper = Math.min(BOLDNESS_SETTING.max, lower + 1);
  const fraction = level - lower;
  return row[lower + 1]! + (row[upper + 1]! - row[lower + 1]!) * fraction;
};

/** Interpolate the gear exposure and place danger into a caution probability. */
export function cautionChance(boldness: BoldnessValue, exposure: number, danger: number = OVERWORLD_CAVE_DANGER): number {
  const safeExposure = Number.isFinite(exposure) ? Math.max(0, exposure) : 1;
  const safeDanger = Number.isFinite(danger) ? Math.max(0, danger) : 1;
  const x = Math.min(1, safeExposure * safeDanger);
  const level = clampLevel(boldnessLevel(boldness));
  const first = CAUTION_ANCHORS[0];
  if (x <= first[0]) return roundChance(chanceAtLevel(first, level));
  for (let i = 1; i < CAUTION_ANCHORS.length; i++) {
    const lower = CAUTION_ANCHORS[i - 1]!;
    const upper = CAUTION_ANCHORS[i]!;
    if (x <= upper[0]) {
      const lowerChance = chanceAtLevel(lower, level);
      const upperChance = chanceAtLevel(upper, level);
      const chance = lowerChance + (upperChance - lowerChance) * (x - lower[0]) / (upper[0] - lower[0]);
      return roundChance(Math.max(0, Math.min(1, chance)));
    }
  }
  return roundChance(chanceAtLevel(CAUTION_ANCHORS[CAUTION_ANCHORS.length - 1]!, level));
}

/** Surface night scales the cave probability without changing gear exposure. */
export const nightCautionChance = (boldness: BoldnessValue, exposure: number): number =>
  roundChance(cautionChance(boldness, exposure) * NIGHT_FACTOR);

/** The ordinal level of a word or a number: the number itself, the word's number otherwise (0 is a value). */
export const boldnessLevel = (boldness: BoldnessValue): number =>
  typeof boldness === "number" ? boldness : BOLDNESS_SETTING.words[boldness].number;

/** The night risk score for a persona and its current gear exposure. */
export const riskScore = (boldness: BoldnessValue, exposure?: number): number =>
  Math.round(boldnessLevel(boldness) * (1 - (exposure ?? 1)) * 100) / 100;

/** @deprecated Historical cave caution inherited from the rounded night score, divided by `bold`'s level and held at 0 or more. */
export const inheritedCaveCaution = (boldness: BoldnessValue, exposure?: number): number =>
  Math.max(0, 1 - riskScore(boldness, exposure) / boldnessLevel("bold"));
