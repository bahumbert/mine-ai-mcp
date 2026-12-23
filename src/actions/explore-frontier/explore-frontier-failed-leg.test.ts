// A failed leg counts the chunks it loaded: the attempt waits for their store write before it answers, a store failure or a cut keeps the walk's own text or the abort's reason.
import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { SqlBotData } from "../../bot-data/index.js";
import { recordSightingOperation } from "../../bot-data/operations/frontier.js";
import { attachSessionFrontier } from "../../runtime/frontier.js";
import { holdBotDataRuns } from "../../test-support/bot-data.js";
import { watch } from "../../test-support/pending.js";
import { settleWrites } from "../../test-support/stderr.js";
import { explorerBot, frontierFixture, testDependencies, type TestFrontier } from "../../test-support/explore-frontier.js";
import { parseExploreFrontierRequest } from "./contract.js";
import { exploreFrontier } from "./explore-frontier.js";

// The write of a loaded chunk lands, or fails: a failed write counts nothing and the walk's text stays.
const LOADED_CHUNK_WRITES = [
  { outcome: "lands", fail: undefined },
  { outcome: "fails", fail: new Error("disk full") },
];

for (const { outcome, fail } of LOADED_CHUNK_WRITES) {
  test(`a leg that loads a new chunk and then throws answers only after its store write, and the write ${outcome}`, async (t) => {
    const data = SqlBotData.create({
      storage: { kind: "temporary" },
      identity: { worldId: "explore-failed-leg", scope: { kind: "shared" } },
    });
    const { bot, world } = explorerBot({ loadedColumns: [[0, 0]] });
    const frontier = attachSessionFrontier(bot, data);
    t.after(() => {
      frontier.close();
      data.close();
    });
    await frontier.idle();
    const hold = holdBotDataRuns(data, recordSightingOperation, fail ? { fail } : {});
    const { dependencies } = testDependencies(async () => {
      bot.entity.position = new Vec3(16, 64, 0);
      world.setCell(new Vec3(16, 63, 0), "stone");
      bot.emit("chunkColumnLoad", new Vec3(16, 0, 0));
      throw new Error("Path lost");
    });
    const controller = new AbortController();
    const pending = exploreFrontier(bot, parseExploreFrontierRequest({ heading: 90, chunks: 1 }), { signal: controller.signal }, frontier, dependencies);
    const answered = watch(pending);
    await settleWrites();
    assert.equal(answered.over, false, "the failed leg waits for its loaded chunk's write before it answers");

    hold.release();
    const result = await pending;

    assert.equal(result.status, fail ? "failed" : "succeeded", JSON.stringify(result));
    assert.equal(result.explored.expandedChunks, fail ? 0 : 1, "the chunk the failed leg loaded is counted once its write lands");
    assert.equal(result.explored.newChunksRecorded, fail ? 0 : 1);
    assert.equal("error" in result ? result.error : result.afterGoal, "[EXPLORATION_FAILED] Pathfinder threw: Path lost", "the walk's failure text stays");
    if (fail) assert.match(String(frontier.status().error), /disk full/, "the store's failure is kept in the frontier's status");
  });
}

test("an idle that refuses while a failed leg is counted leaves the walk's failure text", async () => {
  const fixture = frontierFixture();
  let idleAsks = 0;
  // The first idle answer is the one before any leg; the second, after the failed leg, is a store that was lost.
  // The real recorder never rejects idle (its store failures land in status().error): this case guards the SessionFrontier interface.
  const frontier: TestFrontier = {
    ...fixture,
    idle: () => {
      idleAsks += 1;
      return idleAsks === 1 ? Promise.resolve() : Promise.reject(new Error("the store is lost"));
    },
  };
  const { bot } = explorerBot();
  let legs = 0;
  const { dependencies } = testDependencies(async () => {
    legs += 1;
    throw new Error("Path lost");
  });
  const result = await exploreFrontier(bot, parseExploreFrontierRequest({ heading: 90, chunks: 1 }), { signal: new AbortController().signal }, frontier, dependencies);

  assert.equal(result.status, "failed", JSON.stringify(result));
  assert.equal(result.error, "[EXPLORATION_FAILED] Pathfinder threw: Path lost", "the walk's text, not the store's");
  assert.equal(result.explored.expandedChunks, 0);
  assert.equal(legs, 1, "one leg runs");
  assert.equal(idleAsks, 2, "the failed leg asked the store, and the store refused");
  assert.equal(frontier.listenerCount(), 0, "the frontier listener is removed");
});

test("a cut while a failed leg waits for the store answers at once with the abort's reason", async () => {
  const frontier = frontierFixture();
  const { bot } = explorerBot();
  const { dependencies } = testDependencies(async () => {
    frontier.holdIdle(); // the answer asked after this leg stays held
    throw new Error("Path lost");
  });
  const controller = new AbortController();
  const pending = exploreFrontier(bot, parseExploreFrontierRequest({ heading: 90, chunks: 1 }), { signal: controller.signal }, frontier, dependencies);
  const answered = watch(pending);
  await settleWrites();
  assert.equal(answered.over, false, "the failed leg waits on the store before it answers");

  controller.abort("cut while counting the failed leg");
  await settleWrites();

  assert.equal(answered.over, true, "the cut does not wait for the held store");
  assert.equal(await pending.then(() => "resolved", (cause: unknown) => cause), "cut while counting the failed leg");
  assert.equal(frontier.listenerCount(), 0, "the frontier listener is removed");
});
