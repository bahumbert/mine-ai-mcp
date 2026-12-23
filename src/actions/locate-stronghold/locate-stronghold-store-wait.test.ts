// The store waits of a locate are cut by its cancel: each held read or write ends the wait at once, the store keeps its run.
import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import type { NavigationRuntime } from "../../navigation/index.js";
import { createFakeClock, listenersAddedSince } from "../../test-support/fake-bot/index.js";
import { observeThrowOp, readThrowsOp } from "../../bot-data/operations/places.js";
import { holdBotDataRuns } from "../../test-support/bot-data.js";
import { fixture, makeData } from "../../test-support/locate-stronghold.js";
import { watch } from "../../test-support/pending.js";
import { ActionRunner } from "../../session/action-runner.js";
import { createLocateStrongholdAction } from "./locate-stronghold.js";
import { StrongholdEyeFlights } from "./throw-eye.js";
import { StrongholdThrows } from "./throw-store.js";

const EYE_EVENTS = ["entitySpawn", "entityMoved", "entityGone"] as const;

// The reflex that claims the body while the search's throws are held starts within 5 server ticks, not when the open answers.
for (const rate of [20, 10]) {
  for (const ending of ["return", "resume"] as const) {
    test(`a reflex claim at 0.1 s while the search's throws are held for 3 s starts within 5 server ticks, and the request ${ending === "return" ? "ends" : "resumes"} after it (${rate} tps)`, async () => {
      using data = makeData();
      const clock = createFakeClock({ mode: "mocked" });
      using _installed = clock.install();
      const f = fixture(clock, [], { ender_eye: 2 }, rate);
      using flights = new StrongholdEyeFlights(f.bot);
      const navigation = {
        cancel: () => {},
        navigate: async () => ({ status: "completed", elapsedMs: 1 }),
      } as unknown as NavigationRuntime;
      const action = createLocateStrongholdAction(f.bot, navigation, data, flights);
      const added = listenersAddedSince(f.bot);
      const runner = new ActionRunner({ clock });
      const hold = holdBotDataRuns(data, readThrowsOp);
      const pending = runner.run(action, action.parse({ search_id: "trip" }));
      await clock.advance(100);
      assert.ok(hold.calls >= 1, "the throws are held before the claim");
      const claimedAt = f.harness.server.gameTime;
      const started = { at: null as number | null };
      const claim = runner.claim("hunger_reflex", "food handoff", async () => {
        started.at = f.harness.server.gameTime;
        return {
          value: "ate",
          continuation: ending === "return" ? { kind: "return" as const, reason: null } : { kind: "resume" as const },
        };
      });
      assert.equal(claim.kind, "claimed");
      await clock.advance(3_000);
      assert.ok(started.at !== null, "the reflex starts while the throws are still held");
      assert.ok(started.at - claimedAt <= 5, `the reflex starts ${started.at - claimedAt} server ticks after its claim, not within 5`);
      if (claim.kind === "claimed") assert.equal(await clock.settle(claim.outcome, 100), "ate");
      hold.release();
      await hold.committed;
      await clock.settle(pending, 15_000);

      assert.equal(runner.status().busy, false);
      if (ending === "return") assert.equal(f.activations(), 0, "no eye is thrown by the cut search");
      for (const event of EYE_EVENTS) assert.equal(added(event), 0, `no ${event} listener is left by the search`);
      assert.equal(clock.pendingGlobalTimers(), 0, "no timer is left by the search");
    });
  }
}

test("a cancel while the observed eye's write is held answers at once, with no second eye", async () => {
  using data = makeData();
  const clock = createFakeClock({ mode: "mocked" });
  using _installed = clock.install();
  const f = fixture(clock, [], { ender_eye: 2 });
  using flights = new StrongholdEyeFlights(f.bot);
  const navigation = { navigate: async () => ({ status: "completed", elapsedMs: 1 }) } as unknown as NavigationRuntime;
  const action = createLocateStrongholdAction(f.bot, navigation, data, flights);
  const added = listenersAddedSince(f.bot);
  const hold = holdBotDataRuns(data, observeThrowOp);
  const cut = new AbortController();
  const running = action.begin(action.parse({ search_id: "trip" }), new AbortController().signal, () => {})({ signal: cut.signal });
  const answered = watch(running);
  await clock.advance(10); // the eye is thrown and its flight is in the air
  const entity = f.eye();
  entity.position = new Vec3(0, 74, -3);
  f.bot.emit("entityMoved", entity);
  f.harness.entities.remove(entity.id); // the flight is observed: its write is held
  await clock.advance(10);
  assert.equal(answered.over, false, "the settle waits on the held observation before the cancel");

  cut.abort("cut while the observation is held");
  await clock.advance(10);

  assert.equal(answered.over, true, "the cut locate does not wait for the held observation");
  assert.equal(f.activations(), 1, "only the eye already thrown: no second eye");
  await running.catch(() => undefined);
  hold.release();
  await hold.committed;
  for (const event of EYE_EVENTS) assert.equal(added(event), 0, `no ${event} listener is left after the flight`);
  assert.equal(clock.pendingGlobalTimers(), 0, "no timer is left after the cut");
});

test("a cancel while the resumed bearing is re-read answers at once, with no walk", async () => {
  using data = makeData();
  const clock = createFakeClock({ mode: "mocked" });
  using _installed = clock.install();
  const f = fixture(clock, [], { ender_eye: 2 });
  using flights = new StrongholdEyeFlights(f.bot);
  const navigation = { navigate: async () => ({ status: "completed", elapsedMs: 1 }) } as unknown as NavigationRuntime;
  // A flight of this search is in the air: the locate waits for it before it re-reads the store.
  const earlier = await StrongholdThrows.open(data, "Locator", "overworld", "trip");
  const added = listenersAddedSince(f.bot);
  flights.start(earlier);
  const entity = f.eye();
  const action = createLocateStrongholdAction(f.bot, navigation, data, flights);
  const cut = new AbortController();
  const running = action.begin(action.parse({ search_id: "trip" }), new AbortController().signal, () => {})({ signal: cut.signal });
  const answered = watch(running);
  await clock.advance(10);
  const hold = holdBotDataRuns(data, readThrowsOp);
  entity.position = new Vec3(0, 74, -3);
  f.bot.emit("entityMoved", entity);
  f.harness.entities.remove(entity.id); // the flight ends: the locate re-reads the store and its read is held
  await clock.advance(10);
  assert.equal(hold.calls, 1, "the locate's re-read of the store is the held one");
  assert.equal(answered.over, false, "the re-read is held before the cancel");

  cut.abort("cut while re-reading");
  await clock.advance(10);

  assert.equal(answered.over, true, "the cut locate does not wait for the held re-read");
  await running.catch(() => undefined);
  hold.release();
  await hold.committed;
  for (const event of EYE_EVENTS) assert.equal(added(event), 0, `no ${event} listener is left after the flight`);
  assert.equal(clock.pendingGlobalTimers(), 0, "no timer is left after the cut");
});
