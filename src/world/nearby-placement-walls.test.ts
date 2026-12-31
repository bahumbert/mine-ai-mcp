// What counts as indoors at home: a roofed cell only ranks first when a filling from it stays inside walls.
import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { createFakeBot, createFakeClock, type FakeCell } from "../test-support/fake-bot/index.js";
import { fill, homePlot, setDoor } from "../test-support/home-house.js";
import { cellKey } from "../utils/index.js";
import { homeGround, homeRank, placeCarriedBlockNearby } from "./nearby-placement.js";
import { setProtectedRegionsProvider } from "./protected-regions.js";

/**
 * The home plot's stone ground (top y=61) and one room: walls of `wall` at x -2..2, z 0..4 (y 62..64), air inside
 * x -1..1, z 1..3, a roof at y=65 over x -3..3, z -1..5 when `eaves` (a block past the walls), else over the walls only.
 * `gap` takes the one wall block at (2, 62, 2). The door is shut (its cells (0, 62..63, 0) are the oak door) or `open`.
 */
function house({ wall = "stone", eaves = true, gap = false, door = "shut", doorAir = false }: { wall?: string; eaves?: boolean; gap?: boolean; door?: "open" | "shut"; doorAir?: boolean } = {}) {
  const cells: Record<string, FakeCell> = {};
  fill(cells, "stone", [-8, 50, -8], [8, 61, 8]);
  fill(cells, wall, [-2, 62, 0], [2, 64, 4]);
  fill(cells, "air", [-1, 62, 1], [1, 64, 3]);
  if (eaves) fill(cells, "stone", [-3, 65, -1], [3, 65, 5]);
  else fill(cells, "stone", [-2, 65, 0], [2, 65, 4]);
  if (gap) fill(cells, "air", [2, 62, 2], [2, 62, 2]);
  // H1: an empty doorway (no door hung, both cells air) counts as wall, so the room is enclosed.
  setDoor(cells, doorAir ? "open" : "shut");
  if (door === "open") {
    for (const [y, half] of [[62, "lower"], [63, "upper"]] as const) {
      cells[cellKey(new Vec3(0, y, 0))] = { name: "oak_door", properties: { half, open: true, facing: "south" } };
    }
  }
  return cells;
}

/** A bot standing at `feet` in its home plot, carrying a crafting table, on a mocked clock. */
function botAt(cells: Record<string, FakeCell>, feet: Vec3) {
  const harness = createFakeBot({
    cells, groundY: null, position: { x: feet.x + 0.5, y: feet.y, z: feet.z + 0.5 }, carried: { crafting_table: 1 },
    username: "Ayla", gameMode: "creative", clock: createFakeClock({ mode: "mocked" }),
  });
  setProtectedRegionsProvider(harness.bot, () => [homePlot()]);
  return harness;
}

// Each row: a house, two cells, and their home ranks (the room's cell first, then the cell under the eaves or in the open).
const ROWS: { name: string; house: Parameters<typeof house>[0]; cells: Vec3[]; ranks: number[] }[] = [
  {
    name: "a cell under the eaves outside the walls is roofed but not enclosed (rank 1); the sealed room's cell is rank 0",
    house: {}, cells: [new Vec3(0, 62, 2), new Vec3(3, 62, 2)], ranks: [0, 1],
  },
  {
    name: "a room walled with glass panes is enclosed like a stone one: its roofed cell is rank 0, the eaves cell rank 1",
    house: { wall: "glass_pane" }, cells: [new Vec3(0, 62, 2), new Vec3(3, 62, 2)], ranks: [0, 1],
  },
  {
    name: "a room with one wall block missing is not enclosed: its roofed cell is rank 1, an open cell of the plot rank 2",
    house: { eaves: false, gap: true }, cells: [new Vec3(1, 62, 2), new Vec3(4, 62, 2)], ranks: [1, 2],
  },
  {
    name: "a room whose door is left open is still walled: the door is no way out, so its cell is rank 0, the eaves cell rank 1",
    house: { door: "open" }, cells: [new Vec3(0, 62, 2), new Vec3(3, 62, 2)], ranks: [0, 1],
  },
  {
    name: "a room whose door cells are air (H1): the door's cells count as wall, so the room is enclosed at both heights: rank 0, the eaves cell rank 1",
    house: { doorAir: true }, cells: [new Vec3(0, 62, 2), new Vec3(0, 63, 2), new Vec3(3, 62, 2)], ranks: [0, 0, 1],
  },
  // Control (H1 mutant: the door cell seals the plot).
  {
    name: "a roof with no walls and air door cells: the cell under it is open to the plot, rank 1",
    house: { wall: "air", doorAir: true }, cells: [new Vec3(0, 62, 2)], ranks: [1],
  },
];

for (const row of ROWS) {
  test(row.name, () => {
    const { bot } = botAt(house(row.house), new Vec3(0, 62, -2));
    const ground = homeGround(bot, new Vec3(0, 62, -2))!;
    const ranks = row.cells.map((cell) => homeRank(bot, ground, [cell]));
    assert.deepEqual(ranks, row.ranks);
  });
}

// H1's bounds: only door height and the cell above are the doorway's. `enclosed` is read, not the rank: at y 64 the roof
// is too low over the cell to count.
test("an empty doorway is two cells high: air above it lets the room out, air below it is no wall", () => {
  const cells = { ...house({ doorAir: true }), [cellKey(new Vec3(0, 64, 0))]: "air", [cellKey(new Vec3(0, 61, 0))]: "air" };
  const { bot } = botAt(cells, new Vec3(0, 62, -2));
  const ground = homeGround(bot, new Vec3(0, 62, -2))!;
  assert.equal(ground.enclosed(new Vec3(0, 64, 2)), false, "the lintel's cell is open");
  assert.equal(ground.enclosed(new Vec3(0, 61, 0)), true, "the cell under the door, stone all round, is no door cell");
});

test("a table at home goes into the sealed room, not on the nearer cell under the eaves outside its wall", async () => {
  const { bot, clock } = botAt(house(), new Vec3(4, 62, 3));
  // The room is out of sight from here (the wall is between): the bot takes a step to see into it, as at home it does.
  const walk = async (spot: Vec3) => {
    bot.entity.position = spot.offset(0.5, 0, 0.5);
  };
  using _timers = clock.install();
  const result = await clock.settle(placeCarriedBlockNearby(bot, "crafting_table", { walk }), 50);
  assert.equal(result.kind, "placed", JSON.stringify(result));
  if (result.kind === "placed") {
    assert.ok(Math.abs(result.position.x) <= 1 && result.position.z >= 1 && result.position.z <= 3, JSON.stringify(result.position));
  }
});
