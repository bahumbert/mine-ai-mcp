// How a text a model or a player wrote is printed in a prompt: one line, cut, and quoted, so it cannot start a line
// or end the quote we put around it.
import { oneLine } from "./condition.ts";

/** A player's name as the game spells it: printed bare. */
const PLAYER_NAME = /^[A-Za-z0-9_]{1,16}$/u;

/** The text on one line, cut to its first `max` code points (a cut never leaves half of a character). */
export function cutText(text: string, max: number): string {
  return [...oneLine(text)].slice(0, max).join("");
}

/** The text on one line, cut to `max` code points, then quoted with JSON escapes: its own quotes cannot end ours. */
export function saidText(text: string, max: number): string {
  return JSON.stringify(cutText(text, max));
}

/** A player's name bare; any other name (a server plugin's, a model's) quoted and cut to 40 code points. */
export function saidName(name: string): string {
  return PLAYER_NAME.test(name) ? name : saidText(name, 40);
}
