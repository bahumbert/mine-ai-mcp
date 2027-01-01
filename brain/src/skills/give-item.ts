// Giving an item to a player (give_item): walk up to them, then drop it at them, keeping what an agreed trade owes to someone else.
import type { ActOutcome } from "../body.ts";
import { handedOver, leftAtFeet, othersWhoTook, recipientSettled, recipientTook, tossSpot } from "../give-result.ts";
import { carriedOf, owedSentence, spareFor } from "../relations/items.ts";
import type { Position } from "../runtime-client.ts";
import type { SkillContext, SkillResult } from "../skills.ts";
import { come } from "./follow.ts";
import { findPlayer } from "./positions.ts";
import { answered, bodyTaken, stepOf } from "./step-outcome.ts";

/** The code `drop_item` answers with when the recipient never stood still: nothing was tossed. */
const RECIPIENT_MOVING_CODE = "[DROP_RECIPIENT_MOVING]";

/** The code `drop_item` answers with when others stand so close to the recipient that they could take the toss: nothing was tossed, and it can go once they moved. */
const RECIPIENT_CROWDED_CODE = "[DROP_RECIPIENT_CROWDED]";

/** The code `drop_item` answers with when the recipient stands still where no toss from a spot in reach gets to them (a ledge, a wall between): nothing was tossed. */
const RECIPIENT_OUT_OF_REACH_CODE = "[DROP_RECIPIENT_OUT_OF_REACH]";

/** How far across (blocks) a failed walk to a player may have ended for the hand-over's own approach to take over; an errand is told where its poster is only farther than this (`village/errand.ts`). */
export const BESIDE_RANGE = 6;

/** Whether the player is seen and within `BESIDE_RANGE` blocks across of where I stand (a height difference does not count). */
async function endedBeside(context: SkillContext, player: string): Promise<boolean> {
  const status = await context.runtime.status();
  const seen = findPlayer(status, player)?.position;
  return seen != null && Math.hypot(seen.x - status.position.x, seen.z - status.position.z) <= BESIDE_RANGE;
}

export async function giveItem(context: SkillContext, player: string, item: string, count: number): Promise<SkillResult> {
  const owed = context.owed?.() ?? [];
  const holding = owedSentence(owed, item, player);
  if (holding !== "") {
    const spare = spareFor(carriedOf((await context.runtime.status()).inventory, item), owed, item, player);
    if (count > spare) return { status: "failed", detail: `${holding}: you can give ${spare}; keep the rest for them` };
  }
  const { result, taken } = await giveTo(context, player, item, count);
  return result.status === "done" && taken !== null ? { ...result, taken } : result;
}

/** The reason a hand-over that did not happen tells the code that must act on it (a recipient to try again later, one out of reach by height or behind something solid, or the body taken by the reflex). */
function failedGiveReason(outcome: ActOutcome): { readonly reason: "recipient_busy" | "recipient_unreachable" | "body_taken" } | Record<string, never> {
  if (outcome.error?.startsWith(RECIPIENT_MOVING_CODE) || outcome.error?.startsWith(RECIPIENT_CROWDED_CODE)) return { reason: "recipient_busy" };
  if (outcome.error?.startsWith(RECIPIENT_OUT_OF_REACH_CODE)) return { reason: "recipient_unreachable" };
  return bodyTaken(outcome) ? { reason: "body_taken" } : {};
}

/** What ends a hand-over early, where the stop of its context alone does not say it (a trade's hand-off). */
export interface GiveBounds {
  /** What cuts the drop itself: not every stop of the context may. */
  readonly dropSignal?: AbortSignal;
  /** Aborted when the items are not due any more: the walk up to the player stops. */
  readonly closed?: AbortSignal;
  /** Read once beside the player: false (the trade over, the partner unable to take), and nothing is dropped (the answer is "stopped"). */
  readonly stillDue?: () => boolean;
}

/**
 * A hand-over to a player: how it went, how many of the items the recipient took (null when the runtime says nothing of a
 * recipient), and whether the answer is settled: false when the server had not said yet (late or stopped), so the count
 * may be short of what happened. An old runtime names no `settled`: read as settled. `others`: who else picked some of it up.
 * `droppedAt`: where the toss landed; for a toss the reflex cut that left the bag short of the item, where I stood before it.
 */
export async function giveTo(context: SkillContext, player: string, item: string, count: number, { dropSignal = context.signal, closed, stillDue }: GiveBounds = {}): Promise<{ readonly result: SkillResult; readonly taken: number | null; readonly settled: boolean; readonly droppedAt: Position | null; readonly others?: readonly string[] }> {
  const approach = await come(closed === undefined ? context : { ...context, signal: AbortSignal.any([context.signal, closed]) }, player);
  if (stillDue?.() === false) return { result: { status: "stopped" }, taken: null, settled: true, droppedAt: null };
  // A walk that failed beside the player is not the end: the drop's own approach knows the stance and names a recipient out of reach by height (F3: a pillar made `come` fail with a plain navigation error, hiding recipient_unreachable). A walk that failed far away keeps its own error: the drop would call distance or water a ledge.
  // A part-done walk (a tool lost in a portal) left the bot short of the player: nothing is dropped at them.
  const short = approach.status === "done" ? approach.partly === true : !(approach.status === "failed" && await endedBeside(context, player));
  if (short) return { result: approach, taken: null, settled: true, droppedAt: null };
  if (context.signal.aborted) return { result: { status: "stopped" }, taken: null, settled: true, droppedAt: null };
  const before = await context.runtime.status();
  // A player's request is the consent allow_equipped stands for: the item may be the one held (worn armour stays refused by the runtime).
  const outcome = await context.body.act("drop_item", { items: [{ item_name: item, count }], to_player: player, allow_equipped: true }, `${player} asked me for ${item}.`, { signal: dropSignal });
  // The answer first: a drop that answered (succeeded or partial) before the stop is the step's answer.
  if (!answered(outcome)) {
    // A cut toss names no spot: with less of the item in the bag than before it, what was thrown lies around where I stood.
    // A stop that does not cut the drop (`dropSignal`: a situation's) waits for this look; an order's stop is read first.
    const short = !dropSignal.aborted && bodyTaken(outcome) && carriedOf((await context.runtime.status()).inventory, item) < carriedOf(before.inventory, item);
    if (context.signal.aborted && !short) return { result: { status: "stopped" }, taken: null, settled: true, droppedAt: null };
    return { result: { status: "failed", detail: outcome.error ?? `drop_item ${outcome.status}`, ...failedGiveReason(outcome) }, taken: null, settled: true, droppedAt: short ? before.position : null };
  }
  const unconfirmed = handedOver(outcome.result) === false;
  const taken = recipientTook(outcome.result);
  const others = othersWhoTook(outcome.result);
  const left = others.length > 0 ? `tossed ${count} ${item} to ${player}, but ${others.join(" and ")} picked it up (${player} took ${taken ?? 0})` : `left ${count} ${item} at ${player}'s feet (not picked up yet)`;
  const step = stepOf("drop_item", outcome, unconfirmed ? left : `gave ${count} ${item} to ${player}`);
  const lies = unconfirmed ? leftAtFeet(outcome.result, item) : null;
  // A toss reaches only its own dimension: the one I tossed in. Its life counts from the world age now, after the walk up
  // and the toss; a status that fails here must not lose the toss's answer.
  const atFeet = lies === null ? null : { count: lies.count, at: { ...lies.at, dimension: before.dimension }, age: (await context.runtime.status().catch(() => before)).clock?.worldAge };
  const given: SkillResult = step.status === "done" && unconfirmed ? { ...step, unconfirmed: true, ...(atFeet !== null && { atFeet }) } : step;
  return { result: given, taken, settled: recipientSettled(outcome.result), droppedAt: tossSpot(outcome.result), others };
}
