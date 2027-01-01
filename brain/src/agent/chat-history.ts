// The agent's short chat history: the latest lines it heard and said, and to whom it read each as spoken.
import type { ChatLine } from "../mind.ts";
import { HISTORY_LINES } from "./loop-limits.ts";

/** Adds a line to the history, dropping the oldest ones past the limit, and returns it. */
export function rememberLine(history: ChatLine[], speaker: string, text: string): ChatLine {
  const line = { speaker, text, at: Date.now() };
  history.push(line);
  if (history.length > HISTORY_LINES) history.splice(0, history.length - HISTORY_LINES);
  return line;
}

/** Adds a line this character said, with whom it was said to when that is known. */
export function rememberOwnLine(history: ChatLine[], self: string, text: string, to?: readonly string[]): void {
  const said = rememberLine(history, self, text);
  if (to !== undefined) annotateLine(history, said, to);
}

/** Notes on a line still in the history whom it was read as spoken to. */
export function annotateLine(history: ChatLine[], line: ChatLine, to: readonly string[]): void {
  const index = history.indexOf(line);
  if (index !== -1) history[index] = { ...line, to };
}
