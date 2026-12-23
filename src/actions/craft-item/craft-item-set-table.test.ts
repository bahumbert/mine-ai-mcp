// What a craft request split by a reflex credits and crafts when a table it set down is out of its inventory.
import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import type { NavigationRuntime } from "../../navigation/index.js";
import { craftingBot, reflexAfterCrafts, tableOperations, TEMPORARY_TABLE_POSITION } from "../../test-support/crafting.js";
import { createFakeClock } from "../../test-support/fake-bot/index.js";
import { beginCraftItem, type CraftItemRequest } from "./index.js";

const navigation = {} as NavigationRuntime;
const freshAttempt = () => ({ signal: new AbortController().signal });
const count = (counts: Map<number, number>, bot: ReturnType<typeof craftingBot>["bot"], name: string) =>
  counts.get(bot.registry.itemsByName[name]!.id) ?? 0;

/**
 * Two crafting tables asked with one carried: the first attempt crafts one without a table and loses the body; the planks
 * of the other are lost meanwhile, so the next attempt takes the table path (plan 2026-12-22-live-run5-fixes T4).
 * `onPlace` runs when that path sets the carried table down.
 */
async function lostPlanksAfterTableLessCraft(onPlace: (scene: ReturnType<typeof craftingBot>) => void) {
  const scene = craftingBot({ crafting_table: 1, oak_planks: 8 });
  const { bot, counts, harness } = scene;
  const calls: string[] = [];
  const operations = tableOperations(bot, harness.world, counts, calls);
  const place: typeof operations.place = async (...placed) => {
    const placement = await operations.place(...placed);
    onPlace(scene);
    return placement;
  };
  const [first] = reflexAfterCrafts(bot, [1]);
  const request: CraftItemRequest = { items: [{ itemName: "crafting_table", count: 2 }], temporaryWorkstation: true };
  const run = beginCraftItem(bot, navigation, request, () => {}, undefined, { ...operations, place });
  await assert.rejects(run(first!), /reflex took the body/);
  counts.set(bot.registry.itemsByName.oak_planks!.id, 0);
  return { ...scene, calls, run };
}

/** What the next attempt answers, by the planks carried again once the table is down. */
const afterTheTableIsDown = [
  { name: "the planks stay lost", planks: 0, status: "partial", gained: 1, crafts: ["crafting_table"], tables: 2 },
  { name: "the planks are back", planks: 4, status: "succeeded", gained: 2, crafts: ["crafting_table", "crafting_table"], tables: 3 },
] as const;

test("a table set down after an attempt that crafted a table without one counts that craft: only the one still asked is made", async () => {
  for (const row of afterTheTableIsDown) {
    const { bot, counts, craftCalls, calls, run } = await lostPlanksAfterTableLessCraft(({ bot, counts }) =>
      counts.set(bot.registry.itemsByName.oak_planks!.id, row.planks),
    );
    const result = await run(freshAttempt());

    assert.equal(result.status, row.status, `${row.name}: ${"error" in result ? result.error : ""}`);
    assert.equal(result.craft.items[0]!.gained, row.gained, row.name);
    assert.deepEqual(craftCalls, [...row.crafts], row.name);
    assert.deepEqual(calls, ["place", "collect"], row.name);
    assert.equal(count(counts, bot, "crafting_table"), row.tables, `${row.name}: the placed table is recovered`);
  }
});

test("a crafting table made before the table was set down stays gained when the set one is in an unloaded chunk", async () => {
  const second = new AbortController();
  const { calls, harness, run } = await lostPlanksAfterTableLessCraft(() => second.abort(new Error("second reflex")));
  await assert.rejects(run({ signal: second.signal }), /second reflex/);
  harness.world.setCell(TEMPORARY_TABLE_POSITION, "void"); // the reflex carried the bot out of the table's chunk
  const result = await run(freshAttempt());

  assert.equal(result.status, "partial", "error" in result ? result.error : "");
  assert.match("error" in result ? result.error : "", /WORKSTATION_NOT_LOADED/);
  assert.equal(result.craft.items[0]!.gained, 1);
  assert.deepEqual(calls, ["place"], "a table that cannot be read is not collected");
});

for (const ticksPerSecond of [20, 10]) {
  test(`an abort while the server answers the batch's own table placement still counts that table (${ticksPerSecond} tps)`, async () => {
    // No temporary workstation: the batch sets its carried table down itself, and the body is taken before the answer.
    const clock = createFakeClock({ mode: "mocked" });
    using _installed = clock.install();
    const { bot, harness } = craftingBot({ crafting_table: 1, oak_planks: 4, stick: 2, cobblestone: 3 }, false, [], {
      clock,
      server: { ticksPerSecond },
    });
    const first = new AbortController();
    const stop = harness.server.onPacket("block_place", () => first.abort(new Error("reflex took the body")));
    const run = beginCraftItem(bot, navigation, { items: [{ itemName: "crafting_table", count: 1 }, { itemName: "stone_pickaxe", count: 1 }] }, () => {});

    await assert.rejects(clock.settle(run({ signal: first.signal }), 10_000), /reflex took the body/);
    stop();
    const result = await clock.settle(run(freshAttempt()), 10_000);

    assert.equal(result.status, "succeeded", "error" in result ? result.error : "");
    assert.deepEqual(result.craft.items.map(({ gained }) => gained), [1, 1]);
  });
}

test("a crafted table lost between two attempts on the table path is crafted again", async () => {
  // The baseline is read with the table already set down: the set one is in it, so it cannot stand for the lost one.
  const { bot, counts, craftCalls, harness } = craftingBot({ crafting_table: 1, oak_planks: 10, cobblestone: 3 });
  const operations = tableOperations(bot, harness.world, counts, []);
  const [first] = reflexAfterCrafts(bot, [1]);
  const request: CraftItemRequest = {
    items: [{ itemName: "crafting_table", count: 1 }, { itemName: "stone_pickaxe", count: 1 }],
    temporaryWorkstation: true,
  };
  const run = beginCraftItem(bot, navigation, request, () => {}, undefined, operations);

  await assert.rejects(run(first!), /reflex took the body/);
  assert.deepEqual(craftCalls, ["crafting_table"]);
  counts.set(bot.registry.itemsByName.crafting_table!.id, 0); // the crafted one is lost while the reflex holds the body
  const result = await run(freshAttempt());

  assert.equal(result.status, "succeeded", "error" in result ? result.error : "");
  assert.equal(craftCalls.filter((made) => made === "crafting_table").length, 2);
  assert.equal(count(counts, bot, "crafting_table"), 2, "the new one and the recovered one");
});

test("a resume left with only a 2 x 2 craft keeps to the table it set down: no walk to it, and it is picked up", async () => {
  const { bot, counts, craftCalls, harness } = craftingBot({ crafting_table: 1, oak_log: 2, cobblestone: 3 });
  const calls: string[] = [];
  const operations = tableOperations(bot, harness.world, counts, calls);
  const [first] = reflexAfterCrafts(bot, [3]); // planks, sticks and the pickaxe are crafted; the body is taken after the pickaxe
  const walks: unknown[] = [];
  const walking = {
    navigate: async (request: { goal: unknown }) => {
      walks.push(request.goal);
      bot.entity.position = new Vec3(0.5, 64, 0.5);
      return { status: "completed", elapsedMs: 0 };
    },
  } as unknown as NavigationRuntime;
  const request: CraftItemRequest = {
    items: [{ itemName: "stone_pickaxe", count: 1 }, { itemName: "oak_planks", count: 4 }],
    temporaryWorkstation: true,
  };
  const run = beginCraftItem(bot, walking, request, () => {}, undefined, operations);

  await assert.rejects(run(first!), /reflex took the body/);
  bot.entity.position = new Vec3(30.5, 64, 0.5); // away from the table it kept; the remaining planks need none
  const result = await run(freshAttempt());

  assert.equal(result.status, "succeeded", result.status === "succeeded" ? "" : result.error);
  assert.deepEqual(walks, [], "a 2 x 2 craft does not walk to the table");
  assert.deepEqual(calls, ["place", "collect"], "the table set down is picked up once");
  assert.equal(result.workstation?.recovered, true);
  assert.equal(craftCalls.at(-1), "oak_planks");
});
