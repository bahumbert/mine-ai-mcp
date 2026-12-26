/**
 * The real `workstationOperations` in a closed one-wide box (plan 2026-12-25-vg1-work Task 11): the niche's dig and the
 * station's pick-up out of it, with the real navigation. The fake's dig drops nothing by itself: each test spawns the drop
 * at the far end of the dug cell, the worst place for the pick-up (that the game's random spawn reaches it: unverified).
 */
import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { createNavigationRuntime, installNativeDigClock } from "../navigation/index.js";
import { createFakeClock, itemOf, listenersAddedSince, type FakeCell } from "../test-support/fake-bot/index.js";
import { stoneRoom } from "../test-support/stone-room.js";
import { carriedCount } from "../world/inventory-count.js";
import type { WorldBlock } from "../world/placement.js";
import type { ActionResult } from "./action.js";
import { useTemporaryWorkstation, workstationOperations } from "./temporary-workstation.js";

const NICHE = new Vec3(1, 62, 0);
const HEAD_NICHE = new Vec3(1, 63, 0);
/** Server ticks a drop's pickup delay and the answer take, with room. */
const PICKUP_TICKS = 40;

type Room = ReturnType<typeof stoneRoom>;

/** The box cells that no longer hold what they were built with. */
function changedCells(room: Room): string[] {
  return Object.entries(room.box)
    .filter(([key, cell]) => {
      const [x, y, z] = key.split(",").map(Number);
      return room.bot.blockAt(new Vec3(x!, y!, z!))?.name !== cell;
    })
    .map(([key]) => key);
}

interface Drop {
  readonly item: string;
  /** Server ticks after the dig; null: the drop is lost. */
  readonly lateTicks: number | null;
  readonly ticksPerSecond?: number;
}

/** Spawn the drop at the far end of the dug cell, `lateTicks` after the dig. */
function dropOnDig(room: Room, { item, lateTicks, ticksPerSecond = 20 }: Drop): void {
  room.bot.on("diggingCompleted", (dug) => {
    if (lateTicks === null) return;
    const at = dug.position.offset(0.874, 0, 0.5);
    const spawn = () => room.entities.spawn({ name: "item", position: at, item: { name: item, count: 1 } });
    if (lateTicks === 0) spawn();
    else room.clock.after((lateTicks * 1000) / ticksPerSecond, spawn);
  });
}

/** The box with the real operations; disposing checks that no call left a listener or a timer behind. */
function setUp(options: Parameters<typeof stoneRoom>[0]) {
  const clock = createFakeClock({ mode: "mocked" });
  const timers = clock.install();
  const room = stoneRoom({ ...options, clock, simulatePhysics: true });
  // The game's plugin seam installs it: the fake server then times and answers each dig.
  installNativeDigClock(room.bot);
  const navigation = createNavigationRuntime(room.bot);
  const added = listenersAddedSince(room.bot);
  const clientAdded = listenersAddedSince(room.bot._client);
  return {
    clock,
    room,
    operations: workstationOperations(room.bot, navigation),
    async [Symbol.asyncDispose]() {
      try {
        assert.equal(added("physicsTick"), 0, "a physics listener is left");
        assert.equal(clientAdded("end"), 0, "a connection listener is left");
        for (const control of ["forward", "back", "left", "right"] as const) assert.equal(room.bot.getControlState(control), false, control);
        await navigation.close();
        assert.equal(clock.pendingGlobalTimers(), 0, "a timer is left");
      } finally {
        await navigation.close();
        timers[Symbol.dispose]();
      }
    },
  };
}

type SetUp = ReturnType<typeof setUp>;

const niche = (name: string, position = NICHE) => ({ name, position }) as WorldBlock;
const openNiche = (f: SetUp, position = NICHE, signal?: AbortSignal) => f.operations.open!(niche("stone", position), { signal });
const collectTable = (f: SetUp, position = NICHE, signal?: AbortSignal) => f.operations.collect("crafting_table", position, { signal });
const errorOf = (result: ActionResult) => (result.status === "succeeded" ? "" : result.error);

for (const { name, ticksPerSecond = 20, position = NICHE, lateTicks = 0, x = 0.3 } of [
  { name: "at feet height" },
  // Just short of reaching the far end (0.45): it still steps.
  { name: "at feet height, from 0.42", x: 0.42 },
  { name: "at head height", position: HEAD_NICHE },
  { name: "at feet height, 10 tps", ticksPerSecond: 10 },
  { name: "at head height, 10 tps", position: HEAD_NICHE, ticksPerSecond: 10 },
  { name: "at feet height, the drop lost", lateTicks: null },
]) {
  test(`open ${name}, body on the far side of its cell: only the niche is dug${lateTicks === null ? "" : " and its drop is picked up"}`, async () => {
    await using f = setUp({ x, ticksPerSecond });
    dropOnDig(f.room, { item: "cobblestone", lateTicks, ticksPerSecond });
    const opened = await f.clock.settle(openNiche(f, position), 30_000);
    assert.equal(opened.status, "succeeded", errorOf(opened));
    await f.clock.advance((PICKUP_TICKS * 1000) / ticksPerSecond);
    assert.deepEqual(changedCells(f.room), [`1,${position.y},0`]);
    assert.equal(carriedCount(f.room.bot, "cobblestone"), lateTicks === null ? 0 : 1);
    assert.equal(Math.floor(f.room.bot.entity.position.x), 0, "the body stays in its cell");
  });
}

const LOST = "the dropped crafting_table never appeared within 20 s of breaking it (drop spawn wait)";

for (const { name, x = 0.3, ticksPerSecond = 20, position = NICHE, floor, lateTicks = 0, error = "" } of [
  { name: "at feet height" },
  { name: "at head height", position: HEAD_NICHE },
  { name: "at feet height, 10 tps", ticksPerSecond: 10 },
  { name: "at head height, 10 tps", position: HEAD_NICHE, ticksPerSecond: 10 },
  { name: "at head height over soul sand", position: HEAD_NICHE, floor: "soul_sand" },
  { name: "at head height over a dirt path", position: HEAD_NICHE, floor: "dirt_path" },
  { name: "at feet height, the drop 8 s late", x: 0.5, lateTicks: 160 },
  { name: "at feet height, the drop lost", lateTicks: null, error: LOST },
  { name: "at head height over soul sand, the drop lost", position: HEAD_NICHE, floor: "soul_sand", lateTicks: null, error: LOST },
] satisfies { name: string; x?: number; ticksPerSecond?: number; position?: Vec3; floor?: string; lateTicks?: number | null; error?: string }[]) {
  test(`collect of a table in the niche ${name}: only the table is broken${error ? " and the failure says so" : " and it is carried again"}`, async () => {
    const cells: Record<string, FakeCell> = { [`1,${position.y},0`]: "crafting_table", ...(floor && { "0,61,0": floor }) };
    await using f = setUp({ x, ticksPerSecond, cells, carried: { stone_pickaxe: 1 } });
    // The body settles on a low floor.
    await f.clock.advance(1_000);
    dropOnDig(f.room, { item: "crafting_table", lateTicks, ticksPerSecond });
    const collected = await f.clock.settle(collectTable(f, position), 60_000);
    assert.equal(errorOf(collected), error);
    assert.deepEqual(changedCells(f.room), [`1,${position.y},0`]);
    assert.equal(carriedCount(f.room.bot, "crafting_table"), error ? 0 : 1);
  });
}

/** Where a call can be cut: before the step, in the dig, and in the wait for the station's drop. */
for (const { name, call, cells, abortAfterMs, broken, again } of [
  { name: "open in the step toward the niche", call: openNiche, cells: {}, abortAfterMs: 0, broken: [], again: "" },
  { name: "open in the dig", call: openNiche, cells: {}, abortAfterMs: 300, broken: [], again: "" },
  { name: "collect in the step toward the station", call: collectTable, cells: { "1,62,0": "crafting_table" }, abortAfterMs: 0, broken: [], again: "" },
  { name: "collect in the dig", call: collectTable, cells: { "1,62,0": "crafting_table" }, abortAfterMs: 1_000, broken: [], again: "" },
  // The station is gone: the next call cannot take it and says so within its own waits.
  { name: "collect in the wait for the drop", call: collectTable, cells: { "1,62,0": "crafting_table" }, abortAfterMs: 10_000, broken: ["1,62,0"], again: "failed" },
]) {
  test(`an abort of ${name} throws its reason, leaves nothing running, and the next call ends`, async () => {
    await using f = setUp({ x: 0.3, cells, carried: { stone_pickaxe: 1 } });
    const controller = new AbortController();
    const running = call(f, NICHE, controller.signal);
    if (abortAfterMs === 0) controller.abort(new Error("the reflex took the body"));
    else f.clock.after(abortAfterMs, () => controller.abort(new Error("the reflex took the body")));
    await assert.rejects(f.clock.settle(running, 60_000), /the reflex took the body/u);
    assert.deepEqual(changedCells(f.room), broken);
    const next = await f.clock.settle(call(f, NICHE), 60_000);
    if (again) assert.equal(next.status, again);
    // A table dug by the second call drops nothing here: only its block is judged.
    else assert.equal(f.room.bot.blockAt(NICHE)?.name, "air");
  });
}

for (const { name, call, cells } of [
  { name: "open", call: openNiche, cells: {} },
  { name: "collect", call: collectTable, cells: { "1,62,0": "crafting_table" } },
]) {
  test(`${name} with the server stopped fails within a bound and breaks nothing`, async () => {
    await using f = setUp({ cells, carried: { stone_pickaxe: 1 } });
    f.room.server.stop();
    const result = await f.clock.settle(call(f), 60_000);
    assert.match(errorOf(result), /DIG_SERVER_CLOCK_STOPPED/u);
    assert.deepEqual(changedCells(f.room), []);
  });
}

test("collect with the server stopping after the dig fails within the drop's wait", async () => {
  await using f = setUp({ cells: { "1,62,0": "crafting_table" }, carried: { stone_pickaxe: 1 } });
  f.room.bot.on("diggingCompleted", () => f.room.server.stop());
  const result = await f.clock.settle(collectTable(f), 60_000);
  assert.equal(errorOf(result), LOST);
  assert.deepEqual(changedCells(f.room), ["1,62,0"]);
});

// A reflex can move the body into a closed spot before the resumed call picks its station up: that one is walked to, as anywhere.
test("collect of a table that is not beside the walled-in body walks to it and carries it again", async () => {
  await using f = setUp({ cells: { "3,62,0": "crafting_table" }, carried: { stone_pickaxe: 1 } });
  f.room.bot.on("diggingCompleted", (dug) => {
    if (dug.position.x === 3) f.room.entities.spawn({ name: "item", position: f.room.bot.entity.position.clone(), item: { name: "crafting_table", count: 1 } });
  });
  const collected = await f.clock.settle(collectTable(f, new Vec3(3, 62, 0)), 60_000);
  assert.equal(collected.status, "succeeded", errorOf(collected));
  assert.equal(carriedCount(f.room.bot, "crafting_table"), 1);
});

// The niche's own drop takes a slot: with one free slot it would take the one the pick-up needs, once the craft's result
// fills the slot the table left (review 2026-12-26 lp-move W1).
for (const { name, fillers, broken, stacked = false, tables = 1 } of [
  { name: "one free slot: refused, nothing dug", fillers: 33, broken: [] as string[] },
  { name: "two free slots: the table is used and carried again", fillers: 32, broken: ["1,62,0"] },
  { name: "one free slot and room on a stack of the niche's drop", fillers: 32, stacked: true, broken: ["1,62,0"] },
  { name: "one free slot and two tables in one stack", fillers: 33, tables: 2, broken: ["1,62,0"] },
]) {
  test(`a walled-in craft with ${name}`, async () => {
    await using f = setUp({ cells: {}, carried: { crafting_table: tables, stone_pickaxe: 1, dirt: fillers * 64, ...(stacked && { cobblestone: 1 }) } });
    const { bot, entities, clock } = f.room;
    bot.on("diggingCompleted", (dug) => {
      const item = bot.blockAt(dug.position)?.name === "air" && carriedCount(bot, "cobblestone") === (stacked ? 1 : 0) ? "cobblestone" : "crafting_table";
      entities.spawn({ name: "item", position: dug.position.offset(0.874, 0, 0.5), item: { name: item, count: 1 } });
    });
    const used = await clock.settle(
      useTemporaryWorkstation(bot, "crafting_table", {} as never, f.operations, async (): Promise<ActionResult> => {
        await clock.sleep(2_000);
        // The craft's result lands in the first empty slot, the one the table left; a stack of tables leaves none.
        const free = bot.inventory.firstEmptyInventorySlot();
        if (free !== null) bot.inventory.updateSlot(free, itemOf(bot.registry, "stick", 4));
        return { status: "succeeded" };
      }, (error): ActionResult => ({ status: "failed", error })),
      60_000,
    );
    assert.deepEqual(changedCells(f.room), broken.length === 0 ? [] : broken);
    if (broken.length === 0) {
      assert.match(errorOf(used), /\[WORKSTATION_NO_ROOM\]/u);
    } else {
      assert.equal(errorOf(used), "");
      assert.equal(used.workstation?.recovered, true, JSON.stringify(used));
      assert.equal(carriedCount(bot, "crafting_table"), tables);
    }
  });
}
