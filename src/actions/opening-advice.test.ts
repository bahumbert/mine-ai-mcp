import assert from "node:assert/strict";
import test from "node:test";
import { createFakeBot } from "../test-support/fake-bot/index.js";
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
  assert.deepEqual(openingAdvice(boxed(all("stone"))), { blocked: true, byHand: true });
});

test("stone on all sides with a stone pickaxe carried: not blocked (the pickaxe gets the stone)", () => {
  assert.equal(openingAdvice(boxed(all("stone"), { stone_pickaxe: 1 })).blocked, false);
});

test("only glass beside and no tool: blocked, and a walk digs by hand (glass drops nothing without silk touch)", () => {
  assert.deepEqual(openingAdvice(boxed(["glass", "air", "air", "air", "air", "air", "air", "air"])), { blocked: true, byHand: true });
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
  assert.deepEqual(openingAdvice(bot), { blocked: true, byHand: false });
});

test("a protected dirt block and an unprotected stone beside: blocked, and a walk digs by hand (the stone is open to the hand)", () => {
  const bot = boxed(["dirt", "air", "stone", "air", "air", "air", "air", "air"]);
  protectEastDirt(bot);
  assert.deepEqual(openingAdvice(bot), { blocked: true, byHand: true });
});

test("water or air on all eight cells: not blocked, and no walk digs by hand (no solid block to open)", () => {
  assert.deepEqual(openingAdvice(boxed(["water", "air", "water", "air", "water", "air", "water", "air"])), { blocked: false, byHand: false });
  assert.deepEqual(openingAdvice(boxed(all("air"))), { blocked: false, byHand: false });
});
