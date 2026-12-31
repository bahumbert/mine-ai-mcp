// Keeps the runtime's kept-food list (`food.keep`) equal to what open trades owe, so no reflex eats it.
import { elapsedSince, monotonicNow } from "../monotonic-clock.ts";
import type { OwedItem } from "../relations/items.ts";
import type { BotRuntime, ItemCount } from "../runtime-client.ts";

/** While something is owed the runtime's list is read again this often: a death or a new life drops its override. */
const RECHECK_MS = 30_000;

/** Per runtime: the list it was last seen to hold, when it was read, and whether a send is under way. */
interface Kept { sent: string; readAt: number; busy: boolean; logged: boolean }
const keepers = new WeakMap<object, Kept>();

/** One entry an item, sorted, so that two lists of the same debts read alike. */
function summedByItem(owed: readonly ItemCount[]): ItemCount[] {
  const counts = new Map<string, number>();
  for (const { item, count } of owed) counts.set(item, (counts.get(item) ?? 0) + count);
  return [...counts].sort(([a], [b]) => a.localeCompare(b)).map(([item, count]) => ({ item, count }));
}

/**
 * Sends the owed list when the runtime holds another one, the empty list after the last trade included. The status is
 * read only when what is owed changed, or every {@link RECHECK_MS} while something is owed. A send that fails is made
 * again at the next look, and logged once until one succeeds.
 */
export async function keepOwedFood(
  trades: { owed(): readonly OwedItem[] },
  runtime: Pick<BotRuntime, "status" | "setFoodKept">,
  log: (line: string) => void,
): Promise<void> {
  const wanted = summedByItem(trades.owed());
  const key = JSON.stringify(wanted);
  const state = keepers.get(runtime) ?? { sent: "[]", readAt: monotonicNow(), busy: false, logged: false };
  keepers.set(runtime, state);
  if (state.busy || (key === state.sent && (wanted.length === 0 || elapsedSince(state.readAt) < RECHECK_MS))) return;
  const failed = (reason: string) => {
    // Forget what the runtime holds, so the next look sends whatever the recheck clock says.
    state.sent = "";
    if (!state.logged) log(`what trades owe is not yet kept from automatic eating (${reason}); it is sent again`);
    state.logged = true;
  };
  state.busy = true;
  try {
    const { policy } = await runtime.status();
    state.readAt = monotonicNow();
    const held = policy?.foodKept;
    if (held !== undefined && JSON.stringify(summedByItem(held)) !== key && !(await runtime.setFoodKept(wanted, policy!.revision))) return failed("the runtime refused it");
    state.sent = key;
    state.logged = false;
  } catch (error) {
    failed(`the runtime failed: ${String(error)}`);
  } finally {
    state.busy = false;
  }
}
