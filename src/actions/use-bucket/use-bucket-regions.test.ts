// Bucket fills beside protected water, through discovery, approach and the item-use packet.
import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { exploreForBlocks } from "../../navigation/processes/mining/block-exploration.js";
import { observeMineflayerBlock } from "../../navigation/mineflayer/world.js";
import { createFakeBot, createFakeClock, type FakeClock } from "../../test-support/fake-bot/index.js";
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

/**
 * Settle a call that waits on the server's world age: its wall backstop reads the global timers, so the mocked clock is
 * installed while the call runs (`test-writing` T1). The call is made inside the install.
 */
async function settleInstalled<T>(clock: FakeClock, call: () => Promise<T>): Promise<T> {
  using _installed = clock.install();
  return await clock.settle(call(), FILL_BOUND_MS);
}
const LATE_REFUSAL =
  "[BUCKET_SOURCE_PROTECTED] The water source chosen is now inside a protected region (protected region #7 'garden' (owner TestBot)); nothing was scooped. Fill again to look for another.";

/** A one-cell region in the test shore's dimension. */
function shoreRegion(bot: Parameters<typeof setProtectedRegionsProvider>[0], cell: Vec3, details: Pick<ProtectedRegion, "regionId" | "owner" | "label">): ProtectedRegion {
  return { ...details, dimension: bot.game.dimension, min: cell, max: cell };
}

/** Put sources in a stone bank and use the shared fake server's real bucket receipt. */
function shoreWithSources(
  positions: readonly Vec3[],
  position = SHORE,
  farmland: readonly Vec3[] = [],
  liquid: "water" | "lava" = "water",
  unloaded: readonly Vec3[] = [],
) {
  const cells = Object.fromEntries([
    ...positions.map(({ x, y, z }) => [`${x},${y},${z}`, liquid] as const),
    ...farmland.map(({ x, y, z }) => [`${x},${y},${z}`, "farmland"] as const),
    ...unloaded.map(({ x, y, z }) => [`${x},${y},${z}`, "void"] as const),
  ]);
  const clock = createFakeClock({ mode: "mocked" });
  const { bot, server } = createFakeBot({ cells, position, carried: { bucket: 1 }, clock });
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
    fill: (cell: BucketCell | null = null, overrides: Partial<UseBucketDependencies> = {}, liquid: "water" | "lava" = "water") =>
      settleInstalled(clock, () => useBucket(bot, { action: "fill", liquid, cell }, {}, { ...dependencies, ...overrides })),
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
      `[BUCKET_SOURCE_PROTECTED] Every water source found ${explored ? "on the way" : "loaded around you"} is inside a protected region (nearest: protected region #7 'garden' (owner TestBot)): walk more than 64 blocks away from them and fill again, or ask the region's owner.`,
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

  await assert.rejects(settleInstalled(clock, () => run({ signal: owner.signal })), /hunger reflex/);
  setProtectedRegionsProvider(bot, () => [garden()]);
  const result = await settleInstalled(clock, () => run({ signal: new AbortController().signal }));

  assert.equal(result.status, "succeeded");
  assert.equal(bucketUses(), 1);
  assert.deepEqual(result.bucket.target, { x: 4, y: 63, z: 0 });
  assert.equal(bot.heldItem?.name, "water_bucket");
});

/** A tilled cell beside the source: a side neighbour at the source's own y is what makes the water a farm's. */
const FARM_BESIDE_NEAR = new Vec3(4, 63, -1);

test("a fill skips a source that waters farmland and takes the farther pond", async () => {
  const { bot, fill, arrive, bucketUses } = shoreWithSources([NEAR_SOURCE, FAR_SOURCE], SHORE, [FARM_BESIDE_NEAR]);

  const result = await fill(null, { navigate: async () => arrive(new Vec3(7.5, 64, 0.5)) });

  assert.equal(result.status, "succeeded", "error" in result ? result.error : "");
  assert.deepEqual(result.bucket.target, { x: 9, y: 63, z: 0 });
  assert.equal(bucketUses(), 1);
  assert.equal(bot.blockAt(NEAR_SOURCE)?.name, "water");
  assert.equal(bot.blockAt(FAR_SOURCE)?.name, "air");
});

test("a fill naming the farm's water cell still scoops it", async () => {
  const { bot, fill, bucketUses } = shoreWithSources([NEAR_SOURCE], SHORE, [FARM_BESIDE_NEAR]);

  const result = await fill(NEAR_SOURCE);

  assert.equal(result.status, "succeeded", "error" in result ? result.error : "");
  assert.deepEqual(result.bucket.target, { x: 4, y: 63, z: 0 });
  assert.equal(bucketUses(), 1);
  assert.equal(bot.blockAt(NEAR_SOURCE)?.name, "air");
});

test("farmland only diagonal to a source does not make it a farm's water", async () => {
  const diagonal = new Vec3(3, 63, -1);
  const { bot, fill, bucketUses } = shoreWithSources([NEAR_SOURCE], SHORE, [diagonal]);

  const result = await fill(null);

  assert.equal(result.status, "succeeded", "error" in result ? result.error : "");
  assert.deepEqual(result.bucket.target, { x: 4, y: 63, z: 0 });
  assert.equal(bucketUses(), 1);
  assert.equal(bot.blockAt(NEAR_SOURCE)?.name, "air");
});

/** Each of the source's four sides, at its own y: farmland on any one of them makes the water a farm's. */
const FARM_SIDES: readonly (readonly [string, Vec3])[] = [
  ["east", new Vec3(5, 63, 0)],
  ["west", new Vec3(3, 63, 0)],
  ["south", new Vec3(4, 63, 1)],
  ["north", new Vec3(4, 63, -1)],
];

for (const [side, farm] of FARM_SIDES) {
  test(`farmland on the ${side} side of a source at its own y makes it a farm's water`, async () => {
    const { fill, bucketUses } = shoreWithSources([NEAR_SOURCE], SHORE, [farm]);

    const result = await fill(null);

    assert.equal(result.status, "failed");
    assert.match(result.error, /^\[BUCKET_SOURCE_FARM\] /);
    assert.equal(bucketUses(), 0);
  });
}

test("farmland one block above or below beside a source does not make it a farm's water", async () => {
  const { bot, fill, bucketUses } = shoreWithSources([NEAR_SOURCE], SHORE, [new Vec3(5, 64, 0), new Vec3(5, 62, 0)]);

  const result = await fill(null);

  assert.equal(result.status, "succeeded", "error" in result ? result.error : "");
  assert.deepEqual(result.bucket.target, { x: 4, y: 63, z: 0 });
  assert.equal(bucketUses(), 1);
  assert.equal(bot.blockAt(NEAR_SOURCE)?.name, "air");
});

test("a side neighbour that is not loaded does not make a source a farm's water", async () => {
  const { bot, fill, bucketUses } = shoreWithSources([NEAR_SOURCE], SHORE, [], "water", [new Vec3(5, 63, 0)]);

  const result = await fill(null);

  assert.equal(result.status, "succeeded", "error" in result ? result.error : "");
  assert.deepEqual(result.bucket.target, { x: 4, y: 63, z: 0 });
  assert.equal(bucketUses(), 1);
  assert.equal(bot.blockAt(NEAR_SOURCE)?.name, "air");
});

test("farmland beside a lava source does not make it a farm's water: the lava fill reaches the cast", async () => {
  // The fake answers no lava bucket use (fake-bot-bucket.ts header), so the cast is stopped by a stub that counts it.
  const { fill } = shoreWithSources([NEAR_SOURCE], SHORE, [FARM_BESIDE_NEAR], "lava");
  let casts = 0;

  await fill(
    null,
    {
      useItem: async () => {
        casts += 1;
        throw new Error("cast reached");
      },
    },
    "lava",
  ).catch(() => {});

  assert.equal(casts, 1, "a lava source beside farmland is not refused: it reaches the cast");
});

/** The refusal when the dropped sources are of both kinds: each nearest is of its own kind. */
function protectedOrFarmText(region: string, farmNearest: string, explored: boolean): string {
  return `[BUCKET_SOURCE_PROTECTED_OR_FARM] Every water source found ${explored ? "on the way" : "loaded around you"} is inside a protected region (nearest: ${region}) or waters farmland (a farm's water; nearest: ${farmNearest}): walk more than 64 blocks away from these sources and fill again, or name its cell if that farm or region is yours`;
}

for (const explored of [false, true]) {
  test(`a fill refused for a protected pond and a farm's water names the nearest of each (${explored ? "exploring" : "loaded"} sources)`, async () => {
    const positions = [NEAR_SOURCE, FAR_SOURCE];
    const { bot, fill, bucketUses } = shoreWithSources(positions, new Vec3(0.5, 64, 0.5), [FARM_BESIDE_NEAR]);
    setProtectedRegionsProvider(bot, () => [shoreRegion(bot, FAR_SOURCE, { regionId: 8, label: "well", owner: "Alex" })]);
    let routes = 0;
    const result = await fill(null, {
      ...(explored && { explore: async () => ({ kind: "found", positions, explored }) }),
      navigate: async () => {
        routes += 1;
        return APPROACH_COMPLETE;
      },
    });

    assert.equal(result.status, "failed");
    assert.equal(result.error, protectedOrFarmText("protected region #8 'well' (owner Alex)", "4 63 0", explored));
    assert.equal(routes, 0);
    assert.equal(bucketUses(), 0);
  });

  test(`a fill refused for a farm's water and a protected pond names the nearest of each, the farm's being the farther (${explored ? "exploring" : "loaded"} sources)`, async () => {
    const positions = [NEAR_SOURCE, FAR_SOURCE];
    const { bot, fill, garden, bucketUses } = shoreWithSources(positions, new Vec3(0.5, 64, 0.5), [new Vec3(9, 63, -1)]);
    setProtectedRegionsProvider(bot, () => [garden()]);
    let routes = 0;
    const result = await fill(null, {
      ...(explored && { explore: async () => ({ kind: "found", positions, explored }) }),
      navigate: async () => {
        routes += 1;
        return APPROACH_COMPLETE;
      },
    });

    assert.equal(result.status, "failed");
    assert.equal(result.error, protectedOrFarmText("protected region #7 'garden' (owner TestBot)", "9 63 0", explored));
    assert.equal(routes, 0);
    assert.equal(bucketUses(), 0);
  });

  test(`a source both protected and beside farmland is a farm's water, not the protected nearest (${explored ? "exploring" : "loaded"} sources)`, async () => {
    const positions = [NEAR_SOURCE, FAR_SOURCE];
    const { bot, fill, garden, bucketUses } = shoreWithSources(positions, new Vec3(0.5, 64, 0.5), [FARM_BESIDE_NEAR]);
    setProtectedRegionsProvider(bot, () => [
      garden(),
      shoreRegion(bot, FAR_SOURCE, { regionId: 8, label: "well", owner: "Alex" }),
    ]);

    const result = await fill(null, explored ? { explore: async () => ({ kind: "found", positions, explored }) } : {});

    assert.equal(result.status, "failed");
    assert.equal(result.error, protectedOrFarmText("protected region #8 'well' (owner Alex)", "4 63 0", explored));
    assert.equal(bucketUses(), 0);
  });
}

test("a source both protected and beside farmland, with no other source, is refused as the farm's water alone", async () => {
  const { bot, fill, garden, bucketUses } = shoreWithSources([NEAR_SOURCE], SHORE, [FARM_BESIDE_NEAR]);
  setProtectedRegionsProvider(bot, () => [garden()]);

  const result = await fill(null);

  assert.equal(result.status, "failed");
  assert.equal(
    result.error,
    "[BUCKET_SOURCE_FARM] Every water source found loaded around you waters farmland (a farm's water; nearest: 4 63 0): walk more than 64 blocks away from these sources and fill again, or name its cell if that farm is yours",
  );
  assert.equal(bucketUses(), 0);
});

test("after the farm refusal a walk out of the loaded scan lets the next fill take the farther pond", async () => {
  const FAR_POND = new Vec3(74, 63, 0);
  const WALK_END = new Vec3(73.5, 64, 0.5);
  const { bot, fill, arrive, bucketUses } = shoreWithSources([NEAR_SOURCE, FAR_POND], SHORE, [FARM_BESIDE_NEAR]);
  let routes = 0;

  const refused = await fill(null, {
    explore: exploreForBlocks,
    navigate: async () => {
      routes += 1;
      return APPROACH_COMPLETE;
    },
  });

  assert.equal(refused.status, "failed");
  assert.equal(
    refused.error,
    "[BUCKET_SOURCE_FARM] Every water source found loaded around you waters farmland (a farm's water; nearest: 4 63 0): walk more than 64 blocks away from these sources and fill again, or name its cell if that farm is yours",
  );
  assert.equal(routes, 0);
  assert.equal(bucketUses(), 0);
  assert.equal(bot.heldItem?.name, "bucket");
  assert.equal(bot.blockAt(NEAR_SOURCE)?.name, "water");

  // The model's walk (a go_to): the bot ends more than LOADED_SEARCH_RADIUS blocks from the farm's water.
  arrive(WALK_END);

  const next = await fill(null, { explore: exploreForBlocks, navigate: async () => arrive(WALK_END) });

  assert.equal(next.status, "succeeded", "error" in next ? next.error : "");
  assert.deepEqual(next.bucket.target, { x: 74, y: 63, z: 0 });
  assert.equal(bucketUses(), 1);
  assert.equal(bot.heldItem?.name, "water_bucket");
  assert.equal(bot.blockAt(FAR_POND)?.name, "air");
  assert.equal(bot.blockAt(NEAR_SOURCE)?.name, "water");
});
