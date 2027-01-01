// The answers a gathering ends with: the done result, a held stop's (a spent hold, `stalledRequest`), a slow walk's and that of its used-up rounds.
import { describeMaterials, shortfall } from "../building/blueprint.ts";
import type { ItemCount } from "../runtime-client.ts";
import type { GatherResult, RoundState } from "./gather-materials.ts";
import { restockShort } from "./restock.ts";
import { carried, type Stacks } from "./stacks.ts";

/** The gathering's result when it got everything, saying which of her own items it used up (`extra`: more of them, `why`: what kept them from a replacement). */
export function finished(state: RoundState, detail: string, extra: readonly ItemCount[] = [], why = "none near to replace it"): GatherResult {
  const usedOwn = [...state.usedOwn, ...extra];
  if (usedOwn.length === 0) return { status: "done", detail };
  const used = `used ${describeMaterials(usedOwn)} of what you carried`;
  return { status: "done", detail: `${detail}; ${used} (${why})`, usedOwn: used };
}

/**
 * A held stop ends the gathering as done when the bill is carried and nothing was lost on the way (plan 2026-12-28-fix-repeated-holds
 * T1): the next round would only send the same order again. Null: not held, or not met, and the gathering fails as before.
 * `lostCount`: the gathering's lost items (`knowledge.lost.size`).
 */
export function heldStopDone(state: RoundState, bill: readonly ItemCount[], keep: readonly ItemCount[], held: boolean, lostCount: number, inventory: Stacks): GatherResult | null {
  if (!held || lostCount !== 0 || shortfall(bill, inventory).length !== 0) return null;
  return finished(state, state.actions.length === 0 ? "had everything" : state.actions.join(", "), restockShort(state.wanted, bill, keep, inventory), "a stall stopped the replacement");
}

/** A walk too slow ends the gathering for a new decision, naming what of the bill is carried. */
export function slowWalkStop(bill: readonly ItemCount[], detail: string, inventory: Stacks): GatherResult {
  const carriedNow = describeMaterials(bill.map((entry) => ({ item: entry.item, count: carried(inventory, entry.item) })).filter((entry) => entry.count > 0));
  return { status: "failed", detail: `${detail} (carried now: ${carriedNow || "none of the requested items"}).` };
}

/** The `rounds` are used up: done when nothing is short and no tool is still to replace (`lostCount`). */
export function roundsSpent(state: RoundState, rounds: number, lostCount: number, inventory: Stacks): GatherResult {
  const left = shortfall(state.wanted, inventory);
  const refusal = state.lastRefusal === undefined ? "" : `; last refusal: ${state.lastRefusal.detail}`;
  if (left.length > 0) return { status: "failed", detail: `still missing ${describeMaterials(left)} after ${rounds} rounds of gathering${refusal}` };
  return lostCount === 0 ? finished(state, state.actions.join(", "))
    : { status: "failed", detail: `could not finish replacing lost tools after ${rounds} replacement rounds: check carried materials and try again` };
}
