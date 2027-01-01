// Tests of the light plan (plan 2026-12-11-l6-light-at-home Task 3): the zones of a home, their free spots, the lights already
// there and the greedy grid. Pure code: the reads come from the brain fake's world (`FakeRuntime`), its kinds from Task 1.
import assert from "node:assert/strict";
import test from "node:test";
import { planTemplate } from "../building/plan.ts";
import { templateFor } from "../building/templates.ts";
import type { HomeRecord } from "../mind.ts";
import type { BlockArea, BlockKind, Position, ProtectedArea } from "../runtime-client.ts";
import { FakeRuntime } from "../testing.ts";
import { villageRowsSeenBy } from "../testing-land.ts";
import { plotBox } from "../../../src/world/plots.ts";
import { houseBox } from "../building/house-site.ts";
import { areaGrid, boxCells, footprintOf, lightSpacing, planLight, roomBox, roomCells, zoneLights, zoneSpots } from "./light-plan.ts";

/** The plain boxes of the home's area: `areaGrid` without its heights and fields (the cells only). */
const areaBoxes = (...args: Parameters<typeof areaGrid>) => areaGrid(...args).map(({ min, max }) => ({ min, max }));
const at = (x: number, y: number, z: number): Position => ({ x, y, z });
const keyOf = ({ x, y, z }: Position) => `${x},${y},${z}`;
const keysOf = (cells: readonly Position[]) => cells.map(keyOf).sort();

/** A small medieval house facing north, door at (0, 64, 0): floor row y 63 (x -1..1, z 1..3), room air y 64..66 (listed from `planHouse`, probe 2026-12-12). */
const DOOR = at(0, 64, 0);
const HOUSE = { size: "small", style: "medieval", door: DOOR, facing: "north", materials: {} } as const;
const HOME: HomeRecord = { name: "your home", door: DOOR, facing: "north", dimension: "overworld", min: at(-4, 62, -2), max: at(4, 69, 6), house: HOUSE };

test("the home record of these tests is the box `build` protects", () => {
  const box = houseBox(planTemplate(templateFor("medieval-small")!, { door: DOOR, facing: "north" }).batches.flat());
  assert.deepEqual({ min: HOME.min, max: HOME.max }, box);
});

/** A read of the fake's world over a box, as the runtime's box read gives it: names, and per kind the game tags and `known`. */
async function readOf(world: Readonly<Record<string, string>>, min: Position, max: Position, hand: Readonly<Record<string, Partial<BlockKind>>> = {}): Promise<BlockArea> {
  const runtime = new FakeRuntime();
  for (const [key, name] of Object.entries(world)) runtime.world.set(key, name);
  const read = await runtime.blocksIn(min, max);
  return { blocks: read.blocks, kinds: Object.fromEntries(Object.entries(read.kinds).map(([name, kind]): [string, BlockKind] => [name, { ...kind, ...hand[name] }])) };
}

const own = (regionId: number, min: Position, max: Position, label = "farm plot", owner = "Xena"): ProtectedArea => ({ regionId, label, owner, min, max });

test("one spacing for both zones, from the light of the block placed, with no second parameter (owner O2)", () => {
  assert.equal(lightSpacing(14), 6, "a torch");
  assert.equal(lightSpacing(15), 7, "a lantern or glowstone");
  assert.equal(lightSpacing(3), 1, "the least light that still has a spacing");
  assert.equal(lightSpacing(2), 0, "too little light to space");
  assert.equal(lightSpacing.length, 1, "no zone, no override");
});

test("room cells are the 9 cells one above the floor of the home's plan, turned with its door; the doorstep and the walls are not among them", () => {
  const expected = [-1, 0, 1].flatMap((x) => [1, 2, 3].map((z) => keyOf(at(x, 64, z)))).sort();
  assert.deepEqual(keysOf(roomCells(HOME)), expected);
  assert.deepEqual(roomBox(HOME), { min: at(-1, 63, 1), max: at(1, 66, 3) }, "the floor row under the cells to the top of the room");
  // A door facing east has the room behind it, to the west.
  const east: HomeRecord = { ...HOME, facing: "east", house: { ...HOUSE, facing: "east" } };
  assert.deepEqual(keysOf(roomCells(east)), [-3, -2, -1].flatMap((x) => [-1, 0, 1].map((z) => keyOf(at(x, 64, z)))).sort());
});

/** A plot row of the store as the runtime reports it: the game's box of its kind around its centre (`plotBox`), its kind, its land. */
const plotRow = (regionId: number, kind: "home" | "farm", centre: Position, landId: number, owner = "Xena"): ProtectedArea => ({
  regionId, label: `${kind} plot`, owner, ...plotBox(kind, centre), plot: { kind, centre }, landId,
});
/** The home plot (21 x 21 around the door) and a farm plot (13 x 13) of the land 1. */
const HOME_PLOT = plotRow(1, "home", DOOR, 1);
const farmPlot = (regionId: number, centre: Position) => plotRow(regionId, "farm", centre, 1);
/** The reads of a box by `view_blocks` (`runtime-client.ts`: 9 wide on x and z, 7 high per read), the row below it included (`readBoxes`). */
const readsOf = (box: { min: Position; max: Position }) => Math.ceil((box.max.x - box.min.x + 1) / 9) * Math.ceil((box.max.z - box.min.z + 1) / 9) * Math.ceil((box.max.y - box.min.y + 2) / 7);
const ring = { min: at(-12, 62, -10), max: at(12, 69, 14) };

test("area on the village land: a mover reads its home, its farm joined to the host's home by contact and its own box; the host reads its home only", () => {
  // Each bot's store holds the others' rows as village rows, never its own.
  const rowsOf = (self: string) => [
    ...villageRowsSeenBy(self, [
      plotRow(1, "home", DOOR, 1, "Xena"),
      plotRow(2, "home", at(21, 64, 8), 1, "Dirk"),
      plotRow(3, "farm", at(-17, 64, 0), 3, "Dirk"),
      plotRow(4, "farm", at(0, 64, -17), 1, "Ayla"),
    ]),
    own(5, at(34, 62, 8), at(37, 64, 11), "warehouse", "Dirk"),
  ];
  const columns = (boxes: { min: Position; max: Position }[]) => boxes.map(({ min, max }) => [min.x, min.z, max.x, max.z]);
  assert.deepEqual(columns(areaBoxes({ ...HOME, door: at(21, 64, 8) }, rowsOf("Dirk"), "Dirk", at(21, 64, 8))), [[11, -2, 31, 18], [-23, -6, -11, 6], [34, 8, 37, 11]]);
  assert.deepEqual(columns(areaBoxes(HOME, rowsOf("Xena"), "Xena", DOOR)), [[-10, -10, 10, 10]]);
});

test("a plain home with no plot: its area is its box grown by 8 on x and z, with the rows of the home box (an old home keeps its ring)", () => {
  assert.deepEqual(areaBoxes(HOME, [], "Xena", DOOR), [ring]);
});

test("the area is the land's plots: the home plot and each farm plot of its land, each cut to the 6 rows above and below its centre", () => {
  const farm = farmPlot(2, at(14, 64, 0));
  assert.deepEqual(areaBoxes(HOME, [HOME_PLOT, farm], "Xena", DOOR), [
    { min: at(-10, 60, -10), max: at(10, 70, 10) },
    { min: at(8, 60, -6), max: at(20, 70, 6) },
  ]);
});

test("the reads stay within 72, and the plots nearest the bot are read first: the home plot (18), then the farm the bot stands at (8), the farm nearest the home left out", () => {
  const farms = Array.from({ length: 8 }, (_, k) => farmPlot(10 + k, at(14 + 20 * k, 64, 0)));
  const boxes = areaBoxes(HOME, [HOME_PLOT, ...farms], "Xena", at(14 + 20 * 7, 64, 0));
  assert.equal(readsOf(boxes[0]!), 18, "the home plot: 3 x 3 x 2");
  assert.deepEqual(boxes[1], { min: at(14 + 20 * 7 - 6, 60, -6), max: at(14 + 20 * 7 + 6, 70, 6) }, "the farm the bot stands at is the first farm read");
  assert.equal(boxes.reduce((sum, box) => sum + readsOf(box), 0), 66, "home 18 + six farms of 8");
  assert.equal(boxes.length, 7, "the seventh farm would make 74 reads");
  assert.equal(boxes.some((box) => box.min.x === 14 - 6), false, "the farm nearest the home is not read");
});

test("an old farm 3 blocks from the home plot is still lit, cut to the 6 rows about the door", () => {
  const old = own(5, at(13, 62, 0), at(16, 64, 3));
  assert.deepEqual(areaBoxes(HOME, [HOME_PLOT, old], "Xena", DOOR)[1], { min: at(13, 62, 0), max: at(16, 64, 3) });
});

test("an old own box with a gap of 8 blocks from a land plot is read; a gap of 9 is not", () => {
  assert.equal(areaBoxes(HOME, [HOME_PLOT, own(5, at(18, 62, 0), at(21, 64, 3))], "Xena", DOOR).length, 2, "a gap of 8: 18 - 10");
  assert.equal(areaBoxes(HOME, [HOME_PLOT, own(5, at(19, 62, 0), at(22, 64, 3))], "Xena", DOOR).length, 1, "a gap of 9");
});

test("an old own box with no home plot beside it is not read: the home keeps only its ring", () => {
  assert.deepEqual(areaBoxes(HOME, [own(5, at(13, 62, 0), at(16, 64, 3))], "Xena", DOOR), [ring]);
});

test("a plotless own box lying inside a plot already read (a house in the home plot) is not read a second time", () => {
  const house = own(5, at(-3, 62, 0), at(3, 66, 4));
  assert.deepEqual(areaBoxes(HOME, [HOME_PLOT, house], "Xena", DOOR), [{ min: at(-10, 60, -10), max: at(10, 70, 10) }], "its columns and rows are the home plot's");
});

test("a plotless own box that pokes out of a plot already read is read: two columns past its edge, or one row below its cut", () => {
  const astride = own(6, at(9, 62, 0), at(12, 64, 3));
  assert.deepEqual(areaBoxes(HOME, [HOME_PLOT, astride], "Xena", DOOR)[1], { min: at(9, 62, 0), max: at(12, 64, 3) }, "x 11..12 lie past the plot's max x 10");
  const below = own(8, at(-3, 59, 0), at(3, 66, 4));
  assert.equal(areaBoxes(HOME, [HOME_PLOT, below], "Xena", DOOR).length, 2, "its row 59 is below the plot's cut (60..70)");
});

test("a plotless own box exactly the plot's cut is inside the plot already read: not read twice", () => {
  const exact = own(7, at(-10, 60, -10), at(10, 70, 10));
  assert.equal(areaBoxes(HOME, [HOME_PLOT, exact], "Xena", DOOR).length, 1);
});

test("another owner's plot and box, and a leveling margin, are left out of the area", () => {
  const tom = plotRow(3, "farm", at(14, 64, 0), 3, "Tom");
  const leveling = own(4, at(13, 62, 0), at(16, 64, 3), "leveling 7");
  assert.deepEqual(areaBoxes(HOME, [HOME_PLOT, tom, leveling], "Xena", DOOR), [{ min: at(-10, 60, -10), max: at(10, 70, 10) }]);
});

test("an old box of 7 rows is read one row lower too (8 rows, 2 reads): 6 such boxes after the home plot and six farms leave room for 3 within 72", () => {
  const farms = Array.from({ length: 6 }, (_, k) => farmPlot(10 + k, at(14 + 20 * k, 64, 0)));
  // Each old box: 9 x 9 columns in the farm's x, z 12..20 (6 blocks past the farm's z edge 6), rows 62..68 (7 rows, read as 8).
  const olds = Array.from({ length: 6 }, (_, k) => own(30 + k, at(12 + 20 * k, 62, 12), at(20 + 20 * k, 68, 20)));
  const boxes = areaBoxes(HOME, [HOME_PLOT, ...farms, ...olds], "Xena", DOOR);
  assert.equal(boxes.length, 10, "home, six farms, then 3 old boxes: 18 + 48 + 3 x 2 = 72; a fourth would make 74");
});

test("an old own box is read only within 8 blocks on z too: a gap of 8 on z is read, 9 is not", () => {
  assert.equal(areaBoxes(HOME, [HOME_PLOT, own(5, at(0, 62, 18), at(3, 64, 21))], "Xena", DOOR).length, 2, "a gap of 8 on z: 18 - 10");
  assert.equal(areaBoxes(HOME, [HOME_PLOT, own(5, at(0, 62, 19), at(3, 64, 22))], "Xena", DOOR).length, 1, "a gap of 9 on z");
});

test("an old own box is cut to the 6 rows about the door, whatever its height: y 40..90 becomes 58..70", () => {
  assert.deepEqual(areaBoxes(HOME, [HOME_PLOT, own(5, at(13, 40, 0), at(16, 90, 3))], "Xena", DOOR)[1], { min: at(13, 58, 0), max: at(16, 70, 3) });
});

test("a farm plot of another land beside the home plot is not in its area; neither is a plot or box of another dimension", () => {
  const otherLand = plotRow(2, "farm", at(14, 64, 0), 2);
  assert.equal(areaBoxes(HOME, [HOME_PLOT, otherLand], "Xena", DOOR).length, 1, "a farm of land 2");
  const nether = { ...farmPlot(3, at(14, 64, 0)), dimension: "the_nether" };
  assert.equal(areaBoxes(HOME, [HOME_PLOT, nether], "Xena", DOOR).length, 1, "a farm plot in the Nether");
  assert.equal(areaBoxes(HOME, [HOME_PLOT, { ...own(5, at(13, 62, 0), at(16, 64, 3)), dimension: "the_nether" }], "Xena", DOOR).length, 1, "an old box in the Nether");
});

test("an old box too big for the budget is skipped whole, and a small old box after it is still read", () => {
  // 61 x 61 columns (7 x 7 reads) and rows 40..90, cut to 58..70 (2 reads): 98 reads, over the 54 left after the home plot.
  const big = own(5, at(-10, 40, -10), at(50, 90, 50));
  const small = own(6, at(0, 62, 18), at(3, 64, 21));
  const boxes = areaBoxes(HOME, [HOME_PLOT, big, small], "Xena", DOOR);
  assert.equal(boxes.length, 2, "the home plot and the small box only");
  assert.deepEqual(boxes[1], { min: at(0, 62, 18), max: at(3, 64, 21) }, "the small box read, its rows within the door's");
});

test("the area is cut to the 6 rows above and below a plot's centre: row centre + 6 stays, centre + 7 goes", () => {
  // A farm plot at centre y 64 with its columns, its rows set to minY..maxY for the case.
  const tall = (minY: number, maxY: number) => ({ ...plotRow(2, "farm", at(14, 64, 0), 1), min: at(8, minY, -6), max: at(20, maxY, 6) });
  assert.deepEqual(areaBoxes(HOME, [HOME_PLOT, tall(40, 90)], "Xena", DOOR)[1], { min: at(8, 58, -6), max: at(20, 70, 6) }, "cut on both sides");
  assert.deepEqual(areaBoxes(HOME, [HOME_PLOT, tall(70, 80)], "Xena", DOOR)[1], { min: at(8, 70, -6), max: at(20, 70, 6) }, "centre + 6");
  assert.deepEqual(areaBoxes(HOME, [HOME_PLOT, tall(50, 58)], "Xena", DOOR)[1], { min: at(8, 58, -6), max: at(20, 58, 6) }, "centre - 6");
  assert.equal(areaBoxes(HOME, [HOME_PLOT, tall(71, 80)], "Xena", DOOR).length, 1, "centre + 7 is cut to nothing");
});

test("box cells list each cell of the boxes once, overlaps included", () => {
  const cells = boxCells([{ min: at(0, 64, 0), max: at(1, 64, 1) }, { min: at(1, 64, 1), max: at(2, 64, 1) }]);
  assert.deepEqual(keysOf(cells), ["0,64,0", "0,64,1", "1,64,0", "1,64,1", "2,64,1"]);
});

test("a spot of the area is a free cell on solid ground, and never a roof, a leaf top, someone else's box, a flower or an unread cell", async () => {
  const world = {
    "6,64,6": "short_grass", "7,64,7": "dandelion", "8,64,8": "unloaded", "9,65,9": "stone", "10,63,10": "oak_leaves", "11,63,12": "water", "12,63,12": "air",
    "0,68,2": "stone", "15,64,15": "seagrass",
  };
  const read = await readOf(world, at(-12, 62, -10), at(24, 70, 24), {
    // seagrass as the runtime's `kindOf` gives it on the 1.21.4 registry (probe of the task review, 2026-12-12): not solid, not a full cube,
    // `fluid` true (a water plant: `holdsWater`), tag `replaceable` (block-tags 1.21.4.json). The fake has no water plant.
    seagrass: { solid: false, fullCube: false, fluid: true, tags: ["replaceable"] },
  });
  const foreign = [own(9, at(13, 60, 9), at(15, 70, 11), "farm plot", "Tom")];
  const candidates = [
    at(5, 64, 2), at(4, 64, 2), at(0, 64, 2), at(0, 69, 2), at(0, 64, 7), at(0, 64, -3), at(0, 64, -2), at(4, 64, 6), at(5, 64, 6),
    at(10, 64, 10), at(12, 64, 10), at(13, 64, 10), at(15, 64, 10), at(16, 64, 10),
    at(6, 64, 6), at(7, 64, 7), at(8, 64, 8), at(9, 64, 9), at(11, 64, 12), at(12, 64, 12), at(15, 64, 15), at(60, 64, 60),
  ];
  const spots = zoneSpots(read, candidates, HOME, "area", foreign);
  assert.deepEqual(keysOf(spots), keysOf([
    at(5, 64, 2), at(0, 64, 7), at(0, 64, -3), at(5, 64, 6), at(12, 64, 10), at(16, 64, 10), at(6, 64, 6),
  ]));
  // Why the others went, in the order above: (4,64,2) (0,64,2) (0,69,2) (0,64,-2) (4,64,6) in the home's footprint columns (x -4..4, z -2..6);
  // (10,64,10) on a leaf top; (13..15,64,10) in Tom's box; (7,64,7) a dandelion (no replaceable tag); (8,64,8) unread (unloaded);
  // (9,64,9) under stone; (11,64,12) over water; (12,64,12) over a hole; (15,64,15) seagrass (replaceable, holds water); (60,64,60) outside the read.
});

test("the cell above the read's top row is not judged, so a spot on the top row stays", async () => {
  const read = await readOf({}, at(0, 62, 0), at(10, 64, 10));
  assert.deepEqual(zoneSpots(read, [at(8, 64, 8)], HOME, "area", []), [at(8, 64, 8)]);
});

test("a spot of the room is a free floor cell inside the walls: a chest or a placed torch takes its cell away, the footprint rule does not apply", async () => {
  const read = await readOf({ "-1,64,1": "chest", "0,64,2": "torch" }, roomBox(HOME).min, roomBox(HOME).max);
  const spots = zoneSpots(read, roomCells(HOME), HOME, "interior", []);
  assert.equal(spots.length, 7);
  assert.ok(!keysOf(spots).includes("-1,64,1") && !keysOf(spots).includes("0,64,2"));
});

test("lights: the interior counts only the lights inside the walls, the area every light but the ones inside the home's box", async () => {
  const read = await readOf({ "0,64,2": "torch", "6,64,2": "torch", "7,64,2": "brown_mushroom", "-1,66,3": "glowstone" }, at(-12, 62, -10), at(12, 69, 14));
  assert.deepEqual(zoneLights(read, HOME, "interior").map(({ at: where, emitLight }) => `${keyOf(where)}:${emitLight}`).sort(), ["-1,66,3:15", "0,64,2:14"]);
  assert.deepEqual(zoneLights(read, HOME, "area").map(({ at: where, emitLight }) => `${keyOf(where)}:${emitLight}`).sort(), ["6,64,2:14", "7,64,2:1"]);
});

/** A flat grid of spots at the door's height, `from`..`to` on x and z. */
const flat = (from: number, to: number): Position[] => Array.from({ length: to - from + 1 }, (_, i) => Array.from({ length: to - from + 1 }, (_, j) => at(from + i, 64, from + j))).flat();
const ZONE_13 = [{ min: at(0, 64, 0), max: at(12, 64, 12) }];

test("a torch grid on open ground: the points the first torches leave uncovered get a torch, the corners and the middle", () => {
  const plan = planLight(flat(0, 12), [], 6, 14, 64, ZONE_13);
  assert.deepEqual(plan.uncovered, [at(0, 64, 0), at(0, 64, 12), at(6, 64, 6), at(12, 64, 0), at(12, 64, 12)]);
  assert.deepEqual([plan.noSpot, plan.points], [0, 9]);
});

test("a light covers a point while its reach left over is at least the spacing: 7 blocks away does, 8 does not; a mushroom never does", () => {
  const row = [{ min: at(0, 64, 0), max: at(12, 64, 0) }];
  const spots = flat(0, 12).filter((spot) => spot.z === 0);
  assert.deepEqual(planLight(spots, [{ at: at(7, 64, 0), emitLight: 14 }], 6, 14, 64, row).uncovered, [], "7 + 6 <= 13: every point of the row is covered");
  assert.deepEqual(planLight(spots, [{ at: at(8, 64, 0), emitLight: 14 }], 6, 14, 64, row).uncovered, [at(0, 64, 0)], "8 + 6 > 13: the first point is not");
  assert.deepEqual(planLight(spots, [{ at: at(3, 68, 0), emitLight: 14 }], 6, 14, 64, [{ min: at(0, 64, 0), max: at(0, 64, 0) }]).uncovered, [], "3 across and 4 up is 7");
  assert.deepEqual(planLight(spots, [{ at: at(3, 69, 0), emitLight: 14 }], 6, 14, 64, [{ min: at(0, 64, 0), max: at(0, 64, 0) }]).uncovered, [at(0, 64, 0)], "3 across and 5 up is 8");
  assert.deepEqual(planLight(spots, [{ at: at(1, 64, 0), emitLight: 1 }], 6, 14, 64, [{ min: at(0, 64, 0), max: at(0, 64, 0) }]).uncovered, [at(0, 64, 0)], "a mushroom beside the point");
});

test("a point takes the nearest free cell within half a spacing, the one nearest the door's height first, then the lowest x, z", () => {
  const one = [{ min: at(0, 64, 0), max: at(0, 64, 0) }];
  const chosen = (spots: Position[]) => planLight(spots, [], 6, 14, 64, one);
  assert.deepEqual(chosen([at(3, 64, 0), at(2, 64, 2)]).uncovered, [at(2, 64, 2)], "2 across and 2 along is nearer than 3");
  assert.deepEqual(chosen([at(3, 64, 0)]).uncovered, [at(3, 64, 0)], "3 away is inside half a spacing");
  assert.deepEqual(chosen([at(4, 64, 0)]), { uncovered: [], noSpot: 1, noPlace: [at(0, 64, 0)], points: 1 }, "4 away is not");
  assert.deepEqual(chosen([at(1, 70, 0), at(1, 64, 0)]).uncovered, [at(1, 64, 0)], "the same column: the cell at the door's height");
  assert.deepEqual(chosen([at(1, 64, 0), at(0, 64, 1)]).uncovered, [at(0, 64, 1)], "tie: the lowest x");
  assert.deepEqual(chosen([at(1, 64, 0), at(1, 64, 1)]).uncovered, [at(1, 64, 0)], "the nearer of two");
  assert.deepEqual(chosen([at(1, 63, 1), at(1, 65, 1)]).uncovered, [at(1, 63, 1)], "tie in everything: the lowest y");
});

test("a chest on the corner of the room moves the torch to the next free cell; a room all furnished has no spot and no hint", async () => {
  const { min, max } = roomBox(HOME);
  const furnished = (cells: readonly Position[]) => readOf(Object.fromEntries(cells.map((cell) => [keyOf(cell), "chest"])), min, max);
  const corner = zoneSpots(await furnished([at(-1, 64, 1)]), roomCells(HOME), HOME, "interior", []);
  assert.deepEqual(planLight(corner, [], 6, 14, 64, [roomBox(HOME)]), { uncovered: [at(-1, 64, 2)], noSpot: 0, noPlace: [], points: 1 });
  const none = zoneSpots(await furnished(roomCells(HOME)), roomCells(HOME), HOME, "interior", []);
  assert.deepEqual(planLight(none, [], 6, 14, 64, [roomBox(HOME)]), { uncovered: [], noSpot: 1, noPlace: [at(-1, 64, 1)], points: 1 });
});

test("a grid point whose ground is a leaf top has no place for a torch: it is in noPlace and counted in noSpot (plan 2026-12-23-collab-s5-walls Task 2)", async () => {
  const point = at(0, 64, 0);
  const read = await readOf({ "0,64,0": "air", "0,63,0": "oak_leaves" }, at(-1, 62, -1), at(1, 66, 1));
  const spots = zoneSpots(read, [point], HOME, "interior", []);
  assert.deepEqual(spots, [], "no torch stands on a leaf top");
  assert.deepEqual(planLight(spots, [], 6, 14, 64, [{ min: point, max: point }]), { uncovered: [], noSpot: 1, noPlace: [point], points: 1 });
});

test("the area asks no light of the home's own footprint, and a replan after its torches are placed has nothing left (a resume)", async () => {
  // Review F1: the footprint has no spot by rule, so a grid point over it is no point of the area (else `noSpot` stays 1 for ever).
  const footprint = footprintOf(HOME);
  const read = await readOf({}, at(-12, 62, -10), at(12, 70, 14));
  for (const areas of [[], [own(1, HOME.min, HOME.max, "house")]]) {
    const boxes = areaBoxes(HOME, areas, "Xena", DOOR);
    const spots = zoneSpots(read, boxCells(boxes), HOME, "area", []);
    const first = planLight(spots, [], 6, 14, 64, boxes, [footprint]);
    assert.equal(first.noSpot, 0, "no point is left without a place by rule");
    assert.ok(first.uncovered.length > 0);
    const placed = first.uncovered.map((spot) => ({ at: spot, emitLight: 14 }));
    assert.deepEqual(planLight(spots, placed, 6, 14, 64, boxes, [footprint]), { uncovered: [], noSpot: 0, noPlace: [], points: first.points });
  }
});

test("a cell on the read's bottom row is no spot, as its block below was not read", async () => {
  assert.deepEqual(zoneSpots(await readOf({}, at(0, 64, 0), at(10, 64, 10)), [at(5, 64, 5)], HOME, "area", []), []);
  assert.deepEqual(zoneSpots(await readOf({}, at(0, 63, 0), at(10, 64, 10)), [at(5, 64, 5)], HOME, "area", []), [at(5, 64, 5)]);
});

test("a grid point belongs to the zone only where a box of it stands: the gap between two boxes has no points", () => {
  const far = [{ min: at(0, 64, 0), max: at(0, 64, 0) }, { min: at(12, 64, 0), max: at(12, 64, 0) }];
  const plan = planLight(flat(0, 12), [], 6, 14, 64, far);
  assert.deepEqual([plan.points, plan.noSpot], [2, 0]);
  assert.deepEqual(plan.uncovered, [at(0, 64, 0), at(12, 64, 0)]);
});

test("a spacing below one cell is a mistake of the caller, not an endless grid", () => {
  assert.throws(() => planLight([], [], 0, 14, 64, ZONE_13), /\[LIGHT_SPACING\]/u);
  assert.deepEqual(planLight(flat(0, 1), [], 1, 3, 64, [{ min: at(0, 64, 0), max: at(1, 64, 1) }]).points, 4, "spacing 1 is a cell each");
});

test("a grid point stands at the height of the box it lies in: a plot whose centre row is 56 is lit once, the door's 64 is not asked (review s10 S2)", () => {
  const plot = [{ min: at(0, 50, 0), max: at(12, 62, 12), height: 56 }];
  const spots = flat(0, 12).map((spot) => at(spot.x, 56, spot.z));
  const first = planLight(spots, [], 6, 14, 64, plot);
  assert.equal(first.uncovered.length, 5, "the five points of the open ground");
  const lit = first.uncovered.map((where) => ({ at: where, emitLight: 14 }));
  assert.deepEqual(planLight(spots, lit, 6, 14, 64, plot), { uncovered: [], noSpot: 0, noPlace: [], points: 9 }, "nothing left on the replan");
});

test("a farm plot's 9 x 9 field takes no spot, and its centre point takes the nearest spot of the outer rows however far (review s11 S2)", async () => {
  const plot = { min: at(10, 64, 10), max: at(22, 64, 22) };
  const field = { min: at(12, 64, 12), max: at(20, 64, 20) };
  const inField = (spot: Position) => spot.x >= 12 && spot.x <= 20 && spot.z >= 12 && spot.z <= 20;
  const read = await readOf({}, at(10, 63, 10), at(22, 64, 22));
  const spots = zoneSpots(read, boxCells([plot]), HOME, "area", [], [field]);
  assert.equal(spots.length, 169 - 81, "the 169 cells of the plot less the 81 of the field");
  assert.equal(spots.some(inField), false, "no spot in the field");
  const plan = planLight(spots, [], 6, 14, 64, [{ ...plot, field }]);
  assert.equal(plan.noSpot, 0, "the centre point (16, 16) finds a spot 5 blocks away in the outer rows");
  assert.equal(plan.uncovered.some(inField), false, "no torch planned in the field");
});

test("a point takes a spot only if a torch there covers it: a spot in reach on x and z but 8 blocks away in all is no spot (review s10 blocking, the radius site)", () => {
  // Point (0, 64, 0); the spot (3, 66, 3) is 3 + 3 across and 2 up: 8 > 7, so a torch there leaves no light at the point.
  const column = [{ min: at(0, 58, 0), max: at(0, 70, 0), height: 64 }];
  const spot = at(3, 66, 3);
  assert.deepEqual(planLight([spot], [], 6, 14, 64, column), { uncovered: [], noSpot: 1, noPlace: [at(0, 64, 0)], points: 1 });
  assert.deepEqual(planLight([spot, at(3, 64, 3)], [], 6, 14, 64, column).uncovered, [at(3, 64, 3)], "a covering spot in the same reach is taken");
});

test("each box's grid starts at its own min corner, so a farm beside the home keeps its corner columns on the grid (review s10 S2, corner columns)", () => {
  const home = { min: at(-10, 64, -10), max: at(10, 64, 10), height: 64 };
  const farm = { min: at(11, 54, -6), max: at(23, 54, 6), height: 54 };
  const spots: Position[] = [];
  for (let x = 11; x <= 23; x += 1) for (let z = -6; z <= 6; z += 1) spots.push(at(x, 54, z));
  assert.equal(planLight(spots, [], 6, 14, 64, [home, farm]).points, 16 + 9, "the home's 4 x 4 and the farm's own 3 x 3 grid points");
});

