// The way out a refused old home plot names (plan 2026-12-22-level6-d-fixes-brain Task B5b, S4), moved out of plots.ts.
import { SMALL_HOME_PLOT_SIDE, sameOwner } from "../../../src/world/plots.ts";
import type { ProtectedArea } from "../runtime-client.ts";
import { homeClearance } from "./plots.ts";

/**
 * The way out of a refused old home plot, from the row that holds the overlap (`homePlotClash`, read on the same rows).
 * An own row is built away from: its plot is the bot's to keep, so it is not released. Another owner's row is released
 * when it is no longer theirs. Null when no row blocks: the store's text already says what gives a plot back. `small`:
 * the refused plot is a starter house's 9 x 9, so the clearance it needs is its own (`homeClearance`). An own row that is
 * itself a starter's 9 x 9 plot is only built away from: improving a starter makes no room for a second house.
 */
export function homeWayOut(blocking: ProtectedArea | undefined, self: string, small?: true): string | null {
  if (blocking === undefined) return null;
  if (sameOwner(blocking.owner, self)) {
    const starterRow = blocking.max.x - blocking.min.x + 1 === SMALL_HOME_PLOT_SIDE;
    return `${starterRow ? "build" : "improve or build"} your home at least ${homeClearance(blocking, small)} blocks from #${blocking.regionId}`;
  }
  return `release_area #${blocking.regionId} if it is no longer theirs`;
}
