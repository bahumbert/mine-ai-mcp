import assert from "node:assert/strict";
import test from "node:test";
import { plotBox } from "../../../src/world/plots.ts";
import { besideHouseSpots, chestSpots, DIG_ROLE, FACING_VECTOR, FACINGS, freeBedPairs, takesLastBedPair, type Facing, type Position } from "./blueprint.ts";
import { aisleSpots } from "./chest-aisle.ts";
import type { Plot } from "../land/plots.ts";
import { planTemplate } from "./plan.ts";
import { housesOf, TEMPLATES, classicTemplate, type Template } from "./templates.ts";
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

test("the door's columns take no chest from one cell behind the door outwards: a ring cell two behind it is a spot", () => {
  // No shipped house has its ring that near the door's column: a front wall of three with the door in it.
  const cell = (x: number, z: number, role: "door" | "wall") => ({ x, y: 0, z, role });
  const front = [cell(1, 0, "door"), cell(0, 0, "wall"), cell(2, 0, "wall")];
  const spots = (cells: ReturnType<typeof cell>[]) => besideHouseSpots({ name: "front", size: { x: 3, y: 1, z: 2 }, cells }, DOOR, "north", PLOT, [], groundedArea());
  // The ring's row behind that wall is one cell back: its middle cells are left out.
  assert.deepEqual(spots(front), [at(-2, 0), at(2, 0), at(-2, -1), at(-2, 1), at(2, -1), at(2, 1)]);
  // With a second wall row it is two cells back.
  assert.ok(spots([...front, cell(0, 1, "wall")]).some((spot) => spot.x === 0 && spot.z === 2));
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

/** Every house the bots can build: homes, starters and warehouse designs; a wall has no door. */
const HOUSE_FILES = [...TEMPLATES.values()].filter((template) => template.structure === "house");

/** How far round the door the built house's world is read; wider than any plot, so the walk starts outside it. */
const YARD = 14;

/** What a walk passes through at a built house, beside the door itself: air, a floor torch, the claim sign. */
const WALKED_THROUGH = new Set(["air", "torch", "oak_sign"]);

/** The world once `template` is built at the door: its blocks and sign, grass under the yard, air elsewhere. */
function builtArea(template: Template, facing: Facing): BlockArea & { readonly blocks: Map<string, string> } {
  const plan = planTemplate(template, { door: DOOR, facing });
  const cells = new Map<string, string>();
  for (let x = -YARD; x <= YARD; x += 1) {
    for (let z = -YARD; z <= YARD; z += 1) {
      cells.set(areaKey(x, DOOR.y - 1, z), "grass_block");
      for (let y = DOOR.y; y <= DOOR.y + 2; y += 1) cells.set(areaKey(x, y, z), "air");
    }
  }
  for (const cell of plan.cells) if (cell.role !== DIG_ROLE) cells.set(key(cell), cell.block);
  if (plan.sign !== null) cells.set(key(plan.sign.position), "oak_sign");
  const solid = [...new Set(cells.values())].filter((block) => !WALKED_THROUGH.has(block));
  return { blocks: cells, kinds: Object.fromEntries(solid.map((block) => [block, { tool: null, solid: true, harvest: null }])) };
}

/** Whether a walk at the door's height, from well outside the front, ends on the door; a chest is walked round, never over. */
function walkReachesDoor(area: BlockArea, facing: Facing): boolean {
  const [outX, outZ] = FACING_VECTOR[facing];
  const walked = (spot: Position) => [spot, { ...spot, y: spot.y + 1 }].every((cell) => WALKED_THROUGH.has(area.blocks.get(key(cell)) ?? ""));
  const next = [at(outX * YARD, outZ * YARD)];
  const seen = new Set(next.map(key));
  for (let spot = next.pop(); spot !== undefined; spot = next.pop()) {
    for (const side of [at(spot.x + 1, spot.z), at(spot.x - 1, spot.z), at(spot.x, spot.z + 1), at(spot.x, spot.z - 1)]) {
      if (key(side) === key(DOOR)) return true;
      if (seen.has(key(side)) || !walked(side)) continue;
      seen.add(key(side));
      next.push(side);
    }
  }
  return false;
}

/** The spots beside the built house, on a plot wide enough for every template's ring. */
function yardSpots(template: Template, facing: Facing, taken: readonly Position[], area: BlockArea): Position[] {
  const kind = template.warehouse === true ? "warehouse" : "home";
  return besideHouseSpots(template.blueprint, DOOR, facing, { regionId: 1, kind, centre: DOOR, landId: 1, ...plotBox(kind, DOOR) }, taken, area);
}

/**
 * Chests put down one at a time as a store places them, inside first and then beside the house, until no spot is left;
 * the first that shuts the way to the door, or undefined.
 */
function chestThatShutsTheDoor(template: Template, facing: Facing): Position | undefined {
  // `area.blocks` is the world a store reads before each chest: each chest put down is written into it.
  const area = builtArea(template, facing);
  assert.ok(walkReachesDoor(area, facing), `${template.id} ${facing}: the door is reached before any chest`);
  const inside = template.warehouse === true ? aisleSpots : chestSpots;
  const taken: Position[] = [];
  const places = [
    () => inside(template.blueprint, DOOR, facing, taken, area),
    () => yardSpots(template, facing, taken, area),
  ];
  for (const spotsNow of places) {
    for (let spot = spotsNow()[0]; spot !== undefined; spot = spotsNow()[0]) {
      taken.push(spot);
      area.blocks.set(key(spot), "chest");
      if (!walkReachesDoor(area, facing)) return spot;
    }
  }
  assert.ok(taken.length > 0, `${template.id} ${facing}: some chest has a place`);
  return undefined;
}

test("in every house, chests placed one at a time until no spot is left never shut the way to its door", () => {
  const shut = HOUSE_FILES.flatMap((template) => FACINGS.flatMap((facing) => {
    const spot = chestThatShutsTheDoor(template, facing);
    return spot === undefined ? [] : [`${template.id} ${facing}: ${spot.x},${spot.z}`];
  }));
  assert.deepEqual(shut, []);
});

test("no beside-house spot lies in the lane before the door, however far out the ring is", () => {
  const inLane = HOUSE_FILES.flatMap((template) => FACINGS.flatMap((facing) => {
    const [outX, outZ] = FACING_VECTOR[facing];
    const spots = yardSpots(template, facing, [], builtArea(template, facing));
    assert.ok(spots.length > 0, `${template.id} ${facing}: the yard has a spot`);
    return spots
      .filter((spot) => spot.x * outX + spot.z * outZ > 0 && Math.abs(spot.x * outZ - spot.z * outX) <= 1)
      .map((spot) => `${template.id} ${facing}: ${spot.x},${spot.z}`);
  }));
  assert.deepEqual(inLane, []);
});
