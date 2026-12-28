// The village's shared warehouse in use (collaboration S3 D3): whether the bot knows one it may use here, whether a store
// with no place named goes there, the stock it last saw in its chests, whether it holds no chest and the step that puts
// one there, and the work prompt's fact line with the village's open needs.
import { feelingOf } from "../activity-draw.ts";
import { sameDimension as sameDimensionName, sameDimensionSql } from "../bot-data-sql.ts";
import { describeMaterials } from "../building/blueprint.ts";
import { storageBlocks } from "../chest-facts.ts";
import { HOME_STORE, STORAGE_FAMILY, STORE_HEAD } from "../inventory-room.ts";
import { sameCentre } from "../land/plots.ts";
import type { WorkInput } from "../mind.ts";
import type { Persona } from "../persona.ts";
import { WORD_SETTINGS } from "../persona-words.ts";
import { freeInventory, type OwedItem } from "../relations/items.ts";
import type { BotRuntime, CarriedStack, ItemCount, Position, ProtectedArea } from "../runtime-client.ts";
import type { SkillContext } from "../skills.ts";
import { keepLastOfKind } from "../skills/drop-items.ts";
import type { VillageWarehouse } from "./warehouse-build.ts";
import type { Need } from "./need.ts";
import type { WarehouseNote } from "./places-note.ts";

/** The kinds of the stock that are kept and told, the most held first. */
const STOCK_KINDS = 4;
/** The open needs the fact line names. */
const FACT_NEEDS = 2;

/** The `trustfulness` a file that says nothing has. */
const DEFAULT_TRUST = WORD_SETTINGS.trustfulness.words[WORD_SETTINGS.trustfulness.byDefault].number;

export type StorePlace = "home" | "warehouse";

/**
 * Where a `store_items` step that names no place goes (plan 2026-12-28-collab-store-default): with a home and a usable
 * warehouse, the warehouse for a character that loves or likes caring, home for one that dislikes or hates it, and with
 * no such feeling home for one that trusts less than the default.
 */
export function defaultStorePlace(persona: Persona, { hasHome, hasWarehouse }: { readonly hasHome: boolean; readonly hasWarehouse: boolean }): StorePlace {
  if (!hasWarehouse) return "home";
  if (!hasHome) return "warehouse";
  const caring = feelingOf("caring", persona.preferences);
  if (caring !== "neutral") return caring === "loves" || caring === "likes" ? "warehouse" : "home";
  return persona.settings.relations.temperament.trustfulness < DEFAULT_TRUST ? "home" : "warehouse";
}

/**
 * The model's step as it is taken: a `store_items` with no place named, on a call whose prompt offers a warehouse
 * (`sharedWarehouse`), with its character's default named, so the consent check, the journal and the repeat rules see
 * where it goes. Any other step, and every step of a call with no warehouse offered, as sent.
 */
export function withStorePlace(step: unknown, { persona, hasHome, sharedWarehouse }: Pick<WorkInput, "persona" | "hasHome" | "sharedWarehouse">): unknown {
  if (sharedWarehouse === undefined || typeof step !== "object" || step === null || !("skill" in step) || step.skill !== "store_items" || "to" in step) return step;
  return { ...step, to: defaultStorePlace(persona, { hasHome: hasHome === true, hasWarehouse: true }) };
}

const WAREHOUSE_STORE = `walk to your village's shared warehouse, where every member takes freely, and put items you carry into a chest there (no "count": all of that item); with no chest there with room, it places a chest you carry in it`;

/** The `store_items` usage line of a bot with no home: the warehouse is where it stores. */
export const SHARED_STORE_USAGE = `${STORE_HEAD},"to":"warehouse"}  ${WAREHOUSE_STORE}`;

/**
 * The usage line of a bot with a home, by its default place. The step shows the default and its words come last, the other
 * place is named between them: the model copies the value the step shows, else the one it read last (four wordings
 * measured, plan 2026-12-28-collab-store-default Task 3).
 */
const DEFAULT_STORE_USAGE: Readonly<Record<StorePlace, string>> = {
  warehouse: `${STORE_HEAD},"to":"warehouse"}  (or "home": into a chest at your home, where they stay yours) ${WAREHOUSE_STORE}`,
  home: `${STORE_HEAD},"to":"home"}  (or "warehouse": into your village's shared warehouse, where every member takes freely) ${HOME_STORE}`,
};

/**
 * The `store_items` usage line while the bot knows a warehouse it may use: with a home, both places and its character's
 * default; with none, the warehouse's line.
 */
export function storeUsage(persona: Persona, hasHome: boolean): string {
  if (!hasHome) return SHARED_STORE_USAGE;
  return DEFAULT_STORE_USAGE[defaultStorePlace(persona, { hasHome, hasWarehouse: true })];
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
  const { containers } = await storageBlocks(runtime, note.min, note.max);
  const distance = (chest: Position) => (chest.x - note.door.x) ** 2 + (chest.z - note.door.z) ** 2;
  return containers.map(({ x, y, z }) => ({ x, y, z })).sort((a, b) => distance(a) - distance(b) || a.x - b.x || a.z - b.z || a.y - b.y);
}

/** A warehouse with no chest in its box; `step` puts one there, null when this bot's bag gives no step. */
export interface NoChest {
  readonly step: string | null;
}

/** What the step that puts a chest there is chosen from: the bag, the chest it can get, and what its open trades hold. */
export interface ChestBag {
  readonly inventory: readonly CarriedStack[];
  readonly chestItem?: string | null | undefined;
  readonly owed: readonly OwedItem[];
}

const STORE_STEP = `{"skill":"store_items","items":[{"item":"<item id>"}],"to":"warehouse"}`;

/** The one wording of a warehouse with no chest, after "the warehouse" or "it": the fact, then the step. */
export function noChestWords({ step }: NoChest): string {
  return `holds no chest yet; a chest placed inside it is open to every member${step === null ? "" : `: ${step}`}`;
}

const isContainer = (stack: CarriedStack): boolean => stack.families?.includes(STORAGE_FAMILY) === true;

/**
 * The step that puts a chest in the warehouse: `store_items` places a carried one only while it has something else to put
 * in, so with nothing but containers to store there is none. Goods an open trade holds are not counted, as the store keeps them.
 */
function chestStep({ inventory, chestItem, owed }: ChestBag): string | null {
  const free = freeInventory(inventory, owed);
  const storable = new Set(keepLastOfKind(free.map(({ name }) => ({ item: name })), free).entries.map(({ item }) => item));
  if (!free.some((stack) => !isContainer(stack) && storable.has(stack.name))) return null;
  if (free.some(isContainer)) return `${STORE_STEP} with an item you carry places your chest there and puts it in`;
  return typeof chestItem === "string" ? `{"skill":"get_items","items":[{"item":"${chestItem}","count":1}]} gets one, then ${STORE_STEP} with an item you carry places it there` : null;
}

/**
 * Whether the warehouse's box holds no container, and the step that puts one there (village run J1: none ever stood, and
 * no text said so). Null while one stands there, while part of the box is not loaded or the read fails (there may be one),
 * and once items were seen in it.
 */
export async function readNoChest(runtime: BotRuntime, box: Pick<WarehouseNote, "min" | "max" | "stock">, bag: ChestBag): Promise<NoChest | null> {
  if ((box.stock?.length ?? 0) > 0) return null;
  const read = await storageBlocks(runtime, box.min, box.max).catch(() => null);
  return read === null || read.unloaded || read.containers.length > 0 ? null : { step: chestStep(bag) };
}

/**
 * Whether the warehouse can take things now: a container the trades leave free is carried to place there, or one may stand
 * in it ({@link readNoChest}).
 */
export async function warehouseTakesNow(runtime: BotRuntime, box: Pick<WarehouseNote, "min" | "max" | "stock">, bag: ChestBag): Promise<boolean> {
  return freeInventory(bag.inventory, bag.owed).some(isContainer) || (await readNoChest(runtime, box, bag)) === null;
}

/**
 * {@link readNoChest} of the warehouse the bot may use from `dimension`; null with none, and for a bag with nothing to
 * store, which no prompt tells anything of the warehouse: the box is not read for it.
 */
export async function readUsableNoChest(runtime: BotRuntime, warehouse: VillageWarehouse | undefined, facts: ChestBag & { readonly areas: readonly ProtectedArea[]; readonly dimension: string }): Promise<NoChest | null> {
  const note = usableWarehouse(warehouse, facts.areas, facts.dimension);
  return note === null || !hasStorable(facts.inventory) ? null : readNoChest(runtime, note, facts);
}

/** Whether `store_items` takes anything of the bag: the last tool of a class, bed and boat stay. */
function hasStorable(inventory: readonly CarriedStack[]): boolean {
  return keepLastOfKind(inventory.map(({ name }) => ({ item: name })), inventory).entries.length > 0;
}

/** After this bot opened the warehouse's chests: what they show it now is kept and told; `stored` is what it put in. */
export async function tellStock({ runtime, self, villageMove }: Pick<SkillContext, "runtime" | "self" | "villageMove">, note: WarehouseNote, dimension: string, stored: readonly ItemCount[]): Promise<void> {
  const stock = await seenStock(runtime, note, dimension, self ?? "");
  villageMove?.warehouse?.stocked(stock ?? note.stock ?? [], stored, note);
}

/**
 * The work prompt's line: that no chest stands there, else the stock last seen, and the members' open needs
 * ({@link storeUsage} says how to store there).
 */
function factLine(stock: readonly ItemCount[], needs: readonly Need[], noChest: NoChest | null): string {
  const seen = stock.length === 0 ? ": nothing seen in it yet" : `, as last seen: ${describeMaterials(stock)}`;
  const holds = noChest === null ? seen : `: it ${noChestWords(noChest)}`;
  const wanted = needs.slice(0, FACT_NEEDS).flatMap(({ poster, items }) => (items[0] === undefined ? [] : [`${poster} ${describeMaterials([items[0]])}`]));
  return `shared warehouse (put in and take freely)${holds}${wanted.length === 0 ? "" : `; needs: ${wanted.join(", ")}`}.`;
}

/** The work input's warehouse: undefined with none usable; its fact only while the bot carries something `store_items` takes. */
export function storeInput(warehouse: VillageWarehouse | undefined, facts: { readonly areas: readonly ProtectedArea[]; readonly dimension: string; readonly inventory: readonly CarriedStack[]; readonly noChest?: NoChest | null }): SharedWarehouse | undefined {
  const note = usableWarehouse(warehouse, facts.areas, facts.dimension);
  if (warehouse === undefined || note === null) return undefined;
  return { fact: hasStorable(facts.inventory) ? factLine(note.stock ?? [], warehouse.needs(), facts.noChest ?? null) : null };
}
