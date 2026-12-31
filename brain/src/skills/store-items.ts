// store_items: put what another owner let the bot leave into that owner's chests (collaboration S2a D11, `store-lent.ts`), then the rest in the village's shared warehouse (`store-warehouse.ts`) or at home (`store-home.ts`), placing a carried container when none has room (spec 2026-12-11-l6-storage-stock D1, collaboration S3 D3).
import type { Step } from "../actions.ts";
import { homeHereIn } from "../set-down-words.ts";
import type { SkillContext, SkillResult } from "../skills.ts";
import { bedToStand, standAfter } from "./store-bed.ts";
import { itemsToStore, listItems, remainingOf, roomWords } from "./store-deposit.ts";
import { storeHome } from "./store-home.ts";
import { putInLent } from "./store-lent.ts";
import { storeShared } from "./store-warehouse.ts";

/**
 * Stores the items: first what a put leave allows into its owner's chest, then the rest in the warehouse when asked, else
 * at home ({@link storeHome}).
 */
export async function storeItems(context: SkillContext, step: Extract<Step, { skill: "store_items" }>, why: string, retry?: string): Promise<SkillResult> {
  // A failed store that named its place is sent again with it: without one the character's default may be the other place.
  const again = retry ?? (step.to === undefined ? undefined : `send store_items again with "to":"${step.to}"`);
  const storeRest = (left: Extract<Step, { skill: "store_items" }>): Promise<SkillResult> => left.to === "warehouse" ? storeShared(context, left, why, again) : storeHome(context, left, why, again);
  const before = await context.runtime.status();
  const lent = await putInLent(context, step, before, why, again);
  if (lent === "stopped") return { status: "stopped" };
  if (lent === null || (lent.into.length === 0 && lent.refused.length === 0 && !lent.ledger.interrupted)) return storeRest(step);
  const asked = itemsToStore(step.items, before.inventory);
  const rest = [...remainingOf(lent.ledger)].filter(([, count]) => count > 0).map(([item, count]) => ({ item, count }));
  if (lent.ledger.interrupted) {
    const carried = listItems(remainingOf(lent.ledger));
    return { status: "failed", detail: [lent.ledger.lastError, ...lent.into, ...(carried === "" ? [] : [`still carrying ${carried}`]), ...lent.refused, ...asked.notes].join("; ") };
  }
  // The only bed asked is no part of the rest: a store at home stands it there after the rest, whatever a leave took.
  const atHome = step.to !== "warehouse" && homeHereIn(context.home?.() ?? null, before.dimension);
  const { notes, bed } = atHome ? bedToStand(step.items, before.inventory, asked, context.owed?.() ?? []) : { notes: asked.notes, bed: null };
  if (rest.length === 0) {
    context.foundRoom?.(true);
    const result = { status: "done" as const, detail: [...lent.into, roomWords(lent.ledger.inventory), ...lent.refused, ...notes].join("; ") };
    return standAfter(context, { result, moved: lent.into.length > 0, tryBed: true, storedDetail: null }, bed, why);
  }
  const stored = await storeRest({ ...step, items: bed === null ? rest : [...rest, { item: bed.item }] });
  if (stored.status === "stopped") return stored;
  const detail = stored.status === "done" ? [...lent.into, stored.detail, ...lent.refused, ...notes] : [stored.detail, ...lent.into.map((clause) => `${clause} first`), ...lent.refused, ...notes];
  return { ...stored, detail: detail.join("; ") };
}
