// The words kept about a player who would live on the village's land (spec players-in-villages D2): one answer per name,
// how two bots' words of a name merge, and when a word lapses.
import { sameOwner } from "../../../src/world/plots.ts";

/** What was said of a player: the village's `yes` or `no`, or of an invitation the player's `declined` or `unanswered`. */
export interface PlayerWord {
  readonly name: string;
  readonly answer: "yes" | "no" | "declined" | "unanswered";
  readonly at: string;
  /** Its house stood on the land after the yes: that word never lapses. */
  readonly built?: true;
}

/** The word of `name`, in any case. */
export function wordOf(words: readonly PlayerWord[], name: string): PlayerWord | undefined {
  return words.find((word) => sameOwner(word.name, name));
}

/** A built yes beats all; the village's own yes or no beats what the player said or left unsaid to an invitation. */
function weightOf({ answer, built }: PlayerWord): number {
  if (answer === "yes" && built === true) return 2;
  return answer === "yes" || answer === "no" ? 1 : 0;
}

/** Whether `word` replaces `kept`, a word of the same name: it weighs more, or as much and is newer. */
function replaces(word: PlayerWord, kept: PlayerWord): boolean {
  const heavier = weightOf(word) - weightOf(kept);
  return heavier > 0 || (heavier === 0 && Date.parse(word.at) > Date.parse(kept.at));
}

/** One word per name (in any case) of `mine` and `told`, in mine's order then the names new to it. */
export function mergeWords(mine: readonly PlayerWord[], told: readonly PlayerWord[]): PlayerWord[] {
  const merged: PlayerWord[] = [];
  for (const word of [...mine, ...told]) {
    const at = merged.findIndex((kept) => sameOwner(kept.name, word.name));
    if (at === -1) merged.push(word);
    else if (replaces(word, merged[at]!)) merged[at] = word;
  }
  return merged;
}

/** The words that still hold at `nowMs` (wall time): a built yes for good, another yes `yesMs`, every other word `noMs`. */
export function liveWords(words: readonly PlayerWord[], nowMs: number, { noMs, yesMs }: { readonly noMs: number; readonly yesMs: number }): PlayerWord[] {
  return words.filter((word) => word.built === true || nowMs - Date.parse(word.at) <= (word.answer === "yes" ? yesMs : noMs));
}
