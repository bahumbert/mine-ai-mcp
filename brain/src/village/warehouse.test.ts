// The shared warehouse in use (collaboration S3 D3, plan 2026-12-23-collab-s3-warehouse Task 6): the stock it last saw, what
// the members are told of a store, and the work prompt's fact line with the village's open needs.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { stepSchema } from "../actions.ts";
import type { CarriedStack } from "../runtime-client.ts";
import { vanillaItemFamilies } from "../testing.ts";
import type { NeedDraft } from "./need.ts";
import { noChestWords, readNoChest, readUsableNoChest, storeInput, seenStock, usableWarehouse } from "./warehouse.ts";
import { DIM, plotRow, villager, warehouseMember, World, WAREHOUSE_DOOR } from "./village-fixtures.test.ts";

const BAG: readonly CarriedStack[] = [{ name: "cobblestone", count: 64 }];
const PICKAXE: readonly CarriedStack[] = [{ name: "stone_pickaxe", count: 1, families: ["pickaxe"] }];
const CHEST: CarriedStack = { name: "chest", count: 1, families: vanillaItemFamilies("chest") };

const STORE_STEP = `{"skill":"store_items","items":[{"item":"<item id>"}],"to":"warehouse"}`;
const WITH_CHEST = `${STORE_STEP} with an item you carry places your chest there and puts it in`;
const FETCH_CHEST = `{"skill":"get_items","items":[{"item":"chest","count":1}]} gets one, then ${STORE_STEP} with an item you carry places it there`;

/** A need Theo posted for these items. */
const needOf = (id: string, items: NeedDraft["items"], activity: NeedDraft["activity"] = "woodcutting"): NeedDraft =>
  ({ id, poster: "Theo", items, activity, to: ["Ayla"], bounds: { answerMs: 60_000, startMs: 60_000, quietMs: 60_000 } });

const inputOf = (bot: ReturnType<typeof warehouseMember>["ayla"], inventory: readonly CarriedStack[] = BAG) =>
  storeInput(bot.controller.warehouse, { areas: bot.memory.areas, dimension: DIM, inventory });

/** The bot data's own tables and views, with these chests seen: `[who, x, z, items]`, all at y 64 of the overworld. */
function seenChests(chests: readonly (readonly [string, number, number, readonly (readonly [string, number])[]])[]): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  db.exec(readFileSync(new URL("../../../src/bot-data/bot-data.sql", import.meta.url), "utf8"));
  const insert = db.prepare("INSERT INTO observed_containers (container_key, dimension, block_x, block_y, block_z, block_name, slot_count, contents_json, observed_by_bot_id, observed_at) VALUES (?, 'overworld', ?, 64, ?, 'chest', 27, ?, ?, '2026-12-25T10:00:00.000Z')");
  for (const [who, x, z, items] of chests) insert.run(`overworld|${x}|64|${z}`, x, z, JSON.stringify(items.map(([item, count], slot) => ({ slot, item, count }))), who);
  return db;
}

test("the stock is the four kinds most held in the chests this bot saw inside the warehouse's box, largest first", async () => {
  const { ayla } = warehouseMember();
  const db = seenChests([
    ["Ayla", 1, 14, [["cobblestone", 60], ["oak_log", 12], ["dirt", 9], ["bread", 4], ["stick", 1]]],
    ["Ayla", -1, 14, [["cobblestone", 4]]],
    ["Ayla", 40, 14, [["diamond", 64]]],
    ["Theo", 2, 15, [["emerald", 64]]],
  ]);
  ayla.runtime.queryBotData = async (sql) => db.prepare(sql).all().map((row) => Object.values(row) as (string | number)[]);
  const note = ayla.memory.villagePlaces!;
  assert.deepEqual(await seenStock(ayla.runtime, note, DIM, "Ayla"), [{ item: "cobblestone", count: 64 }, { item: "oak_log", count: 12 }, { item: "dirt", count: 9 }, { item: "bread", count: 4 }]);
  ayla.runtime.queryBotData = async () => { throw new Error("no store"); };
  assert.equal(await seenStock(ayla.runtime, note, DIM, "Ayla"), null, "a failed read says nothing of the stock");
});

test("the work fact names the stock and at most two open needs of the members; how to store there is the usage line's", () => {
  const { world, ayla } = warehouseMember();
  const theo = villager(world, "Theo");
  assert.ok(theo);
  assert.equal(inputOf(ayla)?.fact, "shared warehouse (put in and take freely): nothing seen in it yet.");
  ayla.memory.villagePlaces = { ...ayla.memory.villagePlaces!, stock: [{ item: "oak_log", count: 12 }, { item: "bread", count: 4 }] };
  world.board.postNeed(needOf("need-1", [{ item: "oak_log", count: 5 }]));
  world.board.postNeed(needOf("need-2", [{ item: "bread", count: 3 }], "farming"));
  world.board.postNeed(needOf("need-3", [{ item: "coal", count: 8 }], "mining"));
  // Three are open: two are named, in the order of the activities they are for (farming, mining, woodcutting).
  assert.equal(inputOf(ayla)?.fact, "shared warehouse (put in and take freely), as last seen: 12 oak_log, 4 bread; needs: Theo 3 bread, Theo 8 coal.");
});

test("the fact waits for something store_items would take, and no warehouse input stands without a ready one", () => {
  const { ayla } = warehouseMember();
  assert.equal(inputOf(ayla, PICKAXE)?.fact, null, "only the last pickaxe: nothing to store");
  assert.equal(inputOf(ayla, [])?.fact, null);
  const unready = warehouseMember({ ready: false }).ayla;
  assert.equal(inputOf(unready), undefined, "not offered before ready");
  assert.equal(usableWarehouse(ayla.controller.warehouse, ayla.memory.areas, "minecraft:the_nether"), null);
});

test("a note with no dimension, kept before notes had one, takes the dimension of its warehouse's row", () => {
  const { ayla } = warehouseMember();
  const { dimension: _dimension, ...older } = ayla.memory.villagePlaces!;
  ayla.memory.villagePlaces = older;
  assert.equal(usableWarehouse(ayla.controller.warehouse, ayla.memory.areas, DIM), null, "no row, no dimension: unknown");
  ayla.memory.areas.push(plotRow(60, "warehouse", WAREHOUSE_DOOR, "Ayla"));
  assert.equal(usableWarehouse(ayla.controller.warehouse, ayla.memory.areas, DIM)?.builder, "Ayla");
});

const LOGS = [{ item: "oak_log", count: 7 }];

/** Ayla, the builder, and Theo, a member that has her card: two bots of one board. */
async function pairOfMembers() {
  const world = new World(["Ayla", "Theo"]);
  const built = warehouseMember().ayla;
  const ayla = villager(world, "Ayla", { door: { x: 0, y: 64, z: 0 } });
  const theo = villager(world, "Theo", { door: { x: 21, y: 64, z: 0 } });
  ayla.memory.areas.push(plotRow(50, "home", { x: 21, y: 64, z: 0 }, "Theo", { village: true }));
  theo.memory.areas.push(plotRow(50, "home", { x: 0, y: 64, z: 0 }, "Ayla", { village: true }));
  theo.runtime.areas.push(plotRow(50, "home", { x: 0, y: 64, z: 0 }, "Ayla", { village: true }));
  ayla.memory.villagePlaces = built.memory.villagePlaces;
  ayla.controller.tellMembers();
  await theo.controller.atStatus(theo.snapshot());
  assert.equal(theo.memory.villagePlaces?.ready, true);
  return { ayla, theo };
}

test("a member's fresh stock reaches the builder though it says a line before the builder reads", async () => {
  const { ayla, theo } = await pairOfMembers();
  theo.controller.warehouse.stocked(LOGS, LOGS);
  theo.controller.told(["Ayla"]);
  await ayla.controller.atStatus(ayla.snapshot());
  assert.deepEqual(ayla.memory.villagePlaces?.stock, LOGS);
});

test("the builder's card that saw nothing newer does not undo what a member just stored", async () => {
  const { ayla, theo } = await pairOfMembers();
  theo.controller.warehouse.stocked(LOGS, LOGS);
  ayla.memory.areas.push(plotRow(51, "farm", { x: 0, y: 64, z: -17 }, "Ayla"));
  ayla.controller.tellMembers();
  await theo.controller.atStatus(theo.snapshot());
  assert.deepEqual(theo.memory.villagePlaces?.stock, LOGS);
});

test("a member's store tells its stock: the builder takes it; a card that saw nothing newer does not replace it", async () => {
  const { ayla, theo } = await pairOfMembers();
  theo.controller.warehouse.stocked(LOGS, LOGS);
  await ayla.controller.atStatus(ayla.snapshot());
  assert.deepEqual(ayla.memory.villagePlaces?.stock, LOGS, "the builder takes a fresh stock");
  assert.equal(ayla.memory.villagePlaces?.source, "built");
  // The same card applied again (another member joined, so the cards are read anew) does not undo what Ayla saw since.
  ayla.memory.villagePlaces = { ...ayla.memory.villagePlaces!, stock: [{ item: "oak_log", count: 3 }] };
  ayla.memory.areas.push(plotRow(51, "home", { x: -21, y: 64, z: 0 }, "Mo", { village: true }));
  await ayla.controller.atStatus(ayla.snapshot());
  assert.deepEqual(ayla.memory.villagePlaces?.stock, [{ item: "oak_log", count: 3 }], "the same card again is no newer");
  theo.memory.villagePlaces = { ...theo.memory.villagePlaces!, stock: [] };
  theo.controller.tellMembers();
  await ayla.controller.atStatus(ayla.snapshot());
  assert.deepEqual(ayla.memory.villagePlaces?.stock, [{ item: "oak_log", count: 3 }], "an older stock says nothing fresh");
});

/** What Ayla is told of her warehouse's missing chest with this bag. */
async function told(bot: ReturnType<typeof warehouseMember>["ayla"], inventory: readonly CarriedStack[], extra: { readonly chestItem?: string | null; readonly owed?: readonly string[] } = {}) {
  const owed = (extra.owed ?? []).map((item) => ({ partner: "Theo", tradeId: "trade-1", item, count: 1 }));
  const read = await readUsableNoChest(bot.runtime, bot.controller.warehouse, { areas: bot.memory.areas, dimension: DIM, inventory, chestItem: extra.chestItem === undefined ? "chest" : extra.chestItem, owed });
  return read === null ? null : noChestWords(read);
}

const NO_CHEST = "holds no chest yet; a chest placed inside it is open to every member";

// Village run J1: the warehouse stood 18 minutes with no chest, and every member read "nothing seen in it yet".
test("a warehouse with no chest in its box says so, with the step the bag allows", async () => {
  const { ayla } = warehouseMember();
  assert.equal(await told(ayla, [...BAG, CHEST]), `${NO_CHEST}: ${WITH_CHEST}`);
  assert.equal(await told(ayla, BAG), `${NO_CHEST}: ${FETCH_CHEST}`);
  // A chest a trade owes is not placed by a store (`freeStacks`), so it is not named as carried.
  assert.equal(await told(ayla, [...BAG, CHEST], { owed: ["chest"] }), `${NO_CHEST}: ${FETCH_CHEST}`);
  assert.equal(await told(ayla, BAG, { chestItem: null }), NO_CHEST, "no chest to be had: the fact alone");
  // A store needs something besides the chest to put in: with nothing, the fact alone.
  assert.equal(await told(ayla, [CHEST]), NO_CHEST);
  assert.equal(await told(ayla, [...PICKAXE, CHEST]), NO_CHEST, "the last pickaxe is not stored");
  const get = JSON.parse(FETCH_CHEST.slice(0, FETCH_CHEST.indexOf(" gets one"))) as unknown;
  assert.equal(stepSchema.safeParse(get).success, true, "the fetching step is one the model may send");
});

// No reader shows anything to a bot with nothing to store, so the box's 13 view reads are not sent for it.
test("a member with nothing to store sends no read of the box", async () => {
  const { ayla } = warehouseMember();
  const reads = ayla.runtime.viewReads.box;
  assert.equal(await told(ayla, PICKAXE), null);
  assert.equal(await told(ayla, []), null);
  assert.equal(ayla.runtime.viewReads.box, reads);
});

test("nothing is said of a missing chest while one stands in the box, the box is not read whole, a stock was seen there, or the read fails", async () => {
  const { ayla } = warehouseMember();
  const inside = `${WAREHOUSE_DOOR.x},${WAREHOUSE_DOOR.y},${WAREHOUSE_DOOR.z - 3}`;
  ayla.runtime.world.set(inside, "barrel");
  assert.equal(await told(ayla, BAG), null, "a container of the storage family stands there");
  ayla.runtime.world.set(inside, "unloaded");
  assert.equal(await told(ayla, BAG), null, "part of the box is not loaded: there may be one");
  ayla.runtime.world.delete(inside);
  const note = ayla.memory.villagePlaces!;
  ayla.memory.villagePlaces = { ...note, stock: [{ item: "oak_log", count: 12 }] };
  assert.equal(await told(ayla, BAG), null, "items were seen in it");
  ayla.memory.villagePlaces = note;
  ayla.runtime.blocksIn = async () => { throw new Error("no view"); };
  assert.equal(await readNoChest(ayla.runtime, note, { inventory: BAG, chestItem: "chest", owed: [] }), null);
  const unready = warehouseMember({ ready: false }).ayla;
  assert.equal(await told(unready, BAG), null, "no usable warehouse");
});

test("the work fact of a warehouse with no chest says that in place of its stock", () => {
  const { ayla } = warehouseMember();
  const fact = storeInput(ayla.controller.warehouse, { areas: ayla.memory.areas, dimension: DIM, inventory: BAG, noChest: { step: FETCH_CHEST } })?.fact;
  assert.equal(fact, `shared warehouse (put in and take freely): it ${NO_CHEST}: ${FETCH_CHEST}.`);
});
