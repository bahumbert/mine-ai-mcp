import assert from "node:assert/strict";
import test from "node:test";
import type { NavigationRuntime } from "../../navigation/index.js";
import { ActionRunner } from "../../session/action-runner.js";
import { Vec3 } from "vec3";
import { craftingBot, tableOperations } from "../../test-support/crafting.js";
import { createFakeClock } from "../../test-support/fake-bot/index.js";
import { setHomePlot } from "../../test-support/home-plot.js";
import {
  beginCraftItem,
  createCraftItemAction,
  formatCraftItemResult,
  parseCraftItemRequest,
  craftItem,
} from "./index.js";
import { craftEvidenceSchema } from "./contract.js";

test("the craft evidence takes a tableWindow with or without it, and refuses a negative count", () => {
  const item = { item: "stone_pickaxe", requested: 2, gained: 2, usedForWorkstation: 0, inventoryBefore: 0, inventoryAfter: 2, confirmed: true };
  const base = { items: [item], completedSteps: 2 };
  assert.doesNotThrow(() => craftEvidenceSchema.parse(base));
  assert.doesNotThrow(() => craftEvidenceSchema.parse({ ...base, tableWindow: { opens: 0, waitTicksMax: 0 } }));
  assert.doesNotThrow(() => craftEvidenceSchema.parse({ ...base, tableWindow: { opens: 2, waitTicksMax: 20, timedOutAfterTicks: 400 } }));
  assert.throws(() => craftEvidenceSchema.parse({ ...base, tableWindow: { opens: -1, waitTicksMax: 0 } }));
});
const navigation = {} as NavigationRuntime;

test("a table standing at home that a temporary craft uses is reported as used where it stands, not as placed", async () => {
  const scene = craftingBot({ cobblestone: 3, stick: 2 }, false, [], { cells: { "4,64,0": "crafting_table" } });
  const { bot, counts, harness } = scene;
  setHomePlot(bot, new Vec3(1, 64, 0));
  bot.entity.position = new Vec3(3.5, 64, 0.5);
  const calls: string[] = [];
  const operations = { ...tableOperations(bot, harness.world, counts, calls), seeStanding: async () => true };
  const run = beginCraftItem(bot, navigation, { items: [{ itemName: "stone_pickaxe", count: 1 }], temporaryWorkstation: true }, () => {}, undefined, operations);

  const result = await run({ signal: new AbortController().signal });

  assert.equal(result.status, "succeeded", result.status === "succeeded" ? "" : result.error);
  assert.deepEqual(calls, [], "the standing table is used: nothing is placed or collected");
  assert.equal(result.workstation?.standing, true);
  assert.equal(result.craft.craftingTablePlaced, undefined, "a table never placed is not reported as placed");
  assert.doesNotMatch(formatCraftItemResult(result), /Placed a carried crafting table/);
  assert.match(formatCraftItemResult(result), /used where it stands at home/);
});

test("parses, normalizes, and combines a non-empty item batch", () => {
  assert.deepEqual(
    parseCraftItemRequest({
      items: [
        { item_name: " Minecraft:Stone Pickaxe ", count: 2 },
        { item_name: "stick" },
        { item_name: "stick", count: 3 },
      ],
    }),
    {
      items: [
        { itemName: "stone_pickaxe", count: 2 },
        { itemName: "stick", count: 4 },
      ],
    },
  );
  assert.throws(() => parseCraftItemRequest({ items: [] }));
  assert.throws(() => parseCraftItemRequest({ items: [{ item_name: "stick", count: 0 }] }));
  assert.throws(() => parseCraftItemRequest({ item_name: "stick", count: 1 }));
});

/** One shared plan per request, executed leaf-first, reporting only observed inventory gains. */
const completedBatches = [
  {
    name: "one target reached through its intermediate",
    carried: { oak_log: 1 },
    tableAvailable: false,
    items: [{ itemName: "stick", count: 4 }],
    craftCalls: ["oak_planks", "stick"],
    gains: [{ item: "stick", gained: 4 }],
  },
  {
    name: "two targets sharing one inventory plan",
    carried: { oak_log: 1 },
    tableAvailable: false,
    items: [
      { itemName: "stick", count: 4 },
      { itemName: "oak_button", count: 1 },
    ],
    craftCalls: ["oak_planks", "stick", "oak_button"],
    gains: [
      { item: "stick", gained: 4 },
      { item: "oak_button", gained: 1 },
    ],
  },
  {
    // A recipe batch may overshoot the request; the whole batch still confirms it.
    name: "a whole recipe batch larger than the request",
    carried: { oak_planks: 2 },
    tableAvailable: false,
    items: [{ itemName: "stick", count: 1 }],
    craftCalls: ["stick"],
    gains: [{ item: "stick", gained: 4 }],
  },
  {
    name: "a tool crafted recursively at a nearby table",
    carried: { oak_log: 1, cobblestone: 3 },
    tableAvailable: true,
    items: [{ itemName: "stone_pickaxe", count: 1 }],
    craftCalls: ["oak_planks", "stick", "stone_pickaxe"],
    gains: [{ item: "stone_pickaxe", gained: 1 }],
  },
] as const;

test("crafts each requested target and reports the gain actually observed in inventory", async () => {
  for (const row of completedBatches) {
    const { bot, craftCalls } = craftingBot({ ...row.carried }, row.tableAvailable);
    const result = await craftItem(bot, navigation, { items: [...row.items] }, {});

    assert.equal(result.status, "succeeded", row.name);
    assert.deepEqual(craftCalls, [...row.craftCalls], row.name);
    assert.deepEqual(
      result.craft.items.map(({ item, gained }) => ({ item, gained })),
      row.gains,
      row.name,
    );
    assert.equal(result.craft.completedSteps, row.craftCalls.length, row.name);
    assert.ok(
      result.craft.items.every(({ confirmed }) => confirmed),
      `${row.name}: every requested target is confirmed`,
    );
    assert.doesNotMatch(formatCraftItemResult(result), /not confirmed/, row.name);
    assert.match(formatCraftItemResult(result), /Selected recipe paths/, row.name);
  }
});

test("an unknown name is answered with the registry names close to it", async () => {
  const { bot, craftCalls } = craftingBot({ oak_planks: 2 }, false);
  const result = await craftItem(bot, navigation, { items: [{ itemName: "sticks", count: 4 }, { itemName: "gizmo_xyz", count: 1 }] }, {});
  assert.equal(result.status, "failed");
  assert.match(result.error ?? "", /^\[UNKNOWN_CRAFT_ITEMS\] Minecraft has no registry items named: sticks \(closest: stick\b[^)]*\), gizmo_xyz\.$/u);
  assert.deepEqual(craftCalls, []);
});

test("an unknown item that is a mob is answered with what the mob drops", async () => {
  const { bot, craftCalls } = craftingBot({}, false);
  const result = await craftItem(bot, navigation, { items: [{ itemName: "cow", count: 1 }] }, {});
  assert.equal(result.status, "failed");
  assert.match(result.error ?? "", /cow is a mob, not an item: alive: lead_animals or breed_animals with its food, use_on_animals; killed it drops beef, leather \(get_items beef hunts it\)/u);
  assert.deepEqual(craftCalls, []);
});

test("an item made in a furnace is refused with what it is smelted from", async () => {
  // Live 2026-10-10: Mira sent "craft cooked_beef" 18 times over six objectives, told only "no crafting recipe".
  const { bot, craftCalls } = craftingBot({ beef: 3 }, false);
  const result = await craftItem(bot, navigation, { items: [{ itemName: "cooked_beef", count: 3 }] }, {});
  assert.equal(result.status, "failed");
  assert.equal(result.error, "[ITEMS_NOT_CRAFTABLE] Minecraft has no crafting recipe for: cooked_beef. Smelted in a furnace instead: cooked_beef from beef.");
  assert.deepEqual(craftCalls, []);
});

/** A plan short of any leaf material is refused whole: nothing is consumed and nothing is crafted. */
const missingMaterialBatches = [
  {
    name: "one missing leaf across two targets",
    carried: { oak_log: 1 },
    items: [
      { itemName: "stick", count: 4 },
      { itemName: "crafting_table", count: 1 },
    ],
    requiredMaterials: [{ item: "oak_log", count: 2 }],
    carriedMaterials: [{ item: "oak_log", count: 1 }],
    missingMaterials: [{ item: "oak_log", count: 1 }],
    requiresCraftingTable: false,
    markdown: /Carried leaf materials reserved: oak_log ×1/,
    tree: /oak_log x1/,
  },
  {
    // Without a nearby table the plan must add the table's own materials.
    name: "the workstation's own materials",
    carried: { oak_log: 1, cobblestone: 3 },
    items: [{ itemName: "stone_pickaxe", count: 1 }],
    requiredMaterials: undefined,
    carriedMaterials: undefined,
    missingMaterials: undefined,
    requiresCraftingTable: true,
    markdown: undefined,
    tree: undefined,
  },
  {
    name: "the extra log a reserved plank, stick and tool batch still needs",
    carried: { oak_log: 10, cobblestone: 13 },
    items: [
      { itemName: "oak_planks", count: 32 },
      { itemName: "stick", count: 12 },
      { itemName: "stone_pickaxe", count: 1 },
      { itemName: "stone_axe", count: 1 },
    ],
    requiredMaterials: undefined,
    carriedMaterials: undefined,
    missingMaterials: [{ item: "oak_log", count: 1 }],
    requiresCraftingTable: true,
    markdown: undefined,
    tree: /crafting_table/,
  },
] as const;

test("reports the combined materials a batch is short of without consuming any ingredient", async () => {
  for (const row of missingMaterialBatches) {
    const { bot, craftCalls } = craftingBot({ ...row.carried });
    const result = await craftItem(bot, navigation, { items: [...row.items] }, {});

    assert.equal(result.status, "failed", row.name);
    assert.match("error" in result ? result.error : "", /CRAFT_MATERIALS_MISSING/, row.name);
    assert.deepEqual(craftCalls, [], `${row.name}: a refused plan crafts nothing`);
    assert.equal(result.craft.plan?.requiresCraftingTable, row.requiresCraftingTable, row.name);
    if (row.requiredMaterials) assert.deepEqual(result.craft.plan?.requiredMaterials, row.requiredMaterials, row.name);
    if (row.carriedMaterials) assert.deepEqual(result.craft.plan?.carriedMaterials, row.carriedMaterials, row.name);
    if (row.missingMaterials) assert.deepEqual(result.craft.plan?.missingMaterials, row.missingMaterials, row.name);
    if (row.tree) assert.match(result.craft.plan?.tree ?? "", row.tree, row.name);
    if (row.markdown) assert.match(formatCraftItemResult(result), row.markdown, row.name);
  }
});

test("temporary crafting requires a carried table even with a nearby table and bootstrap ingredients", async () => {
  const { bot, craftCalls } = craftingBot({ oak_log: 10, cobblestone: 3 }, true);
  const request = parseCraftItemRequest({ temporary_workstation: true, items: [{ item_name: "stone_pickaxe" }] });
  assert.equal(request.temporaryWorkstation, true);
  const result = await craftItem(bot, navigation, request, {});
  assert.equal(result.status, "failed");
  assert.match(result.error, /WORKSTATION_NOT_CARRIED.*crafting_table/);
  assert.deepEqual(craftCalls, []);
});

test("a temporary crafting table whose registry names a harvest tool is refused while none is carried", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _installed = clock.install();
  const { bot, craftCalls } = craftingBot({ crafting_table: 1, oak_log: 1, cobblestone: 3 }, false, [], { clock });
  // A copy of the registry: the minecraft-data object is shared by every test in the process.
  const { blocksByName, itemsByName } = bot.registry;
  const pickaxe = itemsByName.wooden_pickaxe!.id;
  Object.assign(bot, {
    registry: { ...bot.registry, blocksByName: { ...blocksByName, crafting_table: { ...blocksByName.crafting_table!, harvestTools: { [pickaxe]: true } } } },
  });
  const request = parseCraftItemRequest({ temporary_workstation: true, items: [{ item_name: "stone_pickaxe" }] });
  // The old code places the table and waits for the server on the fake clock: that wait ends the run in 2 s.
  const result = await clock.settle(craftItem(bot, navigation, request, {}), 2_000);
  assert.equal(result.status, "failed");
  assert.match(result.error, /WORKSTATION_NO_HARVEST_TOOL.*crafting_table.*wooden_pickaxe/);
  assert.deepEqual(craftCalls, []);
});

/** Batches that need no table, with the temporary workstation asked for (plan 2026-12-22-live-run5-fixes T4 cases 1, 3). */
const tablelessBatches = [
  { name: "no table carried: 4 planks make one", carried: { oak_planks: 4 }, item: { item_name: "crafting_table", count: 1 } },
  { name: "a carried table stays in the inventory, never placed", carried: { crafting_table: 1, oak_log: 1 }, item: { item_name: "oak_planks", count: 4 } },
] as const;

test("a batch that needs no table is crafted without one when a temporary workstation is asked for", async () => {
  // The old path refuses with no table carried, or places the carried one and waits for the server on the fake clock:
  // that wait ends the run in 2 s.
  const clock = createFakeClock({ mode: "mocked" });
  using _installed = clock.install();
  for (const row of tablelessBatches) {
    const { bot, counts, craftCalls } = craftingBot({ ...row.carried }, false, [], { clock });
    const request = parseCraftItemRequest({ temporary_workstation: true, items: [row.item] });
    const result = await clock.settle(beginCraftItem(bot, navigation, request, () => {})({ signal: new AbortController().signal }), 2_000);

    assert.equal(result.status, "succeeded", `${row.name}: ${result.status === "succeeded" ? "" : result.error}`);
    assert.deepEqual(craftCalls, [row.item.item_name], row.name);
    assert.equal(result.craft.items[0]!.gained, row.item.count, row.name);
    assert.equal(result.workstation, undefined, `${row.name}: no workstation is set up for a batch that needs none`);
    assert.equal(result.craft.craftingTablePlaced, undefined, row.name);
    assert.equal(counts.get(bot.registry.itemsByName.crafting_table!.id), 1, row.name);
  }
});

test("a batch that needs a table with one carried still sets it down and recovers it", async () => {
  // Plan 2026-12-22-live-run5-fixes T4 case 4: the table is needed by the pickaxe, so today's path is kept.
  const clock = createFakeClock({ mode: "mocked" });
  using _installed = clock.install();
  const { bot, counts, harness } = craftingBot({ crafting_table: 1, oak_planks: 6, cobblestone: 3 }, false, [], { clock });
  const calls: string[] = [];
  const operations = tableOperations(bot, harness.world, counts, calls);
  const request = parseCraftItemRequest({ temporary_workstation: true, items: [{ item_name: "crafting_table" }, { item_name: "stone_pickaxe" }] });
  const result = await clock.settle(beginCraftItem(bot, navigation, request, () => {}, undefined, operations)({ signal: new AbortController().signal }), 2_000);

  assert.equal(result.status, "succeeded", result.status === "succeeded" ? "" : result.error);
  assert.deepEqual(calls, ["place", "collect"], "the carried table is set down for the pickaxe and picked up after");
  assert.equal(result.workstation?.recovered, true);
  assert.deepEqual(result.craft.items.map(({ gained }) => gained), [1, 1]);
  assert.equal(counts.get(bot.registry.itemsByName.crafting_table!.id), 2, "the carried table and the crafted one");
  assert.equal(counts.get(bot.registry.itemsByName.stone_pickaxe!.id), 1);
});

test("a native crafting failure claims no output and still asks for the inventory window to close", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _installed = clock.install();
  const { bot } = craftingBot({ oak_log: 1 }, false, [], { clock });
  const closed: unknown[] = [];
  Object.assign(bot, {
    closeWindow: (window: unknown) => {
      closed.push(window);
    },
    craft: async () => {
      throw new Error("Server did not supply the expected crafting result");
    },
  });

  // "The server answered": the count that never comes is settled once the clock moves the world age 40 ticks past the
  // send (2 s), well inside the wall bound.
  const result = await clock.settle(craftItem(bot, navigation, { items: [{ itemName: "crafting_table", count: 1 }] }, {}), 2_000);

  assert.equal(result.status, "failed");
  assert.match(
    "error" in result ? result.error : "",
    /CRAFT_EXECUTION_FAILED.*Server did not supply the expected crafting result/,
  );
  assert.equal(result.craft.items[0].gained, 0);
  // These are close requests; server-side item return is asynchronous.
  assert.deepEqual(closed, [bot.inventory, bot.inventory]);
  assert.doesNotMatch("error" in result ? result.error : "", /cannot read/);

  // Live 2026-10-07 (NeoForge): carried modded items hid the crafting result; the failure names them.
  const listed = bot.inventory.items.bind(bot.inventory);
  Object.assign(bot.inventory, { items: () => [...listed(), { name: "unknown", count: 3 }] });
  const modded = await clock.settle(craftItem(bot, navigation, { items: [{ itemName: "crafting_table", count: 1 }] }, {}), 2_000);
  assert.match("error" in modded ? modded.error : "", /carries 3 item\(s\) this client cannot read \(named "unknown"\), a known cause of this: drop them \(drop_item unknown\), then craft again\.$/u);
});

test("caller cancellation stops a recursive plan between recipe effects", async () => {
  // With a temporary workstation asked for too: sticks need no table, so the answer is the same (plan
  // 2026-12-22-live-run5-fixes T4 case 6).
  for (const temporary_workstation of [false, true]) {
    const { bot } = craftingBot({ oak_log: 1 });
    const controller = new AbortController();
    const originalCraft = bot.craft.bind(bot);
    let calls = 0;
    bot.craft = async (...argumentsValue) => {
      await originalCraft(...argumentsValue);
      calls += 1;
      if (calls === 1) controller.abort(new Error("stop recursive crafting"));
    };

    const output = await new ActionRunner().run(
      createCraftItemAction(bot, navigation),
      { items: [{ item_name: "stick", count: 4 }], temporary_workstation },
      controller.signal,
    );

    assert.equal(output.result.status, "cancelled", `temporary_workstation ${temporary_workstation}`);
    assert.equal(calls, 1, `temporary_workstation ${temporary_workstation}`);
  }
});
