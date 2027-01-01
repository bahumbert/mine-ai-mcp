// Whose chest a cell is (spec 2026-12-23-collab-s2a-chests D1): the other owner's name, or null for the bot's own or nobody's.
import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { createFakeBot } from "../test-support/fake-bot/index.js";
import { temporaryBotData } from "../test-support/bot-data.js";
import { claimsHeldBy } from "../test-support/chest-grant-scene.js";
import { type OwnedBox, type Position3, chestOwnerOf, containerCells, guardedBreak } from "./chest-owner.js";
import { plotBox } from "./plots.js";
import { plotBoxesFor, type ProtectedRegion, setProtectedRegionsProvider } from "./protected-regions.js";

const DOOR = { x: 0, y: 64, z: 0 };
const OLD = "2026-12-23T10:00:00.000Z";
const NEW = "2026-12-23T11:00:00.000Z";
/** A claim whose box lies far from the cells the tests ask about: only its door's home plot can hold them. */
const FAR = { min: { x: 100, y: 60, z: 100 }, max: { x: 101, y: 61, z: 101 } };
/** The room beside the door, which only the structure tests ask about. */
const ROOM = { min: { x: -1, y: 63, z: -1 }, max: { x: 1, y: 66, z: 1 } };
const CELL = { x: 0, y: 64, z: 1 };

function claim(overrides: Partial<OwnedBox> = {}): OwnedBox {
  return { owner: "Theo", kind: "structure", own: false, claimedAt: OLD, min: ROOM.min, max: ROOM.max, door: DOOR, ...overrides };
}

const owned = (overrides: Partial<OwnedBox> = {}) => claim({ own: true, owner: "Bot", ...overrides });

test("no claim: no owner", () => {
  assert.equal(chestOwnerOf([], [CELL], [], false), null);
});

test("a structure of another owner gives that owner's name", () => {
  assert.equal(chestOwnerOf([claim()], [CELL], [], false), "Theo");
});

test("the oldest structure decides: an own one older than Theo's gives null, a newer one gives Theo", () => {
  const ownOlder = owned({ claimedAt: "2026-12-23T09:00:00.000Z" });
  assert.equal(chestOwnerOf([ownOlder, claim({ claimedAt: NEW })], [CELL], [], false), null);
  const ownNewer = owned({ claimedAt: NEW });
  assert.equal(chestOwnerOf([ownNewer, claim({ claimedAt: OLD })], [CELL], [], false), "Theo");
});

test("a structure of Theo's gives Theo even when this bot placed the chest: a structure comes before the placer", () => {
  assert.equal(chestOwnerOf([claim()], [CELL], [], true), "Theo");
});

test("only Theo's area, a container this bot placed: null, so a neighbour's area cannot lock out its own chest", () => {
  const area = claim({ kind: "area", min: FAR.min, max: FAR.max, door: null });
  assert.equal(chestOwnerOf([area], [{ x: 100, y: 60, z: 100 }], [], true), null);
});

test("only Theo's area, not placed by this bot: Theo", () => {
  const area = claim({ kind: "area", min: FAR.min, max: FAR.max, door: null });
  assert.equal(chestOwnerOf([area], [{ x: 100, y: 60, z: 100 }], [], false), "Theo");
});

test("a double chest with one half in Theo's room is Theo's", () => {
  const other = { x: 1, y: 64, z: 1 };
  const outside = { x: 50, y: 64, z: 50 };
  assert.equal(chestOwnerOf([claim()], [outside, { x: 0, y: 64, z: 1 }], [], false), "Theo");
  assert.equal(chestOwnerOf([claim()], [other, outside], [], false), "Theo");
});

test("a hopper below a chest of Theo's, outside every claim, is Theo's", () => {
  const hopper = { x: 50, y: 63, z: 50 };
  const chestAbove = { x: 50, y: 64, z: 50 };
  // Theo's area covers the chest's cell and not the hopper's, one row below it.
  const theosChest = claim({ kind: "area", min: { x: 49, y: 64, z: 49 }, max: { x: 51, y: 65, z: 51 }, door: null });
  assert.equal(chestOwnerOf([theosChest], [hopper], [chestAbove], false), "Theo");
});

test("Theo's home plot of his door covers a cell 10 blocks east, not 11", () => {
  const plot = claim({ kind: "area", min: FAR.min, max: FAR.max });
  assert.equal(chestOwnerOf([plot], [{ x: 10, y: 64, z: 0 }], [], false), "Theo");
  assert.equal(chestOwnerOf([plot], [{ x: 11, y: 64, z: 0 }], [], false), null);
});

test("a home plot holding a cell placed by this bot gives null", () => {
  const plot = claim({ kind: "area", min: FAR.min, max: FAR.max });
  assert.equal(chestOwnerOf([plot], [{ x: 10, y: 64, z: 0 }], [], true), null);
});

test("an own plot older than Theo's home plot gives null; under a newer own plot Theo's older plot still decides", () => {
  const plot = claim({ kind: "area", min: FAR.min, max: FAR.max, claimedAt: NEW });
  const ownOlder = owned({ kind: "area", min: FAR.min, max: FAR.max, door: { x: 0, y: 64, z: 0 }, claimedAt: "2026-12-23T09:00:00.000Z" });
  assert.equal(chestOwnerOf([ownOlder, plot], [{ x: 10, y: 64, z: 0 }], [], false), null);
  const theosOlder = claim({ kind: "area", min: FAR.min, max: FAR.max, claimedAt: OLD });
  const ownNewer = owned({ kind: "area", min: FAR.min, max: FAR.max, claimedAt: NEW });
  assert.equal(chestOwnerOf([ownNewer, theosOlder], [{ x: 10, y: 64, z: 0 }], [], false), "Theo");
});

test("an own structure inside Theo's home plot gives null: a structure of this bot comes first", () => {
  const plot = claim({ kind: "area", min: FAR.min, max: FAR.max });
  const ownRoom = owned({ min: { x: 5, y: 63, z: 5 }, max: { x: 7, y: 66, z: 7 }, door: null });
  assert.equal(chestOwnerOf([plot, ownRoom], [{ x: 6, y: 64, z: 6 }], [], false), null);
});

test("a claim with no door has no home plot", () => {
  const noDoor = claim({ kind: "area", min: FAR.min, max: FAR.max, door: null });
  assert.equal(chestOwnerOf([noDoor], [{ x: 10, y: 64, z: 0 }], [], false), null);
});

// The box of an area with no door: each face is held, and the cell one past it is not.
const BOX = { min: { x: 0, y: 63, z: 0 }, max: { x: 2, y: 66, z: 2 } };
const BOUNDS: readonly [string, Position3, string | null][] = [
  ["the top row y 66", { x: 0, y: 66, z: 1 }, "Theo"],
  ["one above the top y 67", { x: 0, y: 67, z: 1 }, null],
  ["the bottom row y 63", { x: 0, y: 63, z: 1 }, "Theo"],
  ["one below the bottom y 62", { x: 0, y: 62, z: 1 }, null],
  ["the east edge x 2", { x: 2, y: 64, z: 1 }, "Theo"],
  ["one past the east edge x 3", { x: 3, y: 64, z: 1 }, null],
  ["the west edge x 0", { x: 0, y: 64, z: 1 }, "Theo"],
  ["one past the west edge x -1", { x: -1, y: 64, z: 1 }, null],
  ["one past the north edge z -1", { x: 1, y: 64, z: -1 }, null],
  ["one past the south edge z 3", { x: 1, y: 64, z: 3 }, null],
];

for (const [name, cell, expected] of BOUNDS) {
  test(`an area without a door holds ${name}: ${expected ?? "no owner"}`, () => {
    const area = claim({ kind: "area", min: BOX.min, max: BOX.max, door: null });
    assert.equal(chestOwnerOf([area], [cell], [], false), expected);
  });
}

// The other half of a double chest from its `type` and `facing` (unverified: vanilla ChestBlock, not measured on the server yet).
const HALVES: readonly [type: "left" | "right", facing: "north" | "east" | "south" | "west", partner: readonly [number, number]][] = [
  ["left", "north", [1, 0]], ["left", "east", [0, 1]], ["left", "south", [-1, 0]], ["left", "west", [0, -1]],
  ["right", "north", [-1, 0]], ["right", "east", [0, -1]], ["right", "south", [1, 0]], ["right", "west", [0, 1]],
];

for (const [type, facing, [dx, dz]] of HALVES) {
  test(`a ${type} half facing ${facing} has its other half at ${dx},${dz} (unverified)`, () => {
    const { bot } = createFakeBot({ cells: { "0,64,0": { name: "chest", properties: { type, facing, waterlogged: false } } } });
    assert.deepEqual(containerCells(bot.blockAt(new Vec3(0, 64, 0))!), [{ x: 0, y: 64, z: 0 }, { x: dx, y: 64, z: dz }]);
  });
}

test("a single chest occupies its own cell only", () => {
  const { bot } = createFakeBot({ cells: { "0,64,0": "chest" } });
  assert.deepEqual(containerCells(bot.blockAt(new Vec3(0, 64, 0))!), [{ x: 0, y: 64, z: 0 }]);
});

// Collaboration S3 (D4): the plot boxes of the village. `open` holds the village farm and warehouse rows (their chests are
// nobody's, so any member may use them); `stores` holds every warehouse (a warehouse's door is no home plot).
const boxAt = (cell: Position3): { min: Position3; max: Position3 } => ({ min: cell, max: cell });

test("a chest in an open box is nobody's: Theo's structure over it gives null", () => {
  assert.equal(chestOwnerOf([claim()], [CELL], [], false, { open: [ROOM], stores: [] }), null);
});

test("a double chest with one half in an open box and the other in Theo's room is Theo's", () => {
  const open = { open: [boxAt(CELL)], stores: [] };
  assert.equal(chestOwnerOf([claim()], [CELL, { x: 1, y: 64, z: 1 }], [], false, open), "Theo");
  assert.equal(chestOwnerOf([claim()], [{ x: 1, y: 64, z: 1 }, CELL], [], false, open), "Theo");
});

test("the numbers: a warehouse door at x 0 (plot -6..6) derives no plot, so a neighbour's home plot at x 7..27 owns its chest at x 8", () => {
  const warehouse = claim({ kind: "area", owner: "Ayla", min: FAR.min, max: FAR.max, door: DOOR, claimedAt: OLD });
  const neighbour = claim({ kind: "area", owner: "Bo", min: FAR.min, max: FAR.max, door: { x: 17, y: 64, z: 0 }, claimedAt: NEW });
  const cell = { x: 8, y: 64, z: 0 };
  assert.equal(chestOwnerOf([warehouse, neighbour], [cell], [], false), "Ayla", "without plots Ayla's home plot (x -10..10) is the oldest");
  assert.equal(chestOwnerOf([warehouse, neighbour], [cell], [], false, { open: [], stores: [plotBox("warehouse", DOOR)] }), "Bo");
});

test("an own warehouse row over Theo's chest opens nothing: Theo's structure still owns it", () => {
  const ownWarehouse: ProtectedRegion = {
    regionId: 3, dimension: "overworld", owner: "Bot", label: "Bot's warehouse", min: ROOM.min, max: ROOM.max,
    plot: { kind: "warehouse", centre: DOOR },
  };
  const plots = plotBoxesFor([ownWarehouse]);
  assert.deepEqual(plots.open, []);
  assert.equal(chestOwnerOf([claim()], [CELL], [], false, plots), "Theo");
});

test("the break guard takes no plot box: Theo's chest in a village warehouse is still refused to a member's break", async (t) => {
  const { bot } = createFakeBot({ cells: { "1,64,1": "chest" } });
  await claimsHeldBy(temporaryBotData({ closeAfter: t }), bot, "Theo");
  // The village warehouse row holds the chest: a guard that opened the warehouse box would let the break through.
  const warehouse: ProtectedRegion = {
    regionId: 4, dimension: "overworld", owner: "Theo", label: "warehouse", min: ROOM.min, max: ROOM.max,
    village: true, plot: { kind: "warehouse", centre: DOOR },
  };
  setProtectedRegionsProvider(bot, () => [warehouse]);
  assert.match(guardedBreak(bot, { x: 1, y: 64, z: 1 }) ?? "", /^it is "Theo"'s chest/u);
});

test("the break guard: a warehouse door derives no home plot, so a chest at x 8 beside it breaks freely (collaboration S3 D1)", async (t) => {
  const { bot } = createFakeBot({ cells: { "8,64,0": "chest" } });
  await claimsHeldBy(temporaryBotData({ closeAfter: t }), bot, "Ayla", { owner: "Ayla", kind: "structure", pending: false, min: FAR.min, max: FAR.max, door: DOOR });
  const warehouse: ProtectedRegion = { regionId: 3, dimension: "overworld", owner: "Ayla", label: "warehouse", village: true, ...plotBox("warehouse", DOOR), plot: { kind: "warehouse", centre: DOOR } };
  setProtectedRegionsProvider(bot, () => [warehouse]);
  assert.equal(guardedBreak(bot, { x: 8, y: 64, z: 0 }), null);
});
