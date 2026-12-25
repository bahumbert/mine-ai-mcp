// The village's shared warehouse in use (collaboration S3 D3): whether the bot knows one it may use here, the stock it last
// saw in its chests, and the work prompt's fact line with the village's open needs.
import { sameDimension as sameDimensionName, sameDimensionSql } from "../bot-data-sql.ts";
import { describeMaterials } from "../building/blueprint.ts";
import { STORAGE_FAMILY } from "../inventory-room.ts";
import { sameCentre } from "../land/plots.ts";
import type { BotRuntime, CarriedStack, ItemCount, Position, ProtectedArea } from "../runtime-client.ts";
import type { SkillContext } from "../skills.ts";
import { keepLastOfKind } from "../skills/drop-items.ts";
import type { VillageWarehouse } from "./build-as.ts";
import type { Need } from "./need.ts";
import type { WarehouseNote } from "./places-note.ts";

/** The kinds of the stock that are kept and told, the most held first. */
const STOCK_KINDS = 4;
/** The open needs the fact line names. */
const FACT_NEEDS = 2;

/** The `store_items` usage line of a bot with no home: the warehouse is where it stores. */
export const SHARED_STORE_USAGE = `{"skill":"store_items","items":[{"item":"<item id>","count":<n>}, ...],"to":"warehouse"}  walk to your village's shared warehouse, where every member takes freely, and put items you carry into a chest there (no "count": all of that item); with no chest there with room, it places a chest you carry in it`;

/** The `store_items` usage line while the bot knows a warehouse it may use: with a home, `homeLine` and the way to the warehouse; with none, the warehouse's line. */
export function storeUsage(homeLine: string, hasHome: boolean): string {
  return hasHome ? `${homeLine}. Add "to":"warehouse" to put them in your village's shared warehouse, where every member takes freely` : SHARED_STORE_USAGE;
}

/** What the work prompt says of the warehouse, while the bot knows one it may use: the fact line, null with nothing to store. */
export interface SharedWarehouse {
  readonly fact: string | null;
}

/** The warehouse the bot may use from `dimension`: it is a member, knows one, ready, and it stands there; else null. */
export function usableWarehouse(warehouse: VillageWarehouse | undefined, areas: readonly ProtectedArea[], dimension: string): WarehouseNote | null {
  const note = warehouse?.known() ?? null;
  if (warehouse === undefined || note === null || note.ready !== true || !warehouse.isMember()) return null;
  const stands = note.dimension ?? areas.find((area) => area.plot?.kind === "warehouse" && sameCentre(area.plot.centre, note.door))?.dimension;
  return stands !== undefined && sameDimensionName(stands, dimension) ? note : null;
}

/** Whether a cell is inside the warehouse's box. */
export function inWarehouse({ min, max }: Pick<WarehouseNote, "min" | "max">, { x, y, z }: Position): boolean {
  return x >= min.x && x <= max.x && y >= min.y && y <= max.y && z >= min.z && z <= max.z;
}

/**
 * What the chests `self` saw inside the warehouse's box hold, {@link STOCK_KINDS} kinds at most, the most held first; null
 * when it could not be read.
 */
export async function seenStock(runtime: BotRuntime, note: WarehouseNote, dimension: string, self: string): Promise<readonly ItemCount[] | null> {
  const here = sameDimensionSql("dimension", dimension);
  if (here === null || !/^\w{1,16}$/u.test(self)) return null;
  const along = (column: string, axis: "x" | "y" | "z") => `${column} BETWEEN ${Math.floor(note.min[axis])} AND ${Math.floor(note.max[axis])}`;
  const sql = `SELECT item_name, SUM(item_count) FROM observed_container_items WHERE ${here} AND ${along("block_x", "x")} AND ${along("block_y", "y")} AND ${along("block_z", "z")} ` +
    `AND observed_by_bot_id = '${self}' GROUP BY item_name ORDER BY SUM(item_count) DESC, item_name LIMIT ${STOCK_KINDS}`;
  const rows = await runtime.queryBotData(sql).catch(() => null);
  return rows === null ? null : rows.map(([item, count]) => ({ item: String(item), count: Number(count) }));
}

/** The containers standing in the warehouse's box, read from the world (the storage family), nearest the door first. */
export async function warehouseChests(runtime: BotRuntime, note: WarehouseNote): Promise<Position[]> {
  const [{ blocks }, family] = await Promise.all([runtime.blocksIn(note.min, note.max), runtime.itemFamily(STORAGE_FAMILY)]);
  const storage = new Set(family);
  const distance = (chest: Position) => (chest.x - note.door.x) ** 2 + (chest.z - note.door.z) ** 2;
  return [...blocks].filter(([, name]) => storage.has(name)).map(([key]) => {
    const [x = 0, y = 0, z = 0] = key.split(",").map(Number);
    return { x, y, z };
  }).sort((a, b) => distance(a) - distance(b) || a.x - b.x || a.z - b.z || a.y - b.y);
}

/** After this bot opened the warehouse's chests: what they show it now is kept and told; `stored` is what it put in. */
export async function tellStock({ runtime, self, villageMove }: Pick<SkillContext, "runtime" | "self" | "villageMove">, note: WarehouseNote, dimension: string, stored: readonly ItemCount[]): Promise<void> {
  const stock = await seenStock(runtime, note, dimension, self ?? "");
  villageMove?.warehouse?.stocked(stock ?? note.stock ?? [], stored);
}

/** The work prompt's line: the stock last seen and the members' open needs ({@link storeUsage} says how to store there). */
function factLine(stock: readonly ItemCount[], needs: readonly Need[]): string {
  const seen = stock.length === 0 ? ": nothing seen in it yet" : `, as last seen: ${describeMaterials(stock)}`;
  const wanted = needs.slice(0, FACT_NEEDS).flatMap(({ poster, items }) => (items[0] === undefined ? [] : [`${poster} ${describeMaterials([items[0]])}`]));
  return `shared warehouse (put in and take freely)${seen}${wanted.length === 0 ? "" : `; needs: ${wanted.join(", ")}`}.`;
}

/** The work input's warehouse: undefined with none usable; its fact only while the bot carries something `store_items` takes. */
export function storeInput(warehouse: VillageWarehouse | undefined, facts: { readonly areas: readonly ProtectedArea[]; readonly dimension: string; readonly inventory: readonly CarriedStack[] }): SharedWarehouse | undefined {
  const note = usableWarehouse(warehouse, facts.areas, facts.dimension);
  if (warehouse === undefined || note === null) return undefined;
  const storable = keepLastOfKind(facts.inventory.map(({ name }) => ({ item: name })), facts.inventory).entries.length > 0;
  return { fact: storable ? factLine(note.stock ?? [], warehouse.needs()) : null };
}
