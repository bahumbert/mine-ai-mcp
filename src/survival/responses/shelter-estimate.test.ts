// The shell estimate: the pure read of the hide's shell that the hostile reflex asks before it starts a hide (D1).
import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { createFakeBot, type FakeCell } from "../../test-support/fake-bot/index.js";
import { SEALED_BOX } from "../../test-support/shelter-shell.js";
import { temporaryBotData } from "../../test-support/bot-data.js";
import { holdClaim, holdRoomClaim } from "../../test-support/sign-claim-room.js";
import { type ProtectedRegion, regionRefusalText, setProtectedRegionsProvider } from "../../world/protected-regions.js";
import { shelterShell } from "./shelter-cells.js";
import { WALL_IN_BLOCKS } from "./shelter-construction.js";
import { estimateShelter, type ShelterEstimate } from "./shelter-estimate.js";

const ON = { dig: true, place: true };
const STONE_CELL = new Vec3(0, 63, 0);

/** The shaft's refusal of a foreign region's cell, then the sentence the estimate adds (`shelter-estimate.ts`). */
const SHAFT_REGION_WHY = (cell: string, region: ProtectedRegion) =>
  `shaft cell stone at ${cell}: it is ${regionRefusalText(region)}. Another spot or ${WALL_IN_BLOCKS} blocks to wall in with would let the hide finish.`;
/** The shaft's refusal of another owner's barrel, then the same sentence. */
const BARREL_WHY = (name: string, cell: string, owner: string) =>
  `shaft cell ${name} at ${cell}: it is ${JSON.stringify(owner)}'s barrel: leave it. Another spot or ${WALL_IN_BLOCKS} blocks to wall in with would let the hide finish.`;

/** A bot standing at (0.5, 64, 0.5); the fake's default ground is stone at and below y 63. */
function botWith(options: { cells?: Record<string, FakeCell>; groundY?: number | null; carried?: Record<string, number>; position?: Vec3 } = {}) {
  return createFakeBot({ position: options.position ?? new Vec3(0.5, 64, 0.5), ...options }).bot;
}

/** The fields a case asserts; `digTicks` is checked where a case states it. */
function summary(estimate: ShelterEstimate) {
  const { path, capBlocks, shaftCells, closes, why } = estimate;
  return { path, capBlocks, shaftCells, closes, why };
}

/** One stone cell dug with an empty hand, in server ticks: `ceil(digTime / 50)`, the price the estimate charges. */
function handStoneTicks(bot: ReturnType<typeof botWith>): number {
  return Math.ceil(bot.digTime(bot.blockAt(STONE_CELL)!) / 50);
}

const STONE_DROPS_NOTHING = "no block to cap a shelter, and stone drops nothing without a pickaxe";

test("stone four layers under the feet, no items: a three-cell shaft that closes on nothing", () => {
  const bot = botWith();
  const estimate = estimateShelter(bot, ON);
  assert.deepEqual(summary(estimate), {
    path: "shaft", capBlocks: 0, shaftCells: 3, closes: false, why: STONE_DROPS_NOTHING,
  });
  assert.equal(estimate.digTicks, 3 * handStoneTicks(bot), "three cells, each ceil(hand digTime / 50)");
});

test("stone four layers with a wooden pickaxe and no blocks: the cobblestone drops cap the shaft", () => {
  const estimate = estimateShelter(botWith({ carried: { wooden_pickaxe: 1 } }), ON);
  assert.deepEqual(summary(estimate), { path: "shaft", capBlocks: 0, shaftCells: 3, closes: true, why: null });
});

// One and nine cobblestone are both under WALL_IN_BLOCKS: the shaft, closed, with those blocks as the cap.
for (const count of [1, 9]) {
  test(`${count} cobblestone under a hand-stone shaft: the shaft closes with them as the cap`, () => {
    assert.deepEqual(summary(estimateShelter(botWith({ carried: { cobblestone: count } }), ON)),
      { path: "shaft", capBlocks: count, shaftCells: 3, closes: true, why: null });
  });
}

test("ten cobblestone walls in: the ring, closed, with no shaft cells", () => {
  const estimate = estimateShelter(botWith({ carried: { cobblestone: 10 } }), ON);
  assert.deepEqual(summary(estimate), { path: "ring", capBlocks: 10, shaftCells: 0, closes: true, why: null });
  assert.equal(estimate.digTicks, null);
});

test("stone two layers over air: one shaft cell, the cap has no ground to rest on, the hide does not close", () => {
  const estimate = estimateShelter(botWith({ groundY: null, cells: { "0,63,0": "stone", "0,62,0": "stone" }, carried: { cobblestone: 5 } }), ON);
  assert.deepEqual(summary(estimate), {
    path: "shaft", capBlocks: 5, shaftCells: 1, closes: false, why: "the ground under the bot cannot be dug deep enough",
  });
});

test("stone three layers over air: two shaft cells, no solid side at the cap, the hide does not close", () => {
  const estimate = estimateShelter(botWith({ groundY: null, cells: { "0,63,0": "stone", "0,62,0": "stone", "0,61,0": "stone" }, carried: { cobblestone: 5 } }), ON);
  assert.deepEqual(summary(estimate), {
    path: "shaft", capBlocks: 5, shaftCells: 2, closes: false, why: "the ground under the bot cannot be dug deep enough",
  });
});

// A stone top at y 63 around the column (the cap's sides), the shaft column under it down to y 60.
const STONE_TOP = Object.fromEntries([[-1, 0], [0, -1], [0, 0], [0, 1], [1, 0]].map(([x, z]) => [`${x},63,${z}`, "stone" as FakeCell]));
const STONE_COLUMN = Object.fromEntries([62, 61, 60].map((y) => [`0,${y},0`, "stone" as FakeCell]));
// The eight cells of the pit's two open levels beside the column: solid when a case says the sides are closed.
const SIDES_SOLID: Record<string, FakeCell> = Object.fromEntries(
  [[-1, 0], [1, 0], [0, -1], [0, 1]].flatMap(([x, z]) => [61, 62].map((y) => [`${x},${y},${z}`, "stone" as FakeCell])),
);

test("stone four layers over air, the pit's sides open: three shaft cells, the lid rests, the eight side cells need nine blocks", () => {
  const estimate = estimateShelter(botWith({ groundY: null, cells: { ...STONE_TOP, ...STONE_COLUMN }, carried: { cobblestone: 5 } }), ON);
  assert.deepEqual(summary(estimate), {
    path: "shaft", capBlocks: 5, shaftCells: 3, closes: false, why: "too few blocks to close the sides of the pit here (5 of 9)",
  });
});

test("stone four layers over air, the pit's sides solid: the lid rests and five blocks close it", () => {
  const cells = { ...STONE_TOP, ...STONE_COLUMN, ...SIDES_SOLID };
  assert.deepEqual(summary(estimateShelter(botWith({ groundY: null, cells, carried: { cobblestone: 5 } }), ON)),
    { path: "shaft", capBlocks: 5, shaftCells: 3, closes: true, why: null });
});

test("bedrock under the bot: no shaft cell, the ring with five blocks is too few for its ten cells", () => {
  const estimate = estimateShelter(botWith({ groundY: null, cells: { "0,63,0": "bedrock" }, carried: { cobblestone: 5 } }), ON);
  assert.deepEqual(summary(estimate), {
    path: "ring", capBlocks: 5, shaftCells: 0, closes: false, why: "too few blocks to wall in here (5 of 10)",
  });
  assert.equal(estimate.digTicks, null);
});

test("already enclosed by a closed cobblestone box: the enclosed path, closed, with no items", () => {
  const estimate = estimateShelter(botWith({ cells: SEALED_BOX }), ON);
  assert.deepEqual(summary(estimate), { path: "enclosed", capBlocks: 0, shaftCells: 0, closes: true, why: null });
});

test("dirt four deep and no items: the dirt drops cap the shaft", () => {
  const cells: Record<string, FakeCell> = { "0,63,0": "dirt", "0,62,0": "dirt", "0,61,0": "dirt", "0,60,0": "dirt" };
  assert.deepEqual(summary(estimateShelter(botWith({ cells }), ON)),
    { path: "shaft", capBlocks: 0, shaftCells: 3, closes: true, why: null });
});

test("the terrain's dig and place switches: no dig means no shaft, no place means no close, each with its reason", () => {
  assert.deepEqual(summary(estimateShelter(botWith({ carried: { cobblestone: 5 } }), { dig: false, place: true })),
    { path: "ring", capBlocks: 5, shaftCells: 0, closes: false, why: "too few blocks to wall in here (5 of 10)" });
  assert.deepEqual(summary(estimateShelter(botWith({ carried: { cobblestone: 16 } }), { dig: true, place: false })),
    { path: "ring", capBlocks: 16, shaftCells: 0, closes: false, why: "placing blocks is not permitted" });
});

test("a foreign protected region over the second shaft cell stops the shaft after one cell", () => {
  const bot = botWith({ carried: { cobblestone: 5 } });
  const region: ProtectedRegion = {
    regionId: 4, dimension: "overworld", owner: "Tom", label: "Tom's cellar", heldBy: "TestBot", peer: false,
    min: { x: -1, y: 58, z: -1 }, max: { x: 1, y: 62, z: 1 },
  };
  setProtectedRegionsProvider(bot, () => [region]);
  assert.deepEqual(summary(estimateShelter(bot, ON)), {
    path: "shaft", capBlocks: 5, shaftCells: 1, closes: false, why: SHAFT_REGION_WHY("(0, 62, 0)", region),
  });
});

test("a foreign region over the third shaft cell fails the hide, even with a solid side at the cap", () => {
  // The construction fails the whole hide at the region (shelter-construction.ts othersShaftCellFailure): no cap, no ring.
  const bot = botWith({ cells: { "1,64,0": "stone" }, carried: { cobblestone: 5 } });
  const region: ProtectedRegion = {
    regionId: 4, dimension: "overworld", owner: "Tom", label: "Tom's cellar", heldBy: "TestBot", peer: false,
    min: { x: -1, y: 58, z: -1 }, max: { x: 1, y: 61, z: 1 },
  };
  setProtectedRegionsProvider(bot, () => [region]);
  assert.deepEqual(summary(estimateShelter(bot, ON)), {
    path: "shaft", capBlocks: 5, shaftCells: 2, closes: false, why: SHAFT_REGION_WHY("(0, 61, 0)", region),
  });
});

test("a foreign region over the first shaft cell fails the hide, even when the ring would close", () => {
  // Six of the ring's shell cells are stone, so five cobblestone would close the ring; the region at cell 1 stops the hide first.
  const shell = shelterShell(new Vec3(0, 64, 0)).slice(0, 6);
  const cells = Object.fromEntries(shell.map((cell) => [`${cell.x},${cell.y},${cell.z}`, "stone" as FakeCell]));
  const bot = botWith({ cells, carried: { cobblestone: 5 } });
  const region: ProtectedRegion = {
    regionId: 5, dimension: "overworld", owner: "Tom", label: "Tom's cellar", heldBy: "TestBot", peer: false,
    min: { x: -1, y: 63, z: -1 }, max: { x: 1, y: 63, z: 1 },
  };
  setProtectedRegionsProvider(bot, () => [region]);
  assert.deepEqual(summary(estimateShelter(bot, ON)), {
    path: "shaft", capBlocks: 5, shaftCells: 0, closes: false, why: SHAFT_REGION_WHY("(0, 63, 0)", region),
  });
});

// A barrel and a claim's holder (the claim of holdRoomClaim: its room is x 0-2, y 63-66, z 0-2, its door's home plot
// reaches further): another owner's barrel on a shaft cell is not dug. Five cobblestone carried, the fake's stone ground.
const BARREL_CASES: readonly {
  name: string; barrel: string; shaftCells: number; why: string | null; holder?: "bot"; terrain?: { dig: boolean; place: boolean }; x?: number;
}[] = [
  { name: "a barrel of another owner on the first shaft cell is not dug", barrel: "0,63,0", shaftCells: 0, why: BARREL_WHY("barrel", "(0, 63, 0)", "Theo") },
  { name: "another owner's barrel one cell down: one cell is cut, the barrel stops the shaft", barrel: "0,62,0", shaftCells: 1, why: BARREL_WHY("barrel", "(0, 62, 0)", "Theo") },
  {
    name: "with no placing allowed the refusal says so and names moving away, never blocks", barrel: "0,63,0", shaftCells: 0, terrain: { dig: true, place: false },
    why: `shaft cell barrel at (0, 63, 0): it is "Theo"'s barrel: leave it. Placing blocks is not permitted, so no shelter can be built here or elsewhere: move away instead.`,
  },
  { name: "a barrel in the bot's own claim is no other owner's: the shaft closes as with no claim", barrel: "0,63,0", shaftCells: 3, why: null, holder: "bot" },
  { name: "another owner's barrel below the last shaft cell guards no cell of the shaft", barrel: "0,60,0", shaftCells: 3, why: null },
  { name: "the next action from the barrel refusal: one column aside over plain stone, the shaft closes", barrel: "0,63,0", shaftCells: 3, why: null, x: 1.5 },
];

for (const { name, barrel, shaftCells, why, holder, terrain = ON, x = 0.5 } of BARREL_CASES) {
  test(name, async () => {
    using data = temporaryBotData();
    const bot = botWith({ cells: { [barrel]: "barrel" }, carried: { cobblestone: 5 }, position: new Vec3(x, 64, 0.5) });
    await holdRoomClaim(data, bot, holder === "bot" ? bot.username : "Theo");
    assert.deepEqual(summary(estimateShelter(bot, terrain)), { path: "shaft", capBlocks: 5, shaftCells, closes: why === null, why });
  });
}

test("a body in the air is priced grounded and dry, as on the stone floor", () => {
  const grounded = botWith();
  const airborne = botWith();
  airborne.entity.onGround = false;
  assert.equal(estimateShelter(airborne, ON).digTicks, estimateShelter(grounded, ON).digTicks);
});

test("the estimate is a read: the world and the inventory stay as they were", () => {
  const bot = botWith({ carried: { cobblestone: 5, wooden_pickaxe: 1 } });
  const snapshot = () => ({ stone: bot.blockAt(STONE_CELL)?.name, items: bot.inventory.items().map((item) => `${item.name}:${item.count}`) });
  const before = snapshot();
  estimateShelter(bot, ON);
  assert.deepEqual(snapshot(), before);
});

test("the estimate's cost: p95 of 1000 calls on the four-layer stone shaft, printed for the facts file", () => {
  const bot = botWith();
  const samples: number[] = [];
  for (let call = 0; call < 1000; call += 1) {
    const started = performance.now();
    estimateShelter(bot, ON);
    samples.push(performance.now() - started);
  }
  samples.sort((left, right) => left - right);
  const p95 = samples[Math.floor(samples.length * 0.95)]!;
  console.log(`shelter estimate p95 ${p95.toFixed(3)} ms over ${samples.length} calls`);
  assert.ok(Number.isFinite(p95));
});

// The shaft's column and its cap ring: the cap rests on the ring's stone, the three dug cells are the column.
const RING_OF_STONE = Object.fromEntries([[-1, 0], [0, -1], [1, 0], [0, 1]].map(([x, z]) => [`${x},63,${z}`, "stone" as FakeCell]));

const ANDESITE_COLUMN = { "0,63,0": "andesite" as FakeCell, "0,62,0": "andesite" as FakeCell, "0,61,0": "andesite" as FakeCell, "0,60,0": "andesite" as FakeCell };

test("andesite under the feet, a pickaxe and no blocks, the pit's sides open: the dug drops do not close the sides", () => {
  // The sides take carried blocks only: eight cells to fill and the lid, nine blocks, none carried.
  const estimate = estimateShelter(botWith({ groundY: null, cells: { ...RING_OF_STONE, ...ANDESITE_COLUMN }, carried: { wooden_pickaxe: 1 } }), ON);
  assert.deepEqual(summary(estimate), {
    path: "shaft", capBlocks: 0, shaftCells: 3, closes: false, why: "too few blocks to close the sides of the pit here (0 of 9)",
  });
});

test("andesite under the feet, a pickaxe and no blocks, the pit's sides solid: the dug andesite drops are the cap, the shaft closes", () => {
  const cells = { ...RING_OF_STONE, ...ANDESITE_COLUMN, ...SIDES_SOLID };
  const estimate = estimateShelter(botWith({ groundY: null, cells, carried: { wooden_pickaxe: 1 } }), ON);
  assert.deepEqual(summary(estimate), { path: "shaft", capBlocks: 0, shaftCells: 3, closes: true, why: null });
});

test("a caller's own list: a dug full block outside it does not cap the shaft", () => {
  const estimate = estimateShelter(botWith({ groundY: null, cells: { ...RING_OF_STONE, ...ANDESITE_COLUMN }, carried: { wooden_pickaxe: 1 } }), ON, ["cobblestone"]);
  assert.equal(estimate.closes, false);
});

// The pit of the default stone floor: the bot's column is 63, 62, 61; the open side is the cell west of the column.
const OPEN_WEST_LOWER = { "-1,61,0": "air" as FakeCell };

for (const [carried, closes] of [[0, false], [1, false], [2, true]] as const) {
  test(`a lower cell open on one side, ${carried} cobblestone: ${closes ? "the shaft closes on two blocks" : "too few blocks for the side"}`, () => {
    const estimate = estimateShelter(botWith({ cells: OPEN_WEST_LOWER, carried: { cobblestone: carried } }), ON);
    assert.deepEqual(summary(estimate), {
      path: "shaft", capBlocks: carried, shaftCells: 3, closes,
      why: closes ? null : `too few blocks to close the sides of the pit here (${carried} of 2)`,
    });
  });
}

test("two open cells on the west side: two blocks are short of three, three close it", () => {
  const cells = { "-1,61,0": "air" as FakeCell, "-1,62,0": "air" as FakeCell };
  assert.deepEqual(summary(estimateShelter(botWith({ cells, carried: { cobblestone: 2 } }), ON)),
    { path: "shaft", capBlocks: 2, shaftCells: 3, closes: false, why: "too few blocks to close the sides of the pit here (2 of 3)" });
  assert.equal(estimateShelter(botWith({ cells, carried: { cobblestone: 3 } }), ON).closes, true);
});

test("dirt under the feet and one open side, no item: the dirt drops do not close the sides, two cobblestone do", () => {
  const cells = { "0,63,0": "dirt" as FakeCell, "0,62,0": "dirt" as FakeCell, "0,61,0": "dirt" as FakeCell, "-1,61,0": "air" as FakeCell };
  assert.deepEqual(summary(estimateShelter(botWith({ cells }), ON)),
    { path: "shaft", capBlocks: 0, shaftCells: 3, closes: false, why: "too few blocks to close the sides of the pit here (0 of 2)" });
  assert.equal(estimateShelter(botWith({ cells, carried: { cobblestone: 2 } }), ON).closes, true);
});

// The cells of each pit: head first (only the upper west cell has a face), extension first (neither west cell has one).
// The order is asserted in shelter-shaft.test.ts; here each pit's count is asserted: short by one, then closing.
const PIT_COUNTS = [
  {
    name: "head first",
    cells: ["-1,60,0", "-1,61,0", "-1,62,0", "-2,61,0", "-1,61,1", "-1,61,-1"],
    need: 3,
  },
  {
    name: "extension first",
    cells: ["-1,60,0", "-1,61,0", "-1,62,0", "-1,63,0", "-2,61,0", "-2,62,0", "-1,61,1", "-1,61,-1", "-1,62,1", "-1,62,-1"],
    need: 4,
  },
] as const;

for (const pit of PIT_COUNTS) {
  test(`${pit.name}: the pit needs ${pit.need} blocks, short by one it is not closed, with them it closes`, () => {
    const cells = Object.fromEntries(pit.cells.map((cell) => [cell, "air" as FakeCell]));
    const short = pit.need - 1;
    assert.deepEqual(summary(estimateShelter(botWith({ cells, carried: { cobblestone: short } }), ON)),
      { path: "shaft", capBlocks: short, shaftCells: 3, closes: false, why: `too few blocks to close the sides of the pit here (${short} of ${pit.need})` });
    assert.equal(estimateShelter(botWith({ cells, carried: { cobblestone: pit.need } }), ON).closes, true);
  });
}

test("water or lava beside a shaft cell: beside the second cell one shaft cell and no close; beside the first, no shaft, the ring", () => {
  for (const liquid of ["water", "lava"] as const) {
    const second = estimateShelter(botWith({ cells: { "-1,62,0": liquid }, carried: { cobblestone: 5 } }), ON);
    assert.deepEqual(summary(second), {
      path: "shaft", capBlocks: 5, shaftCells: 1, closes: false, why: "the ground under the bot cannot be dug deep enough",
    }, `${liquid} beside the second cell`);
    const first = estimateShelter(botWith({ cells: { "-1,63,0": liquid }, carried: { cobblestone: 5 } }), ON);
    assert.equal(first.path, "ring", `${liquid} beside the first cell`);
    assert.equal(first.shaftCells, 0, `${liquid} beside the first cell`);
  }
});

// A pit side cell is filled by the carried blocks; another owner's (their region, their chest) is refused as a shaft
// cell of theirs is. The refusal names the side cell, its reason and the next step.
const PIT_SIDE_NEXT = `Another spot or ${WALL_IN_BLOCKS} blocks to wall in with would let the hide finish.`;
const TOM_CELLAR: ProtectedRegion = {
  regionId: 6, dimension: "overworld", owner: "Tom", label: "Tom's cellar", heldBy: "TestBot", peer: false,
  min: { x: -1, y: 61, z: 0 }, max: { x: -1, y: 61, z: 0 },
};
const PIT_SIDE_OWNERS = [
  { name: "a region of another owner over an open side: not closed, with the region's words", lower: "air", region: TOM_CELLAR,
    why: `pit side cell air at (-1, 61, 0): it is ${regionRefusalText(TOM_CELLAR)}. ${PIT_SIDE_NEXT}` },
  { name: "another owner's chest on a side: not closed, with the guard's words", lower: "chest", holder: "Theo",
    why: `pit side cell chest at (-1, 61, 0): it is "Theo"'s chest: leave it. ${PIT_SIDE_NEXT}` },
  { name: "the bot's own chest on a side: counted as a cell to fill, the estimate closes", lower: "chest", holder: "bot", why: null },
] as const;

for (const row of PIT_SIDE_OWNERS) {
  test(row.name, async () => {
    using data = temporaryBotData();
    const bot = botWith({ cells: { "-1,61,0": row.lower, "-1,62,0": "air" }, carried: { cobblestone: 5 } });
    if ("region" in row) setProtectedRegionsProvider(bot, () => [row.region]);
    if ("holder" in row) {
      await holdClaim(data, bot, row.holder === "bot" ? bot.username : row.holder, {
        sign: { x: 3, y: 63, z: 0 }, signBlock: "oak_wall_sign", door: null, min: { x: -2, y: 60, z: -1 }, max: { x: 2, y: 66, z: 1 },
      });
    }
    assert.deepEqual(summary(estimateShelter(bot, ON)),
      { path: "shaft", capBlocks: 5, shaftCells: 3, closes: row.why === null, why: row.why });
  });
}
