// What a held stop (a spent hold, `stalledRequest`) means for a gathering's bill: done when the bill is carried and nothing was lost, failed when it is short; and the done result it can end with.
import { describeMaterials, shortfall } from "../building/blueprint.ts";
import type { ItemCount } from "../runtime-client.ts";
import type { GatherResult, RoundState } from "./gather-materials.ts";
import { restockShort } from "./restock.ts";
import type { Stacks } from "./stacks.ts";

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
