// What the bot's own chests hold, as its trades count it (private ticket #27): near ones can be promised, farther ones only spoken of.
import type { KnownContainer } from "../bot-data-sql.ts";
import { areasOnce, withoutWarehouseChests } from "../chest-facts.ts";
import type { HeldStock } from "../gathering/chest-stock.ts";
import { CHEST_FETCH_RANGE } from "../gathering/limits.ts";
import type { BotRuntime, BotSnapshot } from "../runtime-client.ts";

/** How far (horizontally) an own chest may be for its items to be promised in a trade: the partner waits during the walk (owner 2026-12-22). */
export const TRADE_CHEST_REACH = 64;
/** The most items a line of the prompt lists, the biggest counts first. */
const MAX_SHOWN = 8;

type Inventory = BotSnapshot["inventory"];

/** The bot's own chests as it last saw them, one row per chest and item: within {@link TRADE_CHEST_REACH}, and beyond it up to the range a fetch walks. */
export interface OwnStock {
  readonly near: readonly HeldStock[];
  readonly far: readonly HeldStock[];
}

export const NO_STOCK: OwnStock = { near: [], far: [] };

/**
 * The stock of the bot's own chests: the ones it placed, and the ones it opened inside a protected region it owns
 * (`knownContainers`), never another's nor the village warehouse's ({@link withoutWarehouseChests}, as `privateContainers`
 * leaves them out). Null when the read of the chests failed, or the protected areas were not read whole: that says nothing
 * of the chests.
 */
export async function readOwnStock(runtime: Pick<BotRuntime, "knownContainers" | "readProtectedRegions">, self: string, snapshot: BotSnapshot): Promise<OwnStock | null> {
  const { position, dimension } = snapshot;
  const areas = areasOnce(runtime);
  const read: readonly KnownContainer[] | null = await runtime.knownContainers(self, position, CHEST_FETCH_RANGE, dimension, areas.readProtectedRegions).catch(() => null);
  if (read === null) return null;
  const known = await withoutWarehouseChests(areas, read, dimension).catch(() => null);
  if (known === null) return null;
  const rows = known.flatMap(({ x, y, z, blockName, items = [], observedAt }) => {
    const distance = Math.hypot(x - position.x, z - position.z);
    return items.filter(({ count }) => count > 0).map(({ item, count }): HeldStock => ({ x, y, z, blockName, item, count, distance, ...(observedAt !== undefined && { observedAt }) }));
  });
  return { near: rows.filter((row) => row.distance <= TRADE_CHEST_REACH), far: rows.filter((row) => row.distance > TRADE_CHEST_REACH) };
}

/** How many of an item the rows hold together. */
export const storedOf = (rows: readonly HeldStock[], item: string): number => rows.filter((row) => row.item === item).reduce((sum, row) => sum + row.count, 0);

/** The bag with the chest rows added as stacks: what the bot has to trade with. */
export const withStored = (inventory: Inventory, rows: readonly HeldStock[]): Inventory => rows.length === 0 ? inventory : [...inventory, ...rows.map(({ item, count }) => ({ name: item, count }))];

/** The rows summed per item with the nearest chest's distance, the biggest counts first, cut to what a line shows. */
function listed(rows: readonly HeldStock[]): { readonly item: string; readonly count: number; readonly nearest: number }[] {
  return [...new Set(rows.map((row) => row.item))]
    .map((item) => ({ item, count: storedOf(rows, item), nearest: Math.round(Math.min(...rows.filter((row) => row.item === item).map((row) => row.distance))) }))
    .sort((a, b) => b.count - a.count).slice(0, MAX_SHOWN);
}

/** What the rows hold as a prompt lists it: "12 bread, 3 coal". */
export const storedText = (rows: readonly HeldStock[]): string => listed(rows).map((s) => `${s.count} ${s.item}`).join(", ");

/** The chat input's lines on the bot's own chests; empty when they hold nothing. */
export function ownChestsLines(stock: OwnStock): string {
  const near = stock.near.length === 0 ? [] : [`Your own chests within ${TRADE_CHEST_REACH} blocks hold, as you last saw them: ${storedText(stock.near)}. In a trade these count as carried: once it is agreed you fetch them yourself, then hand them over.`];
  const far = stock.far.length === 0 ? [] : [`Your own chests farther away hold: ${listed(stock.far).map((s) => `${s.count} ${s.item} (${s.nearest} blocks away)`).join(", ")}. You can speak of these, but not promise them in a trade from here.`];
  return [...near, ...far].join("\n");
}

/** Where an own chest holds the item ("in your own chest at 3 64 7"), the nearest one; null when none does. */
export function ownChestWith(stock: OwnStock, item: string): string | null {
  const nearest = [...stock.near, ...stock.far].filter((row) => row.item === item).sort((a, b) => a.distance - b.distance)[0];
  return nearest === undefined ? null : `in your own ${nearest.blockName} at ${nearest.x} ${nearest.y} ${nearest.z}`;
}
