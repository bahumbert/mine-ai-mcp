// The village wall's hint (collaboration S5, Task 15, spec D7 and D10): a member whose wall is open is told what it can build,
// as one pressing building line beside the caring hints. Its words name the stretches and gates to build, gates first.
import type { Opportunity } from "../opportunities.ts";
import type { WallFacts } from "./wall-read.ts";

/** What the hint needs of the bot's wall: whether it is a member of the village here, and the last read's facts (none before one). */
export type WallHintFacts = { readonly member: boolean; readonly wall?: WallFacts };

/** The most names the line gives, the rest is `; ..` (spec D10: `(north, needs 18; ..)`). */
const NAMES_SHOWN = 2;

const toBuild = (count: number, one: string, many: string): string => `${count} ${count === 1 ? one : many} to build`;

/**
 * The hint of an open wall: nothing when the bot is no member here, the wall is not read yet, it is closed, or nothing is
 * buildable (a gap or an unread stretch is no work to do). The gates come first in the names while one is missing.
 */
export function wallHint(facts: WallHintFacts | undefined): Opportunity[] {
  const wall = facts?.wall;
  if (facts?.member !== true || wall === undefined || wall.closed) return [];
  const gateIds = wall.gates.filter((gate) => !gate.standing).map((gate) => gate.id);
  const stretchIds = wall.runs.filter((run) => run.state === "to_build" && !gateIds.includes(run.id)).map((run) => run.id);
  const count = gateIds.length + stretchIds.length;
  if (count === 0) return [];
  const parts = [...(stretchIds.length > 0 ? [toBuild(stretchIds.length, "stretch", "stretches")] : []), ...(gateIds.length > 0 ? [toBuild(gateIds.length, "gate", "gates")] : [])];
  const named = [...gateIds, ...stretchIds].slice(0, NAMES_SHOWN).join(", ");
  return [{ activities: ["building"], pressing: true, text: `your village's wall is open: ${parts.join(", ")} (${named}${count > NAMES_SHOWN ? "; .." : ""})` }];
}
