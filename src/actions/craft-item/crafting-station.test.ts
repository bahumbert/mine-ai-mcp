import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import type { Goal, NavigationRuntime } from "../../navigation/index.js";
import { craftingBot } from "../../test-support/crafting.js";
import { type FakeClock, createFakeClock } from "../../test-support/fake-bot/index.js";
import { setHomePlot } from "../../test-support/home-plot.js";
import { observation } from "../../test-support/navigation.js";
import type { WorldBlock } from "../../world/placement.js";
import { placeCarriedBlockNearby } from "../../world/index.js";
import { protectedRegion } from "../../test-support/protected-region.js";
import { setProtectedRegionsProvider } from "../../world/protected-regions.js";
import { craftItemOutcomes } from "./contract.js";
import { placedTableAt, prepareCraftingStation, reachCraftingTable, startTableHold } from "./crafting-station.js";
import { recordPlacementSent } from "../../world/own-placement.js";

const position = new Vec3(3, 64, 1);
const table = { name: "crafting_table", position } as WorldBlock;

function stationFixture(carried: Record<string, number>, clock?: FakeClock, cells?: Record<string, string>) {
  const fixture = craftingBot(carried, false, [], { clock, cells });
  const id = fixture.bot.registry.itemsByName.crafting_table!.id;
  const placed: string[] = [];
  const place: typeof placeCarriedBlockNearby = async (_bot, _name, options) => {
    placed.push("place");
    options?.onPlacementSent?.([position]); // the real placement calls it right before the packet
    fixture.counts.set(id, (fixture.counts.get(id) ?? 0) - 1);
    return { kind: "placed" as const, position, block: table };
  };
  const hold = startTableHold();
  return { ...fixture, placed, place, hold };
}

const noItems = [] as const;

test("a table this request set down earlier is used again, never a second one placed", async () => {
  const f = stationFixture({ crafting_table: 1 });
  Object.assign(f.bot, { blockAt: () => table });
  recordPlacementSent(f.hold.own, [position], f.bot.time.age);

  const station = await prepareCraftingStation(f.bot, noItems, true, { hold: f.hold, place: f.place });

  assert.equal(station.kind, "ready");
  assert.equal(station.kind === "ready" ? station.craftingTable : null, table);
  assert.deepEqual(f.placed, []);
});

test("a table broken between attempts is replaced by the carried one, and the new place is kept", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _installed = clock.install();
  const f = stationFixture({ crafting_table: 1 }, clock);
  Object.assign(f.bot, { blockAt: () => ({ name: "air", position }) as WorldBlock });
  recordPlacementSent(f.hold.own, [new Vec3(9, 64, 9)], f.bot.time.age);

  // "The server answered": "gone" is its answer once the clock moved the world age 40 ticks (2 s) past the send.
  const station = await clock.settle(prepareCraftingStation(f.bot, noItems, true, { hold: f.hold, place: f.place }), 2_000);

  assert.equal(station.kind, "ready");
  assert.deepEqual(f.placed, ["place"]);
  assert.deepEqual(placedTableAt(f.hold), { x: 3, y: 64, z: 1 });
  assert.equal(f.hold.usedCarried, 1);
});

test("a fresh request with no table in reach places the carried one and keeps where", async () => {
  const f = stationFixture({ crafting_table: 1 });

  await prepareCraftingStation(f.bot, noItems, true, { hold: f.hold, place: f.place });

  assert.deepEqual(placedTableAt(f.hold), { x: 3, y: 64, z: 1 });
  assert.equal(f.hold.usedCarried, 1);
});

test("a table beyond reach is walked back to, and one in reach is not", async () => {
  const walks: string[] = [];
  const walkGoals: string[] = [];
  const { bot } = craftingBot({}, false, [], { cells: { "3,64,1": "crafting_table" } });
  const walking = {
    navigate: async ({ goal }: { goal: Goal }) => {
      walks.push("walk");
      const resolved = goal.resolve(observation());
      walkGoals.push(resolved.kind === "active" ? resolved.revision : resolved.kind);
      // The walk ends near the table, where it is in sight.
      bot.entity.position = new Vec3(0.5, 64, 0.5);
      return { status: "completed", elapsedMs: 0 };
    },
  } as unknown as NavigationRuntime;

  bot.entity.position = new Vec3(0.5, 64, 0.5);
  const near = await reachCraftingTable(bot, walking, table, undefined);
  assert.equal(near.kind, "in_sight");
  assert.deepEqual(walks, [], "3 blocks away and in sight: no walk");

  bot.entity.position = new Vec3(30.5, 64, 0.5);
  const far = await reachCraftingTable(bot, walking, table, undefined);
  assert.equal(far.kind, "in_sight");
  assert.deepEqual(walks, ["walk"], "30 blocks away: one walk brings it in sight");
  // A far table's first walk is the near one (`approachInSight`); the sight walk is the walled case below.
  assert.deepEqual(walkGoals, ["near:3,64,1:2"], "30 blocks away: the walk first goes near the table");
});

/** A table at 3,64,1 with a stone wall between it and the bot's usual place at 0,64,0. */
function walledTable(): Record<string, string> {
  const cells: Record<string, string> = { "3,64,1": "crafting_table" };
  for (let z = -1; z <= 3; z += 1) for (const y of [64, 65]) cells[`2,${y},${z}`] = "stone";
  return cells;
}

test("a table in reach behind a wall: the walk asked for is the block-in-sight goal of that table", async () => {
  const goals: string[] = [];
  const { bot } = craftingBot({}, false, [], { cells: walledTable() });
  bot.entity.position = new Vec3(0.5, 64, 0.5);
  const walking = {
    navigate: async ({ goal }: { goal: Goal }) => {
      const resolved = goal.resolve(observation());
      goals.push(resolved.kind === "active" ? resolved.revision : resolved.kind);
      bot.entity.position = new Vec3(5.5, 64, 1.5); // east of the table, with no wall between
      return { status: "completed", elapsedMs: 0 };
    },
  } as unknown as NavigationRuntime;

  const found = await reachCraftingTable(bot, walking, table, undefined);

  assert.equal(found.kind, "in_sight");
  assert.deepEqual(goals, ["block-in-sight:3,64,1:4.5"], "one sight walk to a place that sees the table, with the sight reach");
});

// A table in reach that only a wall hides: it is walked to once when a walk is offered; the carried table is placed when
// the walk does not see it, or when no walk is offered at all (an unseen table is then not used).
for (const row of [
  { name: "the walk to it sees it", walked: true },
  { name: "the walk to it fails", walked: false },
  { name: "no walk is offered", walked: undefined },
]) {
  test(`a table in reach seen only through a wall, ${row.name}`, async () => {
    const f = stationFixture({ crafting_table: 1 }, undefined, walledTable());
    f.bot.entity.position = new Vec3(0.5, 64, 0.5);
    const asked: Vec3[] = [];
    const walk = row.walked === undefined ? {} : {
      approach: async (found: WorldBlock) => {
        asked.push(found.position);
        return row.walked!;
      },
    };

    const station = await prepareCraftingStation(f.bot, noItems, true, { hold: f.hold, place: f.place, ...walk });

    assert.equal(station.kind, "ready");
    if (row.walked === undefined) {
      assert.deepEqual(asked, []);
      assert.deepEqual(f.placed, ["place"], "an unseen table is not used without a walk: the carried one is placed");
      return;
    }
    assert.deepEqual(asked, [position], "the table in reach is walked to once, since no clear line reaches it");
    assert.deepEqual(f.placed, row.walked ? [] : ["place"], row.walked ? "the walk reached it: no table is placed" : "the walk failed: the carried table is placed");
    if (!row.walked) assert.deepEqual(placedTableAt(f.hold), { x: 3, y: 64, z: 1 });
  });
}

test("an abort after the table landed but before the placement answered: the next attempt uses that table", async () => {
  const f = stationFixture({ crafting_table: 1 });
  const controller = new AbortController();
  const cutOff: typeof placeCarriedBlockNearby = async (_bot, _name, options) => {
    f.placed.push("place");
    options?.onPlacementSent?.([position]);
    Object.assign(f.bot, { blockAt: () => table });
    controller.abort(new Error("reflex during the placement"));
    throw controller.signal.reason;
  };
  await assert.rejects(
    prepareCraftingStation(f.bot, noItems, true, { hold: f.hold, signal: controller.signal, place: cutOff }),
    /reflex during the placement/,
  );
  assert.deepEqual(placedTableAt(f.hold), { x: 3, y: 64, z: 1 }, "recorded at the send, before the place call could throw");

  const station = await prepareCraftingStation(f.bot, noItems, true, { hold: f.hold, place: f.place });

  assert.equal(station.kind === "ready" ? station.craftingTable : null, table);
  assert.deepEqual(f.placed, ["place"], "no second placement");
});

test("an abort before the table landed: the next attempt finds the cell empty and places the carried one", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _installed = clock.install();
  const f = stationFixture({ crafting_table: 1 }, clock);
  const controller = new AbortController();
  Object.assign(f.bot, { blockAt: () => ({ name: "air", position }) as WorldBlock });
  const cutOff: typeof placeCarriedBlockNearby = async (_bot, _name, options) => {
    options?.onPlacementSent?.([position]);
    controller.abort(new Error("reflex during the placement"));
    throw controller.signal.reason;
  };
  await assert.rejects(
    prepareCraftingStation(f.bot, noItems, true, { hold: f.hold, signal: controller.signal, place: cutOff }),
    /reflex during the placement/,
  );

  // "The server answered": the empty cell is its answer once the clock moved the world age 40 ticks (2 s) past the send.
  const station = await clock.settle(prepareCraftingStation(f.bot, noItems, true, { hold: f.hold, place: f.place }), 2_000);

  assert.equal(station.kind, "ready");
  assert.deepEqual(f.placed, ["place"]);
});

/** A fixture whose bot stands at `at` inside its own home plot (centre 1, 64, 0: x -9..11, z -10..10), with `cells` in the world. */
function homeStationFixture(carried: Record<string, number>, at: Vec3, cells?: Record<string, string>) {
  const f = stationFixture(carried, undefined, cells);
  f.bot.entity.position = at;
  setHomePlot(f.bot, new Vec3(1, 64, 0));
  return f;
}

const homeTable = new Vec3(5, 64, 0);

test("8 blocks from the table left at home, the craft walks to it and places none", async () => {
  const f = homeStationFixture({ crafting_table: 1 }, new Vec3(-3.5, 64, 0.5), { "5,64,0": "crafting_table" });
  const asked: Vec3[] = [];
  const approach = async (found: WorldBlock) => {
    asked.push(found.position);
    return true;
  };

  const station = await prepareCraftingStation(f.bot, noItems, true, { hold: f.hold, place: f.place, approach });

  assert.equal(station.kind, "ready");
  assert.deepEqual(station.kind === "ready" ? station.craftingTable?.position : null, homeTable, "the craft uses the table left at home");
  assert.deepEqual(asked, [homeTable], "the walk goes to that table, 8.5 blocks away, and no other");
  assert.deepEqual(f.placed, [], "no table is placed");
});

test("no station on the home plot: a table is placed as today, no walk is made", async () => {
  const f = homeStationFixture({ crafting_table: 1 }, new Vec3(-3.5, 64, 0.5));
  const asked: Vec3[] = [];
  const approach = async (found: WorldBlock) => {
    asked.push(found.position);
    return true;
  };

  const station = await prepareCraftingStation(f.bot, noItems, true, { hold: f.hold, place: f.place, approach });

  assert.equal(station.kind, "ready");
  assert.deepEqual(asked, []);
  assert.deepEqual(f.placed, ["place"]);
});

test("a bot away from home is not walked to the table left at home: it is told what to fetch, as today", async () => {
  const f = homeStationFixture({}, new Vec3(30.5, 64, 0.5), { "5,64,0": "crafting_table" });
  const asked: Vec3[] = [];
  const approach = async (found: WorldBlock) => {
    asked.push(found.position);
    return true;
  };

  const station = await prepareCraftingStation(f.bot, noItems, true, { hold: f.hold, place: f.place, approach });

  assert.equal(station.kind, "plan_failed");
  assert.deepEqual(asked, []);
});

test("two tables in reach behind a wall: the walk to the nearest does not see it, the next one is walked to and used", async () => {
  const f = stationFixture({ crafting_table: 1 }, undefined, { ...walledTable(), "4,64,1": "crafting_table" });
  f.bot.entity.position = new Vec3(0.5, 64, 0.5);
  const asked: Vec3[] = [];
  const approach = async (found: WorldBlock) => {
    asked.push(found.position);
    return found.position.x === 4;
  };

  const station = await prepareCraftingStation(f.bot, noItems, true, { hold: f.hold, place: f.place, approach });

  assert.equal(station.kind, "ready");
  assert.deepEqual(station.kind === "ready" ? station.craftingTable?.position : null, new Vec3(4, 64, 1));
  assert.deepEqual(asked, [position, new Vec3(4, 64, 1)], "nearest first: the walk to (3, 64, 1) did not see it, so the next is asked");
  assert.deepEqual(f.placed, [], "no table is placed: one in reach is used");
});

test("two tables left at home, the walk sees only the farther: that one is used, none is placed", async () => {
  const f = homeStationFixture({ crafting_table: 1 }, new Vec3(-3.5, 64, 0.5), { "5,64,0": "crafting_table", "5,64,2": "crafting_table" });
  const asked: Vec3[] = [];
  const approach = async (found: WorldBlock) => {
    asked.push(found.position);
    return found.position.z === 2;
  };

  const station = await prepareCraftingStation(f.bot, noItems, true, { hold: f.hold, place: f.place, approach });

  assert.equal(station.kind, "ready");
  assert.deepEqual(station.kind === "ready" ? station.craftingTable?.position : null, new Vec3(5, 64, 2));
  assert.deepEqual(asked, [new Vec3(5, 64, 0), new Vec3(5, 64, 2)], "nearest first; the walk to the nearer did not see it");
  assert.deepEqual(f.placed, [], "no table is placed");
});

test("two tables left at home that no walk sees: the carried one is placed, and both were walked to first", async () => {
  const f = homeStationFixture({ crafting_table: 1 }, new Vec3(-3.5, 64, 0.5), { "5,64,0": "crafting_table", "5,64,2": "crafting_table" });
  const asked: Vec3[] = [];
  const approach = async (found: WorldBlock) => {
    asked.push(found.position);
    return false;
  };

  const station = await prepareCraftingStation(f.bot, noItems, true, { hold: f.hold, place: f.place, approach });

  assert.equal(station.kind, "ready");
  assert.deepEqual(asked, [new Vec3(5, 64, 0), new Vec3(5, 64, 2)]);
  assert.deepEqual(f.placed, ["place"], "the carried table is placed when no walk sees the ones left at home");
  assert.deepEqual(placedTableAt(f.hold), { x: 3, y: 64, z: 1 }, "the placed table is the carried one, not one of those left");
});

/** A table in reach at -1,64,0 that a wall at x -2 hides from the bot at -3.5, and the home table at 5,64,0 (8.5 blocks away). */
const nearWalledTable = new Vec3(-1, 64, 0);
function walledNearTableCells(): Record<string, string> {
  const cells: Record<string, string> = { "-1,64,0": "crafting_table", "5,64,0": "crafting_table" };
  for (let z = -1; z <= 1; z += 1) for (const y of [64, 65]) cells[`-2,${y},${z}`] = "stone";
  return cells;
}

// A walled-off table in reach does not mask the home table: both are walked to, nearest first, and each is asked once.
const walledInReachAndHome = [
  { name: "a walled-off table in reach does not mask the seen home table: the home table is used, none is placed", homeInSight: true, placed: [] as string[] },
  { name: "a walled-off table in reach and a walled-off home table: the carried one is placed, and both were walked to first", homeInSight: false, placed: ["place"] },
];
for (const row of walledInReachAndHome) {
  test(row.name, async () => {
    const f = homeStationFixture({ crafting_table: 1 }, new Vec3(-3.5, 64, 0.5), walledNearTableCells());
    const asked: Vec3[] = [];
    const approach = async (found: WorldBlock) => {
      asked.push(found.position);
      return row.homeInSight && found.position.x === 5;
    };

    const station = await prepareCraftingStation(f.bot, noItems, true, { hold: f.hold, place: f.place, approach });

    assert.equal(station.kind, "ready");
    if (row.homeInSight) {
      assert.deepEqual(station.kind === "ready" ? station.craftingTable?.position : null, homeTable, "the craft uses the home table");
    }
    assert.deepEqual(asked, [nearWalledTable, homeTable], "the walled table in reach is walked to first, then the home table; the table in reach is not asked twice");
    assert.deepEqual(f.placed, row.placed);
  });
}

test("a table in reach seen from here is used, and no home table is walked to", async () => {
  const f = homeStationFixture({ crafting_table: 1 }, new Vec3(-3.5, 64, 0.5), { "-1,64,0": "crafting_table", "5,64,0": "crafting_table" });
  const asked: Vec3[] = [];
  const approach = async (found: WorldBlock) => {
    asked.push(found.position);
    return true;
  };

  const station = await prepareCraftingStation(f.bot, noItems, true, { hold: f.hold, place: f.place, approach });

  assert.deepEqual(station.kind === "ready" ? station.craftingTable?.position : null, nearWalledTable, "the seen table in reach is used, as today");
  assert.deepEqual(asked, [], "no walk: the table in reach is seen, and the home table is not needed");
  assert.deepEqual(f.placed, []);
});

test("no table in reach, seen or walkable, and the carried one cannot be placed: the refusal states the sight rule and the 4.5-block reach", async () => {
  const f = stationFixture({ crafting_table: 1 });
  const noPlace = (async () => ({ kind: "failed", error: "no free cell" })) as unknown as typeof placeCarriedBlockNearby;

  const station = await prepareCraftingStation(f.bot, noItems, true, { hold: f.hold, place: noPlace });

  assert.equal(station.kind, "failed");
  assert.match(station.kind === "failed" ? station.error : "", /\[CRAFTING_TABLE_REQUIRED\][\s\S]*4\.5 blocks[\s\S]*clear line from the eye/);
});

test("a table made for the batch is reported as crafted and counted as put down, so a table target is not under-credited", async () => {
  const f = stationFixture({ oak_planks: 4 });
  const crafted: Array<{ id: number; count: number }> = [];

  const station = await prepareCraftingStation(f.bot, noItems, true, {
    hold: f.hold,
    place: f.place,
    onCrafted: ({ id, count }) => crafted.push({ id, count }),
  });

  assert.equal(station.kind, "ready");
  assert.deepEqual(crafted, [{ id: f.bot.registry.itemsByName.crafting_table!.id, count: 1 }]);
  assert.equal(f.hold.usedCarried, 1, "the table it made and set down is spent: it is no gain for a table target");
});

test("a table a reflex set down in the chosen cell before the send is not ours", async () => {
  const f = stationFixture({ crafting_table: 1 });
  const controller = new AbortController();
  // Cut during the equip: the cell was chosen, nothing was sent, then a reflex puts a table in that very cell.
  const cutBeforeSend: typeof placeCarriedBlockNearby = async () => {
    controller.abort(new Error("reflex during the equip"));
    throw controller.signal.reason;
  };
  await assert.rejects(
    prepareCraftingStation(f.bot, noItems, true, { hold: f.hold, signal: controller.signal, place: cutBeforeSend }),
    /reflex during the equip/,
  );
  Object.assign(f.bot, { blockAt: () => table });
  assert.equal(placedTableAt(f.hold), undefined, "nothing was sent, so nothing is recorded");

  const station = await prepareCraftingStation(f.bot, noItems, true, { hold: f.hold, place: f.place });

  assert.equal(station.kind, "ready");
  assert.deepEqual(f.placed, ["place"], "the request placed its own table instead of taking the reflex's for it");
  assert.equal(f.hold.usedCarried, 1);
});

test("a table placed by this request in a chunk that is no longer loaded fails naming the cell, with no second table", async () => {
  const f = stationFixture({ crafting_table: 1 });
  recordPlacementSent(f.hold.own, [position], f.bot.time.age);
  Object.assign(f.bot, { blockAt: () => null });

  const station = await prepareCraftingStation(f.bot, noItems, true, { hold: f.hold, place: f.place });

  assert.equal(station.kind, "failed");
  assert.match(station.kind === "failed" ? station.error : "", /\(3, 64, 1\).*not loaded.*go back near/su);
  assert.deepEqual(f.placed, []);
});

test("two craft requests on two bots keep their own table cells", async () => {
  const first = stationFixture({ crafting_table: 1 });
  const second = stationFixture({ crafting_table: 1 });
  recordPlacementSent(first.hold.own, [position], first.bot.time.age);
  Object.assign(first.bot, { blockAt: () => table });

  // The second bot sent no placement before, so it waits for no server answer: no clock to drive.
  const firstStation = await prepareCraftingStation(first.bot, noItems, true, { hold: first.hold, place: first.place });
  const secondStation = await prepareCraftingStation(second.bot, noItems, true, { hold: second.hold, place: second.place });

  assert.equal(firstStation.kind, "ready");
  assert.equal(secondStation.kind, "ready");
  assert.deepEqual([first.placed, second.placed], [[], ["place"]], "the first bot reuses its table, the second places its own");
});

test("a table with no cell but inside another player's area tells the model whose area and the way out", async () => {
  const f = stationFixture({ crafting_table: 1 });
  const place: typeof placeCarriedBlockNearby = async () => ({ kind: "no_cell", foreignArea: "inside Finn's protected area 'Finn_Perimeter': go 9 blocks west to its edge first" });

  const station = await prepareCraftingStation(f.bot, noItems, true, { hold: f.hold, place });

  assert.equal(station.kind, "failed");
  assert.match(station.kind === "failed" ? station.error : "", /CRAFTING_TABLE_REQUIRED.*inside Finn's protected area 'Finn_Perimeter': go 9 blocks west to its edge first/u);
});

test("a carried table with no free cell in sight says how to open one, and stays carried (plan 2026-12-23-r62-fixes D1)", async () => {
  const f = stationFixture({ crafting_table: 1 });
  const place: typeof placeCarriedBlockNearby = async () => ({ kind: "no_cell" });

  const station = await prepareCraftingStation(f.bot, noItems, true, { hold: f.hold, place });

  assert.equal(station.kind, "failed");
  assert.match(
    station.kind === "failed" ? station.error : "",
    /CRAFTING_TABLE_REQUIRED[\s\S]*No free cell beside the bot is in its sight: dig a block beside it to open one, or move to open ground, then craft again\. A carried table stays carried\./u,
  );
  assert.equal(f.counts.get(f.bot.registry.itemsByName.crafting_table!.id), 1, "the table is still in the inventory");
});

/** A carried table with no cell in sight, the bot at (0.5, 64, 0.5) with `walls` on its four sides at feet and head height. */
async function refusedBesideWalls(walls: string | null, arrange: (bot: ReturnType<typeof stationFixture>["bot"]) => void) {
  const cells: Record<string, string> = { "0,64,0": "air", "0,65,0": "air" };
  for (const cell of ["1,64,0", "-1,64,0", "0,64,1", "0,64,-1", "1,65,0", "-1,65,0", "0,65,1", "0,65,-1"]) cells[cell] = walls ?? "air";
  const f = stationFixture({ crafting_table: 1 }, undefined, cells);
  f.bot.entity.position = new Vec3(0.5, 64, 0.5);
  arrange(f.bot);
  const place: typeof placeCarriedBlockNearby = async () => ({ kind: "no_cell" });
  const station = await prepareCraftingStation(f.bot, noItems, true, { hold: f.hold, place });
  return station.kind === "failed" ? station.error.slice(craftItemOutcomes.craftingTableRequired.length) : station.kind;
}

test("protected blocks beside that the hand would collect: the refusal names the protection, not the tools (final review s2 S1)", async () => {
  const words = await refusedBesideWalls("dirt", (bot) => setProtectedRegionsProvider(bot, () => [protectedRegion({
    regionId: 3, dimension: "overworld", owner: "Finn", label: "Finn_Perimeter", min: new Vec3(-1, 64, -1), max: new Vec3(1, 65, 1),
  })]));
  assert.equal(words, " The blocks beside you that your tools could collect are in a protected area: walk to open ground first (go_to or explore), then craft again. A carried table stays carried.");
});

for (const [walls, what] of [[null, "with no solid block beside"], ["oak_planks", "walled by its own planks"]] as const) {
  test(`at home ${what}, the refusal never says to dig: open ground or inside (final review s2 S1)`, async () => {
    const words = await refusedBesideWalls(walls, (bot) => void setHomePlot(bot, new Vec3(0, 64, 0)));
    assert.equal(words, " No free cell beside the bot is in its sight: move to open ground or step inside, then craft again. A carried table stays carried.");
  });
}

test("a carried table walled in by stone: the refusal says which blocks the carried tools do not open, and keeps the dig words when a pickaxe opens them (plan 2026-12-24-r64-words D5)", async () => {
  const cases: { carried: Record<string, number>; words: string }[] = [
    {
      carried: { crafting_table: 1 },
      words: " You can collect no block beside you with the tools you carry: walk to open ground first (go_to or explore; a walk digs by hand), then craft again. A carried table stays carried.",
    },
    {
      carried: { crafting_table: 1, stone_pickaxe: 1 },
      words: " No free cell beside the bot is in its sight: dig a block beside it to open one, or move to open ground, then craft again. A carried table stays carried.",
    },
  ];
  for (const { carried, words } of cases) {
    // The bot stands at (0, 64, 0) in a stone shell: the four sides at feet and head height are stone.
    const cells: Record<string, string> = { "0,64,0": "air", "0,65,0": "air" };
    for (const cell of ["1,64,0", "-1,64,0", "0,64,1", "0,64,-1", "1,65,0", "-1,65,0", "0,65,1", "0,65,-1"]) cells[cell] = "stone";
    const f = stationFixture(carried, undefined, cells);
    f.bot.entity.position = new Vec3(0.5, 64, 0.5);
    const place: typeof placeCarriedBlockNearby = async () => ({ kind: "no_cell" });

    const station = await prepareCraftingStation(f.bot, noItems, true, { hold: f.hold, place });

    assert.equal(station.kind, "failed");
    assert.equal(station.kind === "failed" ? station.error : "", craftItemOutcomes.craftingTableRequired + words, JSON.stringify(carried));
    assert.equal(f.counts.get(f.bot.registry.itemsByName.crafting_table!.id), 1, "the table is still in the inventory");
  }
});
