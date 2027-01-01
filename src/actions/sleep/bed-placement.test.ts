import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { createFakeBot, createFakeClock, type FakeCell } from "../../test-support/fake-bot/index.js";
import { smallHomeCells } from "../../test-support/home-house.js";
import { cellKey } from "../../utils/index.js";
import { plotBox } from "../../world/plots.js";
import { setProtectedRegionsProvider } from "../../world/protected-regions.js";
import { protectedRegion } from "../../test-support/protected-region.js";
import { isBedBlock, isBedItem, placeCarriedBed } from "./bed-placement.js";
import { bedSiteAllowed } from "./bed-site.js";
import { walledCells } from "./sleep-fixtures.test.js";

test("bed items and bed blocks on 1.21.4: red and white beds are beds; bedrock, red wool and no name are not", () => {
  const { bot } = createFakeBot({ version: "1.21.4" });
  for (const name of ["red_bed", "white_bed"]) {
    assert.equal(isBedItem(bot, name), true, `item ${name}`);
    assert.equal(isBedBlock(bot, name), true, `block ${name}`);
  }
  for (const name of ["bedrock", "red_wool", undefined, null]) {
    assert.equal(isBedItem(bot, name), false, `item ${String(name)}`);
    assert.equal(isBedBlock(bot, name), false, `block ${String(name)}`);
  }
});

/** Protected regions at the carried bed (plan 2026-11-07-p4-06a-threat T5b, ADR-012): the placement core refuses a footprint of another's region. */
function bedScene(owner: string | "own") {
  const harness = createFakeBot({ position: new Vec3(0.5, 64, 0.5), carried: { white_bed: 1 } });
  const regionOwner = owner === "own" ? harness.bot.username : owner;
  setProtectedRegionsProvider(harness.bot, () => [
    protectedRegion({ regionId: 5, dimension: "overworld", owner: regionOwner, label: "Tom's yard", min: { x: -10, y: 60, z: -10 }, max: { x: 10, y: 70, z: 10 } }),
  ]);
  return harness;
}

const placePackets = (harness: ReturnType<typeof bedScene>) => harness.server.packets.filter((packet) => packet.name === "block_place").length;

test("a bed is not placed in another owner's region: every footprint refused naming it, no placement packet", async () => {
  const harness = bedScene("Tom");
  const result = await harness.clock.settle(placeCarriedBed(harness.bot), 20_000);
  assert.equal(result.kind, "failed");
  if (result.kind !== "failed") return;
  assert.equal(result.reason, "placement_failed");
  assert.ok(result.error.includes("(owner Tom)"), result.error);
  assert.ok(result.error.endsWith("; move to another spot a bed may go (a safe zone: a protected region you may build in, not your own farm, pen or warehouse plot; or a closed pocket) and call sleep again."), result.error);
  assert.equal(placePackets(harness), 0);
});

/** A bot on open ground carrying a bed, and one placement that only takes the footprints `allowed` takes. */
async function placeAllowed(allowed: (foot: Vec3, head: Vec3) => boolean) {
  const harness = createFakeBot({ position: new Vec3(0.5, 64, 0.5), carried: { white_bed: 1 } });
  const result = await harness.clock.settle(placeCarriedBed(harness.bot, undefined, undefined, allowed), 20_000);
  return { harness, result };
}

test("a footprint `allowed` takes is placed even when more than 8 nearer ones are refused", async () => {
  // The nearest 8 candidates lie within 2 blocks of the bot: only a filter before the slice reaches this one.
  const { harness, result } = await placeAllowed((foot, head) => foot.x === 2 && foot.z === 3 && head.x === 3);
  assert.equal(result.kind, "placed", JSON.stringify(result));
  if (result.kind === "placed") assert.deepEqual(result.foot, new Vec3(2, 64, 3));
  assert.equal(placePackets(harness), 1);
});

test("candidates and none allowed: no_safe_zone, each refused candidate counted, no placement packet", async () => {
  const { harness, result } = await placeAllowed(() => false);
  assert.equal(result.kind, "failed");
  if (result.kind !== "failed" || result.reason !== "no_safe_zone") return assert.fail(JSON.stringify(result));
  assert.equal(result.origins, 960);
  assert.deepEqual(result.misses, { unloaded: 0, body: 4, wet: 0, blocked: 320, unsupported: 320, outside_safe_zone: 316, home_refused: 0, out_of_sight: 0 });
  assert.match(result.error, /316 outside a safe zone/);
  assert.equal(placePackets(harness), 0);
});

test("no footprint in a walled pit: refused with the counts and the next action; moved to open ground, the next call places the bed", async () => {
  const harness = createFakeBot({ position: new Vec3(0.5, 64, 0.5), carried: { white_bed: 1 }, cells: walledCells() });
  // A gate that refuses everything changes nothing where the ground gives no footprint to ask it about.
  const first = await harness.clock.settle(placeCarriedBed(harness.bot, undefined, undefined, () => false), 20_000);
  assert.equal(first.kind, "failed");
  if (first.kind !== "failed" || first.reason !== "no_footprint") return assert.fail(JSON.stringify(first));
  assert.equal(first.origins, 960);
  assert.equal(first.misses.outside_safe_zone, 0);
  assert.match(first.error, /of 960 footprints within 4 blocks/);
  assert.ok(first.error.includes("960 blocked"), first.error);
  assert.ok(
    first.error.endsWith("go_to two dry clear cells side by side on full blocks inside a safe zone (a protected region you may build in, not your own farm, pen or warehouse plot), and call sleep again."),
    first.error,
  );
  assert.equal(placePackets(harness), 0);

  harness.bot.entity.position = new Vec3(20.5, 64, 20.5);
  const second = await harness.clock.settle(placeCarriedBed(harness.bot), 20_000);
  assert.equal(second.kind, "placed", JSON.stringify(second));
  assert.equal(placePackets(harness), 1);
});

test("a bed is placed in the bot's own region", async () => {
  const harness = bedScene("own");
  const result = await harness.clock.settle(placeCarriedBed(harness.bot), 20_000);
  assert.equal(result.kind, "placed", JSON.stringify(result));
  assert.equal(placePackets(harness), 1);
});

test("a bed at home goes under the roof, not on the nearest open ground (plan 2026-12-21-land-plots-w3 14a)", async () => {
  // A stone floor (top y=61) with a stone roof at y=66 over x 4..8, z -3..3; the bot stands at (2, 62, 0) inside its home plot.
  const cells: Record<string, string> = {};
  for (let x = -6; x <= 6; x += 1) for (let z = -6; z <= 6; z += 1) for (let y = 50; y <= 61; y += 1) cells[cellKey(new Vec3(x, y, z))] = "stone";
  for (let x = 4; x <= 8; x += 1) for (let z = -3; z <= 3; z += 1) cells[cellKey(new Vec3(x, 66, z))] = "stone";
  const harness = createFakeBot({ cells, groundY: null, position: new Vec3(2.5, 62, 0.5), carried: { white_bed: 1 }, username: "Ayla" });
  const box = plotBox("home", new Vec3(0, 62, 0));
  setProtectedRegionsProvider(harness.bot, () => [{
    regionId: 9, dimension: "overworld", owner: "Ayla", label: "Ayla's home", min: box.min, max: box.max,
    plot: { kind: "home", centre: { x: 0, y: 62, z: 0 } }, landId: null,
  }]);
  const result = await harness.clock.settle(placeCarriedBed(harness.bot), 20_000);
  assert.equal(result.kind, "placed", JSON.stringify(result));
  if (result.kind === "placed") assert.ok(result.foot.x >= 4 && result.foot.x <= 7, `foot ${JSON.stringify(result.foot)} is not under the roof`);
});

test("a bed at home is never on the door's cells, even when they are the nearest open ground (plan 2026-12-21-land-plots-w3 14a)", async () => {
  // Open stone floor, no roof: the home door is the plot centre (0, 62, 0); its 3x3 columns are x and z in -1..1.
  // A stone wall at x=2 (y 62..63) closes the east side; the bot stands on the door's column at (1, 62, 0), so the
  // nearest open ground is the door's own cells.
  const cells: Record<string, string> = {};
  for (let x = -6; x <= 6; x += 1) for (let z = -6; z <= 6; z += 1) for (let y = 50; y <= 61; y += 1) cells[cellKey(new Vec3(x, y, z))] = "stone";
  for (let z = -6; z <= 6; z += 1) for (let y = 62; y <= 63; y += 1) cells[cellKey(new Vec3(2, y, z))] = "stone";
  const harness = createFakeBot({ cells, groundY: null, position: new Vec3(1.5, 62, 0.5), carried: { white_bed: 1 }, username: "Ayla" });
  const box = plotBox("home", new Vec3(0, 62, 0));
  setProtectedRegionsProvider(harness.bot, () => [{
    regionId: 10, dimension: "overworld", owner: "Ayla", label: "Ayla's home", min: box.min, max: box.max,
    plot: { kind: "home", centre: { x: 0, y: 62, z: 0 } }, landId: null,
  }]);
  const result = await harness.clock.settle(placeCarriedBed(harness.bot), 20_000);
  assert.equal(result.kind, "placed", JSON.stringify(result));
  const bedCells: Vec3[] = [];
  for (let x = -6; x <= 6; x += 1) {
    for (let z = -6; z <= 6; z += 1) if (harness.bot.blockAt(new Vec3(x, 62, z))?.name === "white_bed") bedCells.push(new Vec3(x, 62, z));
  }
  assert.equal(bedCells.length, 2, "both halves of the bed stand");
  for (const cell of bedCells) assert.equal(Math.abs(cell.x) <= 1 && Math.abs(cell.z) <= 1, false, `${cell} is on the door's cells`);
});

/**
 * Ayla standing at `body` in her small home's plot places a carried bed as `sleep` does: its safe zone gate, and a walk
 * that goes where asked. `furniture` stands in the home before.
 */
async function placeInSmallHome(body: Vec3, door: "shut" | "open", ticksPerSecond: number, furniture: Record<string, FakeCell> = {}) {
  const clock = createFakeClock({ mode: "mocked" });
  const harness = createFakeBot({
    cells: { ...smallHomeCells(door), ...furniture }, groundY: null, position: body, carried: { white_bed: 1 },
    username: "Ayla", clock, server: { ticksPerSecond },
  });
  const box = plotBox("home", new Vec3(0, 62, 0), true);
  setProtectedRegionsProvider(harness.bot, () => [{
    regionId: 11, dimension: "overworld", owner: "Ayla", label: "Ayla's home", min: box.min, max: box.max,
    plot: { kind: "home", centre: { x: 0, y: 62, z: 0 } }, landId: null,
  }]);
  const walks: Vec3[] = [];
  const walk = async (spot: Vec3) => {
    walks.push(spot);
    // `exactBlockGoal` is reached from anywhere in the cell: a walk to the cell the bot stands in moves it nowhere.
    if (!harness.bot.entity.position.floored().equals(spot)) harness.bot.entity.position = spot.offset(0.5, 0, 0.5);
  };
  using _timers = clock.install();
  const allowed = (foot: Vec3, head: Vec3) => bedSiteAllowed(harness.bot, foot, head) !== null;
  const result = await clock.settle(placeCarriedBed(harness.bot, undefined, undefined, allowed, walk), 20_000);
  const bedCells: Vec3[] = [];
  for (let x = -4; x <= 4; x += 1) {
    for (let z = -4; z <= 4; z += 1) if (harness.bot.blockAt(new Vec3(x, 62, z))?.name === "white_bed") bedCells.push(new Vec3(x, 62, z));
  }
  return { result, walks, bedCells };
}

/** Where the bot stands when `sleep` places its bed. */
const SMALL_HOME_STARTS = [
  ["3 blocks outside", new Vec3(0, 62, -3)],
  ["on the front cell", new Vec3(0, 62, -1)],
  ["on the inner cell beside the door", new Vec3(0, 62, 1)],
  ["in the back row's middle", new Vec3(0, 62, 2)],
] as const;

for (const [where, feet] of SMALL_HOME_STARTS) {
  for (const door of ["shut", "open"] as const) {
    for (const ticksPerSecond of [20, 10]) {
      test(`a carried bed goes in the room of the small home: bot ${where}, door ${door}, ${ticksPerSecond} tps`, async () => {
        const { result, walks, bedCells } = await placeInSmallHome(feet.offset(0.5, 0, 0.5), door, ticksPerSecond);
        const told = `${JSON.stringify(result)}; walks ${walks}; bed ${bedCells}`;
        assert.equal(result.kind, "placed", told);
        assert.equal(bedCells.length, 2, told);
        for (const cell of bedCells) assert.ok(cell.z === 2 && Math.abs(cell.x) <= 1, told);
      });
    }
  }
}

test("a bot between a chest and a table has no room for its bed: it walks once, out of the home, and puts it there", async () => {
  const furniture: Record<string, FakeCell> = { "-1,62,2": "chest", "1,62,2": "crafting_table" };
  const { result, walks, bedCells } = await placeInSmallHome(new Vec3(0.5, 62, 2.5), "shut", 20, furniture);
  const told = `${JSON.stringify(result)}; walks ${walks}; bed ${bedCells}`;
  assert.equal(result.kind, "placed", told);
  assert.equal(walks.length, 1, told);
  for (const cell of bedCells) assert.ok(cell.z < 1 || cell.z > 2 || Math.abs(cell.x) > 1, told);
});

/** The bot's body on a cell the only free cells of its room need (run vg1 set: a chest at one end of the back row). */
const ON_THE_BED_SPOT = [
  ["beside a chest at one end of the back row", new Vec3(0.5, 62, 2.5), { "-1,62,2": "chest" }],
  ["only reaching over into the middle of the back row", new Vec3(-0.2, 62, 2.5), {}],
] as const;

for (const [where, body, furniture] of ON_THE_BED_SPOT) {
  for (const ticksPerSecond of [20, 10]) {
    test(`a bot ${where} steps off and puts its bed in the back row, ${ticksPerSecond} tps`, async () => {
      const { result, walks, bedCells } = await placeInSmallHome(body, "shut", ticksPerSecond, furniture);
      const told = `${JSON.stringify(result)}; walks ${walks}; bed ${bedCells}`;
      assert.equal(result.kind, "placed", told);
      assert.equal(bedCells.length, 2, told);
      for (const cell of bedCells) assert.ok(cell.z === 2 && Math.abs(cell.x) <= 1, told);
    });
  }
}
