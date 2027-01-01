// A `get_items` whose fetch meets a spent hold (a hide that ran out with the threat still near) ends the step: no second order
// is sent to the same cell (plan 2026-12-28-fix-repeated-holds Task 1, spec D1).
import assert from "node:assert/strict";
import test from "node:test";
import type { MobWhereabouts } from "../gathering/mob-source.ts";
import { HostileInterruptions } from "../gathering/hostile-interruptions.ts";
import { type ChestStop, justTake, takeFromChests } from "../gathering/chest-stock.ts";
import { runStep } from "../skills.ts";
import { FakeRuntime } from "../testing.ts";
import { shippedFoods } from "../testing-foods.ts";
import { contextFor, HOUSE_RECIPES } from "./skill-fixtures.test.ts";

// The text a hide that ran out with the threat still near ends with (`HELD_BY_THREAT_WORDS`, src/survival/state/request-stall.ts).
const SPENT_HOLD = "[HOSTILE_CONTACT] hide response for pillager#121315 at 2722,72,-330 (25.6 blocks) (cover: no recovery source, closing in against a shooter). [HOSTILE_SETTLED] hide ended with hidden at health 7: Hidden, but health is still 7: the 90-second hold ran out; the threat still prevents leaving cover.";

/** A pig in sight and loaded, its porkchop a drop it gives every time (`collect_mob_drop` adds it on success). */
const PIG: MobWhereabouts = { mob: "pig", hostile: false, loaded: 1, spawnData: true, biomes: ["plains"], elsewhere: [], explored: null, drops: [{ item: "porkchop", chance: 1, food: 3 }] };

function pigWorld(): FakeRuntime {
  const runtime = new FakeRuntime();
  runtime.simulateInventory = true;
  runtime.walkOnNavigate = true;
  runtime.mobDrops = { porkchop: [{ mob: "pig", chance: 1, hostile: false, loaded: 1, biomes: ["plains"] }] };
  runtime.whereabouts = { pig: PIG };
  runtime.snapshot = {
    ...runtime.snapshot,
    mobs: [{ name: "pig", kind: "animal", hostile: false, count: 1, distance: 6, position: { x: 6, y: 64, z: 0 } }],
  };
  return runtime;
}

/** One `get_items` context: the same one serves two runs of a test, as a bot's next action does. */
const context = (runtime: FakeRuntime) => ({ ...contextFor(runtime), hostileInterruptions: new HostileInterruptions(() => 0) });
const getItems = (runtime: FakeRuntime, item: string, count: number, ctx = context(runtime)) => runStep({ skill: "get_items", items: [{ item, count }] }, ctx);
const calls = (runtime: FakeRuntime, tool: string) => runtime.submitted.filter((call) => call.tool === tool);
const detailOf = (result: { readonly status: string; readonly detail?: string }) => result.detail ?? "";

test("porkchop from a loaded pig whose drop answers a spent hold: one drop is sent, the step fails with the hold's words", async () => {
  const runtime = pigWorld();
  runtime.failures.collect_mob_drop = SPENT_HOLD;
  const result = await getItems(runtime, "porkchop", 5);
  assert.equal(result.status, "failed", JSON.stringify(result));
  assert.equal(calls(runtime, "collect_mob_drop").length, 1, "the spent hold ends the fetch: no second drop order");
  assert.match(detailOf(result), /the threat still prevents leaving cover/u);
});

test("a block item whose collect answers a spent hold: one collect is sent, the step fails", async () => {
  const runtime = new FakeRuntime();
  runtime.simulateInventory = true;
  runtime.walkOnNavigate = true;
  runtime.recipes = HOUSE_RECIPES;
  runtime.seen = { oak_log: { dimension: "overworld", x: 30, z: 0 } };
  runtime.failures.collect_block = SPENT_HOLD;
  const result = await getItems(runtime, "oak_log", 5);
  assert.equal(result.status, "failed", JSON.stringify(result));
  assert.equal(calls(runtime, "collect_block").length, 1, "the spent hold ends the fetch: no second collect order");
  assert.match(detailOf(result), /the threat still prevents leaving cover/u);
});

/**
 * Planks and sticks in the bag for a pickaxe craft and no logs, so the planks' replacement is a collect of logs. The stone collect
 * (the asked item) succeeds, then the logs' collect fails with `failure`; the craft turns the planks and sticks into a pickaxe.
 */
function replacingLogs(failure: NonNullable<FakeRuntime["failNext"]["collect_block"]>): FakeRuntime {
  const runtime = new FakeRuntime();
  runtime.recipes = HOUSE_RECIPES;
  runtime.simulateInventory = true;
  runtime.walkOnNavigate = true;
  runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "oak_planks", count: 3 }, { name: "stick", count: 2 }, { name: "crafting_table", count: 1 }] };
  runtime.seen = { oak_log: { dimension: "overworld", x: 900, z: 0 } };
  runtime.succeedEffects.collect_block = (input) => { if (String(input.block_name) === "stone") runtime.failNext.collect_block = failure; };
  runtime.succeedNext.craft_item = { result: {}, effect: () => { runtime.addItem("oak_planks", -3); runtime.addItem("stick", -2); runtime.addItem("wooden_pickaxe", 1); } };
  return runtime;
}

test("a replacing collect of logs answers a spent hold with the cobblestone carried: done, no second log order, the planks named as used", async () => {
  const runtime = replacingLogs({ error: SPENT_HOLD });
  const result = await getItems(runtime, "cobblestone", 3);
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.equal(calls(runtime, "collect_block").filter((call) => call.input.block_name === "oak_log").length, 1, "the spent hold ends the replacement: no second log order");
  assert.equal(runtime.snapshot.inventory.find((stack) => stack.name === "cobblestone")?.count, 3);
  assert.match(detailOf(result), /a stall stopped the replacement/u);
  assert.match(result.usedOwn ?? "", /oak_planks/u);
});

test("a fire that stops the replacement of a carried bill is no spent hold: failed with the fire's words", async () => {
  const runtime = replacingLogs({ error: "[FIRE] advancing_lava: the bot stood in lava at 1,64,1. Fire escape did not establish safe footing." });
  const result = await getItems(runtime, "cobblestone", 3);
  assert.equal(result.status, "failed", JSON.stringify(result));
  assert.match(detailOf(result), /\[FIRE\]/u);
});

test("a spent hold that also loses a tool is no done step: failed with the hold's words", async () => {
  const toolLost = { item: "wooden_pickaxe", class: "pickaxe", remaining: null };
  const runtime = replacingLogs({ error: SPENT_HOLD, result: { status: "failed", collected: { requested: 1, gained: 0, gainedByItem: {}, blocksBroken: 0, brokenAt: [], toolLost } } });
  const result = await getItems(runtime, "cobblestone", 3);
  assert.equal(result.status, "failed", JSON.stringify(result));
  assert.match(detailOf(result), /the threat still prevents leaving cover/u);
});

test("the next action after a spent hold sends its drop again", async () => {
  const runtime = pigWorld();
  const ctx = context(runtime);
  runtime.failures.collect_mob_drop = SPENT_HOLD;
  assert.equal((await getItems(runtime, "porkchop", 5, ctx)).status, "failed");
  delete runtime.failures.collect_mob_drop;
  const next = await getItems(runtime, "porkchop", 5, ctx);
  assert.equal(calls(runtime, "collect_mob_drop").length, 2, "the next run sends the drop order again");
  assert.equal(next.status, "done", JSON.stringify(next));
});

/** Two kept places, none loaded: sheep 50 blocks away and cow 60, so the food loop walks to the sheep first. */
function keptPlacesWorld(): FakeRuntime {
  const unloaded = (mob: string, drop: string): MobWhereabouts => ({ mob, hostile: false, loaded: 0, spawnData: true, biomes: ["plains"], elsewhere: [], explored: null, drops: [{ item: drop, chance: 1, food: 2 }] });
  const runtime = new FakeRuntime();
  runtime.simulateInventory = true;
  runtime.walkOnNavigate = true;
  runtime.food = shippedFoods();
  runtime.mobDrops = { mutton: [{ mob: "sheep", chance: 1, hostile: false, loaded: 0, biomes: ["plains"] }], beef: [{ mob: "cow", chance: 1, hostile: false, loaded: 0, biomes: ["plains"] }] };
  runtime.whereabouts = { sheep: unloaded("sheep", "mutton"), cow: unloaded("cow", "beef") };
  runtime.snapshot = {
    ...runtime.snapshot,
    sightings: [
      { species: "sheep", places: [{ x: 50, y: 64, z: 0, distance: 50, minutesAgo: 3, count: 1 }] },
      { species: "cow", places: [{ x: 60, y: 64, z: 0, distance: 60, minutesAgo: 3, count: 1 }] },
    ],
  };
  return runtime;
}

test("two kept food places and the first walk answers a spent hold: one walk, the step fails with the hold's words, no walk to the second place; the next action walks to the kept place again", async () => {
  const runtime = keptPlacesWorld();
  const ctx = context(runtime);
  runtime.failNext.navigate = { error: SPENT_HOLD };
  const result = await getItems(runtime, "food", 5, ctx);
  assert.equal(result.status, "failed", JSON.stringify(result));
  assert.equal(calls(runtime, "navigate").length, 1, "the spent hold ends the food loop: no walk to the other place");
  assert.notEqual((result as { sourceFailure?: true }).sourceFailure, true, "a spent hold is no refusal of the source: the loop does not go on");
  assert.match(detailOf(result), /the threat still prevents leaving cover/u);
  const next = await getItems(runtime, "food", 5, ctx);
  assert.equal(next.status, "done", JSON.stringify(next));
  assert.equal(calls(runtime, "navigate")[1]?.input.x, 50, "the next run walks to the kept place again");
});

/** Known chests of oak logs (`x, y, z, block, item, count`); a withdraw puts what it asks in the inventory. */
type ChestRow = readonly [number, number, number, string, string, number];
function chestsWorld(rows: readonly ChestRow[]): FakeRuntime {
  const runtime = new FakeRuntime();
  runtime.simulateInventory = true;
  runtime.queryBotData = async () => rows;
  runtime.succeedEffects.use_container = (input) => {
    if (input.operation !== "withdraw") return;
    for (const { item_name: item, count } of input.items as { item_name: string; count: number }[]) runtime.addItem(item, count);
  };
  return runtime;
}

test("two chests and the first leg answers a spent hold: one leg, the step fails with the hold's words, nothing gathered; the next action walks both legs again", async () => {
  const runtime = chestsWorld([[10, 64, 0, "chest", "oak_log", 5], [12, 64, 0, "chest", "oak_log", 74]]);
  const ctx = context(runtime);
  runtime.failNext.use_container = { error: SPENT_HOLD };
  const result = await getItems(runtime, "oak_log", 20, ctx);
  assert.equal(result.status, "failed", JSON.stringify(result));
  assert.equal(calls(runtime, "use_container").length, 1, "the spent hold ends the chest stops: no second chest leg");
  assert.equal(calls(runtime, "collect_block").length, 0, "nothing is gathered after a spent hold");
  assert.match(detailOf(result), /the threat still prevents leaving cover/u);
  const next = await getItems(runtime, "oak_log", 20, ctx);
  assert.equal(next.status, "done", JSON.stringify(next));
  assert.equal(calls(runtime, "use_container").length, 3, "the next run sends its two legs again");
});

test("the first chest gives part and the next leg answers a spent hold: the clause of what it gave leads, the step fails, nothing gathered", async () => {
  const runtime = chestsWorld([[10, 64, 0, "chest", "oak_log", 5], [12, 64, 0, "chest", "oak_log", 74]]);
  const withdraw = runtime.succeedEffects.use_container;
  runtime.succeedEffects.use_container = (input) => {
    withdraw?.(input);
    runtime.failNext.use_container = { error: SPENT_HOLD };
  };
  const result = await getItems(runtime, "oak_log", 20);
  assert.equal(result.status, "failed", JSON.stringify(result));
  assert.equal(calls(runtime, "use_container").length, 2, "the first leg gave, the second answers the hold");
  assert.equal(calls(runtime, "collect_block").length, 0, "nothing is gathered after a spent hold");
  assert.match(detailOf(result), /^took 5 oak_log from the chest at x=10 y=64 z=0; .*the threat still prevents leaving cover/u);
});

test("a chest leg that fails for another reason goes on to the second chest", async () => {
  const runtime = chestsWorld([[10, 64, 0, "chest", "oak_log", 5], [12, 64, 0, "chest", "oak_log", 74]]);
  runtime.failNext.use_container = { error: "[CONTAINER_TRANSFER_FAILED] Could not withdraw: the chest holds none now" };
  const result = await getItems(runtime, "oak_log", 20);
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.equal(calls(runtime, "use_container").length, 2, "the second chest is walked to");
});

test("a chest leg that answers a spent hold after the whole count is in the bag: done, nothing gathered", async () => {
  const runtime = chestsWorld([[10, 64, 0, "chest", "oak_log", 5], [12, 64, 0, "chest", "oak_log", 74]]);
  runtime.failNext.use_container = { error: SPENT_HOLD, status: "cancelled", effect: () => runtime.addItem("oak_log", 20) };
  const result = await getItems(runtime, "oak_log", 20);
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.equal(calls(runtime, "collect_block").length, 0, "the count is carried: nothing is gathered");
});

test("a chest leg the reflex cuts with the hold's words keeps its cut: the stop gave nothing and says why", async () => {
  const runtime = chestsWorld([[10, 64, 0, "chest", "oak_log", 5]]);
  runtime.failNext.use_container = { error: SPENT_HOLD, status: "cancelled" };
  const stop: ChestStop = { x: 10, y: 64, z: 0, blockName: "chest", takes: [{ item: "oak_log", count: 5 }] };
  const taking = await takeFromChests(context(runtime), stop.takes, async (_short, visited) => (visited.size > 0 ? undefined : stop), justTake);
  assert.equal(taking.stopped, false);
  assert.match(taking.held ?? "", /the threat still prevents leaving cover/u);
  assert.match(taking.cut ?? "", /the threat still prevents leaving cover/u, "the partner-chest fetch reads the cut as body_taken");
});

test("a food chest that answers a spent hold ends the food loop: no walk to the kept place", async () => {
  const runtime = keptPlacesWorld();
  runtime.food = shippedFoods();
  runtime.queryBotData = async () => [[10, 64, 0, "chest", "bread", 5]];
  runtime.failNext.use_container = { error: SPENT_HOLD };
  const result = await getItems(runtime, "food", 5);
  assert.equal(result.status, "failed", JSON.stringify(result));
  assert.equal(calls(runtime, "use_container").length, 1, "the chest leg answers the hold: no second source is tried");
  assert.equal(calls(runtime, "navigate").length, 0, "no walk to the kept place after a spent hold at the chest");
  assert.match(detailOf(result), /the threat still prevents leaving cover/u);
});

test("a held fetch for its own items wears what it gained: the helmet carried from the first chest is put on", async () => {
  const runtime = chestsWorld([[10, 64, 0, "chest", "iron_helmet", 1], [12, 64, 0, "chest", "oak_log", 74]]);
  runtime.snapshot = { ...runtime.snapshot, gearBetter: [{ item: "iron_helmet", slot: "head", sourceSlot: 9 }] } as typeof runtime.snapshot;
  const withdraw = runtime.succeedEffects.use_container;
  runtime.succeedEffects.use_container = (input) => {
    withdraw?.(input);
    runtime.failNext.use_container = { error: SPENT_HOLD };
  };
  const result = await runStep({ skill: "get_items", items: [{ item: "iron_helmet", count: 1 }, { item: "oak_log", count: 20 }] }, context(runtime));
  assert.equal(result.status, "failed", JSON.stringify(result));
  assert.match(detailOf(result), /the threat still prevents leaving cover/u);
  assert.equal(calls(runtime, "equip").length, 1, "the gained helmet is worn after the held fetch");
  assert.equal((calls(runtime, "equip")[0]?.input.items as { item_name: string }[] | undefined)?.[0]?.item_name, "iron_helmet");
});
