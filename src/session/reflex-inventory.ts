// What a reflex changed in the inventory while it held the body: read, compared and named for a preempted request's receipts.
import type { Bot } from "mineflayer";

/** Carried items by name: the count a runner reads before and after a reflex. */
export type InventoryCounts = ReadonlyMap<string, number>;

/** What a receipt carries: a result that a succeeded run keeps as it is, and an error otherwise. */
export type ReceiptResult = { readonly status: string; readonly error?: string };

const CHANGE_PREFIX = "While a reflex had the body the inventory changed:";

/** Every stack the bot carries by name: the grid, armour, main, hotbar, offhand and cursor; never the crafting result. */
export function carriedCounts(bot: Bot): InventoryCounts {
  const counts = new Map<string, number>();
  for (const stack of [...bot.inventory.slots.slice(1), bot.inventory.selectedItem]) {
    if (stack && stack.count > 0) counts.set(stack.name, (counts.get(stack.name) ?? 0) + stack.count);
  }
  return counts;
}

/** The sentence naming each gain then each loss, each group sorted by item name; null when nothing changed or a side is unread. */
export function reflexInventoryChange(before: InventoryCounts | null, now: InventoryCounts | null): string | null {
  if (!before || !now) return null;
  const delta = new Map(now);
  for (const [name, count] of before) delta.set(name, (delta.get(name) ?? 0) - count);
  const changed = [...delta.keys()].filter((name) => delta.get(name) !== 0).sort();
  const gains = changed.filter((name) => delta.get(name)! > 0).map((name) => `+${delta.get(name)} ${name}`);
  const losses = changed.filter((name) => delta.get(name)! < 0).map((name) => `${delta.get(name)} ${name}`);
  const parts = [...gains, ...losses];
  return parts.length === 0 ? null : `${CHANGE_PREFIX} ${parts.join(", ")}.`;
}

/** The change line an interruption list carries, if a reflex changed the inventory. */
export function changeLineOf(interruptions: readonly string[] | undefined): string | undefined {
  return interruptions?.find((line) => line.startsWith(CHANGE_PREFIX));
}

/** A succeeded result keeps its status; any other result carries the change in its error, after the error it has. */
export function withReflexChange<Result extends ReceiptResult>(result: Result, change: string): Result {
  if (result.status === "succeeded") return result;
  return { ...result, error: result.error ? `${result.error} ${change}` : change };
}
