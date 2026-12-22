// place_block of a bed without coordinates: the bed's own rule (home walls and sight, the safe zone away from home).
import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { createFakeBot, createFakeClock, type FakeCell } from "../../test-support/fake-bot/index.js";
import { closedHouse, fill, homePlot, insideHouse, setDoor } from "../../test-support/home-house.js";
import { placeCarriedBlockNearby } from "../../world/nearby-placement.js";
import { plotBox } from "../../world/plots.js";
import { setProtectedRegionsProvider, type ProtectedRegion } from "../../world/protected-regions.js";
import { walledCells } from "../sleep/sleep-fixtures.test.js";
import { beginPlaceBlock, formatPlaceBlockResult, type PlaceBlockDependencies } from "./place-block.js";

const bedRequest = { blockName: "white_bed", target: null } as const;

/** The production placement core for everything but a bed; a bed never reaches `placeBlock`. */
const dependencies: PlaceBlockDependencies = {
  createMovements: () => ({}) as never,
  navigate: async () => ({ status: "completed", elapsedMs: 0 }),
  placeBlock: async () => {
    throw new Error("a bed is placed by its own footprint rule, not by placeBlock");
  },
  placeNearby: placeCarriedBlockNearby,
};

/** A survival bot carrying a white bed at `feet`, on a mocked clock, with `regions` protected, at `ticksPerSecond`. */
function bedBot(cells: Record<string, FakeCell>, feet: Vec3, regions: ProtectedRegion[] = [homePlot()], ticksPerSecond = 20) {
  const harness = createFakeBot({
    cells, groundY: null, position: { x: feet.x + 0.5, y: feet.y, z: feet.z + 0.5 }, carried: { white_bed: 1 },
    username: "Ayla", gameMode: "survival", clock: createFakeClock({ mode: "mocked" }), server: { ticksPerSecond },
  });
  setProtectedRegionsProvider(harness.bot, () => regions);
  return harness;
}

/** The cells of the world that hold a white bed (each half), within x0..x1, z0..z1 at height y. */
function bedCells(bot: ReturnType<typeof bedBot>["bot"], [x0, x1]: [number, number], [z0, z1]: [number, number], y: number): Vec3[] {
  const found: Vec3[] = [];
  for (let x = x0; x <= x1; x += 1) for (let z = z0; z <= z1; z += 1) {
    if (bot.blockAt(new Vec3(x, y, z))?.name === "white_bed") found.push(new Vec3(x, y, z));
  }
  return found;
}

/** The closed one-room house with its door shut, and eaves over it (the roof past the walls) when `eaves`. */
function sealedHouse(eaves = false): Record<string, FakeCell> {
  const cells = setDoor(closedHouse(), "shut");
  if (eaves) fill(cells, "stone", [-3, 65, -1], [3, 65, 5]);
  return cells;
}

const TICKS_PER_SECOND = [20, 10] as const;

for (const ticksPerSecond of TICKS_PER_SECOND) {
  test(`place_block of a bed at home, from inside the sealed room, at ${ticksPerSecond} tps: both halves stand inside it`, async () => {
    const { bot, clock } = bedBot(sealedHouse(), new Vec3(0, 62, 2), [homePlot()], ticksPerSecond);
    using _timers = clock.install();
    const result = await clock.settle(beginPlaceBlock(bot, bedRequest, dependencies)({}), 20_000);
    assert.equal(result.status, "succeeded", formatPlaceBlockResult(result));
    const halves = bedCells(bot, [-2, 2], [0, 4], 62);
    assert.equal(halves.length, 2, `${halves.length} bed halves stand`);
    for (const cell of halves) assert.ok(insideHouse(cell), `${cell} is outside the room`);
  });
}

// The door's cells are the home plot's centre column and row (x -1..1, z -1..1 on open ground): a bed never takes them.
const DOOR_ROWS = [
  { name: "a bot west of the door's columns, with open ground round it", feet: new Vec3(-2, 62, -1), blocked: [] as number[][] },
  {
    name: "a bot whose only free neighbour leads into the door's columns (its head would reach them)",
    feet: new Vec3(-3, 62, 0),
    blocked: [[-4, 62, 0], [-3, 62, -1], [-3, 62, 1]],
  },
];

for (const row of DOOR_ROWS) {
  test(`place_block of a bed at home never puts a half on the door's cells, for ${row.name}`, async () => {
    const cells: Record<string, FakeCell> = {};
    fill(cells, "stone", [-8, 50, -8], [8, 61, 8]);
    for (const [x, y, z] of row.blocked) fill(cells, "stone", [x!, y!, z!], [x!, y!, z!]);
    const { bot, clock } = bedBot(cells, row.feet);
    using _timers = clock.install();
    const result = await clock.settle(beginPlaceBlock(bot, bedRequest, dependencies)({}), 20_000);
    assert.equal(result.status, "succeeded", formatPlaceBlockResult(result));
    const halves = bedCells(bot, [-8, 8], [-8, 8], 62);
    assert.equal(halves.length, 2, `${halves.length} bed halves stand`);
    for (const cell of halves) assert.equal(Math.abs(cell.x) <= 1 && Math.abs(cell.z) <= 1, false, `${cell} is on the door's cells`);
  });
}

// The home plot (x -10..10) and the bot's farm plot (x 14..26, z -6..6) are two regions: outside both lies x 11..13.
const farmBox = plotBox("farm", new Vec3(20, 62, 0));
const farm: ProtectedRegion = {
  regionId: 12, dimension: "overworld", owner: "Ayla", label: "Ayla's farm", min: farmBox.min, max: farmBox.max,
  plot: { kind: "farm", centre: { x: 20, y: 62, z: 0 } }, landId: null,
};

for (const feet of [new Vec3(15, 62, 0), new Vec3(12, 62, 0)]) {
  test(`place_block of a bed away from home, the bot at (${feet.x}, ${feet.z}): both halves outside every region`, async () => {
    const cells: Record<string, FakeCell> = {};
    fill(cells, "stone", [-30, 50, -30], [30, 61, 30]);
    const { bot, clock } = bedBot(cells, feet, [homePlot(), farm]);
    using _timers = clock.install();
    const result = await clock.settle(beginPlaceBlock(bot, bedRequest, dependencies)({}), 20_000);
    assert.equal(result.status, "succeeded", formatPlaceBlockResult(result));
    const halves = bedCells(bot, [9, 30], [-6, 6], 62);
    assert.equal(halves.length, 2, `${halves.length} bed halves stand`);
    for (const cell of halves) {
      assert.equal(cell.x >= 14 && cell.x <= 26 && Math.abs(cell.z) <= 6, false, `${cell} is inside the farm plot`);
      assert.equal(cell.x >= -10 && cell.x <= 10 && Math.abs(cell.z) <= 10, false, `${cell} is inside the home plot`);
    }
  });
}

test("place_block of a bed away from home, with the only free ground in the bot's own region: it is placed there", async () => {
  const own: ProtectedRegion = {
    regionId: 14, dimension: "overworld", owner: "Ayla", label: "Ayla's box", min: { x: -10, y: 60, z: -10 }, max: { x: 10, y: 66, z: 10 },
  };
  const cells: Record<string, FakeCell> = {};
  fill(cells, "stone", [-30, 50, -30], [30, 61, 30]);
  const { bot, clock } = bedBot(cells, new Vec3(0, 62, 0), [own]);
  using _timers = clock.install();
  const result = await clock.settle(beginPlaceBlock(bot, bedRequest, dependencies)({}), 20_000);
  assert.equal(result.status, "succeeded", formatPlaceBlockResult(result));
  assert.equal(bedCells(bot, [-10, 10], [-10, 10], 62).length, 2);
});

test("place_block of a bed where another owner holds all the ground: the refusal names that cause and a next step", async () => {
  const cells: Record<string, FakeCell> = {};
  fill(cells, "stone", [-30, 50, -30], [30, 61, 30]);
  const theirs: ProtectedRegion = {
    regionId: 13, dimension: "overworld", owner: "Bo", label: "Bo's box", min: { x: -10, y: 60, z: -10 }, max: { x: 10, y: 66, z: 10 },
  };
  const { bot, clock } = bedBot(cells, new Vec3(0, 62, 0), [theirs]);
  using _timers = clock.install();
  const result = await clock.settle(beginPlaceBlock(bot, bedRequest, dependencies)({}), 20_000);
  assert.equal(result.status, "failed");
  if (result.status !== "failed") return;
  assert.doesNotMatch(result.error, /outside a safe zone/, result.error);
  assert.match(result.error, /another owner's region/, result.error);
  assert.match(result.error, /call place_block again/, result.error);
});

test("place_block of a bed from outside under the eaves at home: it walks into the room, and both halves stand inside it", async () => {
  const cells = sealedHouse(true);
  const { bot, clock } = bedBot(cells, new Vec3(3, 62, 2));
  let walks = 0;
  const dependenciesWalking = {
    ...dependencies,
    navigate: async () => {
      walks += 1;
      bot.entity.position = new Vec3(0.5, 62, 1.5);
      return { status: "completed" as const, elapsedMs: 0 };
    },
  };
  using _timers = clock.install();
  const result = await clock.settle(beginPlaceBlock(bot, bedRequest, dependenciesWalking)({}), 20_000);
  assert.equal(result.status, "succeeded", formatPlaceBlockResult(result));
  assert.equal(walks, 1, "one walk into sight of the room");
  const halves = bedCells(bot, [-2, 2], [0, 4], 62);
  assert.equal(halves.length, 2, `${halves.length} bed halves stand`);
  for (const cell of halves) assert.ok(insideHouse(cell), `${cell} is outside the room`);
});

test("place_block of a bed cut during its walk to the room: nothing is sent, and the next call walks and places the bed", async () => {
  const { bot, clock, server } = bedBot(sealedHouse(true), new Vec3(3, 62, 2));
  using _timers = clock.install();
  const controller = new AbortController();
  let walks = 0;
  const walking = {
    ...dependencies,
    navigate: async () => {
      walks += 1;
      if (walks === 1) {
        controller.abort(new Error("[CANCEL] the walk was cut"));
        throw controller.signal.reason;
      }
      bot.entity.position = new Vec3(0.5, 62, 1.5);
      return { status: "completed" as const, elapsedMs: 0 };
    },
  };
  const execute = beginPlaceBlock(bot, bedRequest, walking);
  await assert.rejects(clock.settle(execute({ signal: controller.signal }), 20_000), /\[CANCEL\]/);
  assert.equal(server.packets.filter((packet) => packet.name === "block_place").length, 0, "no placement packet before the walk ended");
  const resumed = await clock.settle(execute({}), 20_000);
  assert.equal(resumed.status, "succeeded", formatPlaceBlockResult(resumed));
  assert.equal(bedCells(bot, [-2, 2], [0, 4], 62).length, 2, "one bed stands");
});

for (const ticksPerSecond of TICKS_PER_SECOND) {
  test(`place_block of a bed cancelled just after its packet, then resumed, at ${ticksPerSecond} tps: one bed placed, the request succeeded`, async () => {
    const { bot, clock, server } = bedBot(sealedHouse(), new Vec3(0, 62, 2), [homePlot()], ticksPerSecond);
    using _timers = clock.install();
    const controller = new AbortController();
    server.onPacket("block_place", () => {
      if (!controller.signal.aborted) controller.abort(new Error("[CANCEL] the request was cut after its packet"));
    });
    const execute = beginPlaceBlock(bot, bedRequest, dependencies);
    await clock.settle(execute({ signal: controller.signal }), 20_000).catch(() => undefined);
    const resumed = await clock.settle(execute({}), 20_000);
    assert.equal(resumed.status, "succeeded", formatPlaceBlockResult(resumed));
    assert.equal(server.packets.filter((packet) => packet.name === "block_place").length, 1, "one placement packet in all");
    assert.equal(bedCells(bot, [-2, 2], [0, 4], 62).length, 2, "one bed stands");
    assert.equal(clock.pendingGlobalTimers(), 0, "no deadline left after the request ended");
  });
}

test("place_block of a bed with no room for its two halves: the refusal says to call place_block again, not sleep", async () => {
  const { bot, clock } = bedBot(walledCells(), new Vec3(0, 64, 0), []);
  using _timers = clock.install();
  const result = await clock.settle(beginPlaceBlock(bot, bedRequest, dependencies)({}), 20_000);
  assert.equal(result.status, "failed");
  if (result.status !== "failed") return;
  assert.match(result.error, /call place_block again/, result.error);
  assert.equal(result.error.includes("call sleep again"), false, result.error);
});
