/**
 * `any_height` (plan 2026-12-26-l7-find-words-a2 Task 11): a walk with x and z and no y ends on the column, at whatever
 * height the bot reaches it, not at the column's floor. Every case sends column (3, 0) on flat ground at 119 (standing
 * cells from 120), with the cells of its own case. `arrival` runs `navigate` and reads the arrival test the goal gives.
 */
import assert from "node:assert/strict";
import test from "node:test";
import type { Bot } from "mineflayer";
import type { Goal, NavigationRuntime } from "../../navigation/index.js";
import { MemoryWorld } from "../../navigation/world/memory-world.js";
import { cellsIn } from "../../test-support/cell-box.js";
import { createFakeBot, type FakeCell } from "../../test-support/fake-bot/index.js";
import { ActionRunner } from "../../session/action-runner.js";
import type { RequestEvidence } from "../../session/request.js";
import { caveReader } from "../../world/cave.js";
import { setProtectedRegionsProvider } from "../../world/protected-regions.js";
import { createNavigateAction, type NavigateDependencies } from "./navigate.js";
import { arrivesAtAnyHeight } from "./open-floor.js";

const world = new MemoryWorld();
const fakeNavigation = { cancel: () => undefined, onEvent: () => () => {} } as unknown as NavigationRuntime;

type Cells = Record<string, FakeCell>;

/** Flat ground up to 119 with the given cells over it. */
function ground(cells: Cells = {}) {
  return createFakeBot({ groundY: 119, cells });
}

interface Arrival {
  /** The arrival test of the goal the walk ran with, or null when no route was run (the walk was refused or ended before one). */
  readonly satisfied: ((x: number, y: number, z: number) => boolean) | null;
  /** Routes the walk ran: 0 when it ended before a route (an afloat arrival, a refusal). */
  readonly routes: number;
  readonly status: string;
  readonly error: string;
  readonly targetY: number | null | undefined;
}

/**
 * Runs `navigate` with `input` from the harness's bot. The route ends the bot on `moveTo` (the cell a walk reached) and
 * completes, or, with `stopped`, stops at once.
 */
async function arrival(
  harness: { bot: Bot },
  input: Record<string, unknown>,
  end: { readonly moveTo?: readonly [number, number, number]; readonly stopped?: boolean } = {},
): Promise<Arrival> {
  let satisfied: Arrival["satisfied"] = null;
  let routes = 0;
  const run: NavigateDependencies["navigate"] = async ({ goal }: { goal: Goal }) => {
    routes += 1;
    const resolved = goal.resolve(undefined as never);
    if (resolved.kind === "active") satisfied = (x, y, z) => resolved.isSatisfied({ feet: { x, y, z }, remainingScaffolds: 0, overlayId: "" }, world);
    if (end.moveTo !== undefined) {
      harness.bot.entity.position.set(end.moveTo[0] + 0.5, end.moveTo[1], end.moveTo[2] + 0.5);
      harness.bot.entity.onGround = true;
    }
    return (end.stopped ? { status: "stopped", reason: "planning_stalled", elapsedMs: 1 } : { status: "completed", elapsedMs: 1 }) as never;
  };
  const dependencies = { createMovements: (() => ({ name: "standard" })) as unknown as NavigateDependencies["createMovements"], navigate: run };
  const output = await new ActionRunner().run(createNavigateAction(harness.bot, fakeNavigation, dependencies), { x: 3, z: 0, ...input });
  const navigation = "navigation" in output.result ? output.result.navigation : null;
  return {
    satisfied,
    routes,
    status: output.result.status,
    error: output.result.status === "failed" ? output.result.error ?? "" : "",
    targetY: navigation?.target.y,
  };
}

test("any_height: a column over a 17 deep hole is arrived at from the rim beside it, not only at its floor", async () => {
  // Air from 103 to 119 in the column: its floor is 103, 17 blocks under the rim at 120.
  const harness = ground(cellsIn([3, 103, 0], [3, 119, 0], "air"));
  harness.bot.entity.position.set(5.5, 120, 0.5);
  const walk = await arrival(harness, { range: 1, any_height: true }, { moveTo: [4, 120, 0] });
  assert.equal(walk.status, "succeeded", walk.error);
  assert.equal(walk.satisfied!(4, 120, 0), true, "the rim beside the column is an arrival");
  assert.equal(walk.satisfied!(5, 120, 0), false, "two blocks off the column is out of range 1");
  assert.equal(walk.satisfied!(3, 103, 0), true, "the floor of the column is one too");
  const plain = await arrival(harness, { range: 1 });
  assert.equal(plain.targetY, 103, "without the field the walk goes to the floor, as before");
  assert.equal(plain.satisfied!(4, 120, 0), false, "and the rim is no arrival for it");
});

test("any_height with open_floor: rock under the column and a cave cell in it are no arrival", async () => {
  const harness = ground({ "3,100,0": "air", "3,101,0": "air" });
  harness.bot.entity.position.set(5.5, 120, 0.5);
  const walk = await arrival(harness, { range: 1, open_floor: true, near_y: 120, any_height: true });
  assert.equal(walk.satisfied!(3, 100, 0), false, "a cave cell under the surface");
  assert.equal(walk.satisfied!(3, 95, 0), false, "a rock cell under the surface");
  assert.equal(walk.satisfied!(4, 120, 0), true, "the open ground beside the column");
});

test("any_height with open_floor: a water cell 3 under the surface is no arrival, a swimmer at the surface is", async () => {
  // Water over the column from 115 to 120; the sea floor (stone) at 114.
  const harness = ground(cellsIn([3, 115, 0], [3, 120, 0], "water"));
  harness.bot.entity.position.set(5.5, 120, 0.5);
  const walk = await arrival(harness, { range: 1, open_floor: true, near_y: 120, any_height: true });
  assert.equal(walk.satisfied!(3, 117, 0), false, "water with water over the head: no arrival");
  assert.equal(walk.satisfied!(3, 119, 0), false, "one under the surface, water over the head: no arrival");
  assert.equal(walk.satisfied!(3, 120, 0), true, "water with air over the head at the surface: an arrival");
});

test("any_height with open_floor: a pillar's cell beside its top is no arrival, the top is", async () => {
  // A stone column 4 high over the ground at x 3, z 0: its top is the surface (123), the arrival is on top.
  const harness = ground(cellsIn([3, 120, 0], [3, 123, 0], "stone"));
  harness.bot.entity.position.set(5.5, 120, 0.5);
  const walk = await arrival(harness, { range: 1, open_floor: true, near_y: 120, any_height: true });
  assert.equal(walk.satisfied!(3, 120, 0), false, "inside the pillar");
  assert.equal(walk.satisfied!(3, 123, 0), false, "the pillar's top cell itself is stone, no arrival");
  assert.equal(walk.satisfied!(3, 124, 0), true, "on its top");
});

test("any_height with y: the target stays 3D, an arrival needs its height", async () => {
  const harness = ground();
  harness.bot.entity.position.set(5.5, 120, 0.5);
  const walk = await arrival(harness, { y: 120, range: 1, any_height: true }, { moveTo: [3, 120, 0] });
  assert.equal(walk.status, "succeeded", walk.error);
  assert.equal(walk.satisfied!(3, 120, 0), true);
  assert.equal(walk.satisfied!(3, 124, 0), false, "four blocks above the target is no arrival");
});

test("any_height from a cave: the destination is kept, as without the field", async () => {
  const harness = ground({ "3,66,0": "air", "3,67,0": "air" });
  harness.bot.entity.position.set(3.5, 66, 0.5);
  const walk = await arrival(harness, { near_y: 66, open_floor: true, any_height: true });
  assert.equal(walk.targetY, 120, "the open floor of the column, as without any_height");
});

test("any_height stopped under a tree: no climb is tried, the route is the only one", async () => {
  // The crown (leaves at 133) is over the bot's own column (5, 0): the floor there is 14 above the feet, past the climb's height.
  const harness = ground({ "5,133,0": "oak_leaves" });
  harness.bot.entity.position.set(5.5, 120, 0.5);
  const walk = await arrival(harness, { range: 1, any_height: true }, { stopped: true });
  assert.equal(walk.routes, 1, "a climb would run a second route to the crown");
  assert.equal(walk.status, "failed");
});

test("next action: from the rim the next explore leg (any_height, another column) finishes", async () => {
  // The end state of the walk above: the bot stands on the rim at (4, 120, 0), no height named.
  const harness = ground(cellsIn([3, 103, 0], [3, 119, 0], "air"));
  harness.bot.entity.position.set(5.5, 120, 0.5);
  const first = await arrival(harness, { range: 1, any_height: true }, { moveTo: [4, 120, 0] });
  assert.equal(first.status, "succeeded", first.error);
  const second = await arrival(harness, { x: -30, z: 0, near_y: 120, open_floor: true, any_height: true, range: 4 }, { moveTo: [-28, 120, 0] });
  assert.equal(second.status, "succeeded", second.error);
  assert.equal(second.routes, 1, "one route, from the rim");
  assert.equal(second.targetY, null, "any_height names no destination");
});

test("any_height from a flooded cave: a swimmer under the surface keeps the destination and the climb out", async () => {
  // A pocket of water (88-89) under air (90-91) and the ground at 119: the cave rule counts dry air only, so the feet read as no cave.
  const harness = ground({ ...cellsIn([4, 88, -1], [6, 89, 1], "water"), ...cellsIn([4, 90, -1], [6, 91, 1], "air") });
  harness.bot.entity.position.set(5.5, 89, 0.5);
  harness.bot.entity.onGround = false;
  const walk = await arrival(harness, { x: 60, near_y: 89, open_floor: true, any_height: true, range: 4 }, { stopped: true });
  assert.equal(walk.targetY, 120, "the column's open floor, as without the field");
  assert.equal(walk.routes, 2, "the walk and the climb out of the cave, as before");
});

test("any_height from an open lake: a swimmer above the lake bed keeps any_height", async () => {
  // Sea from x -27 to 33 and z -8 to 8, surface at 120, the bed at 114: a swimmer at 118 is above the bed.
  const harness = ground(cellsIn([-27, 115, -8], [33, 120, 8], "water"));
  harness.bot.entity.position.set(3.5, 118, 0.5);
  harness.bot.entity.onGround = false;
  const walk = await arrival(harness, { x: 60, near_y: 118, open_floor: true, any_height: true, range: 4 });
  assert.equal(walk.targetY, null, "no destination: the walk takes any_height");
});

test("any_height with open_floor: a house floor under its roof is an arrival in its region, a cave cell outside it is not", async () => {
  const cells = cellsIn([3, 110, 0], [3, 111, 0], "air");
  const inside = ground(cells);
  setProtectedRegionsProvider(inside.bot, () => [
    { regionId: 1, dimension: "overworld", min: { x: -8, y: 100, z: -8 }, max: { x: 12, y: 118, z: 8 }, owner: "Tom", label: "house", heldBy: "TestBot", peer: false },
  ]);
  const inWalk = await arrival({ bot: inside.bot }, { range: 1, open_floor: true, near_y: 110, any_height: true });
  assert.equal(inWalk.satisfied!(3, 110, 0), true, "a cell inside a protected region is an arrival");
  const outside = await arrival(ground(cells), { range: 1, open_floor: true, near_y: 110, any_height: true });
  assert.equal(outside.satisfied!(3, 110, 0), false, "the same cell outside a region is a cave under the surface");
});

test("any_height: a bot floating on a sea column arrives with no route (afloatAtTarget)", async () => {
  // Sea from x -27 to 33 and z -8 to 8, surface at 120; no shore within the search radius, so no route ends on its floor.
  const harness = ground(cellsIn([-27, 115, -8], [33, 120, 8], "water"));
  harness.bot.entity.position.set(3.5, 120, 0.5);
  harness.bot.entity.onGround = false;
  const walk = await arrival(harness, { range: 1, any_height: true });
  assert.equal(walk.routes, 0, "no route was run");
  assert.equal(walk.status, "succeeded", walk.error);
});

test("any_height: a cell in a column whose chunk is not loaded is no arrival, the same cell is once it is loaded", () => {
  const cell = { x: 3, y: 120, z: 0 };
  const request = { x: 3, z: 0, range: 1, openFloor: false };
  // Chunk (0, 0) holds x 3 and z 0; the first bot has only chunk (-1, -1) loaded.
  const unloaded = createFakeBot({ groundY: 119, loadedColumns: [[-1, -1]] }).bot;
  assert.equal(arrivesAtAnyHeight(unloaded, caveReader(unloaded), request, cell), false, "the cell's chunk is not loaded");
  const loaded = createFakeBot({ groundY: 119, loadedColumns: [[0, 0]] }).bot;
  assert.equal(arrivesAtAnyHeight(loaded, caveReader(loaded), request, cell), true, "the same cell, its chunk loaded");
});

test("any_height: a caller's cancel during the walk ends it cancelled, with no second route", async () => {
  const harness = ground(cellsIn([3, 103, 0], [3, 119, 0], "air"));
  harness.bot.entity.position.set(5.5, 120, 0.5);
  const runner = new ActionRunner();
  const controller = new AbortController();
  let routes = 0;
  let entered!: () => void;
  const started = new Promise<void>((resolve) => { entered = resolve; });
  const action = createNavigateAction(harness.bot, fakeNavigation, {
    createMovements: (() => ({ name: "standard" })) as unknown as NavigateDependencies["createMovements"],
    navigate: async ({ signal }) => {
      routes += 1;
      entered();
      await new Promise<void>((resolve) => signal!.addEventListener("abort", () => resolve(), { once: true }));
      signal!.throwIfAborted();
      return { status: "completed", elapsedMs: 1 } as never;
    },
  });
  const pending = runner.run(action, { x: 3, z: 0, range: 1, any_height: true }, controller.signal);
  await started;
  controller.abort("stop after the start");
  const output = await pending;
  assert.equal(output.result.status, "cancelled");
  assert.equal(routes, 1, "the cancel does not start a second route");
  assert.equal(runner.status().activeAction, null, "the walk settled once and holds no action");
});

test("any_height: the progress reads a horizontal remaining, no destination, and goalMet as the arrival test does", async () => {
  // The column is (3, 0); the bot's feet cell decides goalMet. Remaining is across x and z alone, not to the bot's height.
  const cases = [
    { at: [3.5, 120, 0.5], onGround: true, goalMet: true, remaining: Math.hypot(0.5, 0.5) },
    { at: [3.5, 127, 0.5], onGround: true, goalMet: true, remaining: Math.hypot(0.5, 0.5) },
    { at: [6.5, 120, 0.5], onGround: true, goalMet: false, remaining: Math.hypot(3.5, 0.5) },
    { at: [3.5, 120, 0.5], onGround: false, goalMet: false, remaining: Math.hypot(0.5, 0.5) },
  ] as const;
  for (const seen of cases) {
    const harness = ground();
    const runner = new ActionRunner();
    let evidence: RequestEvidence | undefined;
    const action = createNavigateAction(harness.bot, fakeNavigation, {
      createMovements: (() => ({ name: "standard" })) as unknown as NavigateDependencies["createMovements"],
      navigate: async () => {
        const [x, y, z] = seen.at;
        harness.bot.entity.position.set(x, y, z);
        harness.bot.entity.onGround = seen.onGround;
        evidence = runner.request()?.evidence ?? undefined;
        return { status: "stopped", reason: "stopped", elapsedMs: 1 } as never;
      },
    });
    await runner.run(action, { x: 3, z: 0, range: 1, any_height: true });
    const progress = evidence as unknown as { goalMet: boolean; objective: { remaining: number } | null; checkpoint: { destination: unknown; remainingDistance: number | null } };
    assert.equal(progress.goalMet, seen.goalMet, JSON.stringify(seen));
    assert.equal(progress.objective?.remaining, seen.remaining, JSON.stringify(seen));
    assert.equal(progress.checkpoint.destination, null, "an any_height leg has no destination");
    assert.equal(progress.checkpoint.remainingDistance, seen.remaining, JSON.stringify(seen));
  }
});
