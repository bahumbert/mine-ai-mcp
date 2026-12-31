/**
 * Which death's pile a recovery trip can still reach (spec `2026-12-07-l4b-respawn-trip` D1-D6). Pure: the pickup
 * action, the brain's respawn text and facts all read this one answer, so they cannot disagree about the pile.
 */

/** The pickup scan circle around one pile (`pick-up-items.ts`); also the merge distance between piles (`pilesToRecover`) and the reach of a chosen point (`nearestPileWithin`). */
export const PILE_SCAN_RADIUS = 16;
/** The farthest earlier pile a trip goes to, measured from the bot (owner 2026-12-07). The last death has no limit. */
export const PILE_TRIP_LIMIT_BLOCKS = 800;

/** A death the bot recorded: where it happened, when it was seen, and what it carried. */
export interface DeathRecord {
  readonly dimension: string;
  readonly position: { readonly x: number; readonly y: number; readonly z: number };
  readonly observedAt: string;
  readonly worldTicksAgo: number | null;
  /** What the bot carried at death; null or absent when the death's cause packet did not record it. */
  readonly carried?: readonly { readonly item: string; readonly count: number }[] | null;
  /** A recovery visit has already looked at this death's site (`death_pile_checked`). */
  readonly pileChecked?: boolean;
}

interface InventoryStack {
  readonly name: string;
  readonly count: number;
}

/** Why a death left no pile: it carried nothing, everything is back in the inventory, or its site was already checked. */
export type NothingLostReason = "carried_nothing" | "came_back" | "checked";

/**
 * The kinds the death carried that the inventory no longer holds in full, most missing first. Null when the carried
 * list was not recorded: the answer is unknown, not "nothing lost".
 */
export function itemsLostAtDeath(
  carried: DeathRecord["carried"],
  inventory: readonly InventoryStack[],
): [string, number][] | null {
  if (carried === null || carried === undefined) return null;
  const totals = new Map<string, number>();
  for (const stack of carried) totals.set(stack.item, (totals.get(stack.item) ?? 0) + stack.count);
  for (const stack of inventory) {
    if (totals.has(stack.name)) totals.set(stack.name, Math.max(0, totals.get(stack.name)! - stack.count));
  }
  return [...totals].filter(([, missing]) => missing > 0).sort((a, b) => b[1] - a[1]);
}

/** Why this death left no pile to recover, or null when it may still have left one. */
export function nothingLostReason(last: DeathRecord, inventory: readonly InventoryStack[]): NothingLostReason | null {
  if (last.carried?.length === 0) return "carried_nothing";
  const lost = itemsLostAtDeath(last.carried, inventory);
  if (lost !== null && lost.length === 0) return "came_back";
  if (last.pileChecked) return "checked";
  return null;
}

/**
 * The pile a trip goes to. The last death when it may have left one (no distance limit). Otherwise the newest
 * earlier death in `recent` (newest first, as `readDeathStatus` returns them) that may have left a pile, lies in
 * this dimension and within the trip limit of `from`. `beyond` is the newest earlier candidate past the limit, named
 * in the refusal; it is null when a pile was found.
 */
export function pileToRecover<T extends DeathRecord>(
  last: T,
  recent: readonly T[],
  inventory: readonly InventoryStack[],
  from: DeathRecord["position"],
  dimension: string,
): { readonly pile: T | null; readonly beyond: T | null } {
  if (nothingLostReason(last, inventory) === null) return { pile: last, beyond: null };
  let beyond: T | null = null;
  for (const death of recent) {
    if (death.observedAt === last.observedAt || !isPileCandidate(death, inventory, dimension)) continue;
    if (distanceBlocks(death.position, from) <= PILE_TRIP_LIMIT_BLOCKS) return { pile: death, beyond: null };
    beyond ??= death;
  }
  return { pile: null, beyond };
}

/**
 * Every pile a recovery may go to, newest first: the last death when it may still have left one, then each earlier
 * candidate of `pileToRecover` (same dimension, within the trip limit of `from`). A pile within `PILE_SCAN_RADIUS` of
 * a newer kept pile is dropped: the visit to the newer one scans its place too.
 */
export function pilesToRecover<T extends DeathRecord>(
  last: T,
  recent: readonly T[],
  inventory: readonly InventoryStack[],
  from: DeathRecord["position"],
  dimension: string,
): T[] {
  const candidates: T[] = isPileCandidate(last, inventory, dimension) ? [last] : [];
  for (const death of recent) {
    if (death.observedAt === last.observedAt || !isPileCandidate(death, inventory, dimension)) continue;
    if (distanceBlocks(death.position, from) <= PILE_TRIP_LIMIT_BLOCKS) candidates.push(death);
  }
  const kept: T[] = [];
  for (const pile of candidates) {
    if (!kept.some(newer => distanceBlocks(newer.position, pile.position) <= PILE_SCAN_RADIUS)) kept.push(pile);
  }
  return kept;
}

/** The pile nearest to a chosen point, when it lies within the pickup scan radius of that point; else null. */
export function nearestPileWithin<T extends DeathRecord>(piles: readonly T[], point: DeathRecord["position"]): T | null {
  let nearest: T | null = null;
  let nearestDistance = Infinity;
  for (const pile of piles) {
    const distance = distanceBlocks(pile.position, point);
    if (distance <= PILE_SCAN_RADIUS && distance < nearestDistance) {
      nearest = pile;
      nearestDistance = distance;
    }
  }
  return nearest;
}

/**
 * The pile nearest a chosen point horizontally, within `PILE_SCAN_RADIUS`: a step's x and z name it (the menu gives no
 * height), so the same pile is found whatever height the bot stands at.
 */
export function nearestPileToPoint<T extends DeathRecord>(piles: readonly T[], point: { readonly x: number; readonly z: number }): T | null {
  let nearest: T | null = null;
  let nearestDistance = Infinity;
  for (const pile of piles) {
    const distance = Math.hypot(pile.position.x - point.x, pile.position.z - point.z);
    if (distance <= PILE_SCAN_RADIUS && distance < nearestDistance) {
      nearest = pile;
      nearestDistance = distance;
    }
  }
  return nearest;
}

/**
 * The pile a recovery step goes to (Task 8b): a bare step, the pile `pileToRecover` picks; a step with x and z, the piles
 * `pilesToRecover` keeps, the one nearest that point. Null when there is no pile.
 */
export function recoveryPileOf<T extends DeathRecord>(
  last: T | null | undefined,
  recent: readonly T[],
  inventory: readonly InventoryStack[],
  from: DeathRecord["position"],
  dimension: string,
  point: { readonly x: number; readonly z: number } | null,
): T | null {
  if (last == null) return null;
  if (point === null) return pileToRecover(last, recent, inventory, from, dimension).pile;
  return nearestPileToPoint(pilesToRecover(last, recent, inventory, from, dimension), point);
}

/** Whether a death may still hold items in this dimension, its site not yet checked. */
function isPileCandidate(death: DeathRecord, inventory: readonly InventoryStack[], dimension: string): boolean {
  return normalizeDimension(death.dimension) === normalizeDimension(dimension)
    && nothingLostReason(death, inventory) === null;
}

/** The dimension name without its namespace: `minecraft:overworld` and `overworld` are the same place. */
function normalizeDimension(name: string): string {
  const namespace = "minecraft:";
  return name.startsWith(namespace) ? name.slice(namespace.length) : name;
}

/** Straight-line distance in blocks over all three axes. */
function distanceBlocks(a: DeathRecord["position"], b: DeathRecord["position"]): number {
  return Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
}
