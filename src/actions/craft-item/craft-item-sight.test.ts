import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import type { Bot } from "mineflayer";
import type { NavigationRuntime } from "../../navigation/index.js";
import { craftingBot, opensTableWindowDuringCraft, reflexAfterCrafts, tableOperations } from "../../test-support/crafting.js";
import { createFakeClock, type FakeWorld } from "../../test-support/fake-bot/index.js";
import { setHomePlot } from "../../test-support/home-plot.js";
import { beginCraftItem, type CraftItemRequest } from "./index.js";

/** A walk the pathfinder cannot finish: the bot stays where it is. */
const stoppedWalk = { navigate: async () => ({ status: "stopped", reason: "no path", elapsedMs: 5 }) } as unknown as NavigationRuntime;
const failureTextOf = (result: { status: string; error?: string }) => `got ${result.status}: ${result.error ?? ""}`;

const PICKAXE: CraftItemRequest = { items: [{ itemName: "stone_pickaxe", count: 1 }] };

/** A closed stone house x -2..2, z 0..4: walls, floor at y 61 and roof at y 65; its inside is x -1..1, z 1..3. */
function closedHouse(): Record<string, string> {
  const cells: Record<string, string> = {};
  for (let x = -2; x <= 2; x += 1) {
    for (let z = 0; z <= 4; z += 1) {
      cells[`${x},61,${z}`] = "stone";
      cells[`${x},65,${z}`] = "stone";
      if (x === -2 || x === 2 || z === 0 || z === 4) for (const y of [62, 63, 64]) cells[`${x},${y},${z}`] = "stone";
    }
  }
  return cells;
}

const INSIDE_THE_HOUSE = new Vec3(0.5, 62, 2.5);

/**
 * The bot sets its table down inside the closed house, in sight, and is outside the wall when the server answers (pushed or
 * fled). Holds whatever cell the placement rule picks.
 */
function outsideOnceTheTableIsPlaced({ bot, harness }: Pick<ReturnType<typeof craftingBot>, "bot" | "harness">): void {
  bot.entity.position = INSIDE_THE_HOUSE.clone();
  harness.server.onPacket("block_place", () => {
    bot.entity.position = new Vec3(3.5, 62, 2.5);
  });
}

const throwingWalk = {
  navigate: async () => {
    throw new Error("no route to the table");
  },
} as unknown as NavigationRuntime;

// Each walk that does not get the bot in sight is refused with the sight text; a placed table is reported and kept.
// The placement and the next craft wait on the server: the stopped walk runs in both modes at both rates.
const STOPPED_WALK_CASES = [false, true].flatMap((temporaryWorkstation) =>
  [20, 10].map((ticksPerSecond) => ({ name: "a stopped walk", walk: stoppedWalk, words: /\[CRAFTING_TABLE_NOT_IN_SIGHT\]/, temporaryWorkstation, ticksPerSecond })),
);
for (const { name, walk, words, temporaryWorkstation, ticksPerSecond } of [
  ...STOPPED_WALK_CASES,
  // A walk that throws reads the same in either mode and at either rate.
  { name: "a walk that throws", walk: throwingWalk, words: /\[CRAFTING_TABLE_NOT_IN_SIGHT\].*no route to the table/, temporaryWorkstation: false, ticksPerSecond: 20 },
]) {
  const mode = temporaryWorkstation ? "temporary workstation" : "no workstation call";
  test(`a craft whose placed table is behind a wall is refused, not crafted through it (${mode}, ${name}, ${ticksPerSecond} tps)`, async () => {
    const clock = createFakeClock({ mode: "mocked" });
    using _installed = clock.install();
    const scene = craftingBot({ crafting_table: 1, stick: 2, cobblestone: 3 }, false, [], {
      clock,
      groundY: null,
      cells: closedHouse(),
      server: { ticksPerSecond },
    });
    const { bot, craftCalls } = scene;
    outsideOnceTheTableIsPlaced(scene);

    const run = beginCraftItem(bot, walk, { ...PICKAXE, temporaryWorkstation }, () => {});
    const result = await clock.settle(run({ signal: new AbortController().signal }), 60_000);

    assert.equal(result.status, "failed", failureTextOf(result));
    assert.match(String(result.error), words);
    assert.deepEqual(craftCalls, [], "no recipe ran on a table the bot does not see");
    if (temporaryWorkstation) return;
    // The table this call set down is named in the refusal and reported, so the next step can be taken from the answer.
    const placed = result.craft?.craftingTablePlaced;
    assert.ok(placed, "the table this call placed is reported");
    assert.match(String(result.error), new RegExp(`\\(${placed.x}, ${placed.y}, ${placed.z}\\)`));
    // The table stands after the refusal: the next craft from inside uses it and places none.
    assert.equal(bot.blockAt(new Vec3(placed.x, placed.y, placed.z))?.name, "crafting_table", "the table stands after the refusal");
    bot.entity.position = INSIDE_THE_HOUSE.clone();
    const next = await clock.settle(beginCraftItem(bot, stoppedWalk, PICKAXE, () => {})({ signal: new AbortController().signal }), 60_000);
    assert.equal(next.status, "succeeded", failureTextOf(next));
    assert.deepEqual(craftCalls, ["stone_pickaxe"], "one craft, on the table the first request left inside the house");
    assert.equal(next.craft?.craftingTablePlaced, undefined, "the second request places no table: it uses the one kept");
  });
}

test("a 2 x 2 craft left to a resumed temporary-workstation call is not refused for a table it does not use", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _installed = clock.install();
  // The pickaxe needs the table, so it is set down inside the closed house; the planks of the same batch need none.
  const { bot, craftCalls } = craftingBot({ crafting_table: 1, stick: 2, cobblestone: 3, oak_log: 1 }, false, [], { clock, groundY: null, cells: closedHouse() });
  setHomePlot(bot, new Vec3(0, 62, 0));
  bot.entity.position = INSIDE_THE_HOUSE.clone();
  opensTableWindowDuringCraft(bot);
  const [first] = reflexAfterCrafts(bot, [1]);
  const request: CraftItemRequest = { items: [{ itemName: "stone_pickaxe", count: 1 }, { itemName: "oak_planks", count: 4 }], temporaryWorkstation: true };
  const run = beginCraftItem(bot, stoppedWalk, request, () => {});
  await assert.rejects(clock.settle(run(first!), 60_000), /reflex took the body/);

  bot.entity.position = new Vec3(3.5, 62, 2.5); // the reflex left the bot outside the wall
  const result = await clock.settle(run({ signal: new AbortController().signal }), 60_000);

  assert.equal(result.status, "succeeded", failureTextOf(result));
  assert.deepEqual(craftCalls, ["stone_pickaxe", "oak_planks"], "the recipe left needs no table, so the walk to the set one is not made");
});

for (const ticksPerSecond of [20, 10] as const) {
  test(`an abort raised while the walk to a placed table runs ends the craft: nothing is crafted, the next attempt crafts on that table (${ticksPerSecond} tps)`, async () => {
    const clock = createFakeClock({ mode: "mocked" });
    using _installed = clock.install();
    const scene = craftingBot({ crafting_table: 1, stick: 2, cobblestone: 3 }, false, [], {
      clock,
      groundY: null,
      cells: closedHouse(),
      server: { ticksPerSecond },
    });
    const { bot, craftCalls } = scene;
    outsideOnceTheTableIsPlaced(scene);
    const controller = new AbortController();
    const aborting = {
      navigate: async () => {
        controller.abort(new Error("reflex took the body"));
        throw new Error("walk interrupted");
      },
    } as unknown as NavigationRuntime;

    const run = beginCraftItem(bot, aborting, PICKAXE, () => {});
    await assert.rejects(clock.settle(run({ signal: controller.signal }), 60_000), /reflex took the body/);
    assert.deepEqual(craftCalls, []);

    // The reflex is over: back inside, the resumed attempt crafts on the table it left and places none.
    bot.entity.position = INSIDE_THE_HOUSE.clone();
    const resumed = await clock.settle(run({ signal: new AbortController().signal }), 60_000);
    assert.equal(resumed.status, "succeeded", failureTextOf(resumed));
    assert.deepEqual(craftCalls, ["stone_pickaxe"]);
    assert.equal(bot.findBlocks({ matching: bot.registry.blocksByName.crafting_table!.id, maxDistance: 8 }).length, 1);
  });
}

for (const ticksPerSecond of [20, 10] as const) {
  test(`a temporary table walled off after a reflex is not used by the resumed attempt; it stays reported and the next craft uses it (${ticksPerSecond} tps)`, async () => {
    const clock = createFakeClock({ mode: "mocked" });
    using _installed = clock.install();
    const scene = craftingBot({ crafting_table: 1, cobblestone: 6, stick: 4 }, false, [], { clock, server: { ticksPerSecond } });
    const { bot, counts, harness, craftCalls } = scene;
    const calls: string[] = [];
    const operations = tableOperations(bot, harness.world, counts, calls);
    setHomePlot(bot, new Vec3(1, 64, 0));
    bot.entity.position = new Vec3(3.5, 64, 0.5);
    opensTableWindowDuringCraft(bot);
    const [first] = reflexAfterCrafts(bot, [1]);
    const run = beginCraftItem(
      bot,
      stoppedWalk,
      { items: [{ itemName: "stone_pickaxe", count: 2 }], temporaryWorkstation: true },
      () => {},
      undefined,
      operations,
    );
    await assert.rejects(run(first!), /reflex took the body/);

    // The table the first attempt used stands at its cell; a wall now hides it from the bot's place.
    for (const y of [64, 65]) for (let z = -1; z <= 1; z += 1) harness.world.setCell(new Vec3(2, y, z), "stone");
    const result = await clock.settle(run({ signal: new AbortController().signal }), 10_000);
    // The first attempt's pickaxe is already gained, so the refusal is a partial result, not a failure (failureAfterEarlierCrafts).
    assert.equal(result.status, "partial", result.status === "partial" ? "" : `got ${result.status}`);
    assert.match(String(result.error), /\[CRAFTING_TABLE_NOT_IN_SIGHT\]/);
    assert.deepEqual(craftCalls, ["stone_pickaxe"], "only the first attempt's craft ran");
    assert.deepEqual(result.workstation, { block: "crafting_table", position: { x: 1, y: 64, z: 0 }, recovered: false, keptAtHome: true });

    // From the table's side of the wall, the next craft uses that table and places none.
    bot.entity.position = new Vec3(0.5, 64, 0.5);
    const next = await clock.settle(beginCraftItem(bot, stoppedWalk, PICKAXE, () => {})({ signal: new AbortController().signal }), 10_000);
    assert.equal(next.status, "succeeded", next.status === "succeeded" ? "" : next.error);
    assert.deepEqual(craftCalls, ["stone_pickaxe", "stone_pickaxe"]);
    assert.equal(next.craft?.craftingTablePlaced, undefined);
    assert.deepEqual(calls, ["place"], "one table was set down, by the first attempt");
  });
}

/** The table's cell as a refusal names it. */
const cellText = ({ x, y, z }: { x: number; y: number; z: number }) => `\\(${x}, ${y}, ${z}\\)`;

// The table a first attempt set down, met again from far off by the resumed one: each way the walk back ends has its own
// text. The walks are the arrange (no server wait after the placement), so one rate.
const NEAR_AGAIN = new Vec3(3.5, 64, 0.5);
for (const row of [
  {
    outcome: "the route stops short",
    walk: () => ({ status: "stopped", reason: "no path", elapsedMs: 5 }),
    words: (cell: string) => `The walk to a place that sees the crafting table at ${cell} did not get there \\(.*no path`,
  },
  {
    outcome: "the table is gone when the bot arrives",
    walk: (bot: Bot, world: FakeWorld, table: Vec3) => {
      bot.entity.position = NEAR_AGAIN.clone();
      world.setCell(table, "air");
      return { status: "completed", elapsedMs: 5 };
    },
    words: (cell: string) => `No crafting table is at ${cell}`,
  },
  {
    outcome: "the table's chunk is not loaded when the bot arrives",
    walk: (bot: Bot, world: FakeWorld, table: Vec3) => {
      bot.entity.position = NEAR_AGAIN.clone();
      world.setCell(table, "void");
      return { status: "completed", elapsedMs: 5 };
    },
    words: (cell: string) => `The walk to a place that sees the crafting table at ${cell} did not get there \\(the table's chunk is not loaded\\)`,
  },
]) {
  test(`a resumed craft whose walk back to the placed table fails says why, crafts nothing and reports the table: ${row.outcome}`, async () => {
    const clock = createFakeClock({ mode: "mocked" });
    using _installed = clock.install();
    const { bot, harness, craftCalls } = craftingBot({ crafting_table: 1, cobblestone: 6, stick: 4 }, false, [], { clock });
    bot.entity.position = NEAR_AGAIN.clone();
    opensTableWindowDuringCraft(bot);
    const [first] = reflexAfterCrafts(bot, [1]);
    let table = new Vec3(0, 0, 0);
    const walkBack = { navigate: async () => row.walk(bot, harness.world, table) } as unknown as NavigationRuntime;
    const run = beginCraftItem(bot, walkBack, { items: [{ itemName: "stone_pickaxe", count: 2 }] }, () => {});
    await assert.rejects(clock.settle(run(first!), 10_000), /reflex took the body/);
    const [placedAt] = bot.findBlocks({ matching: bot.registry.blocksByName.crafting_table!.id, maxDistance: 8 });
    assert.ok(placedAt, "the first attempt set its table down");
    table = placedAt;

    bot.entity.position = new Vec3(30.5, 64, 0.5);
    const result = await clock.settle(run({ signal: new AbortController().signal }), 10_000);

    assert.equal(result.status, "partial", result.status === "partial" ? "" : `got ${result.status}`);
    assert.match(String(result.error), new RegExp(`\\[CRAFTING_TABLE_NOT_IN_SIGHT\\] ${row.words(cellText(table))}`));
    assert.deepEqual(craftCalls, ["stone_pickaxe"], "only the first attempt's craft ran");
    assert.deepEqual(result.craft?.craftingTablePlaced, { x: table.x, y: table.y, z: table.z });
  });
}
