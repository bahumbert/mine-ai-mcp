// The way out a refused old home plot names (plan 2026-12-22-level6-d-fixes-brain Task B5b, S4), moved out of plots.ts.
import { sameOwner } from "../../../src/world/protected-regions.ts";
import type { ProtectedArea } from "../runtime-client.ts";

/**
 * The way out of a refused old home plot, from the row that holds the overlap (`homePlotClash`, read on the same rows).
 * An own row is built away from: its plot is the bot's to keep, so it is not released. Another owner's row is released
 * when it is no longer theirs. Null when no row blocks: the store's text already says what gives a plot back.
 */
export function homeWayOut(blocking: ProtectedArea | undefined, self: string): string | null {
  if (blocking === undefined) return null;
  if (sameOwner(blocking.owner, self)) return `improve or build your home at least 21 blocks from #${blocking.regionId}`;
  return `release_area #${blocking.regionId} if it is no longer theirs`;
}
