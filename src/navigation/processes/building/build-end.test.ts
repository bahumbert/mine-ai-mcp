// Tests of what a build does last (build-end.ts): the scaffold take-down and the refill pass that puts the route digs back.
import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { packKey, type MovementPolicy } from "../../index.js";
import { structureWorld } from "../../../test-support/structure-world.js";
import { cells } from "../../../test-support/build-cells.js";
import { createFakeBot, createFakeClock, listenerCounts } from "../../../test-support/fake-bot/index.js";
import { setProtectedRegionsProvider } from "../../../world/protected-regions.js";
import { placeBlock } from "../../../world/index.js";
import { SERVER_CLOCK_STOPPED_MS } from "../../../world/world-age.js";
import { nearGoal } from "../../goals/index.js";
import { createMovements, createNavigationRuntime } from "../../runtime.js";
import { build, BuildProgress, type BuildRequest } from "./build-process.js";

// Refill (spec 2026-12-20-holes-around-homes, T1b): once a build is done, the ground its routes dug is put back from what
// the bot carries. A test world: the first route digs and places what it is told (and reports both as the navigator does),
// the refill pass's route places its own scaffold, and `log` keeps the physical changes in order: breaks and placements.
type RefillOptions = {
  readonly digs?: { readonly at: [number, number, number]; readonly stateId: number }[];
  /** Placed by the first route (reported as a scaffold placement, state 10: dirt). */
  readonly scaffold?: [number, number, number][];
  /** Placed by the refill pass's route. */
  readonly refillScaffold?: [number, number, number][];
  readonly carried?: Record<string, number>;
  readonly loadedRadius?: number;
  /** Without it the request has no refill movements. */
  readonly refill?: boolean;
  /** Runs after the first route's digs and scaffold, inside that route. */
  readonly afterFirstRoute?: (world: ReturnType<typeof structureWorld>) => void;
  /** Replaces the placement of a cell (`"x,y,z"`); `real` makes the placement the fake would make. */
  readonly place?: (cell: string, real: () => Promise<PlacementOutcome>) => Promise<PlacementOutcome>;
};
type PlacementOutcome = Awaited<ReturnType<ReturnType<typeof structureWorld>["physics"]["place"]>>;
type ProtectedCells = Parameters<NonNullable<BuildRequest["refillMovements"]>>[0];

const keyAt = (position: { x: number; y: number; z: number }) => `${position.x},${position.y},${position.z}`;

function refillWorld(options: RefillOptions = {}) {
  const world = structureWorld({ carried: options.carried ?? { cobblestone: 4, obsidian: 14 }, loadedRadius: options.loadedRadius });
  const refillPolicy = { allowDigging: false } as MovementPolicy;
  const log: string[] = [];
  /** Each call of the refill policy: the cells it protects and the names it may bridge with. */
  const refillCalls: { protectedCells: ProtectedCells; alsoProtected: readonly string[] }[] = [];
  const route = world.physics.route;
  let routeCalls = 0;
  const placeScaffold = (x: number, y: number, z: number, onPlacement: ((placed: { position: { x: number; y: number; z: number }; stateId: number }) => void) | undefined) => {
    world.harness.world.setCell(new Vec3(x, y, z), 10);
    onPlacement?.({ position: { x, y, z }, stateId: 10 });
  };
  const physics = {
    ...world.physics,
    route: async (call: Parameters<typeof route>[0]) => {
      routeCalls += 1;
      if (routeCalls === 1) {
        for (const { at: [x, y, z], stateId } of options.digs ?? []) {
          world.harness.world.setCell(new Vec3(x, y, z), 0);
          call.onBreakConfirmed?.({ x, y, z }, stateId);
        }
        for (const [x, y, z] of options.scaffold ?? []) placeScaffold(x, y, z, call.onPlacement);
        options.afterFirstRoute?.(world);
      }
      if (call.movements === refillPolicy) for (const [x, y, z] of options.refillScaffold ?? []) placeScaffold(x, y, z, call.onPlacement);
      return route(call);
    },
    breakInPlace: async (request: Parameters<typeof world.physics.breakInPlace>[0]) => {
      if (request.movements.allowDigging === false) {
        const refused: Awaited<ReturnType<typeof world.physics.breakInPlace>> = { status: "failed", reason: "Digging is disabled.", cause: "policy" };
        return refused;
      }
      const outcome = await world.physics.breakInPlace(request);
      if (outcome.status === "broken") log.push(`${keyAt(request.position)} air`);
      return outcome;
    },
    place: async (placement: Parameters<typeof world.physics.place>[0]) => {
      const cell = keyAt(placement.expectedCells[0]);
      const real = () => world.physics.place(placement);
      const outcome = await (options.place ? options.place(cell, real) : real());
      log.push(`${cell} placed`);
      return outcome;
    },
    ...(options.refill !== false && {
      refillMovements: (protectedCells: ProtectedCells, alsoProtected: readonly string[]) => {
        refillCalls.push({ protectedCells, alsoProtected });
        return refillPolicy;
      },
    }),
  };
  return { ...world, physics, log, refillPolicy, refillCalls };
}

/** The default state of a block, as the test registry has it (for the digs of a given block). */
function stateOf(name: string): number {
  return structureWorld().bot.registry.blocksByName[name]!.defaultState!;
}

const STONE = 1; // the test registry's stone, a full cube whose drop is cobblestone

test("a complete build takes its scaffold down, then refills its digs lowest first, then takes the refill's scaffold down", async () => {
  const world = refillWorld({
    digs: [{ at: [13, 63, 2], stateId: STONE }, { at: [13, 64, 2], stateId: STONE }],
    scaffold: [[8, 65, 2]],
    refillScaffold: [[8, 66, 2]],
  });
  const progress = new BuildProgress();
  const result = await build(world.bot, { ...world.physics, cells: cells([[10, 64, 0], [16, 64, 0]]), removeWrongBlocks: false }, false, progress);
  assert.equal(result.status, "complete");
  assert.deepEqual(world.log, ["10,64,0 placed", "16,64,0 placed", "8,65,2 air", "13,63,2 placed", "13,64,2 placed", "8,66,2 air"]);
  assert.deepEqual(result.holes, { dug: 2, filled: 2, left: [] });
  assert.equal(result.placed, 2, "the structure's count only");
  assert.equal(world.bot.blockAt(new Vec3(13, 63, 2))?.name, "cobblestone");
  const [refillCall] = world.refillCalls;
  assert.deepEqual(refillCall?.alsoProtected, ["cobblestone"], "the refill pass protects the name it fills with");
  assert.ok(refillCall?.protectedCells.has(packKey(10, 64, 0)), "and the structure's correct cell");
});

test("a scaffold standing in a dug cell is taken down, then the cell is refilled", async () => {
  const world = refillWorld({ digs: [{ at: [9, 64, 2], stateId: STONE }], scaffold: [[9, 64, 2]] });
  const result = await build(world.bot, { ...world.physics, cells: cells([[10, 64, 0]]), removeWrongBlocks: false }, false, new BuildProgress());
  assert.equal(result.status, "complete");
  assert.deepEqual(world.log, ["10,64,0 placed", "9,64,2 air", "9,64,2 placed"]);
  assert.deepEqual(result.holes, { dug: 1, filled: 1, left: [] });
});

test("candidates in order: the drop, then the dug block, then the request block; a slab or an interactive or falling block is never a candidate", async () => {
  const rows = [
    // Each row carries two obsidian for its two structure cells: the build places both (the far one routes), the refill has the rest.
    { name: "the drop, when the drop and the dug block are carried", main: "obsidian", carried: { obsidian: 2, cobblestone: 1, stone: 1 }, digState: STONE, placed: "cobblestone" },
    { name: "the dug block, when a slab and the dug block are carried", main: "obsidian", carried: { obsidian: 2, stone_slab: 1, stone: 1 }, digState: STONE, placed: "stone" },
    // A drop that is no standing cube (coal is an item) is passed over for the dug block, which is one.
    { name: "the dug block, when the drop is coal and the dug block coal ore is carried", main: "obsidian", carried: { obsidian: 2, coal: 1, coal_ore: 1 }, digState: stateOf("coal_ore"), placed: "coal_ore" },
    // Both structure cells are dirt: the build places two, so three carried leave one for the refill.
    { name: "the dug block, when it and the request block are carried", main: "dirt", carried: { stone: 1, dirt: 3 }, digState: STONE, placed: "stone" },
    { name: "the request block, when only it is carried", main: "dirt", carried: { dirt: 3 }, digState: STONE, placed: "dirt" },
  ] as const;
  for (const row of rows) {
    const world = refillWorld({ digs: [{ at: [12, 63, 2], stateId: row.digState }], carried: row.carried });
    // The far cell (16,64,0) makes the build route, the route's first call digs (12,63,2); a near cell alone never routes.
    const result = await build(world.bot, { ...world.physics, cells: cells([[10, 64, 0], [16, 64, 0]], row.main), removeWrongBlocks: false }, false, new BuildProgress());
    assert.equal(world.bot.blockAt(new Vec3(12, 63, 2))?.name, row.placed, row.name);
    assert.deepEqual(result.holes.left, [], row.name);
  }
  const unusable: { name: string; main: string; digName: string; carried: Record<string, number> }[] = [
    { name: "only an interactive cube is carried", main: "obsidian", digName: "crafting_table", carried: { obsidian: 2, crafting_table: 1 } },
    { name: "only a falling block is carried", main: "obsidian", digName: "sand", carried: { obsidian: 2, sand: 1 } },
    // The request block itself is falling sand: it is no common building stock, so three carried sand are not a fallback.
    { name: "the request block is falling sand, carried three", main: "sand", digName: "stone", carried: { sand: 3 } },
  ];
  for (const row of unusable) {
    const world = refillWorld({ digs: [{ at: [12, 63, 2], stateId: stateOf(row.digName) }], carried: row.carried });
    const result = await build(world.bot, { ...world.physics, cells: cells([[10, 64, 0], [16, 64, 0]], row.main), removeWrongBlocks: false }, false, new BuildProgress());
    assert.deepEqual(result.holes.left, [{ position: { x: 12, y: 63, z: 2 }, reason: "block_not_carried" }], row.name);
  }
});

test("counts are drawn down: each refill takes one of the block it was given, and a block with none left is not used", async () => {
  const world = refillWorld({
    digs: [{ at: [12, 63, 2], stateId: STONE }, { at: [13, 63, 2], stateId: STONE }, { at: [13, 64, 2], stateId: STONE }],
    carried: { cobblestone: 2, dirt: 2 },
  });
  const result = await build(world.bot, { ...world.physics, cells: cells([[10, 64, 0]], "dirt"), removeWrongBlocks: false }, false, new BuildProgress());
  assert.deepEqual(
    [world.bot.blockAt(new Vec3(12, 63, 2))?.name, world.bot.blockAt(new Vec3(13, 63, 2))?.name, world.bot.blockAt(new Vec3(13, 64, 2))?.name],
    ["cobblestone", "cobblestone", "dirt"],
  );
  assert.deepEqual(result.holes, { dug: 3, filled: 3, left: [] });
});

test("digs left with their reason: not ground, far, occupied, foreign region, not loaded; one four blocks beyond the box is refilled", async () => {
  const rows = [
    { name: "a dug state that is no full cube", digs: [{ at: [12, 63, 2] as [number, number, number], stateId: stateOf("oak_slab") }], reason: "not_ground", position: [12, 63, 2] },
    { name: "five blocks beyond the box", digs: [{ at: [15, 63, 2] as [number, number, number], stateId: STONE }], reason: "far", position: [15, 63, 2] },
    { name: "five blocks beyond the box on the low x side", digs: [{ at: [5, 63, 2] as [number, number, number], stateId: STONE }], reason: "far", position: [5, 63, 2] },
    { name: "five blocks below the box", digs: [{ at: [10, 59, 0] as [number, number, number], stateId: STONE }], reason: "far", position: [10, 59, 0] },
    { name: "five blocks above the box", digs: [{ at: [10, 69, 0] as [number, number, number], stateId: STONE }], reason: "far", position: [10, 69, 0] },
    { name: "five blocks beyond the box on the z side", digs: [{ at: [10, 63, 5] as [number, number, number], stateId: STONE }], reason: "far", position: [10, 63, 5] },
    { name: "a cell holding water", digs: [{ at: [12, 63, 2] as [number, number, number], stateId: STONE }], reason: "occupied", position: [12, 63, 2], water: true },
    { name: "a cell inside another owner's region", digs: [{ at: [12, 63, 2] as [number, number, number], stateId: STONE }], reason: "foreign_region", position: [12, 63, 2], region: true },
    { name: "a cell not loaded", digs: [{ at: [13, 63, 2] as [number, number, number], stateId: STONE }], reason: "not_loaded", position: [13, 63, 2], loadedRadius: 4 },
  ] as const;
  for (const row of rows) {
    const world = refillWorld({
      digs: [...row.digs],
      ...("loadedRadius" in row && { loadedRadius: row.loadedRadius }),
      afterFirstRoute: (scene) => {
        if ("water" in row) scene.put(new Vec3(12, 63, 2), "water");
      },
    });
    if ("region" in row) {
      setProtectedRegionsProvider(world.bot, () => [{ regionId: 2, dimension: "overworld", min: { x: 12, y: 63, z: 2 }, max: { x: 12, y: 63, z: 2 }, owner: "Other", label: "a neighbour's house" }]);
    }
    const result = await build(world.bot, { ...world.physics, cells: cells([[10, 64, 0]]), removeWrongBlocks: false }, false, new BuildProgress());
    assert.deepEqual(result.holes.left, [{ position: { x: row.position[0], y: row.position[1], z: row.position[2] }, reason: row.reason }], row.name);
  }

  const beyondByFour = refillWorld({ digs: [{ at: [14, 63, 2], stateId: STONE }] });
  const refilled = await build(beyondByFour.bot, { ...beyondByFour.physics, cells: cells([[10, 64, 0]]), removeWrongBlocks: false }, false, new BuildProgress());
  assert.deepEqual(refilled.holes, { dug: 1, filled: 1, left: [] }, "four blocks beyond the box is inside the reach");
  const beyondLowX = refillWorld({ digs: [{ at: [6, 63, 2], stateId: STONE }] });
  const refilledLowX = await build(beyondLowX.bot, { ...beyondLowX.physics, cells: cells([[10, 64, 0]]), removeWrongBlocks: false }, false, new BuildProgress());
  assert.deepEqual(refilledLowX.holes, { dug: 1, filled: 1, left: [] }, "four blocks beyond the box on the low x side is inside the reach");
});

test("a short end refills its route digs, and the build's scaffold still stands", async () => {
  const stop = new AbortController();
  const world = refillWorld({
    digs: [{ at: [13, 63, 2], stateId: STONE }],
    scaffold: [[8, 65, 2]],
    afterFirstRoute: () => stop.abort(new Error("the policy stop")),
  });
  const result = await build(world.bot, { ...world.physics, cells: cells([[10, 64, 0]]), removeWrongBlocks: false, stopSignal: stop.signal }, false, new BuildProgress());
  assert.equal(result.status, "stopped");
  assert.equal(result.holes.filled, 1);
  assert.equal(world.bot.blockAt(new Vec3(13, 63, 2))?.name, "cobblestone");
  assert.equal(world.bot.blockAt(new Vec3(8, 65, 2))?.name, "dirt", "no take-down after a short end");
});

test("tool loss during the refill: the refill pass goes on past a stop signal, and both digs are filled", async () => {
  const stop = new AbortController();
  const world = refillWorld({
    digs: [{ at: [13, 63, 2], stateId: STONE }, { at: [13, 64, 2], stateId: STONE }],
    place: async (cell, real) => {
      if (cell === "13,63,2") stop.abort(new Error("tool lost"));
      return real();
    },
  });
  const result = await build(world.bot, { ...world.physics, cells: cells([[10, 64, 0]]), removeWrongBlocks: false, stopSignal: stop.signal }, false, new BuildProgress());
  assert.equal(result.holes.filled, 2);
  assert.deepEqual(result.holes.left, []);
});

test("an abort mid-refill is rethrown, and the resume refills, whether the aborted placement landed or not", async () => {
  for (const landed of [true, false]) {
    const abort = new AbortController();
    let aborted = false;
    const world = refillWorld({
      digs: [{ at: [13, 63, 2], stateId: STONE }, { at: [13, 64, 2], stateId: STONE }],
      place: async (cell, real) => {
        if (cell !== "13,63,2" || aborted) return real();
        aborted = true;
        if (landed) await real();
        abort.abort(new Error("reflex took the body"));
        throw abort.signal.reason;
      },
    });
    const progress = new BuildProgress();
    const cellsOfRequest = cells([[10, 64, 0]]);
    await assert.rejects(build(world.bot, { ...world.physics, cells: cellsOfRequest, removeWrongBlocks: false, signal: abort.signal }, false, progress), /reflex took the body/, landed ? "landed" : "not landed");
    const resumed = await build(world.bot, { ...world.physics, cells: cellsOfRequest, removeWrongBlocks: false }, false, progress);
    assert.equal(resumed.status, "complete", landed ? "landed" : "not landed");
    assert.deepEqual(resumed.holes, { dug: 2, filled: 2, left: [] }, landed ? "landed" : "not landed");
  }
});

test("no refillMovements, no refill: the digs stay as the routes left them", async () => {
  const world = refillWorld({ digs: [{ at: [13, 63, 2], stateId: STONE }, { at: [13, 64, 2], stateId: STONE }], refill: false });
  const result = await build(world.bot, { ...world.physics, cells: cells([[10, 64, 0]]), removeWrongBlocks: false }, false, new BuildProgress());
  assert.deepEqual(result.holes, { dug: 2, filled: 0, left: [] });
  assert.equal(world.bot.blockAt(new Vec3(13, 63, 2))?.name, "air");
  assert.equal(world.bot.blockAt(new Vec3(13, 64, 2))?.name, "air");
});

/** The dug floor cell the refill puts back, and the bot beside it: its feet one step west and up, on the floor. */
const DUG = new Vec3(13, 63, 2);
const BESIDE_DUG = new Vec3(12.5, 64, 2.5);
/** The next route's goal: twelve blocks east of the bot's feet cell (12, 64, 2). */
const WALK_GOAL = new Vec3(24, 64, 2);
// limit: the walk's server ticks measured 3 runs each: 20 tps 46, 46, 46 (max 46, x2 = 92); 10 tps 23, 23, 23 (max 23, x2 = 46).
const WALK_TICK_LIMIT: Record<number, number> = { 20: 92, 10: 46 };
/** Clock one build may take in a test: two stall bounds and room (`build-body-look.test.ts`). */
const BUILD_BOUND_MS = 60_000;

/**
 * A build's last step on the shared fake: the bot beside a dug floor cell on a server of `ticksPerSecond`, with real
 * navigation and real placements. The dig is recorded as the build's route recorded it, so the refill pass puts it back.
 */
async function besideRefilledDig(ticksPerSecond: number) {
  const clock = createFakeClock({ mode: "mocked" });
  const harness = createFakeBot({ clock, simulatePhysics: true, server: { ticksPerSecond }, position: BESIDE_DUG, carried: { cobblestone: 4 } });
  const { bot, world } = harness;
  const timers = clock.install();
  // The fake installs its window plugins at the first call that needs them (`fake-bot-windows.ts`), a placed block's
  // slot change among them, and their listeners stay for the bot's life: installed here, they are part of `idle`.
  bot.updateHeldItem();
  const idle = listenerCounts(bot);
  const navigation = createNavigationRuntime(bot);
  world.setCell(DUG, 0);
  const progress = new BuildProgress();
  progress.routeDigs.set(packKey(DUG.x, DUG.y, DUG.z), { position: { x: DUG.x, y: DUG.y, z: DUG.z }, stateId: STONE });
  const request: BuildRequest = {
    cells: [{ position: new Vec3(10, 64, 0), blockName: "cobblestone" }],
    removeWrongBlocks: false,
    movements: (protectedCells) => createMovements(bot, { protectedCells }),
    refillMovements: (protectedCells) => createMovements(bot, { protectedCells, allowDigging: false }),
    route: navigation.navigate,
    breakInPlace: navigation.breakBlockInPlace,
    canSeeDig: () => true,
    place: (placement) => placeBlock(bot, placement),
  };
  let closed = false;
  /**
   * The navigator closed once, then no deadline left on the clock and no listener left on the bot (T6). The one listener
   * pair left is the break planner's per-bot cache, registered on its first dig and kept for the bot's life
   * (`break-plans.ts` `breakPlanner`, the `entityEffect` and `entityEffectEnd` listeners).
   */
  const close = async () => {
    if (closed) return;
    closed = true;
    await navigation[Symbol.asyncDispose]();
    assert.equal(clock.pendingGlobalTimers(), 0, "no deadline left once the navigator is closed");
    assert.deepEqual(listenerCounts(bot), { ...idle, entityEffect: 1, entityEffectEnd: 1 }, "no listener left once the navigator is closed");
  };
  return {
    ...harness,
    clock,
    navigation,
    /** The build with the refill, its server answers waited on the clock; the bot's next route is asked after it. */
    build: () => clock.settle(build(bot, request, false, progress), BUILD_BOUND_MS),
    /** One route to the walk's goal, through the navigator, its answer waited on the clock. */
    walk: (maxMs: number) => clock.settle(navigation.navigate({ movements: createMovements(bot), goal: nearGoal(WALK_GOAL, 0) }), maxMs),
    close,
    async [Symbol.asyncDispose]() {
      try {
        await close();
      } finally {
        timers[Symbol.dispose]();
      }
    },
  };
}

for (const ticksPerSecond of [20, 10]) {
  test(`after a refill the next route walks away, at ${ticksPerSecond} tps (s12 S2)`, async () => {
    await using scene = await besideRefilledDig(ticksPerSecond);
    const built = await scene.build();
    assert.equal(built.status, "complete", built.reason ?? "");
    assert.deepEqual(built.holes, { dug: 1, filled: 1, left: [] });
    assert.equal(scene.world.blockAt(DUG)?.name, "cobblestone", "the refill put the dug cell back");
    const started = scene.server.gameTime;
    const walk = await scene.walk(SERVER_CLOCK_STOPPED_MS * 2);
    assert.equal(walk.status, "completed", walk.status === "stopped" ? walk.reason : "");
    const ticks = scene.server.gameTime - started;
    assert.ok(ticks <= WALK_TICK_LIMIT[ticksPerSecond]!, `${ticks} server ticks for the walk at ${ticksPerSecond} tps`);
    await scene.close();
  });
}

test("with the server stopped the next route after a refill walks away without waiting on the server, not a hang (s12 S2)", async () => {
  await using scene = await besideRefilledDig(20);
  const built = await scene.build();
  assert.equal(built.status, "complete", built.reason ?? "");
  scene.server.stop();
  const frozen = scene.server.gameTime;
  const walk = await scene.walk(SERVER_CLOCK_STOPPED_MS * 2);
  assert.equal(walk.status, "completed", walk.status === "stopped" ? walk.reason : "");
  assert.ok(walk.elapsedMs < SERVER_CLOCK_STOPPED_MS, `${walk.elapsedMs} ms of clock for twelve blocks, under the stall bound`);
  assert.equal(scene.server.gameTime, frozen, "the frozen server moved no tick under the walk");
  await scene.close();
});

test("the take-down after a refill places no dig the refill left unfilled: it stays a hole, not_filled (s12 S1)", async () => {
  let refused = false;
  const world = refillWorld({
    digs: [{ at: [13, 63, 2], stateId: STONE }],
    refillScaffold: [[8, 66, 2]],
    // The first placement of the dig is refused: the refill pass leaves it unfilled, and the take-down must not place it.
    place: async (cell, real) => {
      if (cell === "13,63,2" && !refused) {
        refused = true;
        return { kind: "failed", error: "refused" };
      }
      return real();
    },
  });
  const result = await build(world.bot, { ...world.physics, cells: cells([[10, 64, 0]]), removeWrongBlocks: false }, false, new BuildProgress());
  assert.equal(world.bot.blockAt(new Vec3(13, 63, 2))?.name, "air", "the dig is not placed after the pass");
  assert.deepEqual(result.holes.left, [{ position: { x: 13, y: 63, z: 2 }, reason: "not_filled" }]);
});
