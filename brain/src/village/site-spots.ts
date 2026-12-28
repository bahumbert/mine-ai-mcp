// What a village site search reads of its spots, beside a partner and for a warehouse or a free house alike: the whole
// columns of a box, and the first spot that is loaded.
import { MAX_CELLS } from "../../../src/actions/view-blocks/contract.ts";
import type { Box } from "../protected-areas.ts";
import type { Position } from "../runtime-client.ts";
import type { SkillContext } from "../skills.ts";

/** `box` at every height: what stands in its columns whatever the ground turns out to be. */
export function columnsOf({ min, max }: Box): Box {
  return { min: { ...min, y: Number.MIN_SAFE_INTEGER }, max: { ...max, y: Number.MAX_SAFE_INTEGER } };
}

/** The first of the spots whose column is loaded, read in calls `view_blocks` takes. */
export async function firstLoaded(context: SkillContext, spots: readonly Position[]): Promise<Position | undefined> {
  for (let from = 0; from < spots.length && !context.signal.aborted; from += MAX_CELLS) {
    const chunk = spots.slice(from, from + MAX_CELLS);
    const cells = await context.runtime.cellsAt(chunk);
    const found = chunk.find((_, index) => cells[index]?.loaded === true);
    if (found !== undefined) return found;
  }
  return undefined;
}
