import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { createFakeBot, createFakeClock } from "../test-support/fake-bot/index.js";
import { cellKey } from "../utils/index.js";
import { findStandingSpot, homeGround, homeRank, placeCarriedBlockNearby } from "./nearby-placement.js";
import { setProtectedRegionsProvider, type ProtectedRegion } from "./protected-regions.js";
import { plotBox } from "./plots.js";

/** Every cell of the box becomes `name`; later calls overwrite earlier ones. */
function fill(cells: Record<string, string>, name: string, [x0, y0, z0]: number[], [x1, y1, z1]: number[]): void {
  for (let x = x0!; x <= x1!; x += 1)
    for (let y = y0!; y <= y1!; y += 1) for (let z = z0!; z <= z1!; z += 1) cells[cellKey(new Vec3(x, y, z))] = name;
}

/** Open air above, stone up to y=59 and the feet of the bot at (0, 62, 0). */
function botIn(cells: Record<string, string>) {
  return createFakeBot({ cells, groundY: null, position: { x: 0.5, y: 62, z: 0.5 } }).bot;
}

/** A lake of water (y 60..62) for x <= 4, dry stone ground (top y=61) from x = shoreX on. */
function lake(shoreX: number): Record<string, string> {
  const cells: Record<string, string> = {};
  fill(cells, "stone", [-14, 50, -14], [14, 59, 14]);
  fill(cells, "water", [-14, 60, -14], [shoreX - 1, 62, 14]);
  fill(cells, "stone", [shoreX, 60, -14], [14, 61, 14]);
  return cells;
}

test("a bot swimming in a lake is sent to the shore 5 blocks off", () => {
  const bot = botIn(lake(5));
  assert.deepEqual(findStandingSpot(bot), new Vec3(5, 62, 0));
});

test("the nearest dry cell wins when the lake has two shores", () => {
  const cells = lake(6);
  // A second, nearer shore to the west.
  fill(cells, "stone", [-14, 60, -14], [-4, 61, 14]);
  fill(cells, "air", [-14, 62, -14], [-4, 62, 14]);
  const bot = botIn(cells);
  assert.deepEqual(findStandingSpot(bot), new Vec3(-4, 62, 0));
});

test("a flooded tunnel leads to the side room 6 blocks off, not to a flooded cell", () => {
  const cells: Record<string, string> = {};
  fill(cells, "stone", [-14, 55, -14], [14, 70, 14]);
  // The tunnel is 1 wide and flooded, the room is dry with stone below.
  fill(cells, "water", [-3, 62, 0], [5, 63, 0]);
  fill(cells, "air", [6, 62, -1], [8, 64, 1]);
  const bot = botIn(cells);
  assert.deepEqual(findStandingSpot(bot), new Vec3(6, 62, 0));
});

test("a spot inside a protected region is found when nothing outside has a free cell", () => {
  const bot = botIn(lake(5));
  setProtectedRegionsProvider(bot, () => [
    { regionId: 1, dimension: "overworld", min: { x: 4, y: 40, z: -20 }, max: { x: 20, y: 80, z: 20 }, owner: "TestBot", label: "house" },
  ]);
  assert.deepEqual(findStandingSpot(bot), new Vec3(5, 62, 0));
});

test("nothing within 8 blocks gives null", () => {
  assert.equal(findStandingSpot(botIn(lake(10))), null);
});

test("the radius is the caller's to widen", () => {
  assert.deepEqual(findStandingSpot(botIn(lake(10)), 12), new Vec3(10, 62, 0));
});

test("cells that are not loaded are not offered", () => {
  const cells = lake(5);
  fill(cells, "void", [5, 60, -14], [14, 70, 14]);
  assert.equal(findStandingSpot(botIn(cells)), null);
});

test("a spot is skipped when no cell can be filled from it", () => {
  const cells = lake(5);
  // The shore is solid rock but for a 1x1x2 pit: dry feet and head, solid below, a dead end with no free cell.
  fill(cells, "stone", [5, 62, -14], [14, 70, 14]);
  fill(cells, "air", [8, 62, 0], [8, 63, 0]);
  assert.equal(findStandingSpot(botIn(cells)), null);
});

function craftingTableBot() {
  const cells: Record<string, string> = {};
  fill(cells, "stone", [-6, 50, -6], [6, 61, 6]);
  return createFakeBot({ cells, groundY: null, position: { x: 0.5, y: 62, z: 0.5 }, carried: { crafting_table: 1 } }).bot;
}

test("the cell is reported right before the placement packet, so an aborted placement still names it", async () => {
  const bot = craftingTableBot();
  const controller = new AbortController();
  let reported: readonly Vec3[] | null = null;
  let reportedBeforePacket = false;
  Object.assign(bot, {
    _placeBlockWithOptions: async () => {
      reportedBeforePacket = reported !== null;
      controller.abort(new Error("reflex took the body"));
      throw controller.signal.reason;
    },
  });

  await assert.rejects(
    placeCarriedBlockNearby(bot, "crafting_table", { signal: controller.signal, onPlacementSent: (cells) => (reported = cells) }),
    /reflex took the body/,
  );

  assert.equal(reportedBeforePacket, true);
  assert.equal(reported!.length, 1);
  assert.equal(reported![0]!.y, 62, "an air cell on the stone floor");
  assert.ok(reported![0]!.distanceTo(bot.entity.position) <= 4);
});

/**
 * Solid rock around a bot standing at (0, 62, 0) with two free pockets beside it, east (1, 62, 0) and west (-1, 62, 0):
 * the only cells a table can go in. Creative, so the placement needs no count; a mocked clock drives the server's answer.
 */
function pocketBot(pockets: readonly Vec3[], regions: readonly ProtectedRegion[]) {
  const cells: Record<string, string> = {};
  fill(cells, "stone", [-6, 50, -6], [6, 66, 6]);
  fill(cells, "air", [0, 62, 0], [0, 63, 0]);
  for (const pocket of pockets) cells[cellKey(pocket)] = "air";
  const harness = createFakeBot({
    cells, groundY: null, position: { x: 0.5, y: 62, z: 0.5 }, carried: { crafting_table: 1 },
    username: "Ayla", gameMode: "creative", clock: createFakeClock({ mode: "mocked" }),
  });
  setProtectedRegionsProvider(harness.bot, () => regions);
  return harness;
}

const EAST = new Vec3(1, 62, 0);
const WEST = new Vec3(-1, 62, 0);
const boxAround = (cell: Vec3, owner: string): ProtectedRegion => ({
  regionId: 5, dimension: "overworld", min: { x: cell.x, y: 60, z: cell.z }, max: { x: cell.x, y: 70, z: cell.z }, owner, label: "a build",
});

test("a table is put in a free cell outside every region, never in a foreign one", async () => {
  const { bot, clock } = pocketBot([EAST, WEST], [boxAround(EAST, "Tom")]);
  using _timers = clock.install();
  const result = await clock.settle(placeCarriedBlockNearby(bot, "crafting_table"), 50);
  assert.equal(result.kind, "placed");
  if (result.kind === "placed") assert.deepEqual(result.position, WEST);
});

test("when the only free cell lies in a foreign region nothing is placed", async () => {
  const { bot, clock, server } = pocketBot([EAST], [boxAround(EAST, "Tom")]);
  using _timers = clock.install();
  const result = await clock.settle(placeCarriedBlockNearby(bot, "crafting_table"), 50);
  assert.equal(result.kind, "no_cell");
  assert.equal(server.packets.filter((packet) => packet.name === "block_place").length, 0);
});

test("when the only free cell lies in the bot's own region the second pass takes it", async () => {
  const { bot, clock } = pocketBot([EAST], [boxAround(EAST, "ayla")]);
  using _timers = clock.install();
  const result = await clock.settle(placeCarriedBlockNearby(bot, "crafting_table"), 50);
  assert.equal(result.kind, "placed");
  if (result.kind === "placed") assert.deepEqual(result.position, EAST);
});

test("a standing spot is not offered when its only free cells are foreign, and is when they are the bot's own", () => {
  const foreign = pocketBot([EAST], [boxAround(EAST, "Tom")]).bot;
  assert.equal(findStandingSpot(foreign, 1), null);
  const own = pocketBot([EAST], [boxAround(EAST, "Ayla")]).bot;
  assert.notEqual(findStandingSpot(own, 1), null);
});

test("a placement cut before the packet is sent reports no cell: nothing of it is ours", async () => {
  const bot = craftingTableBot();
  const controller = new AbortController();
  controller.abort(new Error("reflex took the body"));
  let reported = false;

  await assert.rejects(
    placeCarriedBlockNearby(bot, "crafting_table", { signal: controller.signal, onPlacementSent: () => (reported = true) }),
    /reflex took the body/,
  );

  assert.equal(reported, false);
});

/** The home plot of `Ayla` (plan 2026-12-21-land-plots-w3 14a): its centre is the door's column, its box `plotBox` gives. */
function homePlot(centre: Vec3 = new Vec3(0, 62, 0)): ProtectedRegion {
  const box = plotBox("home", centre);
  return {
    regionId: 9, dimension: "overworld", owner: "Ayla", label: "Ayla's home", min: box.min, max: box.max,
    plot: { kind: "home", centre: { x: centre.x, y: centre.y, z: centre.z } }, landId: null,
  };
}

/** Ayla at `feet` inside her home plot, a table carried, a mocked clock. */
function homeBot(cells: Record<string, string>, feet: Vec3, item = "crafting_table") {
  const harness = createFakeBot({
    cells, groundY: null, position: { x: feet.x + 0.5, y: feet.y, z: feet.z + 0.5 }, carried: { [item]: 1 },
    username: "Ayla", gameMode: "creative", clock: createFakeClock({ mode: "mocked" }),
  });
  setProtectedRegionsProvider(harness.bot, () => [homePlot()]);
  return harness;
}

/** A stone floor (top y=61) under the plot's middle, air above it, and a stone roof over x0..x1, z0..z1 at y=66. */
function roofedFloor(x0: number, x1: number, z0: number, z1: number): Record<string, string> {
  const cells: Record<string, string> = {};
  fill(cells, "stone", [-6, 50, -6], [6, 61, 6]);
  fill(cells, "stone", [x0, 66, z0], [x1, 66, z1]);
  return cells;
}

for (const item of ["crafting_table", "chest"]) {
  test(`at home a ${item} goes under the roof, not on the nearest open cell`, async () => {
    const { bot, clock } = homeBot(roofedFloor(4, 6, -3, 3), new Vec3(2, 62, 0), item);
    using _timers = clock.install();
    const result = await clock.settle(placeCarriedBlockNearby(bot, item), 50);
    assert.equal(result.kind, "placed");
    if (result.kind === "placed") {
      assert.ok(result.position.x >= 4 && result.position.x <= 6 && Math.abs(result.position.z) <= 3, JSON.stringify(result.position));
    }
  });
}

/** Tom's box over x 3..7, z -4..4, made over Ayla's home plot (a box is not refused over a plot). */
const TOMS_SHED: ProtectedRegion = {
  regionId: 10, dimension: "overworld", owner: "Tom", label: "shed", min: { x: 3, y: 60, z: -4 }, max: { x: 7, y: 70, z: 4 },
};

test("at home a cell another owner's region also holds is refused: the table goes to a free cell of the plot", async () => {
  const { bot, clock } = homeBot(roofedFloor(4, 6, -3, 3), new Vec3(2, 62, 0));
  setProtectedRegionsProvider(bot, () => [homePlot(), TOMS_SHED]);
  using _timers = clock.install();
  const result = await clock.settle(placeCarriedBlockNearby(bot, "crafting_table"), 50);
  assert.equal(result.kind, "placed", JSON.stringify(result));
  if (result.kind === "placed") assert.ok(result.position.x < 3, JSON.stringify(result.position));
});

test("at home the rank is: under a roof, open in the plot, outside every region, then an own region outside the plot; another block takes the nearest cell", async () => {
  const { bot, clock } = homeBot(roofedFloor(4, 6, -3, 3), new Vec3(2, 62, 0), "cobblestone");
  const ownBox: ProtectedRegion = { regionId: 11, dimension: "overworld", owner: "Ayla", label: "box", min: { x: 12, y: 60, z: -3 }, max: { x: 13, y: 66, z: 3 } };
  setProtectedRegionsProvider(bot, () => [homePlot(), ownBox]);
  const ground = homeGround(bot, new Vec3(2, 62, 0))!;
  const ranks = [[5, 62, 0], [3, 62, 3], [11, 62, 0], [12, 62, 0]].map(([x, y, z]) => homeRank(bot, ground, [new Vec3(x!, y!, z!)]));
  assert.deepEqual(ranks, [0, 1, 2, 3]);
  using _timers = clock.install();
  const result = await clock.settle(placeCarriedBlockNearby(bot, "cobblestone"), 50);
  assert.equal(result.kind, "placed");
  if (result.kind === "placed") assert.deepEqual(result.position, new Vec3(1, 62, 0));
});

test("at home a table is never put on the door's cells (the 3 x 3 columns around the plot's centre)", async () => {
  const { bot, clock } = homeBot(roofedFloor(50, 51, 50, 51), new Vec3(2, 62, 0));
  using _timers = clock.install();
  const result = await clock.settle(placeCarriedBlockNearby(bot, "crafting_table"), 50);
  assert.equal(result.kind, "placed");
  if (result.kind === "placed") assert.ok(Math.abs(result.position.x) > 1 || Math.abs(result.position.z) > 1, JSON.stringify(result.position));
});

/**
 * A small roofed house (x 3..5, z -1..1, roof at y=66) with a bed (x 4..5, z -1) and a table (5, 62, 1) in it. Its only way
 * out is the 2-high passage at (2, 62..63, 0), then the tunnel's mouth at (1, 62, 0), in the door's column. The passage is the
 * nearest cell to the bot at (3, 62, 0), one block off.
 */
function smallHouse(): Record<string, string> {
  const cells = roofedFloor(2, 5, -1, 1);
  fill(cells, "stone", [6, 62, -2], [6, 65, 2]);
  fill(cells, "stone", [2, 62, -2], [5, 65, -2]);
  fill(cells, "stone", [2, 62, 2], [5, 65, 2]);
  fill(cells, "stone", [2, 62, -1], [2, 65, -1]);
  fill(cells, "stone", [2, 62, 1], [2, 65, 1]);
  fill(cells, "stone", [1, 62, -1], [1, 63, -1]);
  fill(cells, "stone", [1, 62, 1], [1, 63, 1]);
  fill(cells, "stone", [1, 64, 0], [2, 65, 0]);
  fill(cells, "white_bed", [4, 62, -1], [5, 62, -1]);
  cells[cellKey(new Vec3(5, 62, 1))] = "crafting_table";
  return cells;
}

/** Each way the small house is changed, and whether the furnace still has a place inside it. */
const HOUSES: readonly { readonly house: string; readonly inside: boolean; readonly change: (cells: Record<string, string>) => void }[] = [
  { house: "with a bed and a table", inside: true, change: () => undefined },
  // The walk starts from the door's walkable neighbours too.
  { house: "whose door cell is solid", inside: true, change: (cells) => fill(cells, "stone", [0, 62, 0], [0, 62, 0]) },
  // No walk through the air above: a walker does not come in from the sky.
  { house: "open to the sky", inside: true, change: (cells) => delete cells[cellKey(new Vec3(4, 66, 0))] },
  {
    house: "with no free cell but the bot's",
    inside: false,
    change: (cells) => {
      for (let x = 3; x <= 5; x += 1) for (let z = -1; z <= 1; z += 1) if (x !== 3 || z !== 0) fill(cells, "stone", [x, 62, z], [x, 65, z]);
    },
  },
];

for (const { house, inside, change } of HOUSES) {
  test(`a furnace in a small house ${house} goes ${inside ? "inside" : "outside on the plot"}, never on the passage that would cut it off`, async () => {
    const cells = smallHouse();
    change(cells);
    const { bot, clock } = homeBot(cells, new Vec3(3, 62, 0), "furnace");
    // The passage's feet and its head both close its column.
    const ground = homeGround(bot, new Vec3(3, 62, 0))!;
    for (const y of [62, 63]) assert.equal(homeRank(bot, ground, [new Vec3(2, y, 0)]), null, `the passage at y=${y}`);
    using _timers = clock.install();
    const result = await clock.settle(placeCarriedBlockNearby(bot, "furnace"), 50);
    assert.equal(result.kind, "placed", JSON.stringify(result));
    if (result.kind !== "placed") return;
    assert.notDeepEqual(result.position, new Vec3(2, 62, 0), "the cut-off passage is refused");
    const isInside = result.position.x >= 3 && result.position.x <= 5 && Math.abs(result.position.z) <= 1;
    assert.equal(isInside, inside, JSON.stringify(result.position));
  });
}

test("at home a cell under leaves is not under a roof: a table goes in the open, not under the leaves", async () => {
  const cells = roofedFloor(50, 51, 50, 51);
  fill(cells, "oak_leaves", [4, 66, -3], [6, 66, 3]);
  const { bot, clock } = homeBot(cells, new Vec3(2, 62, 0));
  using _timers = clock.install();
  const result = await clock.settle(placeCarriedBlockNearby(bot, "crafting_table"), 50);
  assert.equal(result.kind, "placed");
  if (result.kind === "placed") assert.ok(result.position.x <= 3, `the table is in the open: ${JSON.stringify(result.position)}`);
});


test("ranking every cell around the bot on a roofed home plot reads each block of the plot once", (t) => {
  // The whole 21 x 21 plot with three storeys over the door's row: floors at y=66 and y=69, a roof at y=72.
  const cells: Record<string, string> = {};
  fill(cells, "stone", [-10, 61, -10], [10, 61, 10]);
  for (const y of [66, 69, 72]) fill(cells, "stone", [-10, y, -10], [10, y, 10]);
  const { bot } = homeBot(cells, new Vec3(4, 62, 4));
  // Calls through to the world: it only records which cells were read.
  const blockAt = t.mock.method(bot, "blockAt");

  const ground = homeGround(bot, new Vec3(4, 62, 4));
  assert.ok(ground);
  let ranked = 0;
  for (let dx = -3; dx <= 3; dx += 1) {
    for (let dz = -3; dz <= 3; dz += 1) {
      for (const dy of [0, -1, 1]) if (homeRank(bot, ground, [new Vec3(4 + dx, 62 + dy, 4 + dz)]) !== null) ranked += 1;
      homeRank(bot, ground, [new Vec3(4 + dx, 62, 4 + dz), new Vec3(5 + dx, 62, 4 + dz)]);
    }
  }

  assert.equal(ranked, 144, "only the door's column (1, 1) is refused: nothing is cut off in the open hall");
  const read = blockAt.mock.calls.map((call) => cellKey(call.arguments[0]));
  assert.ok(read.length > 0);
  assert.equal(read.length, new Set(read).size, "a block is read once, whatever the number of candidates");
});

test("at home the walk to open ground takes a spot the home rule places from, not the door's cells", () => {
  // Stone all around: an air pocket in the door's columns, where the bot stands, and a second one 5 blocks east.
  const cells: Record<string, string> = {};
  fill(cells, "stone", [-6, 50, -6], [8, 66, 6]);
  for (const x of [-1, 0, 1, 5, 6]) for (const y of [62, 63]) delete cells[cellKey(new Vec3(x, y, 0))];
  const { bot } = homeBot(cells, new Vec3(0, 62, 0));
  assert.deepEqual(findStandingSpot(bot, 8, "crafting_table"), new Vec3(5, 62, 0));
});

test("outside the bot's home plot the nearest cell is taken, as before", async () => {
  // The same roofed floor, no home plot: the nearest cell (one step west of the bot, in the door's column) wins.
  const harness = homeBot(roofedFloor(4, 6, -3, 3), new Vec3(2, 62, 0));
  setProtectedRegionsProvider(harness.bot, () => []);
  using _timers = harness.clock.install();
  const result = await harness.clock.settle(placeCarriedBlockNearby(harness.bot, "crafting_table"), 50);
  assert.equal(result.kind, "placed");
  if (result.kind === "placed") assert.deepEqual(result.position, new Vec3(1, 62, 0));
});
