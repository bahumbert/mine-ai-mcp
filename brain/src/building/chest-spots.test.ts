import assert from "node:assert/strict";
import test from "node:test";
import { besideHouseSpots, chestSpots, freeBedPairs, takesLastBedPair, type Position } from "./blueprint.ts";
import type { Plot } from "../land/plots.ts";
import { housesOf, TEMPLATES, classicTemplate } from "./templates.ts";
import { STYLES } from "./styles.ts";
import { areaKey, type BlockArea } from "../runtime-client.ts";

const DOOR: Position = { x: 0, y: 64, z: 0 };

/** The small house of a style, as its classic template draws it. */
function smallHouse(styleId: string) {
  return classicTemplate(styleId, "small")!.blueprint;
}

/** A world read where every cell near the door is air, then `blocks` replaces some of them. */
function openArea(blocks: Record<string, string> = {}): BlockArea {
  const cells = new Map<string, string>();
  for (let x = DOOR.x - 4; x <= DOOR.x + 4; x += 1) {
    for (let y = DOOR.y - 1; y <= DOOR.y + 3; y += 1) {
      for (let z = DOOR.z - 4; z <= DOOR.z + 4; z += 1) cells.set(areaKey(x, y, z), "air");
    }
  }
  for (const [key, block] of Object.entries(blocks)) cells.set(key, block);
  return { blocks: cells, kinds: {} };
}

/** A spot at the door's height, in the world frame relative to the door. */
const at = (x: number, z: number): Position => ({ x, y: DOOR.y, z });
const key = (position: Position) => areaKey(position.x, position.y, position.z);

test("the spots are the interior air cells at the door's height, farthest from the door first, for each facing", () => {
  // The small house's interior is 3 by 3 behind the door; the cell straight inside the door is not a spot.
  const expected: Record<"north" | "east" | "south" | "west", Position[]> = {
    north: [at(-1, 3), at(1, 3), at(0, 3), at(-1, 2), at(1, 2), at(0, 2), at(-1, 1), at(1, 1)],
    east: [at(-3, -1), at(-3, 1), at(-3, 0), at(-2, -1), at(-2, 1), at(-2, 0), at(-1, -1), at(-1, 1)],
    south: [at(-1, -3), at(1, -3), at(0, -3), at(-1, -2), at(1, -2), at(0, -2), at(-1, -1), at(1, -1)],
    west: [at(3, -1), at(3, 1), at(3, 0), at(2, -1), at(2, 1), at(2, 0), at(1, -1), at(1, 1)],
  };
  for (const styleId of STYLES.keys()) {
    for (const facing of ["north", "east", "south", "west"] as const) {
      assert.deepEqual(chestSpots(smallHouse(styleId), DOOR, facing, [], openArea()), expected[facing], `${styleId} ${facing}`);
    }
  }
});

test("a cell with a block in it, or a block above it, is no spot", () => {
  // A bed's two cells at (-1, 2) and (-1, 3), a crafting table at (1, 2), and stone above (1, 1).
  const area = openArea({
    [key(at(-1, 2))]: "white_bed",
    [key(at(-1, 3))]: "white_bed",
    [key(at(1, 2))]: "crafting_table",
    [key({ ...at(1, 1), y: 65 })]: "stone",
  });
  assert.deepEqual(chestSpots(smallHouse("medieval"), DOOR, "north", [], area), [at(1, 3), at(0, 3), at(0, 2), at(-1, 1)]);
});

test("a taken spot and its side neighbours are no spots, and with every spot taken none is left", () => {
  const house3 = smallHouse("medieval");
  // (0, 3) and (-1, 2) touch the taken cell along a side (a chest beside a chest is a double chest); (0, 2) only at a corner, so it stays.
  assert.deepEqual(chestSpots(house3, DOOR, "north", [at(-1, 3)], openArea()), [at(1, 3), at(1, 2), at(0, 2), at(-1, 1), at(1, 1)]);
  const every = chestSpots(house3, DOOR, "north", [], openArea());
  assert.equal(every.length, 8);
  assert.deepEqual(chestSpots(house3, DOOR, "north", every, openArea()), []);
});

test("no spot is the doorstep outside the front wall, whatever the roof overhang of the house", () => {
  for (const template of housesOf(TEMPLATES)) {
    const outside = chestSpots(template.blueprint, DOOR, "north", [], openArea()).filter((spot) => spot.z <= DOOR.z);
    assert.deepEqual(outside, [], template.id);
  }
});

/** The bot's home plot around the door: the small house's ring fits inside x -4..4, z -4..4 (its back row at z 5 is outside). */
function homePlot(min: Position, max: Position): Plot {
  return { regionId: 1, kind: "home", centre: DOOR, landId: 1, min, max };
}

/** `openArea` with solid ground (grass) one block under every cell of the plot's box; `blocks` then replace cells, ground included. */
function groundedArea(blocks: Record<string, string> = {}): BlockArea {
  const cells = new Map(openArea().blocks);
  for (let x = DOOR.x - 4; x <= DOOR.x + 4; x += 1) {
    for (let z = DOOR.z - 4; z <= DOOR.z + 4; z += 1) cells.set(areaKey(x, DOOR.y - 1, z), "grass_block");
  }
  for (const [key, block] of Object.entries(blocks)) cells.set(key, block);
  return { blocks: cells, kinds: { ...GROUND_KINDS, grass_block: { tool: "shovel", solid: true, harvest: null } } };
}

/** The kinds of the fluids and the open cells a chest must not stand over: each is in the area with `solid: false`. */
const GROUND_KINDS = {
  water: { tool: null, solid: false, harvest: null },
  lava: { tool: null, solid: false, harvest: null },
  cave_air: { tool: null, solid: false, harvest: null },
  unloaded: { tool: null, solid: false, harvest: null },
};

const PLOT = homePlot({ x: -4, y: 60, z: -4 }, { x: 4, y: 70, z: 4 });

test("a full house puts its chest beside the house, outside the walls, nearest the door first", () => {
  // The walls are x -2 and 2 (z 0 to 4), so the ring outside them is x -3 and 3; the front row z -1 is outside the front wall.
  assert.deepEqual(besideHouseSpots(smallHouse("medieval"), DOOR, "north", PLOT, [], groundedArea()), [
    at(-2, -1), at(2, -1), at(-3, 0), at(3, 0), at(-3, -1), at(-3, 1), at(3, -1), at(3, 1), at(-3, 2), at(3, 2), at(-3, 3), at(3, 3), at(-3, 4), at(3, 4),
  ]);
});

test("a beside-house spot is never in the door's 3 x 3 columns, whatever the facing", () => {
  for (const facing of ["north", "east", "south", "west"] as const) {
    const spots = besideHouseSpots(smallHouse("medieval"), DOOR, facing, PLOT, [], groundedArea());
    assert.ok(spots.length > 0, facing);
    assert.deepEqual(spots.filter((spot: Position) => Math.abs(spot.x - DOOR.x) <= 1 && Math.abs(spot.z - DOOR.z) <= 1), [], facing);
  }
});

test("a beside-house spot is no spot when a block stands on it or above its ground, and the back row is offered", () => {
  // Stone on the ring cell (3, 0), and stone one above the ground of (-3, 2): both lose their spot.
  const blocked = besideHouseSpots(smallHouse("medieval"), DOOR, "north", PLOT, [], groundedArea({ [key(at(3, 0))]: "stone", [areaKey(-3, DOOR.y + 1, 2)]: "stone" }));
  assert.ok(!blocked.some((spot: Position) => (spot.x === 3 && spot.z === 0) || (spot.x === -3 && spot.z === 2)));
  assert.equal(blocked.length, 12);
  // The plot reaches z 5: the ring's back row (z 5, behind the back wall at z 4) is offered too.
  const wide = new Map(groundedArea().blocks);
  for (let x = -4; x <= 4; x += 1) {
    wide.set(areaKey(x, DOOR.y - 1, 5), "grass_block");
    wide.set(areaKey(x, DOOR.y, 5), "air");
    wide.set(areaKey(x, DOOR.y + 1, 5), "air");
  }
  const backRow = besideHouseSpots(smallHouse("medieval"), DOOR, "north", homePlot({ x: -4, y: 60, z: -4 }, { x: 4, y: 70, z: 5 }), [], { blocks: wide, kinds: groundedArea().kinds });
  assert.ok(backRow.some((spot: Position) => spot.x === 0 && spot.z === 5));
  // The same area under the plot that ends at z 4: the back row is outside it, so no spot lies at z 5.
  assert.ok(!besideHouseSpots(smallHouse("medieval"), DOOR, "north", PLOT, [], { blocks: wide, kinds: groundedArea().kinds }).some((spot: Position) => spot.z === 5));
});

test("a beside-house spot needs solid ground below: water, lava, a cave air or an unloaded cell is no ground", () => {
  const below = areaKey(-3, DOOR.y - 1, -1);
  for (const block of ["water", "lava", "cave_air"]) {
    const spots = besideHouseSpots(smallHouse("medieval"), DOOR, "north", PLOT, [], groundedArea({ [below]: block }));
    assert.ok(!spots.some((spot: Position) => spot.x === -3 && spot.z === -1), block);
  }
  const unloaded = new Map(groundedArea().blocks);
  unloaded.set(below, "unloaded");
  const spots = besideHouseSpots(smallHouse("medieval"), DOOR, "north", PLOT, [], { blocks: unloaded, kinds: groundedArea().kinds });
  assert.ok(!spots.some((spot: Position) => spot.x === -3 && spot.z === -1), "unloaded");
});

test("a beside-house spot is no spot beside a taken chest, or outside the home plot", () => {
  const house3 = smallHouse("medieval");
  // A taken chest at (3, 0) drops its side neighbours (3, -1) and (3, 1); (2, -1) only touches it at a corner, so it stays.
  assert.deepEqual(besideHouseSpots(house3, DOOR, "north", PLOT, [at(3, 0)], groundedArea()), [
    at(-2, -1), at(2, -1), at(-3, 0), at(-3, -1), at(-3, 1), at(-3, 2), at(3, 2), at(-3, 3), at(3, 3), at(-3, 4), at(3, 4),
  ]);
  // A plot ending at x 2 keeps only the two cells on that line: x 3 and x -3 are outside it.
  assert.deepEqual(besideHouseSpots(house3, DOOR, "north", homePlot({ x: -2, y: 60, z: -4 }, { x: 2, y: 70, z: 4 }), [], groundedArea()), [at(-2, -1), at(2, -1)]);
});

test("a chest in the room that leaves no bed pair of it takes its cell: the room's one pair left is kept for a bed", () => {
  // Table at (-1, 3) and stone at (-1, 2), (0, 2), (1, 2): the back row's (0, 3) and (1, 3) are the one pair left.
  const area = openArea({ [key(at(-1, 3))]: "crafting_table", [key(at(-1, 2))]: "stone", [key(at(0, 2))]: "stone", [key(at(1, 2))]: "stone" });
  const house3 = smallHouse("medieval");
  assert.equal(takesLastBedPair(house3, DOOR, "north", at(1, 3), area), true, "the other back corner");
  assert.equal(takesLastBedPair(house3, DOOR, "north", at(0, 3), area), true, "the middle of the back row");
  assert.equal(takesLastBedPair(house3, DOOR, "north", at(1, 1), area), false, "a cell beside the door keeps no pair");
});

test("the room's free bed pairs lie side by side behind the door's 3 x 3 columns, on both cells free", () => {
  const house3 = smallHouse("medieval");
  // The back row is z 3; z 1 and 2 are within a column of the door's 3 x 3 (z 1) or free of no pair but the back ones.
  const pairs = (free: (cell: Position) => boolean) => freeBedPairs(house3, DOOR, "north", free).map((pair) => pair.map(({ x, z }) => `${x},${z}`).join(" "));
  assert.deepEqual(pairs((cell) => cell.z === 3), ["-1,3 0,3", "0,3 1,3"]);
  assert.deepEqual(pairs((cell) => cell.z === 3 && cell.x !== 0), [], "no two free cells side by side");
  assert.deepEqual(pairs((cell) => cell.z === 1), [], "beside the door no bed goes");
});

test("no cell takes a bed pair when the room has a bed, or when the room is empty or has several pairs left", () => {
  const house3 = smallHouse("medieval");
  const every = (area: BlockArea) => [at(-1, 3), at(0, 3), at(1, 3), at(-1, 2), at(0, 2), at(1, 2), at(-1, 1), at(1, 1)].filter((spot) => takesLastBedPair(house3, DOOR, "north", spot, area));
  // A bed (its two cells) in the room: the rule is off for every cell.
  const bed = openArea({ [key(at(-1, 3))]: "white_bed", [key(at(-1, 2))]: "white_bed", [key(at(-1, 1))]: "crafting_table", [key(at(0, 2))]: "stone", [key(at(1, 2))]: "stone" });
  assert.deepEqual(every(bed), [], "a bed in the room");
  // The empty room has six free cells and many pairs: no one cell is in every pair.
  assert.deepEqual(every(openArea()), [], "the empty room");
});
