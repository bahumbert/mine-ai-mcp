// The words a persona file may write for its settings, their numbers and their trait phrases: one table per setting (`WORD_SETTINGS`), read by the persona parser, the prompt and the checks.
import { BOLDNESS_SETTING } from "../../src/world/risk-score.ts";

/** One word of a persona setting: the number it stands for and the phrase it prints as a trait (null: the default word, nothing). */
export type TraitWord = { readonly number: number; readonly phrase: string | null };

/** A persona setting's words: its default word, its bounds (a whole number when `whole`) and each word's entry. */
export type WordSetting = { readonly byDefault: string; readonly min: number; readonly max: number; readonly whole?: true; readonly words: Readonly<Record<string, TraitWord>> };

/**
 * The one place of each setting's words (spec 2026-12-23-temperament-words sections 1 and 5): a new word is one entry.
 * The key order is the order on the `Traits:` line. `boldness`'s entries are in `src/world/risk-score.ts` (`src/` does not import `brain/`).
 */
export const WORD_SETTINGS = {
  boldness: BOLDNESS_SETTING,
  trustfulness: {
    byDefault: "measured", min: 0.2, max: 3,
    words: {
      suspicious: { number: 0.5, phrase: "suspicious of others" },
      wary: { number: 0.7, phrase: "slow to trust" },
      measured: { number: 1, phrase: null },
      trusting: { number: 1.4, phrase: "quick to trust" },
      naive: { number: 2, phrase: "trusts far too easily" },
    },
  },
  sensitivity: {
    byDefault: "even", min: 0.2, max: 3,
    words: {
      stoic: { number: 0.5, phrase: "shrugs things off" },
      calm: { number: 0.7, phrase: "keeps a cool head" },
      even: { number: 1, phrase: null },
      sensitive: { number: 1.4, phrase: "feels things keenly" },
      intense: { number: 2, phrase: "takes everything to heart" },
    },
  },
  forgiveness: {
    byDefault: "tolerant", min: 0, max: 50,
    words: {
      unforgiving: { number: 2, phrase: "takes a very long time to forgive a wrong" },
      resentful: { number: 3, phrase: "slow to forgive a wrong" },
      tolerant: { number: 5, phrase: null },
      forgiving: { number: 8, phrase: "soon forgives a wrong" },
      carefree: { number: 12, phrase: "forgives a wrong almost at once" },
    },
  },
  gratitude: {
    byDefault: "appreciative", min: 0, max: 50,
    words: {
      ungrateful: { number: 12, phrase: "forgets a kindness almost at once" },
      forgetful: { number: 8, phrase: "soon forgets a kindness" },
      appreciative: { number: 5, phrase: null },
      grateful: { number: 3, phrase: "long remembers a kindness" },
      devoted: { number: 2, phrase: "remembers a kindness for a very long time" },
    },
  },
  defaultOpinion: {
    byDefault: "neutral", min: -100, max: 100, whole: true,
    words: {
      enemy: { number: -70, phrase: "treats a stranger as an enemy" },
      dislike: { number: -30, phrase: "dislikes strangers" },
      neutral: { number: 0, phrase: null },
      like: { number: 30, phrase: "likes a stranger from the start" },
      friend: { number: 70, phrase: "sees a stranger as a friend" },
    },
  },
  sociability: {
    byDefault: "approachable", min: 0, max: 1,
    words: {
      solitary: { number: 0.05, phrase: "keeps to oneself" },
      // The default is 0.15, half of what it was: chance talks took 72 % of talk's model time (plan 2026-12-25-vg1-talk Task 1). `reserved` stays below it.
      reserved: { number: 0.1, phrase: "reserved" },
      approachable: { number: 0.15, phrase: null },
      talkative: { number: 0.5, phrase: "talkative" },
      gregarious: { number: 0.75, phrase: "loves company" },
    },
  },
} as const satisfies Record<string, WordSetting>;
