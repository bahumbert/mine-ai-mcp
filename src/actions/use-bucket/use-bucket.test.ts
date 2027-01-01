import assert from "node:assert/strict";
import test from "node:test";
import type { Item } from "prismarine-item";
import { Vec3 } from "vec3";
import { observeMineflayerBlock } from "../../navigation/mineflayer/world.js";
import { setCarriedCount } from "../../test-support/carried-counts.js";
import { createFakeBot, createFakeClock, itemOf, type FakeBotOptions, type FakeCell, type FakeClock } from "../../test-support/fake-bot/index.js";
import { useItemAt } from "../../world/index.js";
import { setProtectedRegionsProvider, type ProtectedRegion } from "../../world/protected-regions.js";
import { protectedRegion } from "../../test-support/protected-region.js";
import { parseUseBucketRequest, useBucketResultSchema } from "./contract.js";
import { beginUseBucket, formatUseBucketResult, useBucket, type UseBucketDependencies } from "./use-bucket.js";
import * as bucketHelpers from "./use-bucket.js";

test("life-saving water recovery rejects an abort while the server stops answering", async () => {
  const { bot, clock, server } = createFakeBot({ cells: { "2,64,0": "water" }, carried: { bucket: 1 } });
  server.stop();
  const abort = new AbortController();
  const result = bucketHelpers.pickUpPlacedWater(bot, new Vec3(2, 64, 0), abort.signal);
  const rejected = assert.rejects(result, /cleanup cancelled/);
  await clock.advance(100);
  abort.abort(new Error("cleanup cancelled"));
  await rejected;
  assert.equal(bot.usingHeldItem, false);
});

function key(position: { x: number; y: number; z: number }): string {
  return `${position.x},${position.y},${position.z}`;
}

/** The hotbar slot the bot holds: the first of the quick bar. */
const HELD_SLOT = 36;

/** Stone floor at y 63 and a water source at 4,63,0, lava sources at 8..9,63,0; open air everywhere else. */
function poolCells(): Record<string, FakeCell> {
  const cells: Record<string, FakeCell> = {};
  for (let x = -2; x <= 12; x += 1) for (let z = -2; z <= 2; z += 1) cells[key({ x, y: 63, z })] = "stone";
  cells["4,63,0"] = "water";
  cells["8,63,0"] = "lava";
  cells["9,63,0"] = "lava";
  return cells;
}

/** Run a call that waits on physics ticks (a pour counting what it formed) while the clock supplies the ticks. */
async function driven<T>(clock: FakeClock, call: Promise<T>): Promise<T> {
  const outcome = call.then(
    (value) => ({ value }),
    (error: unknown) => ({ error }),
  );
  await clock.advance(5_000);
  const settled = await outcome;
  if ("error" in settled) throw settled.error;
  return settled.value;
}

/** A pool world: a bucket and a full water bucket carried (`held` in hand), the server's answer to a cast scripted. */
function poolWorld(held: string | null = null, cells: Record<string, FakeCell> = poolCells(), players: FakeBotOptions["players"] = {}) {
  const slots: Record<number, { name: string }> =
    held === "bucket"
      ? { [HELD_SLOT]: { name: "bucket" }, 37: { name: "water_bucket" } }
      : held === "water_bucket"
        ? { [HELD_SLOT]: { name: "water_bucket" }, 37: { name: "bucket" } }
        : held === "lava_bucket"
          ? { [HELD_SLOT]: { name: "lava_bucket" }, 37: { name: "bucket" } }
          : { 37: { name: "bucket" }, 38: { name: "water_bucket" } };
  const { bot, clock, world, inventory } = createFakeBot({ groundY: null, cells, slots, players });
  const { registry } = bot;
  const setSlot = (slot: number, item: Item | null) =>
    (inventory.updateSlot as (slot: number, item: Item | null) => void).call(inventory, slot, item);
  const carried = (name: string) => inventory.count(registry.itemsByName[name]!.id, null);
  /** Set the carried count of `name`, as the server redraws the slots. */
  const setCarried = (name: string, count: number) => setCarriedCount(inventory, registry, registry.itemsByName[name]!.id, count);
  const uses: unknown[] = [];
  const dependencies: UseBucketDependencies = {
    createMovements: () => ({}) as never,
    navigate: async () => ({ status: "completed", elapsedMs: 0 }),
    world: {
      blockAt: (x, y, z) => observeMineflayerBlock(bot.blockAt(new Vec3(x, y, z))!),
      revision: 0,
      subscribe: () => () => {},
    },
    explore: async (_bot, request) => {
      const positions: Vec3[] = [];
      for (let x = -2; x <= 12; x += 1)
        for (let y = 60; y <= 66; y += 1)
          for (let z = -2; z <= 2; z += 1) {
            const cell = new Vec3(x, y, z);
            if (request.stateIds.has(bot.world.getBlockStateId(cell))) positions.push(cell);
          }
      positions.sort((left, right) => left.distanceTo(bot.entity.position) - right.distanceTo(bot.entity.position));
      return positions.length > 0
        ? { kind: "found", positions, explored: false }
        : { kind: "none", reason: "nothing to explore in a test world" };
    },
    useItem: async (_bot, use) => {
      uses.push({ item: use.item.name, lookAt: use.lookAt });
      // The server's side of the use: the stack used becomes the result in its slot (one of a larger stack is spent,
      // the result goes to a free slot).
      const result = use.expectedHeldItem ?? use.expectedInventoryGain?.item;
      if (use.item.count > 1) {
        setSlot(use.item.slot, itemOf(registry, use.item.name, use.item.count - 1));
        if (result) setCarried(result, carried(result) + 1);
      } else setSlot(use.item.slot, result ? itemOf(registry, result) : null);
      if (use.item.name === "water_bucket") {
        for (const cell of use.expectedCells ?? []) world.setCell(new Vec3(cell.position.x, cell.position.y, cell.position.z), "water");
        // Water above the lava pool turns both sources to obsidian.
        world.setCell(new Vec3(8, 63, 0), "obsidian");
        world.setCell(new Vec3(9, 63, 0), "obsidian");
      }
      return { kind: "used" };
    },
  };
  return {
    bot,
    clock,
    dependencies,
    uses,
    setCell: world.setCell,
    carried,
    setCarried,
    drive: <T>(call: Promise<T>) => driven(clock, call),
  };
}

/**
 * A bot on a stone floor, a water source two cells east of it, and the given buckets carried, on a server of
 * `ticksPerSecond`. The use is the real `useItemAt` against the fake, so the answer is the one the server gave
 * (contract check `bucket-pour-and-fill`, stack fill, 1.21.4).
 */
function stackFillWorld(carried: Record<string, number>, ticksPerSecond: number, clock: FakeClock = createFakeClock({ mode: "manual" })) {
  const { bot, server, world } = createFakeBot({
    position: new Vec3(0.5, -60, 0.5),
    cells: { "-3,-60,0": "stone", "2,-60,0": { name: "water", properties: { level: 0 } } },
    carried,
    server: { ticksPerSecond },
    clock,
  });
  const dependencies: UseBucketDependencies = {
    createMovements: () => ({}) as never,
    navigate: async () => ({ status: "completed", elapsedMs: 0 }),
    world: {
      blockAt: (x, y, z) => observeMineflayerBlock(bot.blockAt(new Vec3(x, y, z))!),
      revision: 0,
      subscribe: () => () => {},
    },
    explore: async () => ({ kind: "none", reason: "a named cell needs no search" }),
    useItem: useItemAt,
  };
  return { bot, clock, server, world, dependencies };
}

const STACK_FILL_CELL = { action: "fill", liquid: "water", cell: { x: 2, y: -60, z: 0 } } as const;

for (const ticksPerSecond of [20, 10]) {
  test(`a fill from a stack of two empty buckets reports the bucket it still holds and the water bucket it made, at ${ticksPerSecond} tps`, async () => {
    const { bot, clock, dependencies } = stackFillWorld({ bucket: 2 }, ticksPerSecond);
    const result = await driven(clock, useBucket(bot, STACK_FILL_CELL, {}, dependencies));
    assert.equal(result.status, "succeeded");
    assert.equal(result.bucket.heldBefore, "bucket");
    assert.equal(result.bucket.heldAfter, "bucket");
    assert.equal(result.bucket.targetBefore, "water");
    assert.equal(result.bucket.targetAfter, "air");
    assert.deepEqual(result.bucket.carried, { before: { bucket: 2, water_bucket: 0 }, after: { bucket: 1, water_bucket: 1 } });
    assert.equal(useBucketResultSchema.safeParse(result).success, true);
    const text = formatUseBucketResult(result);
    assert.match(text, /- Carried since the request began: `bucket` 2 → 1, `water_bucket` 0 → 1/);
    assert.match(text, /- Hand: `bucket` → `bucket`/);
  });

  test(`a fill from a single empty bucket reports the water bucket in the hand and the bucket spent, at ${ticksPerSecond} tps`, async () => {
    const { bot, clock, dependencies } = stackFillWorld({ bucket: 1 }, ticksPerSecond);
    const result = await driven(clock, useBucket(bot, STACK_FILL_CELL, {}, dependencies));
    assert.equal(result.status, "succeeded");
    assert.equal(result.bucket.heldAfter, "water_bucket");
    assert.deepEqual(result.bucket.carried, { before: { bucket: 1, water_bucket: 0 }, after: { bucket: 0, water_bucket: 1 } });
  });
}

/** The server's reply to a fill it did not confirm within its 40 server ticks, as `useItemAt` words it (the bucket gain not seen). */
const UNCONFIRMED_USE = "The use of bucket was not confirmed within 40 server ticks; observed water_bucket inventory=0, expected at least 1.";
/** The fill text for the stack fill's cell (2,-60,0) from the eyes at (0.5,-58.38,0.5): 2.29 blocks, one decimal. */
const STILL_SOURCE = "The water at (2, -60, 0) is still a source, 2.3 blocks from your eyes; the server gave no reason. A fill from another place or of another source may take.";

test("a fill the server answers without taking says the source is still there, how far the eyes are, and that no reason was given", async () => {
  const { bot, clock, dependencies } = stackFillWorld({ bucket: 1 }, 20);
  const answered = { ...dependencies, useItem: async () => ({ kind: "failed" as const, serverTicksWaited: 40, error: UNCONFIRMED_USE }) };
  const result = await driven(clock, useBucket(bot, STACK_FILL_CELL, {}, answered));
  assert.equal(result.status, "failed");
  assert.equal(result.error, `[BUCKET_FAILED] The bucket use did not take effect: ${UNCONFIRMED_USE} ${STILL_SOURCE}`);
});

for (const ticksPerSecond of [20, 10]) {
  test(`a fill on a stopped server gets no source sentence: the wait ends on the wall clock, at ${ticksPerSecond} tps`, async () => {
    // The wait reads the global timers: a mocked clock installed for the test (`test-writing` T1).
    const clock = createFakeClock({ mode: "mocked" });
    using _installed = clock.install();
    const { bot, server, dependencies } = stackFillWorld({ bucket: 1 }, ticksPerSecond, clock);
    server.stop();
    const result = await clock.settle(useBucket(bot, STACK_FILL_CELL, {}, dependencies), 12_000);
    assert.equal(result.status, "failed");
    assert.match(result.error, /^\[BUCKET_FAILED\] The bucket use did not take effect: The use of bucket was not confirmed within 40 server ticks/);
    assert.doesNotMatch(result.error, /is still a source/);
  });
}

test("a fill whose source is gone after the answer gets no source sentence", async () => {
  const { bot, clock, world, dependencies } = stackFillWorld({ bucket: 1 }, 20);
  const gone = {
    ...dependencies,
    useItem: async () => {
      world.setCell(new Vec3(2, -60, 0), "air");
      return { kind: "failed" as const, serverTicksWaited: 40, error: UNCONFIRMED_USE };
    },
  };
  const result = await driven(clock, useBucket(bot, STACK_FILL_CELL, {}, gone));
  assert.equal(result.status, "failed");
  assert.equal(result.error, `[BUCKET_FAILED] The bucket use did not take effect: ${UNCONFIRMED_USE}`);
});

test("a fill whose use was never sent gets no source sentence", async () => {
  const { bot, clock, dependencies } = stackFillWorld({ bucket: 1 }, 20);
  const unsent = { ...dependencies, useItem: async () => ({ kind: "failed" as const, error: "planted equip failure" }) };
  const result = await driven(clock, useBucket(bot, STACK_FILL_CELL, {}, unsent));
  assert.equal(result.status, "failed");
  assert.equal(result.error, "[BUCKET_FAILED] The bucket use did not take effect: planted equip failure");
});

test("a pour the server leaves unanswered gets no source sentence, even into a cell that is a source", async () => {
  const { bot, clock, dependencies, setCell } = poolWorld("water_bucket");
  bot.entity.position.set(0.5, 64, 0.5);
  setCell(new Vec3(1, 64, 0), "water");
  const unanswered = { ...dependencies, useItem: async () => ({ kind: "failed" as const, serverTicksWaited: 40, error: UNCONFIRMED_USE }) };
  const result = await driven(clock, useBucket(bot, { action: "pour", liquid: "water", cell: { x: 1, y: 64, z: 0 } }, {}, unanswered));
  assert.equal(result.status, "failed");
  assert.equal(result.error, `[BUCKET_FAILED] The bucket use did not take effect: ${UNCONFIRMED_USE}`);
});

test("the receipt schema requires carried, and refuses a negative count in it", async () => {
  const { bot, clock, dependencies } = stackFillWorld({ bucket: 2 }, 20);
  const result = await driven(clock, useBucket(bot, STACK_FILL_CELL, {}, dependencies));
  assert.equal(useBucketResultSchema.safeParse(result).success, true);
  const { carried: _removed, ...bucketWithoutCarried } = result.bucket;
  assert.equal(useBucketResultSchema.safeParse({ ...result, bucket: bucketWithoutCarried }).success, false);
  const negative = { ...result, bucket: { ...result.bucket, carried: { ...result.bucket.carried, before: { bucket: -1, water_bucket: 0 } } } };
  assert.equal(useBucketResultSchema.safeParse(negative).success, false);
});

test("parses fill without a cell and pour with one, and refuses a partial cell", () => {
  assert.deepEqual(parseUseBucketRequest({ action: "fill" }), { action: "fill", liquid: "water", cell: null });
  assert.deepEqual(parseUseBucketRequest({ action: "pour", liquid: "lava", x: 1, y: 2, z: 3 }), {
    action: "pour",
    liquid: "lava",
    cell: { x: 1, y: 2, z: 3 },
  });
  assert.throws(() => parseUseBucketRequest({ action: "pour" }), /pour needs/);
  assert.throws(() => parseUseBucketRequest({ action: "fill", x: 1 }), /all three/);
});

/** A stance inside the fill standoff (3.5 blocks from the eye), where the stubbed navigation has nothing to do. */
const STANCE_IN_FILL_REACH = new Vec3(2.5, 64, 0.5);

test("fill finds the nearest source, looks at its surface, and confirms the full bucket", async () => {
  const { bot, dependencies, uses, drive } = poolWorld("bucket");
  bot.entity.position.set(STANCE_IN_FILL_REACH.x, STANCE_IN_FILL_REACH.y, STANCE_IN_FILL_REACH.z);
  const result = await drive(useBucket(bot, { action: "fill", liquid: "water", cell: null }, {}, dependencies));

  assert.equal(result.status, "succeeded");
  assert.deepEqual(uses, [{ item: "bucket", lookAt: new Vec3(4.5, 63.9, 0.5) }]);
  assert.equal(result.bucket.target?.x, 4);
  assert.equal(result.bucket.heldAfter, "water_bucket");
  assert.match(formatUseBucketResult(result), /Filled the bucket with \*\*water\*\*/);
});

test("fill keeps an already usable higher bank instead of walking into the pool", async () => {
  const { bot, setCell, dependencies, drive } = poolWorld("bucket");
  setCell(new Vec3(4, 63, 0), "air");
  setCell(new Vec3(4, 62, 0), "water");
  bot.entity.position.set(3.5, 64, 0.5);
  let routes = 0;
  const result = await drive(
    useBucket(
      bot,
      { action: "fill", liquid: "water", cell: null },
      {},
      {
        ...dependencies,
        navigate: async () => {
          routes += 1;
          return { status: "stopped", reason: "should stay on shore", elapsedMs: 0 };
        },
      },
    ),
  );
  assert.equal(result.status, "succeeded");
  assert.equal(routes, 0);
});

for (const plant of ["seagrass", "tall_seagrass", "kelp", "bubble_column", "glow_lichen"]) {
  test(`fill refuses a submerged ${plant} stance even when navigation reports completion`, async () => {
    // Only the water source, the plant at the feet and the stone under it: the rest of the pool world is open air.
    const plantCell: FakeCell = plant === "glow_lichen" ? { name: plant, properties: { waterlogged: true } } : plant;
    const { bot, dependencies, uses, drive } = poolWorld("bucket", { "4,63,0": "water", "3,63,0": plantCell, "3,62,0": "stone" });
    bot.entity.position.set(3.5, 63, 0.5);
    let routes = 0;
    const result = await drive(
      useBucket(
        bot,
        { action: "fill", liquid: "water", cell: null },
        {},
        {
          ...dependencies,
          navigate: async () => {
            routes += 1;
            return { status: "completed", elapsedMs: 0 };
          },
        },
      ),
    );
    assert.equal(result.status, "failed");
    assert.match(result.error, /BUCKET_NO_LINE_OF_SIGHT/);
    assert.equal(routes, 1);
    assert.equal(uses.length, 0);
  });
}

test("fill walks closer when its source is inside the server's reach but at the edge of it", async () => {
  // Scenario action-catalog, 2026-11-07: a scoop from 4.49 of the 4.5 blocks the server reaches got no water in 4 to 5 runs of 10.
  const { bot, dependencies, uses, drive } = poolWorld("bucket");
  bot.entity.position.set(0.5, 64, 0.5);
  let routes = 0;
  const result = await drive(
    useBucket(
      bot,
      { action: "fill", liquid: "water", cell: null },
      {},
      {
        ...dependencies,
        navigate: async () => {
          routes += 1;
          bot.entity.position.set(STANCE_IN_FILL_REACH.x, STANCE_IN_FILL_REACH.y, STANCE_IN_FILL_REACH.z);
          return { status: "completed", elapsedMs: 0 };
        },
      },
    ),
  );
  assert.equal(result.status, "succeeded");
  assert.equal(routes, 1);
  assert.equal(uses.length, 1);
});

test("fill checks visible sources beyond the first three blocked candidates", async () => {
  const { bot, dependencies, drive } = poolWorld("bucket");
  bot.entity.position.set(STANCE_IN_FILL_REACH.x, STANCE_IN_FILL_REACH.y, STANCE_IN_FILL_REACH.z);
  const result = await drive(
    useBucket(
      bot,
      { action: "fill", liquid: "water", cell: null },
      {},
      {
        ...dependencies,
        explore: async () => ({
          kind: "found",
          explored: false,
          positions: [new Vec3(30, 63, 0), new Vec3(31, 63, 0), new Vec3(32, 63, 0), new Vec3(4, 63, 0)],
        }),
      },
    ),
  );
  assert.equal(result.status, "succeeded");
  assert.deepEqual(result.bucket.target, { x: 4, y: 63, z: 0 });
});

/**
 * Run 10 named a flowing cell and the action walked five seconds to it,
 * digging with the pickaxe on the way, before reading the block and refusing
 * it. A cell that is already wrong is wrong now.
 */
test("fill refuses a named cell that is not a source, without walking to it", async () => {
  const { bot, dependencies, drive } = poolWorld();
  let routes = 0;
  const result = await drive(
    useBucket(
      bot,
      { action: "fill", liquid: "water", cell: { x: 5, y: 63, z: 0 } },
      {},
      {
        ...dependencies,
        navigate: async () => {
          routes += 1;
          return { status: "completed", elapsedMs: 0 };
        },
      },
    ),
  );
  if (result.status === "succeeded") assert.fail("a stone cell must not be scooped");
  assert.match(result.error, /BUCKET_NOT_A_SOURCE/);
  assert.equal(routes, 0);
  assert.deepEqual(result.bucket.carried, { before: { bucket: 1, water_bucket: 1 }, after: { bucket: 1, water_bucket: 1 } });
});

test("a fill named at a flowing cell scoops the source feeding it", async () => {
  const { bot, setCell, dependencies, uses, drive } = poolWorld("bucket");
  bot.entity.position.set(STANCE_IN_FILL_REACH.x, STANCE_IN_FILL_REACH.y, STANCE_IN_FILL_REACH.z);
  // Water spilling east from the source at 4,63,0 along the shelf above it.
  for (let x = 4; x <= 7; x += 1) setCell(new Vec3(x, 64, 0), { name: "water", properties: { level: x - 3 } });

  const result = await drive(useBucket(bot, { action: "fill", liquid: "water", cell: { x: 7, y: 64, z: 0 } }, {}, dependencies));

  assert.equal(result.status, "succeeded");
  assert.deepEqual(result.bucket.target, { x: 4, y: 63, z: 0 });
  assert.deepEqual(uses, [{ item: "bucket", lookAt: new Vec3(4.5, 63.9, 0.5) }]);
});

test("a pour named at a solid cell fails before the walk", async () => {
  const { bot, dependencies, drive } = poolWorld("water_bucket");
  let routes = 0;
  const result = await drive(
    useBucket(
      bot,
      { action: "pour", liquid: "water", cell: { x: 5, y: 63, z: 0 } },
      {},
      {
        ...dependencies,
        navigate: async () => {
          routes += 1;
          return { status: "completed", elapsedMs: 0 };
        },
      },
    ),
  );
  if (result.status === "succeeded") assert.fail("a stone cell must not take a pour");
  assert.match(result.error, /BUCKET_TARGET_OCCUPIED/);
  assert.equal(routes, 0);
});

// Removing either the falling column or the first sideways reach must allow an unsafe cast and fail these cases.
for (const { name, target, player, hole } of [
  { name: "into the bot's feet cell", target: new Vec3(0, 64, 0) },
  { name: "beside the bot on a floor", target: new Vec3(1, 64, 0) },
  { name: "3 above a player's head over open air", target: new Vec3(2, 68, 0), player: new Vec3(2.5, 64, 0.5) },
  { name: "whose first spread reaches a player", target: new Vec3(2, 64, 0), player: new Vec3(3.5, 64, 0.5) },
  { name: "over a hole beside a player's feet", target: new Vec3(2, 64, 0), player: new Vec3(3.5, 64, 0.5), hole: true },
  { name: "over a hole beside a player's head", target: new Vec3(2, 65, 0), player: new Vec3(3.5, 64, 0.5), hole: true },
]) {
  test(`a lava pour ${name} is refused naming the body and cell, without casting`, async () => {
    const cells = poolCells();
    if (hole) {
      cells["2,63,0"] = "air";
      cells[`2,${target.y},1`] = "stone";
    }
    const { bot, dependencies, uses, drive } = poolWorld("lava_bucket", cells, { Alex: { sleeping: false } });
    bot.entity.position.set(0.5, 64, 0.5);
    if (player) bot.players.Alex!.entity!.position = player;
    else delete bot.players.Alex;
    const result = await drive(useBucket(bot, { action: "pour", liquid: "lava", cell: target }, {}, dependencies));
    assert.equal(result.status, "failed");
    if (result.status !== "failed") assert.fail("the lava must not be cast");
    assert.match(result.error, /BUCKET_POUR_REACHES_BODY/);
    assert.ok(result.error.includes(player ? "Alex" : bot.username), result.error);
    assert.match(result.error, /\(\d+, 6[45], 0\)/);
    assert.equal(result.bucket.used, false);
    assert.equal(uses.length, 0);
  });
}

test("a lava pour whose first spread reaches a spectator is cast: the watcher has no body", async () => {
  // Unmeasured: a spectator whose entity stays loaded (Task 1 measured it unset). Waits for Task 6's measure on Paper.
  const { bot, dependencies, uses, drive } = poolWorld("lava_bucket", poolCells(), { Alex: { sleeping: false, gamemode: 3 } });
  bot.entity.position.set(0.5, 64, 0.5);
  bot.players.Alex!.entity!.position = new Vec3(3.5, 64, 0.5);
  const result = await drive(useBucket(bot, { action: "pour", liquid: "lava", cell: new Vec3(2, 64, 0) }, {}, dependencies));
  assert.equal(result.status, "succeeded", JSON.stringify(result));
  assert.equal(uses.length, 1);
});

for (const liquid of ["water", "lava"] as const) {
  for (const regionX of [2, 3]) {
    test(`a ${liquid} pour with its ${regionX === 2 ? "target" : "spread"} in a foreign region is refused${regionX === 3 ? ", but its own region allows it" : ""}`, async () => {
      const cells = poolCells();
      if (regionX === 3) {
        cells["2,63,0"] = "air";
        cells["2,64,1"] = "stone";
      }
      const { bot, dependencies, uses, drive } = poolWorld(`${liquid}_bucket`, cells);
      bot.entity.position.set(0.5, 64, 0.5);
      let owner = "Alex";
      setProtectedRegionsProvider(bot, () => [protectedRegion({
        regionId: 7, dimension: bot.game.dimension, owner, label: "garden",
        min: { x: regionX, y: 64, z: 0 }, max: { x: regionX, y: 64, z: 0 },
      })]);
      const request = { action: "pour", liquid, cell: { x: 2, y: 64, z: 0 } } as const;
      const refused = await drive(useBucket(bot, request, {}, dependencies));
      assert.equal(refused.status, "failed");
      if (refused.status !== "failed") assert.fail("the protected region must refuse the pour");
      assert.match(refused.error, /BUCKET_POUR_PROTECTED_REGION.*garden.*Alex/);
      assert.equal(uses.length, 0);
      if (regionX === 2) return;
      owner = bot.username.toUpperCase();
      const allowed = await drive(useBucket(bot, request, {}, dependencies));
      assert.equal(allowed.status, "succeeded");
      assert.equal(allowed.bucket.used, true);
    });
  }
}

test("a water pour beside the bot is cast", async () => {
  const { bot, dependencies, drive } = poolWorld("water_bucket");
  bot.entity.position.set(0.5, 64, 0.5);
  const result = await drive(useBucket(bot, { action: "pour", liquid: "water", cell: { x: 1, y: 64, z: 0 } }, {}, dependencies));
  assert.equal(result.status, "succeeded");
  assert.equal(result.bucket.used, true);
  assert.deepEqual(result.bucket.carried, { before: { bucket: 1, water_bucket: 1 }, after: { bucket: 2, water_bucket: 0 } });
  assert.match(formatUseBucketResult(result), /- Carried since the request began: `bucket` 1 → 2, `water_bucket` 1 → 0/);
});

test("a lava pour rechecks the body after stepping closer to find a face", async () => {
  const { bot, dependencies, setCell, uses, drive } = poolWorld("lava_bucket");
  setCell(new Vec3(6, 63, 0), "air");
  setCell(new Vec3(6, 62, 0), "stone");
  bot.entity.position.set(6.5, 64, 8.5);
  let routes = 0;
  const result = await drive(useBucket(bot, { action: "pour", liquid: "lava", cell: { x: 6, y: 63, z: 0 } }, {}, {
    ...dependencies,
    navigate: async () => {
      bot.entity.position.set(6.5, routes++ === 0 ? 64 : 63, routes === 1 ? 4.5 : 0.5);
      return { status: "completed", elapsedMs: 0 };
    },
  }));
  assert.equal(result.status, "failed");
  if (result.status !== "failed") assert.fail("the closer stance is inside the pour");
  assert.match(result.error, /BUCKET_POUR_REACHES_BODY/);
  assert.equal(uses.length, 0);
});

test("pour aims where the ray actually lands in the named cell, and counts the obsidian", async () => {
  const { bot, dependencies, uses, drive } = poolWorld("water_bucket");
  const result = await drive(
    useBucket(
      bot,
      { action: "pour", liquid: "water", cell: { x: 7, y: 64, z: 0 } },
      {},
      {
        ...dependencies,
        // A route that arrives, because where the bot stands is what decides
        // whether any ray reaches the named cell at all.
        navigate: async () => {
          bot.entity.position.set(6.5, 64, 0.5);
          return { status: "completed", elapsedMs: 0 };
        },
      },
    ),
  );

  assert.equal(result.status, "succeeded");
  // The shore cell beside the pool: the only ray that lands there is the one
  // onto the top of the stone under it.
  assert.equal(uses.length, 1);
  const use = uses[0] as { item: string; lookAt: Vec3 };
  assert.equal(use.item, "water_bucket");
  assert.deepEqual(use.lookAt, new Vec3(7.5, 64, 0.5));
  assert.deepEqual(result.bucket.aimedAt, { x: 7, y: 63, z: 0 });
  assert.deepEqual(result.bucket.formed, { obsidian: 2 });
  assert.match(formatUseBucketResult(result), /Formed: 2 obsidian$/m);
});

test("pour reports the missing bucket", async () => {
  const { bot, dependencies, drive } = poolWorld();
  const missing = await drive(
    useBucket(bot, { action: "pour", liquid: "lava", cell: { x: 2, y: 64, z: 0 } }, {}, dependencies),
  );
  if (missing.status === "succeeded") assert.fail("no lava bucket is carried");
  assert.match(missing.error, /BUCKET_MISSING\] Bot inventory holds no lava_bucket/);
});

test("a fill takes the water of the bot's own farm plot", async () => {
  const { bot, dependencies, drive } = poolWorld("bucket");
  bot.entity.position.set(STANCE_IN_FILL_REACH.x, STANCE_IN_FILL_REACH.y, STANCE_IN_FILL_REACH.z);
  const dimension = bot.game.dimension;
  const farmPlot: ProtectedRegion = {
    regionId: 3, dimension, min: { x: -4, y: 58, z: -6 }, max: { x: 10, y: 72, z: 6 }, owner: bot.username, label: "farm",
    plot: { kind: "farm", centre: { x: 3, y: 62, z: 0 } }, landId: null,
  };
  setProtectedRegionsProvider(bot, () => [farmPlot]);
  const filled = await drive(useBucket(bot, { action: "fill", liquid: "water", cell: null }, {}, dependencies));
  assert.equal(filled.status, "succeeded");
  assert.equal(filled.bucket.target?.x, 4);
});

test("the same water under the bot's own built box is refused as a protected region", async () => {
  const { bot, dependencies, drive } = poolWorld("bucket");
  bot.entity.position.set(STANCE_IN_FILL_REACH.x, STANCE_IN_FILL_REACH.y, STANCE_IN_FILL_REACH.z);
  const dimension = bot.game.dimension;
  const farmPlot: ProtectedRegion = {
    regionId: 3, dimension, min: { x: -4, y: 58, z: -6 }, max: { x: 10, y: 72, z: 6 }, owner: bot.username, label: "farm",
    plot: { kind: "farm", centre: { x: 3, y: 62, z: 0 } }, landId: null,
  };
  const pond: ProtectedRegion = {
    regionId: 4, dimension, min: { x: 4, y: 63, z: 0 }, max: { x: 4, y: 63, z: 0 }, owner: bot.username, label: "pump house", landId: 3,
  };
  setProtectedRegionsProvider(bot, () => [farmPlot, pond]);
  const refused = await drive(useBucket(bot, { action: "fill", liquid: "water", cell: null }, {}, dependencies));
  assert.equal(refused.status, "failed");
  assert.match(refused.error, /protected region #4 'pump house'/);
});

/** A farm's water hole: one cell dug into the plot's soil, its floor one block lower. */
function holeWorld() {
  const world = poolWorld("water_bucket");
  world.setCell(new Vec3(6, 63, 0), "air");
  world.setCell(new Vec3(6, 62, 0), "stone");
  return world;
}

test("a pour whose route ended too far for any face steps closer instead of refusing", async () => {
  const { bot, dependencies, uses, drive } = holeWorld();
  // The first route ends four cells back, where the rim hides every face; the second ends beside the hole.
  bot.entity.position.set(6.5, 64, 8.5);
  const stands = [new Vec3(6.5, 64, 4.5), new Vec3(6.5, 64, 1.5)];
  let routes = 0;
  const result = await drive(
    useBucket(
      bot,
      { action: "pour", liquid: "water", cell: { x: 6, y: 63, z: 0 } },
      {},
      {
        ...dependencies,
        navigate: async () => {
          bot.entity.position.set(...(stands[Math.min(routes, stands.length - 1)]!.toArray() as [number, number, number]));
          routes += 1;
          return { status: "completed", elapsedMs: 0 };
        },
      },
    ),
  );

  // From four blocks back no face of the hole is in reach: the first stance has nothing to pour against.
  assert.equal(result.status, "succeeded");
  assert.equal(routes, 2);
  assert.equal(uses.length, 1);
  // The face is one of the hole's own walls or its floor, seen from the second stance.
  const aimed = result.bucket.aimedAt!;
  assert.equal(Math.abs(aimed.x - 6) + Math.abs(aimed.y - 63) + Math.abs(aimed.z), 1);
});

test("a pour with no face even from the nearest stance still names the missing face", async () => {
  const { bot, dependencies, drive } = holeWorld();
  bot.entity.position.set(6.5, 64, 4.5);
  const result = await drive(
    useBucket(
      bot,
      { action: "pour", liquid: "water", cell: { x: 6, y: 63, z: 0 } },
      {},
      {
        ...dependencies,
        // A route that cannot get closer than where the bot already stands.
        navigate: async () => ({ status: "completed", elapsedMs: 0 }),
      },
    ),
  );
  if (result.status === "succeeded") assert.fail("a rim that hides the floor from every stance has no face");
  assert.match(result.error, /BUCKET_NO_FACE/);
});

/** The pool world with a useItem that also takes a scooped source out of its cell, and a navigate that arrives. */
function bucketRequestWorld(held: string, cells: Record<string, FakeCell> = poolCells()) {
  const world = poolWorld(held, cells);
  const useItem = world.dependencies.useItem;
  const dependencies: UseBucketDependencies = {
    ...world.dependencies,
    navigate: async () => {
      world.bot.entity.position.set(6.5, 64, 0.5);
      return { status: "completed", elapsedMs: 0 };
    },
    useItem: async (bot, use) => {
      const used = await useItem(bot, use);
      // A scoop takes the source out of its cell, as the game does: the cell is what proves a resumed fill.
      if (use.item.name === "bucket" && use.lookAt) world.setCell(new Vec3(use.lookAt.x, use.lookAt.y, use.lookAt.z).floored(), "air");
      return used;
    },
  };
  return { ...world, dependencies };
}

/** One request's attempts: `begin` once, then an executor call per attempt with its own signal. */
function bucketAttempts(world: ReturnType<typeof bucketRequestWorld>, request: Parameters<typeof beginUseBucket>[1]) {
  const run = beginUseBucket(world.bot, request, () => {}, world.dependencies);
  return (signal?: AbortSignal) => world.drive(run({ signal }));
}

/** Makes the world's first useItem abort the request right after its effect, as a reflex taking the body would. */
function abortAfterUse(world: ReturnType<typeof bucketRequestWorld>, owner: AbortController): void {
  const useItem = world.dependencies.useItem;
  let casts = 0;
  world.dependencies = {
    ...world.dependencies,
    useItem: async (bot, use) => {
      const used = await useItem(bot, use);
      if (casts++ > 0) return used;
      owner.abort(new Error("hunger reflex"));
      throw owner.signal.reason;
    },
  };
}

const POUR_BESIDE_POOL = { action: "pour", liquid: "water", cell: { x: 7, y: 64, z: 0 } } as const;

test("a pour cut off right after the water landed is not poured again and still counts the obsidian", async () => {
  const world = bucketRequestWorld("water_bucket");
  const owner = new AbortController();
  abortAfterUse(world, owner);
  const attempt = bucketAttempts(world, POUR_BESIDE_POOL);

  await assert.rejects(attempt(owner.signal), /hunger reflex/);
  const result = await attempt(new AbortController().signal);

  assert.equal(result.status, "succeeded");
  assert.equal(world.uses.length, 1);
  assert.equal(world.carried("water_bucket"), 0);
  assert.deepEqual(result.bucket.formed, { obsidian: 2 });
  assert.deepEqual(result.bucket.aimedAt, { x: 7, y: 63, z: 0 });
  assert.equal(result.bucket.used, true);
});

test("a fill whose source was drained between attempts says so and uses nothing", async () => {
  const world = bucketRequestWorld("bucket");
  const owner = new AbortController();
  const explore = world.dependencies.explore;
  let searches = 0;
  world.dependencies = {
    ...world.dependencies,
    explore: async (bot, request) => {
      if (searches++ > 0) return explore(bot, request);
      owner.abort(new Error("fall reflex"));
      throw owner.signal.reason;
    },
  };
  const attempt = bucketAttempts(world, { action: "fill", liquid: "water", cell: null });

  await assert.rejects(attempt(owner.signal), /fall reflex/);
  world.setCell(new Vec3(4, 63, 0), "air");
  const result = await attempt(new AbortController().signal);

  assert.equal(result.status, "failed");
  assert.match("error" in result ? result.error : "", /BUCKET_NO_SOURCE/);
  assert.equal(world.uses.length, 0);
});

test("a second call after a completed pour returns the success without pouring", async () => {
  const world = bucketRequestWorld("water_bucket");
  const attempt = bucketAttempts(world, POUR_BESIDE_POOL);

  const first = await attempt();
  const second = await attempt();

  assert.equal(first.status, "succeeded");
  assert.equal(second.status, "succeeded");
  assert.equal(world.uses.length, 1);
  assert.deepEqual(second.bucket, first.bucket);
});

test("a pour that was refused is tried again by the next attempt, not counted as done", async () => {
  const world = bucketRequestWorld("water_bucket");
  const attempt = bucketAttempts(world, { action: "pour", liquid: "water", cell: { x: 5, y: 63, z: 0 } });

  const refused = await attempt();
  const again = await attempt();

  assert.equal(refused.status, "failed");
  assert.equal(again.status, "failed");
  assert.equal(world.uses.length, 0);
});

/** The body is taken during the route, before any cast: the first attempt ends with nothing used. */
function abortInRoute(world: ReturnType<typeof bucketRequestWorld>, owner: AbortController): void {
  const navigate = world.dependencies.navigate;
  let routes = 0;
  world.dependencies = {
    ...world.dependencies,
    navigate: async (request) => {
      if (routes++ > 0) return navigate(request);
      owner.abort(new Error("hunger reflex"));
      throw owner.signal.reason;
    },
  };
}

test("a pour resumed after the bucket counts changed elsewhere (a footing pour) but with its cell still empty pours again", async () => {
  const world = bucketRequestWorld("water_bucket");
  world.setCarried("water_bucket", 2);
  const owner = new AbortController();
  abortInRoute(world, owner);
  const attempt = bucketAttempts(world, POUR_BESIDE_POOL);

  await assert.rejects(attempt(owner.signal), /hunger reflex/);
  world.setCarried("water_bucket", world.carried("water_bucket") - 1); // the footing reflex poured one into the sea: counts moved, our cell did not
  world.setCarried("bucket", world.carried("bucket") + 1);
  const result = await attempt(new AbortController().signal);

  assert.equal(result.status, "succeeded");
  assert.equal(world.uses.length, 1, "the pour is cast again");
  assert.equal(result.bucket.targetAfter, "water");
});

test("a fill resumed after the bucket counts changed elsewhere with its source still in place scoops again", async () => {
  const world = bucketRequestWorld("bucket");
  world.setCarried("bucket", 2);
  const owner = new AbortController();
  owner.abort(new Error("hunger reflex")); // taken before the attempt's first step: nothing was cast
  const attempt = bucketAttempts(world, { action: "fill", liquid: "water", cell: { x: 4, y: 63, z: 0 } });

  await assert.rejects(attempt(owner.signal), /hunger reflex/);
  world.setCarried("bucket", world.carried("bucket") - 1); // another scoop elsewhere: counts moved, the named source is still there
  world.setCarried("water_bucket", world.carried("water_bucket") + 1);
  const result = await attempt(new AbortController().signal);

  assert.equal(result.status, "succeeded");
  assert.equal(world.uses.length, 1, "the scoop is cast again");
  assert.deepEqual(result.bucket.carried, { before: { bucket: 2, water_bucket: 1 }, after: { bucket: 0, water_bucket: 3 } });
});

const LAVA_BESIDE_POOL = new Vec3(7, 64, 0);
const POUR_INTO_LAVA = { action: "pour", liquid: "water", cell: { x: 7, y: 64, z: 0 } } as const;

/** The pool with a lava source in the pour's cell, as a lava cover over the pit is: a start cell, which the fake never flows (lava set later would spread over the bot's footing in 30 ticks). */
function bucketWorldWithLavaInPourCell(held: string) {
  return bucketRequestWorld(held, { ...poolCells(), [key(LAVA_BESIDE_POOL)]: "lava" });
}

/** The pour's cell becomes `cell` once the cast lands, as the game makes a block of lava and water meeting. */
function pourMakes(world: ReturnType<typeof bucketRequestWorld>, cell: FakeCell) {
  const useItem = world.dependencies.useItem;
  world.dependencies = {
    ...world.dependencies,
    useItem: async (bot, use) => {
      const used = await useItem(bot, use);
      world.setCell(LAVA_BESIDE_POOL, cell);
      return used;
    },
  };
}

test("a lava cover cut after the cast whose cell turned to stone is not poured again", async () => {
  const world = bucketWorldWithLavaInPourCell("water_bucket");
  pourMakes(world, "stone");
  const owner = new AbortController();
  abortAfterUse(world, owner);
  const attempt = bucketAttempts(world, POUR_INTO_LAVA);

  await assert.rejects(attempt(owner.signal), /hunger reflex/);
  const result = await attempt(new AbortController().signal);

  assert.equal(result.status, "succeeded");
  assert.equal(world.uses.length, 1, "one cast in total");
  assert.equal(result.bucket.targetBefore, "lava");
  assert.equal(result.bucket.targetAfter, "stone");
  assert.deepEqual(result.bucket.formed, { obsidian: 2, stone: 1 }, "the resumed attempt counts from the cut attempt's watch");
});

test("a pour cut after the cast whose lava cell still holds lava is cast again", async () => {
  const world = bucketWorldWithLavaInPourCell("water_bucket");
  world.setCarried("water_bucket", 2);
  const owner = new AbortController();
  abortInRoute(world, owner);
  const attempt = bucketAttempts(world, POUR_INTO_LAVA);

  await assert.rejects(attempt(owner.signal), /hunger reflex/);
  world.setCarried("water_bucket", world.carried("water_bucket") - 1); // a footing pour elsewhere moved the counts, not this cell
  world.setCarried("bucket", world.carried("bucket") + 1);
  const result = await attempt(new AbortController().signal);

  assert.equal(result.status, "succeeded");
  assert.equal(world.uses.length, 1, "the pour is cast again");
});

test("a pour cut after the cast whose cell holds flowing water now is cast again", async () => {
  const world = bucketWorldWithLavaInPourCell("water_bucket");
  // A second full bucket is carried: the first one is an empty bucket after its cast, as the game has it.
  world.setCarried("water_bucket", 2);
  // Flowing water has no collision box and is not a source: it does not show this pour.
  pourMakes(world, { name: "water", properties: { level: 1 } });
  const owner = new AbortController();
  abortAfterUse(world, owner);
  const attempt = bucketAttempts(world, POUR_INTO_LAVA);

  await assert.rejects(attempt(owner.signal), /hunger reflex/);
  const result = await attempt(new AbortController().signal);

  assert.equal(world.uses.length, 2, "the first cast and the resumed one");
  assert.equal(result.status, "succeeded");
});

test("a pour resumed while its cell is unloaded is refused as unloaded, not read as done", async () => {
  const world = bucketRequestWorld("water_bucket");
  world.setCarried("water_bucket", 2);
  const owner = new AbortController();
  abortInRoute(world, owner);
  const attempt = bucketAttempts(world, POUR_BESIDE_POOL);

  await assert.rejects(attempt(owner.signal), /hunger reflex/);
  world.setCarried("water_bucket", world.carried("water_bucket") - 1);
  world.setCarried("bucket", world.carried("bucket") + 1);
  world.setCell(new Vec3(7, 64, 0), "void");
  const result = await attempt(new AbortController().signal);

  assert.equal(result.status, "failed");
  assert.match("error" in result ? result.error : "", /BUCKET_TARGET_UNLOADED/);
  assert.equal(world.uses.length, 0);
});
