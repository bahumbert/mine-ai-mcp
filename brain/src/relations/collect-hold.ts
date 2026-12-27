// Whether a partner's collect whose watch ran out waits for owed goods still lying out of reach: what the dropped-item list shows within the pick-up radius.
import { DROPPED_ITEM_LIMIT } from "#src/actions/view-status/nearby-lines.js";
import type { BotSnapshot } from "../runtime-client.ts";
import { COLLECT_RADIUS } from "./handoff.ts";
import type { ItemCount } from "./types.ts";

export type Dropped = NonNullable<BotSnapshot["droppedItems"]>;

export const lyingOf = (dropped: Dropped, item: string, within = Infinity): number =>
  dropped.filter((d) => d.name === item && d.distance <= within).reduce((sum, d) => sum + d.count, 0);

/**
 * Whether the list shows every dropped item within the pick-up radius: a list short of the limit shows all; a full one
 * (nearest first) only when its farthest entry lies beyond the radius.
 */
export const listedWithin = (dropped: Dropped): boolean => dropped.length < DROPPED_ITEM_LIMIT || dropped.some((d) => d.distance > COLLECT_RADIUS);

/**
 * Whether a watch that ran out is held for the owed goods: none lying within the radius holds; all lying does not; some
 * lying holds for `partlyMs` from when some first lay (`since`, kept by the caller, undefined when it does not hold partly).
 * A status that cannot tell what lies within the radius, or none, does not hold.
 */
export function holdsFor(
  owed: readonly ItemCount[],
  dropped: Dropped | undefined,
  since: number | undefined,
  now: number,
  partlyMs: number,
): { hold: boolean; since?: number } {
  if (dropped === undefined || !listedWithin(dropped)) return { hold: false };
  const lying = owed.filter(({ item }) => lyingOf(dropped, item, COLLECT_RADIUS) > 0).length;
  if (lying === owed.length) return { hold: false };
  if (lying === 0) return { hold: true };
  const start = since ?? now;
  return { hold: now - start < partlyMs, since: start };
}
