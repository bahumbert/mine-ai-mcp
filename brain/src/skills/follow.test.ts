// Tests of the follow_player skill: a follow ends after ten minutes of silence, in monotonic time.
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { skillUsage, stepSchema } from "../actions.ts";
import { createFakeClock, flush } from "../../../src/test-support/fake-bot/fake-clock.ts";
import type { ShelterHole } from "../memory.ts";
import { runStep, type SkillResult } from "../skills.ts";
import { FakeRuntime, steppedClocks } from "../testing.ts";
import { come, follow } from "./follow.ts";
import { Follows } from "./follows.ts";
import { contextFor } from "./skill-fixtures.test.ts";

// Red on the old code: her own name is in no players list, so go_to_player to herself said "not in the world now" (plan 2026-12-26-l7-body-tools Task 4).
test("go_to_player explains an unseen online or offline player without navigating, and her own name is her", async () => {
  for (const { players, player, detail } of [
    { players: [{ username: "Tester", position: null }], player: "tester", detail: "cannot see tester: Tester is online but too far away for you to know where they are: go_to a place you know, or say so" },
    { players: [], player: "Tom", detail: "cannot see Tom: Tom is not in the world now: offline, or only watching in spectator mode" },
    { players: [], player: "ayla", detail: "cannot see ayla: Ayla is you" },
  ]) {
    const runtime = new FakeRuntime();
    runtime.snapshot = { ...runtime.snapshot, players };
    assert.deepEqual(await runStep({ skill: "go_to_player", player }, { ...contextFor(runtime), self: "Ayla" }), { status: "failed", detail });
    assert.equal(runtime.submitted.filter((call) => call.tool === "navigate").length, 0);
  }
});

test("an unseen player inside an order says the give-up reason reaches the asker (plan 2026-12-10-order-completion T5b)", async () => {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, players: [{ username: "Tester", position: null }] };
  assert.deepEqual(await runStep({ skill: "go_to_player", player: "tester" }, contextFor(runtime, { requester: "Steve" })), {
    status: "failed",
    detail: "cannot see tester: Tester is online but too far away for you to know where they are: go_to a place you know, or give the order up saying why: Steve hears your reason",
  });
});

test("a followed player lost from sight ends with the online explanation", async (t) => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, players: [{ username: "Tom", position: { x: 1, y: 64, z: 0 } }] };
  const controller = new AbortController();
  t.after(() => controller.abort());
  const following = runStep({ skill: "follow_player", player: "Tom", distance: 3, minutes: 2 }, contextFor(runtime, { signal: controller.signal }));
  await flush();
  runtime.snapshot = { ...runtime.snapshot, players: [{ username: "Tom", position: null }] };
  for (let i = 0; i < 8; i++) await clock.advance(750);
  assert.deepEqual(await following, { status: "failed", detail: "lost sight of Tom: Tom is online but too far away for you to know where they are: go_to a place you know, or say so" });
});

test("a followed player lost from sight inside an order says the give-up reason reaches the asker (plan 2026-12-10-order-completion T5b)", async (t) => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, players: [{ username: "Tom", position: { x: 1, y: 64, z: 0 } }] };
  const controller = new AbortController();
  t.after(() => controller.abort());
  const following = runStep({ skill: "follow_player", player: "Tom", distance: 3, minutes: 2 }, contextFor(runtime, { signal: controller.signal, requester: "Steve" }));
  await flush();
  runtime.snapshot = { ...runtime.snapshot, players: [{ username: "Tom", position: null }] };
  for (let i = 0; i < 8; i++) await clock.advance(750);
  assert.deepEqual(await following, { status: "failed", detail: "lost sight of Tom: Tom is online but too far away for you to know where they are: go_to a place you know, or give the order up saying why: Steve hears your reason" });
});

// Red on the old code: follow_player of herself polled her own name as absent and said "not in the world now" (plan 2026-12-26-l7-body-tools Task 4).
test("follow_player of herself fails with her own name after the poll", async (t) => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const runtime = new FakeRuntime();
  const controller = new AbortController();
  t.after(() => controller.abort());
  const following = runStep({ skill: "follow_player", player: "Ayla", distance: 3, minutes: 2 }, { ...contextFor(runtime, { signal: controller.signal }), self: "Ayla" });
  await flush();
  for (let i = 0; i < 8; i++) await clock.advance(750);
  assert.deepEqual(await following, { status: "failed", detail: "lost sight of Ayla: Ayla is you" });
  assert.equal(runtime.submitted.filter((call) => call.tool === "navigate").length, 0);
});

// The remembered hole (plan 2026-12-22-level6-leftovers-runtime T6): a walk that starts in it opens the bot's own plot.
const HOLE: ShelterHole = { x: 0, y: 64, z: 0, depth: 3, roofed: true, at: "2026-12-22T10:00:00.000Z" };

test("follow and come from the remembered hole open the bot's own plot; a walk from outside sends no field", async () => {
  for (const [start, expected] of [[{ x: 0.5, y: 63, z: 0.5 }, true], [{ x: -5.5, y: 64, z: 0.5 }, undefined]] as const) {
    for (const leg of ["follow", "come"] as const) {
      const controller = new AbortController();
      const runtime = new FakeRuntime();
      runtime.snapshot = { ...runtime.snapshot, position: { ...start }, players: [{ username: "Tom", position: { x: 8, y: 64, z: 0 } }] };
      runtime.succeedEffects.navigate = () => controller.abort();
      const context = contextFor(runtime, { shelter: () => HOLE, signal: controller.signal });
      if (leg === "follow") await follow(context, "Tom", 3);
      else await come(context, "Tom");
      const walk = runtime.submitted.find((call) => call.tool === "navigate");
      assert.ok(walk, `${leg} from ${JSON.stringify(start)} sent a navigate`);
      assert.equal(walk.input.open_own_plots, expected, `${leg} from ${JSON.stringify(start)}`);
    }
  }
});

test("the follow line names the minutes field and the 5-minute default it uses without it", () => {
  assert.equal(skillUsage("follow_player", "europe"), '{"skill":"follow_player","player":"<username>","distance":3}  follow that player: asked by them, it lasts until they stop talking to you for 10 minutes (or say stop); on your own, add "minutes":<1-15> for how long (5 without it)');
});

test("a follow asked for by a player ends after ten minutes without a word from them", async () => {
  // Spec 2026-10-04-activity-time-travel-terraforming: following never ended by itself (live: Vex followed Tester until
  // an order came).
  const runtime = new FakeRuntime();
  const quiet = await runStep({ skill: "follow_player", player: "Tom", distance: 3 }, contextFor(runtime, { heardFrom: () => performance.now() - 11 * 60_000 }));
  assert.equal(quiet.status, "done");
  assert.match(quiet.status === "done" ? quiet.detail : "", /Tom; they said nothing for 10 minutes/u);
  assert.equal(stepSchema.safeParse({ skill: "follow_player", player: "Tom", minutes: 16 }).success, false);
  assert.deepEqual(stepSchema.parse({ skill: "follow_player", player: "Tom", minutes: 5 }), { skill: "follow_player", player: "Tom", distance: 3, minutes: 5 });
});

// Plan 2026-10-27-p1-monotonic-clock T7: a follow's own minutes are a duration (the player's silence window is covered
// through the agent in agent/work-loop.test.ts, where `lastHeard` feeds `heardFrom`).
test("a follow of its own minutes ends after them in monotonic time, whatever the wall clock does", async (t) => {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, players: [{ username: "Tom", position: { x: 1, y: 64, z: 0 } }] };
  const clocks = steppedClocks(t);
  const controller = new AbortController();
  t.after(() => controller.abort());
  const following = runStep({ skill: "follow_player", player: "Tom", distance: 3, minutes: 2 }, contextFor(runtime, { signal: controller.signal }));
  clocks.wall(-90_000);
  clocks.monotonic(2 * 60_000 + 500);
  const result = await Promise.race([following, new Promise<"hung">((resolve) => setTimeout(() => resolve("hung"), 3_000))]);
  assert.notEqual(result, "hung");
  assert.match((result as { detail: string }).detail, /followed Tom for 2 minutes/u);
});

// Plan 2026-11-15-unit-suite-parallel S2: the hold between two polls is a wall timer a mocked clock reaches (`sleepMs`),
// so the second status read comes when the test advances the clock, not after real seconds.
test("a follow that holds beside its player polls again when the mocked clock passes its poll", async (t) => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, players: [{ username: "Tom", position: { x: 1, y: 64, z: 0 } }] };
  const status = t.mock.method(runtime, "status");
  const controller = new AbortController();
  t.after(() => controller.abort());
  const following = runStep({ skill: "follow_player", player: "Tom", distance: 3, minutes: 2 }, contextFor(runtime, { signal: controller.signal }));
  await flush();
  assert.equal(status.mock.callCount(), 1);
  await clock.advance(749);
  assert.equal(status.mock.callCount(), 1, "the poll waits for its full 750 ms of mocked time");
  await clock.advance(1);
  assert.equal(status.mock.callCount(), 2);
  controller.abort();
  assert.deepEqual(await following, { status: "stopped" });
});

/** A follow by `self` of `player`, who stands beside it, on the brain's shared register; `end` stops it. */
function followingBeside(follows: Follows, self: string, player: string, t: TestContext) {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, players: [{ username: player, position: { x: 1, y: 64, z: 0 } }] };
  const controller = new AbortController();
  t.after(() => controller.abort());
  const result = runStep({ skill: "follow_player", player, distance: 3, minutes: 2 }, contextFor(runtime, { signal: controller.signal, self, follows }));
  return { runtime, result, end: async () => { controller.abort(); return await result; } };
}

const refused = (player: string): SkillResult => ({ status: "failed", detail: `${player} is already following you (itself or through another), so following ${player} would leave you both standing still: do something else, ${player} comes with you` });

test("a follow of a bot that follows me is refused, straight or through another, until that follow ends (run 19: two bots stood still)", async (t) => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const follows = new Follows();
  const dirk = followingBeside(follows, "Dirk", "Ayla", t);
  await flush();
  const ayla = followingBeside(follows, "Ayla", "dirk", t);
  /** A refusal answers at once: a follow that started is still running after a turn. */
  const atOnce = (result: Promise<SkillResult>) => Promise.race([result, flush().then(() => "still following")]);
  assert.deepEqual(await atOnce(ayla.result), refused("dirk"));
  assert.equal(ayla.runtime.submitted.length, 0, "nothing was sent to the body");
  const vex = followingBeside(follows, "Vex", "Dirk", t);
  const ring = followingBeside(follows, "Ayla", "Vex", t);
  assert.deepEqual(await atOnce(ring.result), refused("Vex"), "Vex follows Dirk, who follows Ayla");
  await vex.end();
  await dirk.end();
  const after = followingBeside(follows, "Ayla", "Dirk", t);
  await flush();
  assert.deepEqual(await after.end(), { status: "stopped" }, "freed by the stop: Ayla follows Dirk");
});

test("a follow that fails frees the register, and a follow of one outside it is as before", async (t) => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const follows = new Follows();
  const dirk = followingBeside(follows, "Dirk", "Ayla", t);
  dirk.runtime.snapshot = { ...dirk.runtime.snapshot, players: [] };
  assert.equal((await clock.settle(dirk.result, 10_000)).status, "failed", "Ayla is lost from sight");
  const ayla = followingBeside(follows, "Ayla", "Dirk", t);
  const tom = followingBeside(follows, "Dirk", "Tom", t);
  await flush();
  assert.deepEqual([await ayla.end(), await tom.end()], [{ status: "stopped" }, { status: "stopped" }]);
});

// Plan 2026-12-20-goal-met-reads-done Task 6c: `come` (go_to_player) answers by the navigate answer, read before the stop; a partial
// navigate is a portal tool loss (`portal-entry.ts:184`): part done, never failed.
function comingTom(runtime: FakeRuntime, signal?: AbortSignal) {
  runtime.snapshot = { ...runtime.snapshot, players: [{ username: "Tom", position: { x: 5, y: 64, z: 0 } }] };
  return runStep({ skill: "go_to_player", player: "Tom" }, contextFor(runtime, signal === undefined ? {} : { signal }));
}

test("come reads the answer of its navigate before the stop: reached, part done, failed; a stop before the answer stays stopped", async () => {
  const reached = new FakeRuntime();
  const reachedController = new AbortController();
  reached.succeedEffects.navigate = () => reachedController.abort();
  assert.deepEqual(await comingTom(reached, reachedController.signal), { status: "done", detail: "reached Tom" });

  const part = new FakeRuntime();
  const partController = new AbortController();
  part.failNext.navigate = { status: "partial", error: "[TOOL_LOST] The pickaxe broke in the portal.", effect: () => partController.abort() };
  assert.deepEqual(await comingTom(part, partController.signal), { status: "done", partly: true, detail: "part done: [TOOL_LOST] The pickaxe broke in the portal." });

  const failed = new FakeRuntime();
  failed.failNext.navigate = { status: "failed", error: "[NO_PATH] no path" };
  assert.deepEqual(await comingTom(failed), { status: "failed", detail: "[NO_PATH] no path" });

  const before = new FakeRuntime();
  const beforeController = new AbortController();
  before.failNext.navigate = { status: "failed", error: "cancelled by caller", effect: () => beforeController.abort() };
  assert.deepEqual(await comingTom(before, beforeController.signal), { status: "stopped" });
});
