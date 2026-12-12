/**
 * `open_floor` (plan 2026-12-11-l5-death-trips-a2 Task 1): a walk with `near_y` and no `y` ends on the open floor of its
 * column, never on a cave floor of it. Every case sends column (3, 0); the floors of a column are the standable feet
 * cells `surfaceAt` lists, a cave floor is a feet cell the cave reader (`world/cave.ts`) calls a cave.
 */
import assert from "node:assert/strict";
import test from "node:test";
import type { Bot } from "mineflayer";
import type { Goal } from "../../navigation/index.js";
import { MemoryWorld } from "../../navigation/world/memory-world.js";
import { createFakeBot, type FakeCell } from "../../test-support/fake-bot/index.js";
import { ActionRunner } from "../../session/action-runner.js";
import { caveReader } from "../../world/cave.js";
import { setProtectedRegionsProvider } from "../../world/protected-regions.js";
import { parseNavigateRequest } from "./contract.js";
import { createNavigateAction, type NavigateDependencies } from "./navigate.js";
import { openFloorDestination } from "./open-floor.js";
import { surfaceAt } from "./target-ground.js";
import type { NavigationRuntime } from "../../navigation/index.js";

const world = new MemoryWorld();
const fakeNavigation = { cancel: () => undefined, onEvent: () => () => {} } as unknown as NavigationRuntime;

type Cells = Record<string, FakeCell>;

function cellsIn(from: readonly [number, number, number], to: readonly [number, number, number], block: FakeCell): Cells {
  const cells: Cells = {};
  for (let x = from[0]; x <= to[0]; x++) for (let y = from[1]; y <= to[1]; y++) for (let z = from[2]; z <= to[2]; z++) cells[`${x},${y},${z}`] = block;
  return cells;
}

/** Two dry air cells at (x, y) and (x, y + 1): a pocket in the solid ground, whose floor is the stone at y - 1. */
function pocket(x: number, y: number, z = 0): Cells {
  return { [`${x},${y},${z}`]: "air", [`${x},${y + 1},${z}`]: "air" };
}

/** Flat solid ground up to `groundTop`; the standing cells are at `groundTop + 1`. */
function bot(groundTop: number, cells: Cells = {}) {
  return createFakeBot({ groundY: groundTop, cells });
}

interface Walk {
  readonly targetY: number | null | undefined;
  readonly targetXz: readonly [number, number] | null;
  /** The action's own verdict: "succeeded" only when the end is within range of the destination. */
  readonly status: string;
  readonly error: string;
  readonly satisfied: ((x: number, y: number, z: number) => boolean) | null;
}

/**
 * Runs `navigate` on column (3, 0) (or the `x`, `z` given) with a route that stands still, or that ends the bot on the
 * cell `moveTo` (the end state of a walk), and reads the destination the goal resolved to.
 */
async function walk(harness: { bot: Bot }, input: Record<string, unknown>, moveTo?: readonly [number, number, number]): Promise<Walk> {
  let satisfied: Walk["satisfied"] = null;
  let invalid = "";
  const run: NavigateDependencies["navigate"] = async ({ goal }: { goal: Goal }) => {
    const resolved = goal.resolve(undefined as never);
    if (resolved.kind === "invalid") invalid = resolved.observation;
    else satisfied = (x, y, z) => resolved.isSatisfied({ feet: { x, y, z }, remainingScaffolds: 0, overlayId: "" }, world);
    if (moveTo !== undefined) {
      harness.bot.entity.position.set(moveTo[0] + 0.5, moveTo[1], moveTo[2] + 0.5);
      harness.bot.entity.onGround = true;
    }
    return { status: "completed", elapsedMs: 1 };
  };
  const dependencies = { createMovements: (() => ({ name: "standard" })) as unknown as NavigateDependencies["createMovements"], navigate: run };
  const output = await new ActionRunner().run(createNavigateAction(harness.bot, fakeNavigation, dependencies), { x: 3, z: 0, ...input });
  const navigation = "navigation" in output.result ? output.result.navigation : null;
  return {
    targetY: navigation?.target.y,
    targetXz: navigation === null ? null : [navigation.target.x, navigation.target.z],
    error: invalid || (output.result.status === "failed" ? output.result.error ?? "" : ""),
    satisfied,
    status: output.result.status,
  };
}

test("the contract takes open_floor as a boolean (its default, false, is in navigate.test.ts)", () => {
  assert.equal(parseNavigateRequest({ x: 1, z: 2, near_y: 70, open_floor: true }).openFloor, true);
  assert.throws(() => parseNavigateRequest({ x: 1, z: 2, open_floor: "yes" }));
});

test("a cave floor at 66 under the surface at 120: with open_floor the walk ends on 120 whatever near_y is", async () => {
  for (const nearY of [70, 66, 30]) {
    const { targetY } = await walk(bot(119, pocket(3, 66)), { near_y: nearY, open_floor: true });
    assert.equal(targetY, 120, `near_y ${nearY}`);
  }
});

test("without open_floor the floor nearest near_y is taken as before, cave floor included", async () => {
  assert.equal((await walk(bot(119, pocket(3, 66)), { near_y: 70 })).targetY, 66);
  assert.equal((await walk(bot(119, pocket(3, 66)), { near_y: 66 })).targetY, 66);
});

test("every floor a cave: the floor nearest near_y, as without the field", async () => {
  const sealed = (harness = bot(119, { ...pocket(3, 66), ...pocket(3, 90), "3,319,0": "stone" })) => harness;
  assert.equal((await walk(sealed(), { near_y: 100, open_floor: true })).targetY, 90);
  assert.equal((await walk(sealed(), { near_y: 70, open_floor: true })).targetY, 66);
  assert.equal((await walk(sealed(), { near_y: 100 })).targetY, 90);
});

test("a canopy over the ground, or a single floor, is no cave: the floor nearest near_y, as without the field", async () => {
  const canopy = () => bot(63, cellsIn([-8, 70, -8], [12, 70, 8], "oak_leaves"));
  for (const nearY of [63, 71]) {
    const without = (await walk(canopy(), { near_y: nearY })).targetY;
    assert.equal((await walk(canopy(), { near_y: nearY, open_floor: true })).targetY, without, `near_y ${nearY}`);
  }
  assert.equal((await walk(canopy(), { near_y: 63, open_floor: true })).targetY, 64);
  for (const openFloor of [true, false]) assert.equal((await walk(bot(63), { near_y: 10, open_floor: openFloor })).targetY, 64, "a single floor");
});

test("with open_floor and no near_y an ambiguous column still asks for a height", async () => {
  const { error, targetY } = await walk(bot(119, pocket(3, 66)), { open_floor: true });
  assert.match(error, /NAVIGATION_HEIGHT_REQUIRED/);
  assert.equal(targetY, null);
});

test("a house ground floor under a roof 6 above, inside a region: the floor; outside one: the roof (accepted, O5)", async () => {
  const house = () => bot(63, cellsIn([-8, 70, -8], [12, 70, 8], "stone"));
  const outside = house();
  assert.equal((await walk(outside, { near_y: 64, open_floor: true })).targetY, 71, "no region: the roof");
  const inside = house();
  setProtectedRegionsProvider(inside.bot, () => [
    { regionId: 1, dimension: "overworld", min: { x: -8, y: 64, z: -8 }, max: { x: 12, y: 70, z: 8 }, owner: "Tom", label: "house" },
  ]);
  assert.equal((await walk(inside, { near_y: 64, open_floor: true })).targetY, 64, "inside a region: the floor");
});

test("ground under an overhang five above: the top", async () => {
  assert.equal((await walk(bot(63, { "3,70,0": "stone" }), { near_y: 64, open_floor: true })).targetY, 71);
  assert.equal((await walk(bot(63, { "3,70,0": "stone" }), { near_y: 64 })).targetY, 64);
});

test("the Nether keeps its floor: a bedrock roof is no surface there", async () => {
  const nether = bot(69, cellsIn([-8, 127, -8], [12, 127, 8], "bedrock"));
  nether.bot.game.dimension = "the_nether";
  assert.equal((await walk(nether, { near_y: 70, open_floor: true })).targetY, 70);
});

/** Sea over two cave floors at x 3, z 0; the lake runs `west` blocks west and `east` blocks east of x 3, 8 blocks either way in z. */
function sea(east: number, west: number, extra: Cells = {}) {
  return bot(119, {
    ...cellsIn([3 - west, 115, -8], [3 + east, 120, 8], "water"),
    ...pocket(3, 66),
    ...pocket(3, 90),
    ...extra,
  });
}

test("sea over two cave floors with land 6 blocks away: the walk goes to the land", async () => {
  const lake = sea(5, 20);
  assert.equal(surfaceAt(lake.bot, 3, 0)?.kind, "ambiguous", "premise: the column reads ambiguous");
  const { targetY, targetXz } = await walk(lake, { near_y: 100, open_floor: true });
  assert.equal(targetY, 120);
  assert.deepEqual(targetXz, [9, 0], "the nearest land: 6 blocks east, not the land 21 blocks west");
});

test("sea over two cave floors and no land within the shore search: today's floor is kept", async () => {
  const { targetY, targetXz } = await walk(sea(30, 30), { near_y: 70, open_floor: true });
  assert.equal(targetY, 66);
  assert.deepEqual(targetXz, [3, 0]);
});

test("the shore search reads each land column on its own budget: a starved column is not taken as open", () => {
  // Land at x 4..7 is capped at the top of the world and has a pocket at 66: two floors, both caves, 250 reads to prove it.
  // One 300-read budget for the whole ring search would run dry at the second such column and read "unknown" as open.
  const capped: Cells = {};
  for (let x = 4; x <= 7; x++) for (let z = -8; z <= 8; z++) Object.assign(capped, pocket(x, 66, z), { [`${x},319,${z}`]: "stone" });
  const lake = sea(0, 20, capped);
  const column = surfaceAt(lake.bot, 3, 0);
  if (column?.kind !== "ambiguous") throw new Error("premise: the sea column reads ambiguous");
  const land = openFloorDestination(lake.bot, { x: 3, z: 0, nearY: 100 }, column, caveReader(lake.bot, { readsPerScan: 300 }));
  assert.deepEqual(land, { x: 8, y: 120, z: 0 });
});

test("next action: from a cave the walk ends on the open floor, and a second walk to another column finishes in its bound", async () => {
  const harness = bot(119, pocket(3, 66));
  harness.bot.entity.position.set(3.5, 66, 0.5);
  const first = await walk(harness, { near_y: 66, open_floor: true }, [3, 120, 0]);
  assert.equal(first.targetY, 120);
  assert.equal(first.status, "succeeded");
  const second = await walk(harness, { x: 10, near_y: 120, open_floor: true }, [10, 120, 0]);
  assert.equal(second.targetY, 120);
  assert.equal(second.status, "succeeded");
});

// Rows: the column, the call, the destination y, then each cell asked (x y z) and whether it is an arrival.
const arrivalRows = [
  { name: "a cave cell 8 below within range 12 is no arrival; the open floor beside and the destination are", cells: pocket(4, 112), call: { near_y: 120, range: 12, open_floor: true }, y: 120, cases: [[4, 112, 0, false], [4, 120, 0, true], [3, 120, 0, true]] },
  { name: "without the field the cave cell counts, as today", cells: pocket(4, 112), call: { near_y: 120, range: 12 }, y: 120, cases: [[4, 112, 0, true]] },
  { name: "in a column that is all cave the destination cell counts, a cave cell beside it does not", cells: { ...pocket(3, 90), ...pocket(4, 90), "3,319,0": "stone" } as Cells, call: { near_y: 90, range: 5, open_floor: true }, y: 90, cases: [[3, 90, 0, true], [4, 90, 0, false]] },
] as const;

for (const { name, cells, call, y, cases } of arrivalRows) test(`arrival: ${name}`, async () => {
  const { targetY, satisfied } = await walk(bot(119, cells), call);
  assert.equal(targetY, y);
  for (const [x, cellY, z, arrived] of cases) assert.equal(satisfied!(x, cellY, z), arrived, `cell ${x} ${cellY} ${z}`);
});

test("a reader out of budget keeps every floor: the nearest to near_y", () => {
  const harness = bot(119, pocket(3, 66));
  const column = surfaceAt(harness.bot, 3, 0);
  if (column?.kind !== "ambiguous") throw new Error("premise: ambiguous column");
  const starved = caveReader(harness.bot, { readsPerScan: 4 });
  assert.equal(starved.inCave({ x: 3, y: 66, z: 0 }), null, "premise: the reader answers unknown");
  assert.deepEqual(openFloorDestination(harness.bot, { x: 3, z: 0, nearY: 70 }, column, starved), { x: 3, y: 66, z: 0 });
  assert.deepEqual(openFloorDestination(harness.bot, { x: 3, z: 0, nearY: 70 }, column, caveReader(harness.bot)), { x: 3, y: 120, z: 0 });
});
