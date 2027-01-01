// The told answer of a get_items whose every item is carried already (plan 2026-12-22-get-what-is-missing Task 1): one answer per item and objective, then the walk as before.
import { describeMaterials } from "../building/blueprint.ts";
import { nearlyWorn } from "../carried-stack.ts";
import { carried } from "../gathering/stacks.ts";
import type { BotSnapshot, ItemCount } from "../runtime-client.ts";
import type { SkillContext, SkillResult } from "../skills.ts";

/** The key an item's told answer is kept under in `toldItems` (an explore's keys are creature names, `sheep`, so they cannot meet). */
const toldKey = (item: string): string => `get_items:${item}`;

/** The counts of one item listed twice added up, in the order the items were first asked for. */
function askedOnce(items: readonly ItemCount[]): ItemCount[] {
  const totals = new Map<string, number>();
  for (const { item, count } of items) totals.set(item, (totals.get(item) ?? 0) + count);
  return [...totals].map(([item, count]) => ({ item, count }));
}

/** Whether every item of `asked` was told already for this objective. */
const allTold = (told: ReadonlySet<string>, asked: readonly ItemCount[]): boolean => asked.every(({ item }) => told.has(toldKey(item)));

/**
 * Whether {@link toldCarriedAnswer} answers a get_items of `items` in place of fetching, with `inventory` carried: an item
 * not told yet, and each one carried at its asked count in stacks not nearly worn out. It marks nothing.
 */
export function answersCarried(told: ReadonlySet<string> | undefined, inventory: BotSnapshot["inventory"], items: readonly ItemCount[]): boolean {
  const asked = askedOnce(items);
  if (told === undefined || allTold(told, asked)) return false;
  const usable = inventory.filter((stack) => !nearlyWorn(stack));
  return asked.every(({ item, count }) => carried(usable, item) >= count);
}

/**
 * The answer of a get_items whose every asked item is carried at its asked count, when no step of the objective failed
 * (`toldItems` absent then): done and told, nothing fetched, and the items are told for this objective. Null to walk as
 * today: no `toldItems`, every item told already (no status read), an abort, or an item short of its count. Stacks
 * nearly worn out do not count as carried; the answer's first counts do (what the inventory line shows).
 */
export async function toldCarriedAnswer(context: Pick<SkillContext, "runtime" | "signal" | "toldItems">, items: readonly ItemCount[]): Promise<SkillResult | null> {
  const told = context.toldItems;
  if (told === undefined) return null;
  const asked = askedOnce(items);
  if (allTold(told, asked)) return null;
  const { inventory } = await context.runtime.status();
  if (context.signal.aborted || !answersCarried(told, inventory, items)) return null;
  for (const { item } of asked) told.add(toldKey(item));
  const first = asked.map(({ item }) => ({ item, count: carried(inventory, item) }));
  const second = asked.map(({ item, count }) => ({ item, count: carried(inventory, item) + count }));
  return { status: "done", told: true, detail: `not fetched, you already carry ${describeMaterials(first)}, which is all this step asked for: go on with your next step. Only if you need more than that, this get_items sent again brings you to ${describeMaterials(second)}` };
}
