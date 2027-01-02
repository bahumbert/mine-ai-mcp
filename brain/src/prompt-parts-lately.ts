// The goal prompt's `lately` part: the latest things the bot did, fewer and cut shorter as the prompt budget tightens.
import { cut, shownAt, type PromptPart } from "./prompt-budget.ts";

const LATELY_SHOWN = [Infinity, 3, 1];
const LATELY_LINE_CHARS = 300;

export function latelyPart(lately: readonly string[]): PromptPart {
  const render = (level: number): string => {
    if (lately.length === 0) return "Lately: nothing yet.";
    const shown = lately.slice(-shownAt(LATELY_SHOWN, level));
    return `Lately, oldest first:\n${shown.map((line) => `- ${level > 0 ? cut(line, LATELY_LINE_CHARS) : line}`).join("\n")}`;
  };
  const label = (level: number) => `lately: last ${Math.min(lately.length, shownAt(LATELY_SHOWN, level))} of ${lately.length}`;
  return { key: "lately", render, maxLevel: LATELY_SHOWN.length - 1, label };
}
