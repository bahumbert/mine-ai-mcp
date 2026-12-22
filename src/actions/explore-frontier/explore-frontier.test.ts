import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { SqlBotData } from "../../bot-data/index.js";
import { createFakeBot } from "../../test-support/fake-bot/index.js";
import type { NavigationRuntime } from "../../navigation/index.js";
import { createMovements, type NavigationResult } from "../../navigation/index.js";
import { frontierStartOperation } from "../../bot-data/operations/frontier.js";
import { attachSessionFrontier, type FrontierChunk, type SessionFrontier } from "../../runtime/frontier.js";
import { holdBotDataRuns } from "../../test-support/bot-data.js";
import { ActionRunner } from "../../session/action-runner.js";
import { headingForVector, parseExploreFrontierRequest, unitVectorForHeading } from "./contract.js";
import {
  beginExploreFrontier,
  createExploreFrontierAction,
  formatExploreFrontierResult,
  exploreFrontier,
  type ExploreFrontierDependencies,
} from "./explore-frontier.js";

interface TestFrontier extends SessionFrontier {
  record(chunk: FrontierChunk): void;
  setBoundary(boundary: number): void;
  setError(error: string | null): void;
  listenerCount(): number;
  /** Holds the baseline's reply until `release` is called; `asked` settles once the action has asked for the baseline. */
  holdBaseline(): { asked: Promise<void>; release: () => void };
}

function frontierFixture(initialBoundary = 0): TestFrontier {
  let currentBoundary = initialBoundary;
  let baselineGate: Promise<void> | null = null;
  let baselineAsked = () => {};
  let error: string | null = null;
  let observedChunks = 1;
  const listeners = new Set<(chunk: FrontierChunk) => void>();
  const close = () => listeners.clear();
  return {
    status: () => ({ observedChunks, pendingChunks: 0, error, countError: null }),
    started: async () => {},
    idle: async () => {},
    boundary: async () => {
      baselineAsked();
      await baselineGate;
      return currentBoundary;
    },
    holdBaseline: () => {
      let release!: () => void;
      baselineGate = new Promise<void>((resolve) => (release = resolve));
      const asked = new Promise<void>((resolve) => (baselineAsked = resolve));
      return { asked, release };
    },
    chunksWithMaterial: () => 0,
    onRecorded: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    close,
    [Symbol.dispose]: close,
    record: (chunk) => {
      observedChunks += 1;
      for (const listener of listeners) listener(chunk);
    },
    setBoundary: (next) => {
      currentBoundary = next;
    },
    setError: (next) => {
      error = next;
    },
    listenerCount: () => listeners.size,
  };
}

/**
 * An explorer at the origin's corner (0, 64, 0) in the overworld, on the shared fake bot, awake and holding nothing in
 * use: the action's movement preparation (`session/prepare-body.ts`) lets go of the held item and would wake it.
 */
function explorerBot() {
  return createFakeBot({
    position: new Vec3(0, 64, 0),
    overrides: { deactivateItem: () => {}, isSleeping: false, wake: async () => {} },
  });
}

function completedNavigation(): NavigationResult {
  return { status: "completed", elapsedMs: 1 };
}

function stoppedNavigation(reason = "No path to the goal"): NavigationResult {
  return { status: "stopped", reason, elapsedMs: 1 };
}

function testDependencies(navigate: ExploreFrontierDependencies["navigate"]): {
  dependencies: ExploreFrontierDependencies;
  movements: ReturnType<typeof createMovements>;
} {
  const movements = {
    allowDigging: true,
    allowPlacing: true,
    scaffold: { itemType: 1, stateId: 2 },
  } as unknown as ReturnType<typeof createMovements>;
  return {
    movements,
    dependencies: {
      createMovements: (() => movements) as typeof createMovements,
      navigate,
    },
  };
}

const fakeNavigation = { cancel: () => undefined } as unknown as NavigationRuntime;

function biomeBotFixture(biomeAt: (feet: Vec3) => string) {
  const { bot } = explorerBot();
  bot.entity.onGround = true;
  // The login registries key `biomesByName` by the server's ids (`minecraft:plains`); the biomes' own names carry none.
  const biomeId = (name: string) => bot.registry.biomesArray.find((biome) => biome.name === name)!.id;
  // Every column the test asks about is loaded; its biome at the feet comes from `biomeAt`, by the registry's ids.
  Object.assign(bot.world, {
    getColumnAt: () => ({}),
    getBiome: (feet: Vec3) => biomeId(biomeAt(feet) === "warped_forest" ? "warped_forest" : "plains"),
  });
  return bot;
}

test("biome entry stops an active leg at the observed three-dimensional feet position", async () => {
  const bot = biomeBotFixture((feet) => (feet.x >= 5 && feet.y === 64 ? "warped_forest" : "plains"));
  const frontier = frontierFixture();
  let calls = 0;
  const { dependencies } = testDependencies(async ({ stopSignal }) => {
    calls++;
    assert.equal(stopSignal?.aborted, false);
    bot.entity.position = new Vec3(5.3, 64, 0.5);
    bot.entity.onGround = false;
    bot.emit("physicsTick");
    assert.equal(stopSignal?.aborted, false, "airborne entry must retain movement until landing");
    bot.entity.onGround = true;
    bot.emit("physicsTick");
    assert.equal(stopSignal?.aborted, true);
    return stoppedNavigation(String(stopSignal?.reason));
  });
  const result = await exploreFrontier(
    bot,
    { heading: 90, chunks: 2, biome: "warped_forest" },
    {},
    frontier,
    dependencies,
  );
  assert.equal(result.status, "succeeded");
  assert.deepEqual(result.explored.biome, {
    status: "entered",
    name: "warped_forest",
    position: { x: 5, y: 64, z: 0 },
  });
  assert.equal(result.explored.expandedChunks, 0);
  assert.equal(calls, 1);
  assert.equal(bot.listenerCount("physicsTick"), 0);
  assert.equal(frontier.listenerCount(), 0);
});

test("an already entered target needs no expansion and unknown names fail without movement", async () => {
  const bot = biomeBotFixture(() => "warped_forest");
  const { dependencies } = testDependencies(async () => {
    throw new Error("must not navigate");
  });
  const already = await exploreFrontier(
    bot,
    { heading: 90, chunks: 1, biome: "warped_forest" },
    {},
    frontierFixture(),
    dependencies,
  );
  assert.equal(already.status, "succeeded");
  assert.equal(already.explored.expandedChunks, 0);
  const unknown = await exploreFrontier(
    bot,
    { heading: 90, chunks: 1, biome: "typo" },
    {},
    frontierFixture(),
    dependencies,
  );
  assert.equal(unknown.status, "failed");
  assert.match("error" in unknown ? unknown.error : "", /EXPLORATION_UNKNOWN_BIOME/);
  assert.equal(bot.listenerCount("physicsTick"), 0);
});

test("exhausting the existing boundary expansion without biome entry is partial", async () => {
  // A biome above the bot does not establish entry at its feet.
  const bot = biomeBotFixture((feet) => (feet.y > 64 ? "warped_forest" : "plains"));
  const frontier = frontierFixture();
  const { dependencies } = testDependencies(async () => {
    bot.entity.position.x = 16;
    frontier.record({ dimension: "overworld", chunkX: 1, chunkZ: 0 });
    bot.emit("physicsTick");
    return completedNavigation();
  });
  const result = await exploreFrontier(
    bot,
    { heading: 90, chunks: 1, biome: "warped_forest" },
    {},
    frontier,
    dependencies,
  );
  assert.equal(result.status, "partial");
  assert.equal(result.explored.expandedChunks, 1);
  assert.deepEqual(result.explored.biome, { status: "not_observed", name: "warped_forest" });
  assert.match("error" in result ? result.error : "", /EXPLORATION_BIOME_NOT_OBSERVED/);
});

test("cancellation with a biome target retains runtime cancellation and releases observation", async () => {
  const bot = biomeBotFixture(() => "plains");
  const frontier = frontierFixture();
  const controller = new AbortController();
  const { dependencies } = testDependencies(async () => {
    controller.abort("cancel biome search");
    controller.signal.throwIfAborted();
    return completedNavigation();
  });
  await assert.rejects(
    exploreFrontier(
      bot,
      { heading: 90, chunks: 1, biome: "warped_forest" },
      { signal: controller.signal },
      frontier,
      dependencies,
    ),
  );
  assert.equal(bot.listenerCount("physicsTick"), 0);
  assert.equal(frontier.listenerCount(), 0);
});

test("parses a bounded chunk request and resolves degree headings", () => {
  assert.deepEqual(parseExploreFrontierRequest({ heading: 0 }), {
    heading: 0,
    chunks: 1,
  });
  assert.deepEqual(parseExploreFrontierRequest({ heading: 90, chunks: 8 }), {
    heading: 90,
    chunks: 8,
  });
  for (const input of [
    { heading: -10 },
    { heading: 361 },
    { heading: 90, chunks: 0 },
    { heading: 90, chunks: 1.5 },
    { heading: 90, chunks: 9 },
    { heading: 90, surprise: true },
    {},
  ]) {
    assert.throws(() => parseExploreFrontierRequest(input));
  }

  assert.equal(headingForVector(0, -1), 0);
  assert.equal(headingForVector(1, 0), 90);
  assert.equal(headingForVector(0, 1), 180);
  assert.equal(headingForVector(-1, 0), 270);
  assert.equal(headingForVector(1, -1), 45);

  const north = unitVectorForHeading(0);
  assert.equal(Math.round(north.x), 0);
  assert.equal(Math.round(north.z), -1);

  const east = unitVectorForHeading(90);
  assert.equal(Math.round(east.x), 1);
  assert.equal(Math.round(east.z), 0);
});

test("extends the requested boundary through short legs while pricing exploration scaffolds", async () => {
  const frontier = frontierFixture();
  const { bot } = explorerBot();
  let calls = 0;
  const runRoute: ExploreFrontierDependencies["navigate"] = async (options) => {
    assert.equal(options.timeoutMs, undefined, "terrain work must not be cut off by a per-leg clock");
    calls += 1;
    assert.ok("goal" in options);
    const expectedX = calls * 16;
    const snapshot = options.goal.resolve({} as never);
    assert.equal(
      snapshot.kind === "active" ? snapshot.revision : "invalid",
      `advance:${bot.entity.position.x.toFixed(1)},${bot.entity.position.z.toFixed(1)}>1.000,0.000:16`,
    );
    bot.entity.position = new Vec3(expectedX, 64, 0);
    frontier.record({ dimension: "overworld", chunkX: calls, chunkZ: calls === 1 ? 5 : -3 });
    return completedNavigation();
  };
  const { dependencies: originalDependencies, movements } = testDependencies(runRoute);
  const dependencies: ExploreFrontierDependencies = {
    ...originalDependencies,
    createMovements: (_bot, options) => {
      assert.equal(options?.placementPenalty, 80);
      return movements;
    },
  };
  const result = await exploreFrontier(
    bot,
    parseExploreFrontierRequest({ heading: 90, chunks: 2 }),
    {},
    frontier,
    dependencies,
  );

  assert.deepEqual(result, {
    status: "succeeded",
    explored: {
      dimension: "overworld",
      heading: 90,
      requestedChunks: 2,
      expandedChunks: 2,
      newChunksRecorded: 2,
      start: { x: 0, y: 64, z: 0 },
      end: { x: 32, y: 64, z: 0 },
      nearestFrontier: null,
    },
    source: { queryIds: ["frontier-nearest"] },
  });
  assert.equal(calls, 2);
  assert.equal(movements.allowDigging, true);
  assert.equal(movements.allowPlacing, true);
  assert.deepEqual(movements.scaffold, { itemType: 1, stateId: 2 });
  assert.equal(frontier.listenerCount(), 0);
  assert.match(formatExploreFrontierResult(result), /Expanded \*\*2\/2\*\*/);
  assert.match(formatExploreFrontierResult(result), /End: `32, 64, 0`/);
});

test("explores with botData and populates nearestFrontier from frontier_navigation view", async (t) => {
  const data = SqlBotData.create({
    storage: { kind: "temporary" },
    identity: { worldId: "nav-test", scope: { kind: "bot", botId: "bot1" } },
  });
  t.after(() => data.close());

  data.transaction((database) => {
    database
      .prepare(
        `INSERT INTO frontier_chunks (
          chunk_key, dimension, chunk_x, chunk_z, first_observed_at, scanned_at, surface_water_fraction, is_frontier
        ) VALUES ('overworld|3|0', 'overworld', 3, 0, '2026-08-21T00:00:00.000Z', '2026-08-21T00:00:01.000Z', 0, 1)`,
      )
      .run();
  });

  const frontier = frontierFixture();
  const { bot } = explorerBot();
  const runRoute: ExploreFrontierDependencies["navigate"] = async () => {
    bot.entity.position = new Vec3(16, 64, 0);
    frontier.record({ dimension: "overworld", chunkX: 1, chunkZ: 0 });
    return completedNavigation();
  };
  const { dependencies } = testDependencies(runRoute);
  const result = await exploreFrontier(
    bot,
    parseExploreFrontierRequest({ heading: 90, chunks: 1 }),
    {},
    frontier,
    dependencies,
    data,
  );

  assert.equal(result.status, "succeeded");
  assert.deepEqual(result.source, { queryIds: ["frontier-nearest"] });
  assert.deepEqual(result.explored.nearestFrontier, {
    chunkX: 3,
    chunkZ: 0,
    distanceBlocks: 40.8,
    heading: 101.3,
  });
});

test("a start count that failed does not refuse exploration: the action explores, and health names the count", async (t) => {
  // The store's start count read fails; the recording itself works. Health names the count; exploration is not refused for it.
  const data = SqlBotData.create({
    storage: { kind: "temporary" },
    identity: { worldId: "explore-count", scope: { kind: "shared" } },
  });
  const start = holdBotDataRuns(data, frontierStartOperation, { fail: new Error("store gone") });
  const { bot } = explorerBot();
  const frontier = attachSessionFrontier(bot, data);
  t.after(() => {
    frontier.close();
    data.close();
  });
  start.release();
  let legs = 0;
  const runRoute: ExploreFrontierDependencies["navigate"] = async () => {
    legs += 1;
    bot.entity.position = new Vec3(16, 64, 0);
    return completedNavigation();
  };
  const { dependencies } = testDependencies(runRoute);
  const result = await exploreFrontier(
    bot,
    parseExploreFrontierRequest({ heading: 90, chunks: 1 }),
    {},
    frontier,
    dependencies,
    data,
  );

  assert.ok(legs > 0, `the action explored: ${JSON.stringify(result)}`);
  assert.doesNotMatch(JSON.stringify(result), /FRONTIER_UNAVAILABLE/);
  assert.match(String(frontier.status().countError), /material counts were not read.*store gone/);
  assert.equal(frontier.status().error, null, "the count is not the recording's error");
});

test("explores a diagonal as one normalized direction", async () => {
  const frontier = frontierFixture();
  const { bot } = explorerBot();
  const runRoute: ExploreFrontierDependencies["navigate"] = async (options) => {
    assert.ok("goal" in options);
    const expectedX = Math.floor(16 / Math.sqrt(2));
    const expectedZ = Math.floor(-16 / Math.sqrt(2));
    const snapshot = options.goal.resolve({} as never);
    assert.equal(
      snapshot.kind === "active" ? snapshot.revision : "invalid",
      `advance:${bot.entity.position.x.toFixed(1)},${bot.entity.position.z.toFixed(1)}>0.707,-0.707:16`,
    );
    bot.entity.position = new Vec3(expectedX, 64, expectedZ);
    frontier.record({ dimension: "overworld", chunkX: 1, chunkZ: -1 });
    return completedNavigation();
  };
  const { dependencies } = testDependencies(runRoute);

  const result = await exploreFrontier(
    bot,
    parseExploreFrontierRequest({ heading: 45 }),
    {},
    frontier,
    dependencies,
  );

  assert.equal(result.status, "succeeded");
  assert.equal(result.explored.heading, 45);
  assert.equal(result.explored.expandedChunks, 1);
});

test("late spawn-ring commits cannot settle exploration without forward travel", async () => {
  const frontier = frontierFixture();
  const { bot } = explorerBot();
  let calls = 0;
  const runRoute: ExploreFrontierDependencies["navigate"] = async () => {
    calls += 1;
    if (calls === 1) {
      frontier.record({ dimension: "overworld", chunkX: 1, chunkZ: 0 });
      bot.entity.position = new Vec3(0.8, 64, 0);
      return completedNavigation();
    }
    bot.entity.position = new Vec3(16, 64, 0);
    return completedNavigation();
  };
  const { dependencies } = testDependencies(runRoute);

  const result = await exploreFrontier(
    bot,
    parseExploreFrontierRequest({ heading: 90, chunks: 1 }),
    {},
    frontier,
    dependencies,
  );

  assert.equal(calls, 2);
  assert.equal(result.status, "succeeded");
  assert.equal(result.explored.expandedChunks, 1);
  assert.deepEqual(result.explored.end, { x: 16, y: 64, z: 0 });
});

test("side chunks are recorded without manufacturing directional progress", async () => {
  const frontier = frontierFixture();
  const { bot } = explorerBot();
  const runRoute: ExploreFrontierDependencies["navigate"] = async () => {
    frontier.record({ dimension: "overworld", chunkX: 0, chunkZ: 8 });
    frontier.record({ dimension: "overworld", chunkX: 0, chunkZ: -8 });
    return stoppedNavigation();
  };
  const { dependencies } = testDependencies(runRoute);
  const result = await exploreFrontier(
    bot,
    parseExploreFrontierRequest({ heading: 90, chunks: 1 }),
    {},
    frontier,
    dependencies,
  );

  assert.equal(result.status, "failed");
  assert.equal(result.explored.expandedChunks, 0);
  assert.equal(result.explored.newChunksRecorded, 2);
  assert.match("error" in result ? result.error : "", /EXPLORATION_ROUTE_STOPPED/);
});

test("a chunk told while the baseline is read counts only when it is beyond the baseline; one told right after its reply counts", async () => {
  const frontier = frontierFixture(3);
  const baseline = frontier.holdBaseline();
  const { bot } = explorerBot();
  const runRoute: ExploreFrontierDependencies["navigate"] = async () => {
    // The leg starts as soon as the baseline's reply is handled: this chunk is told right behind it.
    frontier.record({ dimension: "overworld", chunkX: 4, chunkZ: 0 });
    return stoppedNavigation();
  };
  const { dependencies } = testDependencies(runRoute);
  const running = exploreFrontier(bot, parseExploreFrontierRequest({ heading: 90, chunks: 1 }), {}, frontier, dependencies);
  await baseline.asked;

  // The baseline is the farthest chunk the read found (3): a chunk at it was written before the read; one beyond it, after.
  frontier.record({ dimension: "overworld", chunkX: 3, chunkZ: 0 });
  frontier.record({ dimension: "overworld", chunkX: 5, chunkZ: 0 });
  baseline.release();
  const result = await running;

  assert.equal(result.explored.newChunksRecorded, 2, "the chunk beyond the baseline and the one told after the reply count; the one at the baseline does not");
});

test("a cancel during the baseline read ends the action without a leg and frees its listener; the next attempt runs", async () => {
  const frontier = frontierFixture(3);
  const baseline = frontier.holdBaseline();
  const { bot } = explorerBot();
  let legs = 0;
  const { dependencies } = testDependencies(async () => {
    legs += 1;
    return stoppedNavigation();
  });
  const action = createExploreFrontierAction(bot, fakeNavigation, frontier, undefined, dependencies);
  const controller = new AbortController();
  const running = new ActionRunner().run(action, { heading: 90, chunks: 1 }, controller.signal);
  await baseline.asked;

  controller.abort("cancel during the baseline");
  baseline.release();
  const output = await running;

  assert.equal(output.result.status, "cancelled");
  assert.equal(legs, 0, "no leg starts after the cancel");
  assert.equal(frontier.listenerCount(), 0);

  const next = await new ActionRunner().run(action, { heading: 90, chunks: 1 }, new AbortController().signal);
  assert.equal(legs, 1, "the next attempt walks its leg");
  assert.notEqual(next.result.status, "cancelled");
});

test("another bot's shared write cannot settle this action", async () => {
  const frontier = frontierFixture();
  const { bot } = explorerBot();
  const runRoute: ExploreFrontierDependencies["navigate"] = async () => {
    frontier.setBoundary(20);
    return stoppedNavigation();
  };
  const { dependencies } = testDependencies(runRoute);
  const result = await exploreFrontier(
    bot,
    parseExploreFrontierRequest({ heading: 90, chunks: 1 }),
    {},
    frontier,
    dependencies,
  );

  assert.equal(result.status, "failed");
  assert.equal(result.explored.expandedChunks, 0);
  assert.equal(result.explored.newChunksRecorded, 0);
});

test("reports partial progress when navigation stops after one boundary column", async () => {
  const frontier = frontierFixture();
  const { bot } = explorerBot();
  const runRoute: ExploreFrontierDependencies["navigate"] = async () => {
    frontier.record({ dimension: "overworld", chunkX: 1, chunkZ: 0 });
    bot.entity.position = new Vec3(16, 64, 0);
    return stoppedNavigation("stuck");
  };
  const { dependencies } = testDependencies(runRoute);
  const result = await exploreFrontier(
    bot,
    parseExploreFrontierRequest({ heading: 90, chunks: 2 }),
    {},
    frontier,
    dependencies,
  );

  assert.equal(result.status, "partial");
  assert.equal(result.explored.expandedChunks, 1);
  assert.match("error" in result ? result.error : "", /EXPLORATION_ROUTE_STOPPED.*stuck/);
});

test("caller cancellation remains a runtime outcome and always cleans up", async () => {
  const frontier = frontierFixture();
  const { bot } = explorerBot();
  const controller = new AbortController();
  const runRoute: ExploreFrontierDependencies["navigate"] = async () => {
    controller.abort("test cancellation");
    throw new Error("test cancellation");
  };
  const { dependencies } = testDependencies(runRoute);
  const action = createExploreFrontierAction(bot, fakeNavigation, frontier, undefined, dependencies);
  const runner = new ActionRunner();

  const output = await runner.run(action, { heading: 90, chunks: 2 }, controller.signal);

  assert.equal(output.result.status, "cancelled");
  assert.equal(frontier.listenerCount(), 0);
});

test("a resumed request retains its original frontier target and cumulative own observations", async () => {
  const frontier = frontierFixture();
  const { bot } = explorerBot();
  let calls = 0;
  let announceStart = () => {};
  const started = new Promise<void>((resolve) => {
    announceStart = resolve;
  });
  const { dependencies } = testDependencies(async ({ signal }) => {
    calls++;
    bot.entity.position.x += 16;
    frontier.record({ dimension: "overworld", chunkX: calls === 3 ? 21 : calls, chunkZ: 0 });
    if (calls === 1) {
      frontier.setBoundary(1);
      announceStart();
      await new Promise<void>((resolve) => signal?.addEventListener("abort", () => resolve(), { once: true }));
      signal?.throwIfAborted();
    }
    return completedNavigation();
  });
  const action = createExploreFrontierAction(bot, fakeNavigation, frontier, undefined, dependencies);
  const runner = new ActionRunner();
  const pending = runner.run(action, { heading: 90, chunks: 2 });
  await started;
  const claim = runner.claim("hostile_reflex", "fight finished", async () => {
    assert.equal(frontier.listenerCount(), 0, "the paused attempt owns no subscription");
    frontier.record({ dimension: "overworld", chunkX: 10, chunkZ: 0 });
    frontier.setBoundary(20);
    return { value: null, continuation: { kind: "resume" as const } };
  });
  assert.equal(claim.kind, "claimed");
  const output = await pending;
  assert.equal(output.result.status, "succeeded");
  assert.ok("explored" in output.result);
  assert.deepEqual(output.result.explored.start, { x: 0, y: 64, z: 0 });
  assert.equal(output.result.explored.expandedChunks, 2);
  assert.equal(
    output.result.explored.newChunksRecorded,
    2,
    "takeover records and shared writes are not action observations",
  );
  assert.equal(calls, 2);
  assert.equal(frontier.listenerCount(), 0);
  assert.deepEqual(output.interruptions, ["fight finished"]);

  const next = await runner.run(action, { heading: 90, chunks: 1 });
  assert.equal(next.result.status, "succeeded");
  assert.ok("explored" in next.result);
  assert.deepEqual(next.result.explored.start, { x: 32, y: 64, z: 0 });
  assert.equal(next.result.explored.expandedChunks, 1);
  assert.equal(next.result.explored.newChunksRecorded, 1, "a new admitted request has fresh evidence");
});

/**
 * An explorer whose every leg walks it one chunk east, into chunk (1, 0) which it records, and is then cut short by a
 * reflex takeover through `interrupted`; `onLeg` hears each leg.
 */
function explorerTakenOverAfterOneChunk(onLeg: () => void) {
  const frontier = frontierFixture();
  const { bot } = explorerBot();
  const interrupted = new AbortController();
  const { dependencies } = testDependencies(async () => {
    onLeg();
    bot.entity.position.x = 16;
    frontier.record({ dimension: "overworld", chunkX: 1, chunkZ: 0 });
    interrupted.abort("reflex takeover");
    return completedNavigation();
  });
  return { frontier, bot, interrupted, dependencies };
}

test("an interrupted attempt that already expanded the requested column needs no replacement leg", async () => {
  let calls = 0;
  const { frontier, bot, interrupted, dependencies } = explorerTakenOverAfterOneChunk(() => calls++);
  const execute = beginExploreFrontier(bot, { heading: 90, chunks: 1 }, frontier, dependencies);
  await assert.rejects(execute({ signal: interrupted.signal }));
  assert.equal(frontier.listenerCount(), 0);
  bot.entity.position.x = 0;
  const result = await execute({ signal: new AbortController().signal });
  assert.equal(result.status, "succeeded");
  assert.equal(result.explored.expandedChunks, 1);
  assert.equal(result.explored.newChunksRecorded, 1);
  assert.equal(calls, 1);
});

test("resumption in another dimension settles the original expansion without another leg", async () => {
  let calls = 0;
  const { frontier, bot, interrupted, dependencies } = explorerTakenOverAfterOneChunk(() => calls++);
  const execute = beginExploreFrontier(bot, { heading: 90, chunks: 2 }, frontier, dependencies);
  await assert.rejects(execute({ signal: interrupted.signal }));
  bot.game.dimension = "the_nether";
  const result = await execute({});
  assert.equal(result.status, "partial");
  assert.equal(result.explored.dimension, "overworld");
  assert.equal(result.explored.expandedChunks, 1);
  assert.equal(result.explored.newChunksRecorded, 1);
  assert.match("error" in result ? result.error : "", /DIMENSION/);
  assert.equal(calls, 1);
  assert.equal(frontier.listenerCount(), 0);
});

// A goal met reads done (plan 2026-12-20-goal-met-reads-done, Task 4): the requested columns were expanded, then a stop came.
test("a resumption in another dimension after the requested column was expanded answers succeeded and names the stop", async () => {
  let calls = 0;
  const { frontier, bot, interrupted, dependencies } = explorerTakenOverAfterOneChunk(() => calls++);
  const execute = beginExploreFrontier(bot, { heading: 90, chunks: 1 }, frontier, dependencies);
  await assert.rejects(execute({ signal: interrupted.signal }));
  bot.game.dimension = "the_nether";
  const result = await execute({});
  assert.equal(result.status, "succeeded");
  assert.equal(result.explored.expandedChunks, 1);
  assert.match("afterGoal" in result ? String(result.afterGoal) : "", /DIMENSION/);
  assert.equal("error" in result, false);
  assert.equal(calls, 1);
  assert.equal(frontier.listenerCount(), 0);
});
