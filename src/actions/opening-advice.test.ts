import assert from "node:assert/strict";
import test from "node:test";
import { createFakeBot, type FakeCell } from "../test-support/fake-bot/index.js";
import { setProtectedRegionsProvider, type ProtectedRegion } from "../world/protected-regions.js";
import { openingAdvice } from "./opening-advice.js";

// The bot stands on air at its feet cell (0, 62, 0). The eight cells beside it, four sides at feet and at head height,
// take the names a case gives, in this order.
const SIDE_CELLS = [
  [1, 62, 0],
  [-1, 62, 0],
  [0, 62, 1],
  [0, 62, -1],
  [1, 63, 0],
  [-1, 63, 0],
  [0, 63, 1],
  [0, 63, -1],
] as const;

function boxed(names: readonly string[], carried: Record<string, number> = {}) {
  const cells: Record<string, string> = { "0,62,0": "air", "0,63,0": "air" };
  SIDE_CELLS.forEach(([x, y, z], index) => {
    cells[`${x},${y},${z}`] = names[index] ?? "air";
  });
  const { bot } = createFakeBot({ cells, groundY: null, position: { x: 0.5, y: 62, z: 0.5 }, carried });
  return bot;
}

/**
 * A bot on a partial-height floor block (path, farmland, soul sand) at (0, 62, 0): its feet and head are in y 63 and 64,
 * so the walls it must read are at those heights and the floor's own sides at y 62 are not its walls.
 */
function onSlab(floor: string, ground: string, walls: string) {
  const cells: Record<string, string> = { "0,62,0": floor, "0,63,0": "air", "0,64,0": "air" };
  for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
    cells[`${dx},62,${dz}`] = ground;
    cells[`${dx},63,${dz}`] = walls;
    cells[`${dx},64,${dz}`] = walls;
  }
  const { bot } = createFakeBot({ cells, groundY: null, position: { x: 0.5, y: 62.9375, z: 0.5 } });
  return bot;
}

const all = (name: string) => Array.from({ length: 8 }, () => name);

/** A protected region (owner Finn) over the single cell (1, 62, 0), the bot's east side at its feet. */
function protectEastDirt(bot: ReturnType<typeof boxed>): void {
  const region: ProtectedRegion = {
    regionId: 3,
    dimension: "overworld",
    owner: "Finn",
    label: "Finn_Perimeter",
    min: { x: 1, y: 62, z: 0 },
    max: { x: 1, y: 62, z: 0 },
    plot: { kind: "home", centre: { x: 1, y: 62, z: 0 } },
    landId: null,
  };
  setProtectedRegionsProvider(bot, () => [region]);
}

test("stone on all sides and no tool: blocked, and a walk digs by hand (stone drops nothing by hand)", () => {
  assert.deepEqual(openingAdvice(boxed(all("stone"))), { blocked: true, byHand: true, byProtection: false });
});

test("a protected stone beside and no tool: blocked by the tools, not the protection (the hand gets nothing from it)", () => {
  const bot = boxed(["stone", "air", "air", "air", "air", "air", "air", "air"]);
  protectEastDirt(bot);
  assert.deepEqual(openingAdvice(bot), { blocked: true, byHand: false, byProtection: false });
});

test("stone on all sides with a stone pickaxe carried: not blocked (the pickaxe gets the stone)", () => {
  assert.equal(openingAdvice(boxed(all("stone"), { stone_pickaxe: 1 })).blocked, false);
});

test("only glass beside and no tool: blocked, and a walk digs by hand (glass drops nothing without silk touch)", () => {
  assert.deepEqual(openingAdvice(boxed(["glass", "air", "air", "air", "air", "air", "air", "air"])), { blocked: true, byHand: true, byProtection: false });
});

test("stone walls on a path floor with dirt beside its ground: blocked (the walls are at the feet and head)", () => {
  assert.equal(openingAdvice(onSlab("dirt_path", "dirt", "stone")).blocked, true);
});

test("a farmland floor with stone beside its ground and nothing at feet or head height: not blocked (no solid block beside the bot)", () => {
  assert.equal(openingAdvice(onSlab("farmland", "stone", "air")).blocked, false);
});

test("one dirt block at any of the eight cells, stone on the rest, no tool: not blocked (the dirt drops by hand, at feet or head height)", () => {
  for (let at = 0; at < SIDE_CELLS.length; at += 1) {
    const names = all("stone").map((name, index) => (index === at ? "dirt" : name));
    assert.equal(openingAdvice(boxed(names)).blocked, false, `dirt at ${SIDE_CELLS[at]}`);
  }
});

test("only a protected dirt block beside: blocked, and no walk digs by hand (every solid block beside is protected)", () => {
  const bot = boxed(["dirt", "air", "air", "air", "air", "air", "air", "air"]);
  protectEastDirt(bot);
  assert.deepEqual(openingAdvice(bot), { blocked: true, byHand: false, byProtection: true });
});

test("a protected dirt block and an unprotected stone beside: blocked, and a walk digs by hand (the stone is open to the hand)", () => {
  const bot = boxed(["dirt", "air", "stone", "air", "air", "air", "air", "air"]);
  protectEastDirt(bot);
  assert.deepEqual(openingAdvice(bot), { blocked: true, byHand: true, byProtection: true });
});

test("water or air on all eight cells: not blocked, and no walk digs by hand (no solid block to open)", () => {
  const nothing = { blocked: false, byHand: false, byProtection: false };
  assert.deepEqual(openingAdvice(boxed(["water", "air", "water", "air", "water", "air", "water", "air"])), nothing);
  assert.deepEqual(openingAdvice(boxed(all("air"))), nothing);
});

/**
 * Stone all round the bot's spot (a 7 by 7 by 7 box), the feet and head cells air; `cells` overrides cells by "x,y,z".
 * A side cell whose other sides are all stone is a niche: opening it walls nothing in from outside.
 */
function rockRoom(cells: Record<string, FakeCell> = {}, carried: Record<string, number> = {}) {
  const world: Record<string, FakeCell> = {};
  for (let x = -3; x <= 3; x += 1) for (let z = -3; z <= 3; z += 1) for (let y = 60; y <= 66; y += 1) world[`${x},${y},${z}`] = "stone";
  world["0,62,0"] = "air";
  world["0,63,0"] = "air";
  const { bot } = createFakeBot({ cells: { ...world, ...cells }, groundY: null, position: { x: 0.5, y: 62, z: 0.5 }, carried });
  return bot;
}

/** The cells two blocks out from each side at feet and head height: the far side of every side cell. */
const FAR_CELLS = ["2,62,0", "-2,62,0", "0,62,2", "0,62,-2", "2,63,0", "-2,63,0", "0,63,2", "0,63,-2"];

/** The niche of `rockRoom` with the stone pickaxe: the east side (1, 62, 0) is the first candidate in order. */
const NICHE_EAST = [1, 62, 0];
const NICHE_SOUTH = [0, 62, 1];
const NICHE_WEST = [-1, 62, 0];

function nicheOf(bot: ReturnType<typeof rockRoom>): number[] | undefined {
  const cell = openingAdvice(bot).cell;
  return cell && [cell.position.x, cell.position.y, cell.position.z];
}

test("a side cell with solid rock on its other sides is the niche, named by the advice (feet level first)", () => {
  const cell = openingAdvice(rockRoom({}, { stone_pickaxe: 1 })).cell;
  assert.deepEqual([cell?.name, cell?.position.x, cell?.position.y, cell?.position.z], ["stone", ...NICHE_EAST]);
});

test("a side with air behind it is no niche: the next side (in the order east, south, west, north) whose other sides are rock is the niche", () => {
  assert.deepEqual(nicheOf(rockRoom({ "2,62,0": "air" }, { stone_pickaxe: 1 })), NICHE_SOUTH);
});

test("no side is a niche when the cell behind each side is air, water or lava: no cell is named", () => {
  for (const behind of ["air", "water", "lava"]) {
    const cells = Object.fromEntries(FAR_CELLS.map((at) => [at, behind]));
    const advice = openingAdvice(rockRoom(cells, { stone_pickaxe: 1 }));
    assert.equal(advice.cell, undefined, `${behind} behind every side`);
    assert.equal(advice.blocked, false, `${behind} behind every side: openable by the pickaxe`);
  }
});

test("a protected side is never the niche: the advice names an unprotected side", () => {
  const bot = rockRoom({}, { stone_pickaxe: 1 });
  protectEastDirt(bot);
  assert.deepEqual(nicheOf(bot), NICHE_SOUTH);
});

// Each row changes one cell the niche rule reads, and names the niche that remains. Its cell is loaded and collectable
// unless the row says otherwise: the rule's boundary is each cell's own test (passable and liquid are both "no wall").
const BOUNDARY_CASES: { name: string; cells: Record<string, FakeCell>; niche: number[] }[] = [
  { name: "water behind the east side (the far cell)", cells: { "2,62,0": "water" }, niche: NICHE_SOUTH },
  { name: "a passable flank of the east side (air at 1, 62, 1)", cells: { "1,62,1": "air" }, niche: NICHE_WEST },
  { name: "a liquid flank of the east side (water at 1, 62, 1)", cells: { "1,62,1": "water" }, niche: NICHE_WEST },
  { name: "a passable cell above the east side (air at 1, 63, 0)", cells: { "1,63,0": "air" }, niche: NICHE_SOUTH },
  { name: "a liquid cell above the east side (water at 1, 63, 0)", cells: { "1,63,0": "water" }, niche: NICHE_SOUTH },
  { name: "a passable cell below the east side (air at 1, 61, 0)", cells: { "1,61,0": "air" }, niche: NICHE_SOUTH },
  { name: "a liquid cell below the east side (water at 1, 61, 0)", cells: { "1,61,0": "water" }, niche: NICHE_SOUTH },
  // Glass walled in but not collectable with a stone pickaxe is no niche: the walled test is never reached for it.
  { name: "a walled side that is not collectable (glass east)", cells: { "1,62,0": "glass" }, niche: NICHE_SOUTH },
];

test("the niche rule reads each cell it checks: a passable or liquid cell at any one of them turns that side down", () => {
  for (const { name, cells, niche } of BOUNDARY_CASES) {
    assert.deepEqual(nicheOf(rockRoom(cells, { stone_pickaxe: 1 })), niche, name);
  }
});

test("a falling block above a side is no niche: the dig would let it drop into the cell and open the cell above", () => {
  assert.deepEqual(nicheOf(rockRoom({ "1,63,0": "gravel" }, { stone_pickaxe: 1 })), NICHE_SOUTH);
});

test("a door's two halves are no niche: opening one half takes the other, so the next side is named", () => {
  const door = (half: "lower" | "upper"): FakeCell => ({ name: "oak_door", properties: { half, facing: "south", hinge: "left", open: false, powered: false } });
  assert.deepEqual(nicheOf(rockRoom({ "1,62,0": door("lower"), "1,63,0": door("upper") }, { stone_pickaxe: 1 })), NICHE_SOUTH);
});

test("a chunk not loaded behind a side is no niche: the side whose far cell is unread is passed over", () => {
  // The bot stands at x 14; chunks with x 16 and up are not loaded, so the far cell (16, 62, 0) of the east side is unread.
  const world: Record<string, FakeCell> = {};
  for (let x = 11; x <= 15; x += 1) for (let z = -3; z <= 3; z += 1) for (let y = 60; y <= 66; y += 1) world[`${x},${y},${z}`] = "stone";
  world["14,62,0"] = "air";
  world["14,63,0"] = "air";
  const { bot } = createFakeBot({ cells: world, groundY: null, position: { x: 14.5, y: 62, z: 0.5 }, carried: { stone_pickaxe: 1 }, loadedColumns: [[0, -1], [0, 0]] });
  assert.deepEqual(nicheOf(bot), [14, 62, 1]);
});
