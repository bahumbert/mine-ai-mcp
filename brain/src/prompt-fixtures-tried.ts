// The budget's worst respawn with the go-back trip hidden as tried (plan 2026-12-24-r64-words-and-measures T1, spec D1):
// its deaths and its asked-again form. The rest of the event is `situationWorst` (`prompt-fixtures.ts`).
import type { LastDeath } from "./last-death.ts";
import type { WorkInput } from "./mind.ts";
import { filler, situationWorst } from "./prompt-fixtures.ts";

/**
 * The deaths of a pile with deaths after its own, as the runtime sends them: the newest eight (`deathStatusFromRows`),
 * newest first. The last death lost nothing (its one item is carried again), so the pile is an earlier death; four deaths
 * came after the pile's, 21, 30, 47 and 60 blocks from it, two before it at its place and one on the straight way home.
 */
function triedDeaths(species: NonNullable<LastDeath["hostilesNow"]>, carriedItem: string): { lastDeath: LastDeath; recentDeaths: LastDeath[] } {
  const death = (east: number, time: string, worldTicksAgo: number): LastDeath => ({ dimension: "overworld", position: { x: -645 + east, y: 53, z: -27 }, observedAt: `2026-11-07T${time}:00Z`, minutesAgo: 1, cause: filler(60, `death${east}`), worldTicksAgo, carried: null });
  const danger = { place: { inCave: true, surfaceY: 59, hostiles: species }, hostilesNow: species };
  const lastDeath: LastDeath = { ...death(60, "10:00", 1000), cause: filler(120, "death"), carried: [{ item: carriedItem, count: 1 }] };
  // The later deaths carried nothing: one with an unrecorded or lost load would be the pile instead (`pileToRecover`).
  const later = [death(47, "09:59", 2000), death(30, "09:58", 3000), death(21, "09:57", 4000)].map((entry): LastDeath => ({ ...entry, carried: [] }));
  const pile: LastDeath = { ...death(0, "09:56", 9000), carried: [{ item: "dummy", count: 999 }], ...danger };
  const onTheWayHome: LastDeath = { ...death(685, "09:55", 10_000), ...danger };
  return { lastDeath, recentDeaths: [lastDeath, ...later, pile, onTheWayHome, death(5, "09:54", 11_000), death(-5, "09:53", 12_000)] };
}

/**
 * `situationWorst` with the go-back trip hidden as tried, over {@link triedDeaths}: the hidden reason names the
 * since-clause with its three nearest distances, under Not listed.
 */
export function situationTriedWorst(): NonNullable<WorkInput["situation"]> {
  return situationWorst(undefined, triedDeaths);
}

/**
 * {@link situationTriedWorst} asked again after its hidden pick (the trip): the options line points to its Not listed clause
 * instead of printing the reason twice.
 */
export function askedAgainTriedWorst(): NonNullable<WorkInput["situation"]> {
  const situation = situationTriedWorst();
  return { ...situation, refused: { pick: '{"skill":"recover_items"}', reason: situation.view.hidden.at(-1)! } };
}
