/** The dig timing trace navigation writes when asked to by the environment. */
import { appendFileSync } from "node:fs";

/** Temporary dig timing trace, appended as JSON lines to the file named by MINE_AI_DIG_TRACE. */
export function traceDig(record: Record<string, unknown>): void {
  const file = process.env.MINE_AI_DIG_TRACE;
  if (!file) return;
  try {
    appendFileSync(file, `${JSON.stringify({ at: new Date().toISOString(), ...record })}\n`);
  } catch {
    // A trace that cannot be written is not a navigation failure.
  }
}
