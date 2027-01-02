import assert from "node:assert/strict";
import test from "node:test";
import { DIG_CLEAR_BLOCK } from "#src/actions/build-structure/dig-clear.ts";
import type { BlockKind } from "../runtime-blocks.ts";
import { areaKey, type BlockArea } from "../runtime-types.ts";
import { DIG_ROLE, type Facing } from "./blueprint.ts";
import { planTemplate, type Site } from "./plan.ts";
import { fillStarter } from "./small-home.ts";
import { housesOf, starterFor, TEMPLATES } from "./templates.ts";

// The kinds the fill reads: the runtime's `fullCube`, `falls` and `tags` for each block the tests carry.
const KINDS: Readonly<Record<string, { readonly fullCube: boolean; readonly falls?: boolean; readonly tags?: readonly string[] }>> = {
  dirt: { fullCube: true },
  cobblestone: { fullCube: true },
  netherrack: { fullCube: true },
  oak_planks: { fullCube: true, tags: ["planks"] },
  oak_log: { fullCube: true, tags: ["logs"] },
  oak_stairs: { fullCube: false },
  sand: { fullCube: true, falls: true },
  oak_leaves: { fullCube: true, tags: ["leaves"] },
  crafting_table: { fullCube: true },
  white_wool: { fullCube: true },
};

const kindOf = (name: string): BlockKind | undefined => {
  const kind = KINDS[name];
  return kind === undefined ? undefined : { tool: null, solid: true, harvest: null, ...kind };
};

const SITE: Site = { door: { x: 0, y: 64, z: 0 }, facing: "north" };
const EUROPE = starterFor("europe", TEMPLATES)!;

/** The starter's planned cells, placed at the site with every block it asks. */
const starterCells = () => planTemplate(EUROPE, SITE).cells;

/** A box read of the world with the given blocks; the other cells are air. */
const worldWith = (blocks: Readonly<Record<string, string>>): BlockArea => ({
  blocks: new Map(Object.entries(blocks)),
  kinds: {},
});

const carriedOf = (counts: Readonly<Record<string, number>>): ReadonlyMap<string, number> => new Map(Object.entries(counts));

/** The filled blocks of `fillStarter`, counted by name. */
const countByName = (blocks: ReadonlyMap<string, string>): Record<string, number> => {
  const counts: Record<string, number> = {};
  for (const name of blocks.values()) counts[name] = (counts[name] ?? 0) + 1;
  return counts;
};

test("the four starters load with the same cells, one per family; the catalogue keeps its 15 houses, each starter bills 27 blocks (26 cells and the ground) and 1 door", () => {
  const families = ["europe", "east-asia", "north-america", "africa"];
  const starters = families.map((family) => starterFor(family, TEMPLATES)!);
  assert.deepEqual(starters.map((starter) => starter.id), families.map((family) => `small-home-${family}`));
  const shape = JSON.stringify(starters[0]!.blueprint.cells);
  for (const starter of starters) assert.equal(JSON.stringify(starter.blueprint.cells), shape, starter.id);
  assert.equal(starterFor("no-such-family", TEMPLATES)?.id, "small-home-africa", "an unknown family takes the first starter by id");
  assert.equal(housesOf(TEMPLATES).length, 15, "the starters are not houses to list");
  for (const starter of starters) {
    const bill = planTemplate(starter, SITE).bill;
    const doors = bill.filter((material) => material.item.endsWith("_door")).reduce((sum, material) => sum + material.count, 0);
    const blocks = bill.filter((material) => !material.item.endsWith("_door")).reduce((sum, material) => sum + material.count, 0);
    assert.equal(blocks, 27, `${starter.id} blocks`);
    assert.equal(doors, 1, `${starter.id} doors`);
  }
});

test("with no world read, every cell above the ground is filled from carried blocks, planks last", () => {
  const result = fillStarter(starterCells(), null, carriedOf({ dirt: 20, cobblestone: 10, oak_planks: 30 }), kindOf, new Set());
  assert.deepEqual(countByName(result.blocks), { dirt: 20, cobblestone: 6 }, "dirt first, then cobblestone; the planks stay carried");
  assert.equal(result.short, 0);
});

test("what the fill may use: sand, leaves, a stair, an excluded item and an unknown name are no block; 15 spare cobblestone for 26 cells leave 11 short", () => {
  const cases: readonly [string, Record<string, number>, { readonly short: number; readonly usable: number; readonly blocks: Record<string, number> }][] = [
    ["sand, leaves, a stair, an excluded item and an unknown name are no block", { sand: 40, oak_leaves: 10, oak_stairs: 20, crafting_table: 5, no_such_block: 9 }, { short: 26, usable: 0, blocks: {} }],
    ["15 spare blocks for 26 cells leave 11 short, and all 15 are usable", { cobblestone: 15 }, { short: 11, usable: 15, blocks: { cobblestone: 15 } }],
  ];
  for (const [title, carried, expected] of cases) {
    const result = fillStarter(starterCells(), null, carriedOf(carried), kindOf, new Set(["crafting_table"]));
    assert.deepEqual({ short: result.short, usable: result.usable, blocks: countByName(result.blocks) }, expected, title);
  }
});

test("the fill takes the most carried first, the wood last, a tie by name", () => {
  const cases: readonly [string, Record<string, number>, Record<string, number>][] = [
    ["the logs go last, though most carried", { oak_log: 30, dirt: 20, cobblestone: 10 }, { dirt: 20, cobblestone: 6 }],
    ["the most carried is taken first", { cobblestone: 10, dirt: 20 }, { dirt: 20, cobblestone: 6 }],
    ["a tie is taken by name", { netherrack: 20, dirt: 20 }, { dirt: 20, netherrack: 6 }],
  ];
  for (const [title, carried, expected] of cases) {
    assert.deepEqual(countByName(fillStarter(starterCells(), null, carriedOf(carried), kindOf, new Set()).blocks), expected, title);
  }
});

test("a block the bed's recipe takes is used after every other: no cell takes the wool while cobblestone is carried, and wool alone still builds the home", () => {
  const carried = carriedOf({ white_wool: 30, cobblestone: 26 });
  const last = new Set(["white_wool"]);
  assert.deepEqual(countByName(fillStarter(starterCells(), null, carried, kindOf, new Set(), last).blocks), { cobblestone: 26 }, "the wool stays carried");
  const woolOnly = fillStarter(starterCells(), null, carriedOf({ white_wool: 30 }), kindOf, new Set(), last);
  assert.deepEqual(countByName(woolOnly.blocks), { white_wool: 26 }, "with only wool carried, the home is built of it");
  assert.equal(woolOnly.short, 0);
  const woodAndWool = fillStarter(starterCells(), null, carriedOf({ white_wool: 30, oak_log: 30 }), kindOf, new Set(), last);
  assert.deepEqual(countByName(woodAndWool.blocks), { oak_log: 26 }, "the logs are used before the recipe's wool");
});

test("a standing full block is kept and not billed, a standing leaf is replaced", () => {
  const [firstWall] = starterCells().filter((cell) => cell.role === "wall" && cell.y >= SITE.door.y);
  const [roofCell] = starterCells().filter((cell) => cell.role === "roof");
  const key = (cell: { readonly x: number; readonly y: number; readonly z: number }) => areaKey(cell.x, cell.y, cell.z);
  const world = worldWith({ [key(firstWall!)]: "netherrack", [key(roofCell!)]: "oak_leaves" });
  const result = fillStarter(starterCells(), world, carriedOf({ dirt: 40 }), kindOf, new Set());
  assert.equal(result.blocks.get(key(firstWall!)), "netherrack", "the standing block stays");
  assert.equal(result.blocks.get(key(roofCell!)), "dirt", "the leaf is replaced from carried");
  assert.equal(result.short, 0);
  assert.equal(countByName(result.blocks).dirt, 25, "the kept block is not billed: 26 cells, 1 kept, 25 carried");
});

test("a standing qualifying block under the door is kept, nothing carried goes to the ground, and the bill has no ground cobblestone", () => {
  const ground = areaKey(SITE.door.x, SITE.door.y - 1, SITE.door.z);
  const result = fillStarter(starterCells(), worldWith({ [ground]: "netherrack" }), carriedOf({ dirt: 40 }), kindOf, new Set());
  assert.equal(result.blocks.get(ground), "netherrack", "the ground keeps the standing block");
  assert.equal(countByName(result.blocks).dirt, 26, "the 26 cells above the ground take carried dirt");
  assert.equal(result.short, 0);
  const bill = planTemplate(EUROPE, SITE, {}, {}, [], { blocks: result.blocks }).bill;
  assert.equal(bill.some((material) => material.item === "cobblestone"), false, "no cobblestone is billed for the ground");
});

test("the summary names the most used block of each part that differs from the palette", () => {
  const dirt = fillStarter(starterCells(), null, carriedOf({ dirt: 8, oak_planks: 30 }), kindOf, new Set());
  assert.equal(dirt.summary.wall, "dirt", "dirt is the wall's most used block that differs from the palette, planks are the palette");
  const cobblestone = fillStarter(starterCells(), null, carriedOf({ cobblestone: 10, dirt: 3, oak_planks: 30 }), kindOf, new Set());
  assert.equal(cobblestone.summary.wall, "cobblestone", "the most used of the 13 filled walls, not the least");
});

test("a plan with the fill's blocks bills the carried dirt, the ground's palette cobblestone and the door, and no planks", () => {
  const fill = fillStarter(starterCells(), null, carriedOf({ dirt: 26 }), kindOf, new Set());
  const bill = planTemplate(EUROPE, SITE, {}, {}, [], { blocks: fill.blocks }).bill;
  const count = (item: string) => bill.find((material) => material.item === item)?.count ?? 0;
  assert.equal(count("dirt"), 26);
  assert.equal(count("cobblestone"), 1);
  assert.equal(count("oak_door"), 1);
  assert.equal(count("oak_planks"), 0);
});

test("a house with no door and no sign: the doorway is dug, the room stays inside its plot, the sign spot is beside the doorstep", () => {
  // The room's air cells, relative to the door, for each facing: x from, x to, z from, z to.
  const rooms: readonly [Facing, number, number, number, number][] = [
    ["north", -1, 1, 1, 2], ["south", -1, 1, -2, -1], ["east", -2, -1, -1, 1], ["west", 1, 2, -1, 1],
  ];
  for (const [facing, x0, x1, z0, z1] of rooms) {
    const site: Site = { door: SITE.door, facing };
    const plan = planTemplate(EUROPE, site, {}, {}, [], { door: false, sign: false });
    assert.equal(plan.cells.some((cell) => cell.role === "door"), false, `${facing}: no door cell`);
    assert.equal(plan.sign, null, `${facing}: no sign`);
    const doorway = plan.cells.filter((cell) => cell.role === DIG_ROLE && cell.x === SITE.door.x && cell.z === SITE.door.z);
    assert.deepEqual(doorway.map((cell) => cell.y).sort(), [SITE.door.y, SITE.door.y + 1], `${facing}: both doorway cells are dug`);
    assert.ok(doorway.every((cell) => cell.block === DIG_CLEAR_BLOCK), `${facing}: the doorway is dug clear`);
    const room = plan.cells.filter((cell) => cell.role === DIG_ROLE && !(cell.x === SITE.door.x && cell.z === SITE.door.z));
    assert.ok(room.length > 0, `${facing}: the room has air cells`);
    for (const cell of room) {
      const dx = cell.x - SITE.door.x;
      const dz = cell.z - SITE.door.z;
      assert.ok(dx >= x0 && dx <= x1 && dz >= z0 && dz <= z1, `${facing}: air (${cell.x},${cell.y},${cell.z}) is outside the room`);
    }
    const sign = planTemplate(EUROPE, site).sign;
    assert.ok(sign !== null && Math.abs(sign.position.x - SITE.door.x) <= 4 && Math.abs(sign.position.z - SITE.door.z) <= 4, `${facing}: the sign spot is beside the doorstep`);
  }
});
