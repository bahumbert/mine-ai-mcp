// The store waits of an exploration are cut by its cancel, and a reflex claim takes the body within 5 server ticks.
import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { SqlBotData } from "../../bot-data/index.js";
import { chunkScannedAtOperation, recordSightingOperation, recordWorldScanOperation } from "../../bot-data/operations/frontier.js";
import { attachSessionFrontier } from "../../runtime/frontier.js";
import { holdBotDataRuns } from "../../test-support/bot-data.js";
import { createFakeClock, listenersAddedSince } from "../../test-support/fake-bot/index.js";
import type { NavigationRuntime } from "../../navigation/index.js";
import { ActionRunner } from "../../session/action-runner.js";
import { watch } from "../../test-support/pending.js";
import { settleWrites } from "../../test-support/stderr.js";
import {
  completedNavigation,
  explorerBot,
  frontierFixture,
  stoppedNavigation,
  testDependencies,
  type TestFrontier,
} from "../../test-support/explore-frontier.js";
import { parseExploreFrontierRequest } from "./contract.js";
import { beginExploreFrontier, createExploreFrontierAction, exploreFrontier, formatExploreFrontierResult } from "./explore-frontier.js";

test("a cancel while the frontier's baseline answer is held answers at once, with no leg and no listener left", async () => {
  const frontier = frontierFixture();
  frontier.holdBaseline();
  const { bot } = explorerBot();
  let legs = 0;
  const { dependencies } = testDependencies(async () => {
    legs += 1;
    return completedNavigation();
  });
  const controller = new AbortController();
  const pending = exploreFrontier(bot, parseExploreFrontierRequest({ heading: 90, chunks: 1 }), { signal: controller.signal }, frontier, dependencies);
  const answered = watch(pending);
  await settleWrites();

  controller.abort("cut while baseline");
  await settleWrites();

  assert.equal(answered.over, true, "the cut action does not wait for the frontier's held answer");
  assert.equal(await pending.then(() => "resolved", (cause: unknown) => cause), "cut while baseline");
  assert.equal(legs, 0, "no leg starts after the cancel");
  assert.equal(frontier.listenerCount(), 0, "the frontier listener is removed");
});

for (const read of ["held and then cut", "failed"] as const) {
  test(`a nearest-frontier read ${read} is left out of the answer, not reported as none recorded`, async (t) => {
    const data = SqlBotData.create({
      storage: { kind: "temporary" },
      identity: { worldId: "explore-settle", scope: { kind: "bot", botId: "bot1" } },
    });
    let releaseNearest!: () => void;
    const nearestGate = new Promise<void>((resolve) => (releaseNearest = resolve));
    const query = data.query.bind(data);
    data.query = (sql, ...parameters) => {
      if (!sql.includes("frontier_navigation")) return query(sql, ...parameters);
      return read === "failed" ? Promise.reject(new Error("the store is lost")) : nearestGate.then(() => query(sql, ...parameters));
    };
    t.after(() => {
      releaseNearest();
      data.close();
    });
    const frontier = frontierFixture();
    const { bot } = explorerBot();
    const { dependencies } = testDependencies(async () => {
      bot.entity.position = new Vec3(16, 64, 0);
      frontier.record({ dimension: "overworld", chunkX: 1, chunkZ: 0 });
      return completedNavigation();
    });
    const controller = new AbortController();
    const pending = exploreFrontier(bot, parseExploreFrontierRequest({ heading: 90, chunks: 1 }), { signal: controller.signal }, frontier, dependencies, data);
    const answered = watch(pending);
    await settleWrites();
    if (read !== "failed") {
      assert.equal(answered.over, false, "the settle is waiting on the held read before the cancel");
      controller.abort("cut while settling");
      await settleWrites();
    }

    assert.equal(answered.over, true, "the settle does not wait for a read that gives nothing");
    const result = await pending;
    assert.ok(result.status === "succeeded", JSON.stringify(result));
    assert.equal("nearestFrontier" in result.explored, false, "a read that was not done claims neither a frontier nor none");
    assert.doesNotMatch(formatExploreFrontierResult(result), /Nearest frontier/);
    assert.equal(frontier.listenerCount(), 0, "the frontier listener is removed");
  });
}

test("a cancel while the frontier is idle after a leg answers at once, keeps the leg's chunk and starts no further leg", async () => {
  const fixture = frontierFixture();
  let idleAsks = 0;
  // The first idle answer (before any leg) is at once; the second, after the leg, is held for good.
  const frontier: TestFrontier = {
    ...fixture,
    idle: () => {
      idleAsks += 1;
      return idleAsks === 1 ? Promise.resolve() : new Promise<void>(() => {});
    },
  };
  const { bot } = explorerBot();
  let legs = 0;
  const { dependencies } = testDependencies(async () => {
    legs += 1;
    bot.entity.position = new Vec3(16, 64, 0);
    frontier.record({ dimension: "overworld", chunkX: 1, chunkZ: 0 });
    return completedNavigation();
  });
  const controller = new AbortController();
  const pending = exploreFrontier(bot, parseExploreFrontierRequest({ heading: 90, chunks: 2 }), { signal: controller.signal }, frontier, dependencies);
  const answered = watch(pending);
  await settleWrites();
  assert.equal(legs, 1, "one leg runs before the held idle answer after it");
  assert.equal(answered.over, false, "the action waits on the idle answer before the cancel");

  controller.abort("cut after the leg");
  await settleWrites();

  assert.equal(answered.over, true, "the cut action does not wait for the held idle answer");
  assert.equal(await pending.then(() => "resolved", (cause: unknown) => cause), "cut after the leg");
  assert.equal(legs, 1, "no second leg starts after the cancel");
  assert.equal(frontier.listenerCount(), 0, "the frontier listener is removed");
});

// A cut ends the run before the store has taken the leg's chunks. The recorder still writes them, and tells each once.
const HELD_CHUNK_STEPS = [
  { step: "the check of when it was last scanned", operation: chunkScannedAtOperation },
  // The write is two since the scan moved to the world file (main): the scan there, then this bot's sighting.
  { step: "the write of the scan", operation: recordWorldScanOperation },
  { step: "the write", operation: recordSightingOperation },
];

for (const { step, operation } of HELD_CHUNK_STEPS) {
  for (const cutDuring of ["the leg", "the idle wait after the leg"] as const) {
    test(`a resumed exploration counts the chunks its cut leg loaded when the store held ${step} (cut during ${cutDuring})`, async (t) => {
      const data = SqlBotData.create({
        storage: { kind: "temporary" },
        identity: { worldId: "explore-cut-chunks", scope: { kind: "shared" } },
      });
      const { bot, world } = explorerBot({ loadedColumns: [[0, 0]] });
      const frontier = attachSessionFrontier(bot, data);
      t.after(() => {
        frontier.close();
        data.close();
      });
      await frontier.idle();
      const hold = holdBotDataRuns(data, operation as typeof recordSightingOperation);
      const load = (chunkX: number, chunkZ: number) => {
        world.setCell(new Vec3(chunkX * 16, 63, chunkZ * 16), "stone");
        bot.emit("chunkColumnLoad", new Vec3(chunkX * 16, 0, chunkZ * 16));
      };
      const controller = new AbortController();
      let legs = 0;
      const { dependencies } = testDependencies(async () => {
        legs += 1;
        if (legs > 1) return stoppedNavigation("a second leg");
        bot.entity.position = new Vec3(16, 64, 0);
        load(1, 0);
        load(1, 1);
        if (cutDuring === "the leg") controller.abort("reflex takeover");
        return completedNavigation();
      });
      const execute = beginExploreFrontier(bot, parseExploreFrontierRequest({ heading: 90, chunks: 1 }), frontier, dependencies);
      const pending = execute({ signal: controller.signal });
      const answered = watch(pending);
      await settleWrites();
      controller.abort("reflex takeover");
      await settleWrites();
      assert.equal(answered.over, true, "the cut attempt does not wait for the held store");
      await assert.rejects(pending);
      // The reflex walks the bot back and loads a chunk of its own: neither is the exploration's.
      bot.entity.position = new Vec3(0, 64, 0);
      load(2, 0);
      hold.release();
      await frontier.idle();

      const result = await execute({ signal: new AbortController().signal });

      assert.equal(legs, 1, "the column the cut leg gained needs no replacement leg");
      assert.equal(result.status, "succeeded", JSON.stringify(result));
      assert.equal(result.explored.expandedChunks, 1);
      assert.equal(result.explored.newChunksRecorded, 2, "the cut leg's two chunks, not the reflex's");
    });
  }
}

for (const rate of [20, 10]) {
  for (const ending of ["return", "resume"] as const) {
    test(`a reflex claim at 0.1 s while the frontier is held for 3 s starts within 5 server ticks, and the request ${ending === "return" ? "ends" : "resumes"} after it (${rate} tps)`, async () => {
      const clock = createFakeClock({ mode: "mocked" });
      using _installed = clock.install();
      const frontier = frontierFixture();
      const hold = frontier.holdIdle();
      const { bot, server } = explorerBot({ clock, server: { ticksPerSecond: rate } });
      const added = listenersAddedSince(bot);
      let legs = 0;
      const navigate = async () => {
        legs += 1;
        bot.entity.position = new Vec3(16, 64, 0);
        frontier.record({ dimension: "overworld", chunkX: 1, chunkZ: 0 });
        return completedNavigation();
      };
      const navigation = { cancel: () => {}, navigate } as unknown as NavigationRuntime;
      const { dependencies } = testDependencies(navigate);
      const action = createExploreFrontierAction(bot, navigation, frontier, undefined, dependencies);
      const runner = new ActionRunner({ clock });
      const pending = runner.run(action, action.parse({ heading: 90, chunks: 1 }));
      await clock.advance(100);
      const claimedAt = server.gameTime;
      const started = { at: null as number | null };
      const claim = runner.claim("hunger_reflex", "food handoff", async () => {
        started.at = server.gameTime;
        return {
          value: "ate",
          continuation: ending === "return" ? { kind: "return" as const, reason: null } : { kind: "resume" as const },
        };
      });
      assert.equal(claim.kind, "claimed");
      await clock.advance(3_000);
      assert.ok(started.at !== null, "the reflex starts while the frontier's idle answer is still held");
      assert.ok(started.at - claimedAt <= 5, `the reflex starts ${started.at - claimedAt} server ticks after its claim, not within 5`);
      if (claim.kind === "claimed") assert.equal(await clock.settle(claim.outcome, 100), "ate");
      hold.release();
      const run = await clock.settle(pending, 6_000);

      assert.equal(runner.status().busy, false);
      assert.equal(added("physicsTick"), 0, "the cut exploration adds no physics listener");
      assert.equal(frontier.listenerCount(), 0, "the frontier listener is removed");
      if (ending === "return") {
        assert.equal(legs, 0, "no leg starts for the cut action once the body is taken");
      } else {
        assert.ok(legs >= 1, "the resumed request walks its leg");
        assert.ok("explored" in run.result, JSON.stringify(run.result));
      }
    });
  }
}
