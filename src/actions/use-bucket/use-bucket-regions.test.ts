// Bucket fills beside protected water, through discovery, approach and the item-use packet.
import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { observeMineflayerBlock } from "../../navigation/mineflayer/world.js";
import { createFakeBot } from "../../test-support/fake-bot/index.js";
import { useItemAt } from "../../world/item-use.js";
import { setProtectedRegionsProvider, type ProtectedRegion } from "../../world/protected-regions.js";
import type { BucketCell } from "./contract.js";
import { beginUseBucket, useBucket, type UseBucketDependencies } from "./use-bucket.js";

const NEAR_SOURCE = new Vec3(4, 63, 0);
const ALTERNATE_SOURCE = new Vec3(4, 63, 1);
const FAR_SOURCE = new Vec3(9, 63, 0);
const SHORE = new Vec3(2.5, 64, 0.5);
const APPROACH_COMPLETE = { status: "completed", elapsedMs: 0 } as const;
const AUTOMATIC_FILL = { action: "fill", liquid: "water", cell: null } as const;
const FILL_BOUND_MS = 1_000;
const LATE_REFUSAL =
  "[BUCKET_SOURCE_PROTECTED] The water source chosen is now inside a protected region (protected region #7 'garden' (owner TestBot)); nothing was scooped. Fill again to look for another.";

/** A one-cell region in the test shore's dimension. */
function shoreRegion(bot: Parameters<typeof setProtectedRegionsProvider>[0], cell: Vec3, details: Pick<ProtectedRegion, "regionId" | "owner" | "label">): ProtectedRegion {
  return { ...details, dimension: bot.game.dimension, min: cell, max: cell };
}

/** Put sources in a stone bank and use the shared fake server's real bucket receipt. */
function shoreWithSources(positions: readonly Vec3[], position = SHORE) {
  const cells = Object.fromEntries(positions.map(({ x, y, z }) => [`${x},${y},${z}`, "water"] as const));
  const { bot, clock, server } = createFakeBot({ cells, position, carried: { bucket: 1 } });
  const dependencies: UseBucketDependencies = {
    createMovements: () => ({}) as never,
    navigate: async () => ({ status: "stopped", elapsedMs: 0, reason: "unexpected approach" }),
    world: {
      blockAt: (x, y, z) => observeMineflayerBlock(bot.blockAt(new Vec3(x, y, z))!),
      revision: 0,
      subscribe: () => () => {},
    },
    explore: async (_bot, request) => ({
      kind: "found",
      positions: positions.filter((cell) => request.stateIds.has(bot.world.getBlockStateId(cell))),
      explored: false,
    }),
    useItem: useItemAt,
  };
  return {
    bot,
    clock,
    dependencies,
    fill: (cell: BucketCell | null = null, overrides: Partial<UseBucketDependencies> = {}) =>
      clock.settle(useBucket(bot, { ...AUTOMATIC_FILL, cell }, {}, { ...dependencies, ...overrides }), FILL_BOUND_MS),
    garden: (owner = bot.username) => shoreRegion(bot, NEAR_SOURCE, { regionId: 7, label: "garden", owner }),
    arrive: (feet: Vec3) => {
      bot.entity.position.set(feet.x, feet.y, feet.z);
      server.setServerPosition(bot.entity.id, feet);
      return APPROACH_COMPLETE;
    },
    bucketUses: () => server.packets.filter(({ name }) => name === "use_item").length,
  };
}

for (const owner of ["TestBot", "Alex"]) {
  test(owner === "TestBot"
    ? "a fill skips a source inside a protected region"
    : "a region of another owner is skipped too", async () => {
    const farther = new Vec3(10, 63, 0);
    const { bot, fill, garden, arrive, bucketUses } = shoreWithSources([NEAR_SOURCE, FAR_SOURCE, farther]);
    setProtectedRegionsProvider(bot, () => [garden(owner)]);

    const result = await fill(null, { navigate: async () => arrive(new Vec3(7.5, 64, 0.5)) });

    assert.equal(result.status, "succeeded", "error" in result ? result.error : "");
    assert.deepEqual(result.bucket.target, { x: 9, y: 63, z: 0 });
    assert.equal(bucketUses(), 1);
    assert.equal(bot.blockAt(FAR_SOURCE)?.name, "air");
    assert.equal(bot.blockAt(farther)?.name, "water");
    assert.equal(bot.blockAt(NEAR_SOURCE)?.name, "water");
  });
}

for (const explored of [false, true]) {
  test(explored
    ? "the exploring search that finds only protected water is refused"
    : "a fill whose only source is protected is refused before walking", async () => {
    const positions = [NEAR_SOURCE, FAR_SOURCE];
    const { bot, fill, garden, bucketUses } = shoreWithSources(positions, new Vec3(0.5, 64, 0.5));
    setProtectedRegionsProvider(bot, () => [
      garden(),
      shoreRegion(bot, FAR_SOURCE, { regionId: 8, label: "well", owner: "Alex" }),
    ]);
    let routes = 0;
    const result = await fill(null, {
      ...(explored && { explore: async () => ({ kind: "found", positions, explored }) }),
      navigate: async () => {
        routes += 1;
        return APPROACH_COMPLETE;
      },
    });

    assert.equal(result.status, "failed");
    assert.equal(
      result.error,
      `[BUCKET_SOURCE_PROTECTED] Every water source found ${explored ? "on the way" : "loaded around you"} is inside a protected region (nearest: protected region #7 'garden' (owner TestBot)).`,
    );
    assert.equal(routes, 0);
    assert.equal(bucketUses(), 0);
  });
}

test("a region made during the approach refuses before the cast", async () => {
  const { bot, fill, garden, arrive, bucketUses } = shoreWithSources([NEAR_SOURCE], new Vec3(0.5, 64, 0.5));
  const result = await fill(null, {
    navigate: async () => {
      setProtectedRegionsProvider(bot, () => [garden()]);
      return arrive(SHORE);
    },
    useItem: async () => assert.fail("the protected source must be refused before equip or aim"),
  });

  assert.equal(result.status, "failed");
  assert.equal(result.error, LATE_REFUSAL);
  assert.equal(bucketUses(), 0);
});

test("after the refusal the next fill with a cell succeeds", async () => {
  const { bot, fill, garden, bucketUses } = shoreWithSources([NEAR_SOURCE]);
  setProtectedRegionsProvider(bot, () => [garden()]);

  const refused = await fill();
  assert.equal(refused.status, "failed");
  assert.match(refused.error, /^\[BUCKET_SOURCE_PROTECTED\]/);
  assert.equal(bucketUses(), 0);
  assert.equal(bot.heldItem?.name, "bucket");
  assert.equal(bot.blockAt(NEAR_SOURCE)?.name, "water");

  const next = await fill(NEAR_SOURCE);
  assert.equal(next.status, "succeeded");
  assert.deepEqual(next.bucket.target, { x: 4, y: 63, z: 0 });
  assert.equal(bucketUses(), 1);
  assert.equal(bot.heldItem?.name, "water_bucket");
  assert.equal(bot.blockAt(NEAR_SOURCE)?.name, "air");
});

for (const automaticRetry of [false, true]) {
  test(automaticRetry
    ? "a region made after equip and aim refuses before the bucket packet, then an automatic fill takes the other source"
    : "a region made after equip and aim refuses before the bucket packet, then a named fill succeeds", async () => {
    const positions = automaticRetry ? [NEAR_SOURCE, ALTERNATE_SOURCE] : [NEAR_SOURCE];
    const { bot, fill, garden, bucketUses } = shoreWithSources(positions);
    const lookAt = bot.lookAt;
    bot.lookAt = async (...args) => {
      await lookAt(...args);
      setProtectedRegionsProvider(bot, () => [garden()]);
    };

    const refused = await fill();
    assert.equal(refused.status, "failed");
    assert.equal(bucketUses(), 0);
    assert.equal(bot.usingHeldItem, false);
    assert.equal(bot.heldItem?.name, "bucket");
    assert.equal(bot.blockAt(NEAR_SOURCE)?.name, "water");
    assert.equal(refused.error, LATE_REFUSAL);

    const next = await fill(automaticRetry ? null : NEAR_SOURCE);
    assert.equal(next.status, "succeeded", "error" in next ? next.error : "");
    assert.deepEqual(next.bucket.target, { x: 4, y: 63, z: automaticRetry ? 1 : 0 });
    assert.equal(bucketUses(), 1);
    assert.equal(bot.heldItem?.name, "water_bucket");
    assert.equal(bot.blockAt(NEAR_SOURCE)?.name, automaticRetry ? "water" : "air");
    if (automaticRetry) assert.equal(bot.blockAt(ALTERNATE_SOURCE)?.name, "air");
  });
}

test("a fill cut off right after the scoop is not scooped again and keeps its source cell", async () => {
  const { bot, clock, dependencies, garden, bucketUses } = shoreWithSources([NEAR_SOURCE]);
  const owner = new AbortController();
  const run = beginUseBucket(bot, AUTOMATIC_FILL, () => {}, {
    ...dependencies,
    useItem: async (target, use) => {
      const used = await useItemAt(target, use);
      if (used.kind === "used") {
        owner.abort(new Error("hunger reflex"));
        throw owner.signal.reason;
      }
      return used;
    },
  });

  await assert.rejects(clock.settle(run({ signal: owner.signal }), FILL_BOUND_MS), /hunger reflex/);
  setProtectedRegionsProvider(bot, () => [garden()]);
  const result = await clock.settle(run({ signal: new AbortController().signal }), FILL_BOUND_MS);

  assert.equal(result.status, "succeeded");
  assert.equal(bucketUses(), 1);
  assert.deepEqual(result.bucket.target, { x: 4, y: 63, z: 0 });
  assert.equal(bot.heldItem?.name, "water_bucket");
});
