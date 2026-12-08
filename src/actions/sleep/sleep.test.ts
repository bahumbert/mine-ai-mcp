import assert from "node:assert/strict";
import test from "node:test";
import { createNavigationRuntime, type NavigateOptions, type NavigationRuntime } from "../../navigation/index.js";
import { ActionRunner } from "../../session/action-runner.js";
import { armTimeout } from "../../utils/wall-timers.js";
import { createNavigateAction } from "../navigate/navigate.js";
import { Vec3 } from "vec3";
import { respawnPoint } from "../../runtime/respawn-point.js";
import { listenersAddedSince } from "../../test-support/fake-bot/listener-counts.js";
import { SERVER_ANSWER_TICKS, SERVER_CLOCK_STOPPED_MS, waitForServerTicks, waitForWorldAge } from "../../world/world-age.js";
import { executeRawAction } from "../raw-action/raw-action.js";
import { type FakeBotOptions, type FakeHarness, createFakeClock } from "../../test-support/fake-bot/index.js";
import { recordPlacementSent, startOwnPlacement } from "../../world/index.js";
import { setProtectedRegionsProvider } from "../../world/protected-regions.js";
import { parseSleepRequest, sleepOutcomes } from "./contract.js";
import { beginSleep, createSleepAction, executeSleep, formatSleepResult, type SentBed } from "./sleep.js";
import { ownBedAt } from "./own-beds.js";
import { DAY, type Facing, HEAD_OFFSETS, bedCells, fakeNavigation, noTakeBack, region, setBed, sleeper } from "./sleep-fixtures.test.js";

/** Bed blocks written to the server by a `block_place`: how many times the bot used a block. */
const blockUses = (harness: FakeHarness): number => harness.server.packets.filter((packet) => packet.name === "block_place").length;

/** Hold only the navigation boundary: the scenario proves movement; these cases control route exits. */
function bedWalk(h: FakeHarness, native: NavigationRuntime, ticks: readonly number[], bed = new Vec3(20, 64, 0)) {
  const requests: NavigateOptions[] = [];
  const exits: { age: number; ms: number }[] = [];
  let entering!: () => void;
  const entered = new Promise<void>(resolve => { entering = resolve; });
  const navigation: NavigationRuntime = { ...native, navigate: async (request) => {
    const index = requests.push(request) - 1;
    entering();
    const start = h.clock.now();
    using backstop = armTimeout(request.timeoutMs ?? Infinity);
    const signal = AbortSignal.any([backstop.signal, ...[request.signal, request.stopSignal].filter(s => s !== undefined)]);
    try {
      if (ticks[index] === -1) throw new Error("navigation threw");
      await waitForWorldAge(h.bot, ticks[index] ?? Infinity, { wallMs: Infinity, signal });
      h.bot.entity.position = bed.offset(-1, 0, 0);
      return { status: "completed", elapsedMs: h.clock.now() - start };
    } catch (cause) {
      if (ticks[index] === -1) throw cause;
      request.signal?.throwIfAborted();
      return { status: "stopped", reason: String(cause), elapsedMs: h.clock.now() - start };
    } finally { exits.push({ age: h.bot.time.age, ms: h.clock.now() - start }); }
  } };
  return { navigation, requests, exits, entered };
}

/** Assert cleanup, then run a real next go_to (the runtime's navigate action) from the remaining position. */
async function afterBedWalk(h: FakeHarness, native: NavigationRuntime, runner: ActionRunner, idleTimers: number) {
  assert.equal(h.clock.pendingGlobalTimers(), idleTimers, "the bed deadline left no global waiter");
  assert.equal(h.clock.pendingTimers(), 0, "the bed deadline left no fake wait");
  const target = h.bot.entity.position.floored().offset(-1, 0, 0);
  const next = await h.clock.settle(runner.run(createNavigateAction(h.bot, native), { x: target.x, y: target.y, z: target.z, range: 0 }), 5_000)
    .catch(async cause => { await h.clock.settle(native.close(), 5_000); throw cause; });
  assert.equal(next.result.status, "succeeded", JSON.stringify(next.result));
  assert.equal(native.active, false);
  // Only server age matters after the move: avoid simulating three minutes of idle movement per exit.
  h.bot.physicsEnabled = false;
  try { await h.clock.advance(150_000, 1_000); }
  finally { h.bot.physicsEnabled = true; }
  assert.equal(h.clock.pendingGlobalTimers(), idleTimers, "nothing fires past the retired deadline");
  assert.equal(h.clock.pendingTimers(), 0);
}

for (const ticksPerSecond of [20, 10]) {
  for (const exit of ["arrival", "long-arrival", "deadline", "rounded-deadline", "stopped", "stopped-near", "cancel", "death", "throw"] as const) {
    test(`bed walk ${exit} owns and retires its server deadline at ${ticksPerSecond} tps`, async () => {
      const bed = new Vec3(exit === "long-arrival" || exit === "rounded-deadline" ? 50 : exit === "stopped-near" ? 4 : 20, 64, 0);
      const h = sleeper({ server: { ticksPerSecond, timeOfDay: DAY }, simulatePhysics: true,
        cells: bedCells("white_bed", bed) });
      using _timers = h.clock.install();
      await using native = createNavigationRuntime(h.bot);
      const added = listenersAddedSince(h.bot);
      const idleTimers = h.clock.pendingGlobalTimers();
      const walk = bedWalk(h, native, [exit === "arrival" ? 40 : exit === "long-arrival" ? 640 : exit === "throw" ? -1 : Infinity], bed);
      const runner = new ActionRunner({ clock: h.clock });
      const age = h.bot.time.age;
      const pending = runner.run(createSleepAction(h.bot, walk.navigation), {});
      await h.clock.settle(walk.entered, 1_000);
      const request = walk.requests[0]!;
      // 20 straight blocks x 14.41 -> 289 ticks; the first real time packet beyond it is age +300.
      if (exit === "deadline" || exit === "rounded-deadline") {
        // 50 blocks x 14.41 -> 721 ticks: rounding down would end at 720 instead of 740.
        await h.clock.advance((exit === "deadline" ? 280 : 720) * 1_000 / ticksPerSecond);
        assert.equal(walk.exits.length, 0, "the route must survive the packet before its budget");
      }
      if (exit === "stopped" || exit === "stopped-near") h.server.stop();
      if (exit === "cancel") runner.cancelActive("cancel bed walk");
      if (exit === "death") {
        h.bot.once("death", () => { runner.cancelActive("bot died", { kind: "death" }); });
        h.combat.setHealth(0);
      }
      const output = await h.clock.settle(pending, 150_000);
      assert.equal(output.result.status, exit === "arrival" || exit === "long-arrival" ? "succeeded" : exit === "cancel" || exit === "death" ? "cancelled" : "failed");
      if (exit === "deadline") assert.equal(walk.exits[0]!.age - age, 300);
      if (exit === "rounded-deadline") assert.equal(walk.exits[0]!.age - age, 740);
      if (exit === "long-arrival") assert.equal(walk.exits[0]!.age - age, 640, "a moving server is allowed more than 30 wall seconds");
      if (exit === "stopped" || exit === "stopped-near") {
        assert.equal(h.bot.time.age, age);
        assert.equal(walk.exits[0]!.ms, exit === "stopped-near" ? 30_000 : 57_800, "5 tps backstop, with the original 30 s minimum");
        h.server.resume();
      }
      if (exit === "throw" && "error" in output.result) assert.match(output.result.error, /navigation threw/);
      assert.ok(request.stopSignal, "the walk owns a separate route deadline");
      assert.equal(request.signal?.aborted, exit === "cancel" || exit === "death", "a deadline never cancels the logical action");
      assert.equal(walk.exits.length, 1);
      if (exit === "death") await h.clock.settle(waitForServerTicks(h.bot, 60), 7_000);
      await afterBedWalk(h, native, runner, idleTimers);
      for (const event of ["death", "respawn", "physicsTick", "time", "message"]) assert.equal(added(event), 0, event);
      assert.equal(walk.exits.length, 1, "the retired walk settles once");
    });
  }

  for (const cancelHeld of [false, true]) test(`bed walk reflex ${cancelHeld ? "cancel while held" : "resume with fresh budget"} at ${ticksPerSecond} tps`, async () => {
    const h = sleeper({ server: { ticksPerSecond, timeOfDay: DAY }, simulatePhysics: true,
      cells: bedCells("white_bed", new Vec3(20, 64, 0)) });
    using _timers = h.clock.install();
    await using native = createNavigationRuntime(h.bot);
    const added = listenersAddedSince(h.bot);
    const idleTimers = h.clock.pendingGlobalTimers();
    const walk = bedWalk(h, native, [Infinity, 280]);
    const runner = new ActionRunner({ clock: h.clock });
    const pending = runner.run(createSleepAction(h.bot, walk.navigation), {});
    await h.clock.settle(waitForServerTicks(h.bot, 40), 5_000);
    let holding!: () => void;
    const entered = new Promise<void>(resolve => { holding = resolve; });
    let released = false;
    const claim = runner.claim("hunger_reflex", "food handoff", async () => {
      holding();
      assert.equal(walk.exits.length, 1, "sleep releases its old walk before the reflex owns the body");
      assert.equal(h.clock.pendingGlobalTimers(), idleTimers, "no bed waiter survives the handoff");
      await waitForServerTicks(h.bot, 400);
      released = true;
      return { value: null, continuation: { kind: "resume" as const } };
    });
    assert.equal(claim.kind, "claimed");
    await h.clock.settle(entered, 1_000);
    if (cancelHeld) runner.cancelRequest(runner.request()!.id, "cancel while eating");
    if (claim.kind === "claimed") await h.clock.settle(claim.outcome, 45_000);
    assert.equal(released, true, "request cancellation leaves the reflex untouched");
    const output = await h.clock.settle(pending, 40_000);
    assert.equal(output.result.status, cancelHeld ? "cancelled" : "succeeded");
    assert.equal(walk.exits.length, cancelHeld ? 1 : 2);
    assert.ok(walk.requests[0]!.stopSignal, "even a cancelled held request retires its own deadline");
    if (!cancelHeld) assert.notEqual(walk.requests[0]!.stopSignal, walk.requests[1]!.stopSignal);
    await afterBedWalk(h, native, runner, idleTimers);
    for (const event of ["death", "respawn", "physicsTick", "time", "message"]) assert.equal(added(event), 0, event);
  });
}

for (const ticksPerSecond of [20, 10]) {
  test(`cancelled day bed replies cannot confirm another bed or resumed request at ${ticksPerSecond} tps`, async (t) => {
    // Without draining, 300 ms answers during the next look; 800 ms answers after its send (review R1, 2026-12-05).
    for (const lagMs of [300, 800]) for (const resume of [false, true]) {
      await t.test(`lag ${lagMs}, resumed ${resume}`, async () => {
      const h = sleeper({ server: { ticksPerSecond, timeOfDay: DAY }, lagMs, cells: bedCells("white_bed", new Vec3(1, 64, 0)) });
      using _timers = h.clock.install();
      const added = listenersAddedSince(h.bot);
      const timers = h.clock.pendingGlobalTimers();
      const controller = new AbortController();
      const attempt = beginSleep(h.bot, fakeNavigation, {}, () => undefined);
      const first = attempt({ signal: controller.signal });
      await h.clock.settle(waitForWorldAge(h.bot, 40, {
        wallMs: Infinity, stallMs: SERVER_CLOCK_STOPPED_MS, until: () => blockUses(h) === 1,
      }), 1_000);
      controller.abort(new Error("cancel first bed use"));
      await h.clock.settle(assert.rejects(first, /cancel first bed use/), 1_000);
      assert.equal(added("message"), 0);
      setBed(h, "red_bed", new Vec3(0, 64, 1), { facing: "south" });
      h.bot.entity.position = new Vec3(-0.5, 64, 0.5);
      h.world.setCell(new Vec3(0, 65, 1), "stone");
      h.world.setCell(new Vec3(0, 65, 2), "stone");
      const second = await h.clock.settle(resume ? attempt({}) : executeSleep(h.bot, fakeNavigation, {}), 10_000);
      assert.equal(second.sleep?.respawnSet, false, "an old acknowledgement must not confirm the refused next bed");
      assert.equal(respawnPoint(h.bot)?.kind === "bed", false);
      assert.deepEqual(h.server.respawnPoint, new Vec3(2.5, 64, 1.5), "only the first bed was accepted on the server");
      assert.equal(blockUses(h), 2);
      const next = await h.clock.settle(executeRawAction(h.bot, { operation: "look", target: null, yaw: 0, pitch: 0 }, {}), 1_000);
      assert.equal(next.status, "succeeded");
      await h.clock.advance(SERVER_CLOCK_STOPPED_MS + 1_000);
      assert.equal(respawnPoint(h.bot)?.kind === "bed", false);
      assert.equal(added("message"), 0);
      assert.equal(h.clock.pendingGlobalTimers(), timers);
      });
    }
    for (const exit of ["cancel", "stopped", "activation-pending"]) await t.test(`old-use drain ${exit}`, async () => {
      let activationStarted = false;
      const h = sleeper({ server: { ticksPerSecond, timeOfDay: DAY }, lagMs: 300, cells: bedCells("white_bed", new Vec3(1, 64, 0)),
        // A planted native non-settlement, not a server answer: an abandoned activation may never finish.
        ...(exit === "activation-pending" ? { overrides: { activateBlock: async () => { activationStarted = true; await new Promise<void>(() => undefined); } } } : {}),
      });
      using _timers = h.clock.install();
      const added = listenersAddedSince(h.bot);
      const firstController = new AbortController();
      const first = executeSleep(h.bot, fakeNavigation, {}, firstController.signal);
      await h.clock.settle(waitForWorldAge(h.bot, 40, {
        wallMs: Infinity, stallMs: SERVER_CLOCK_STOPPED_MS, until: () => blockUses(h) > 0 || activationStarted,
      }), 1_000);
      firstController.abort(new Error("first cancelled"));
      await h.clock.settle(assert.rejects(first, /first cancelled/), 1_000);
      if (exit === "stopped") h.server.stop();
      const controller = new AbortController();
      const second = executeSleep(h.bot, fakeNavigation, {}, controller.signal);
      if (exit === "cancel") {
        h.clock.after(0, () => controller.abort(new Error("cancel draining old use")));
        await h.clock.settle(assert.rejects(second, /cancel draining old use/), 1_000);
      } else assert.equal((await h.clock.settle(second, SERVER_CLOCK_STOPPED_MS + 1_000)).sleep?.respawnSet, false);
      assert.equal(blockUses(h), exit === "activation-pending" ? 0 : 1, "draining never sends another use");
      assert.equal(added("message"), 0);
      assert.equal(h.clock.pendingGlobalTimers(), 0);
      if (exit === "stopped") h.server.resume();
      assert.equal((await h.clock.settle(executeRawAction(h.bot, { operation: "look", target: null, yaw: 0, pitch: 0 }, {}), 1_000)).status, "succeeded");
      await h.clock.advance(SERVER_CLOCK_STOPPED_MS + 1_000);
      assert.equal(added("message"), 0);
      assert.equal(h.clock.pendingGlobalTimers(), 0);
    });
  });
}

for (const ticksPerSecond of [20, 10]) {
  for (const exit of ["confirmed", "silent", "refused", "cancelled", "stopped", "late", "repeated"] as const) {
    test(`day bed ${exit} waits for the server and cleans up at ${ticksPerSecond} tps`, async () => {
      const h = sleeper({ server: { ticksPerSecond, timeOfDay: DAY }, lagMs: exit === "late" ? 45 * 1_000 / ticksPerSecond : 300,
        cells: { ...bedCells("white_bed", new Vec3(1, 64, 0)), ...(exit === "refused" ? { "1,65,0": "stone", "2,65,0": "stone" } : {}) },
        ...(exit === "silent" ? { overrides: { activateBlock: async () => undefined } } : {}),
      });
      using _timers = h.clock.install();
      h.bot.spawnPoint = new Vec3(40, 64, 40);
      assert.equal(respawnPoint(h.bot)?.kind, "world_spawn");
      if (exit === "repeated") await h.clock.settle(executeSleep(h.bot, fakeNavigation, {}), 10_000);
      const serverRespawn = h.server.respawnPoint;
      const added = listenersAddedSince(h.bot);
      const controller = new AbortController();
      const globalTimers = h.clock.pendingGlobalTimers();
      const age = h.bot.time.age;
      let answered = false;
      const execution = executeSleep(h.bot, fakeNavigation, {}, controller.signal).then(result => { answered = true; return result; });
      await h.clock.settle(waitForWorldAge(h.bot, 40, {
        wallMs: Number.POSITIVE_INFINITY, stallMs: SERVER_CLOCK_STOPPED_MS, until: () => blockUses(h) > 0 || exit === "silent",
      }), 1_000);
      assert.equal(answered, false, "activateBlock returning does not confirm a respawn");
      if (exit === "cancelled") controller.abort(new Error("cancel day bed wait"));
      if (exit === "stopped") h.server.stop();
      if (exit === "cancelled") await h.clock.settle(assert.rejects(execution, /cancel day bed wait/), 1_000);
      else {
        const result = await h.clock.settle(execution, SERVER_CLOCK_STOPPED_MS + 1_000);
        assert.equal(result.sleep?.respawnSet, exit === "confirmed" || exit === "repeated");
        if (exit === "repeated") {
          // The server sends `set_spawn` only when the spawn changes; the repeated use answers `no_sleep` alone (contract `bed-day-respawn`).
          assert.equal(result.status, "succeeded", JSON.stringify(result));
          assert.match(result.sleep?.observation ?? "", /already/i);
          assert.doesNotMatch(result.sleep?.observation ?? "", /not confirmed/i);
          assert.deepEqual(h.server.respawnPoint, serverRespawn, "the repeated use changes nothing on the server");
        } else if (exit !== "confirmed") assert.match(result.sleep?.observation ?? "", /not confirmed.*sleep again/i);
      }
      const knowsBed = exit === "confirmed" || exit === "repeated";
      assert.equal(respawnPoint(h.bot)?.kind === "bed", knowsBed);
      if (exit === "confirmed") {
        assert.deepEqual(respawnPoint(h.bot), { kind: "bed", dimension: "overworld", x: 1, y: 64, z: 0, distance: 1 });
        assert.deepEqual(h.server.respawnPoint, new Vec3(2.5, 64, 1.5), "the server also keeps the bed spawn");
      }
      if (exit === "silent" || exit === "refused") assert.equal(h.bot.time.age - age, 40, "no answer expires at the world-age bound");
      if (exit === "stopped") assert.equal(h.bot.time.age, age, "wall backstop works while server age stands still");
      assert.equal(added("message"), 0);
      assert.equal(h.clock.pendingGlobalTimers(), globalTimers);
      if (exit === "stopped") h.server.resume();
      const next = await h.clock.settle(executeRawAction(h.bot, { operation: "look", target: null, yaw: 0, pitch: 0 }, {}), 1_000);
      assert.equal(next.status, "succeeded", "the next body action runs");
      await h.clock.advance(SERVER_CLOCK_STOPPED_MS + 1_000);
      assert.equal(respawnPoint(h.bot)?.kind === "bed", knowsBed, "late answers cannot record a retired use");
      assert.equal(added("message"), 0);
      assert.equal(h.clock.pendingGlobalTimers(), globalTimers);
    });
  }
}

/**
 * A day use of the bed that the bot's record already names: the server answers only `no_sleep`, and the call succeeds without a second record.
 * Unmeasured on the real server (the contract check `bed-day-respawn` uses the foot half of one bed only): a use at the head half, a use after a night
 * slept in the bed, and a spawn changing between two beds; the fake answers them from `answerDayBedUse` (the same stand-up point from either half).
 */
for (const ticksPerSecond of [20, 10]) {
  const settleUse = (h: FakeHarness) => h.clock.settle(executeSleep(h.bot, fakeNavigation, {}), 60_000);
  const bed1Foot = new Vec3(1, 64, 0);
  const bed2Foot = new Vec3(1, 64, 5);
  const bed2Stand = new Vec3(2.5, 64, 6.5); // `standUpPoint` of bed 2 (head 2,64,5; facing east)

  test(`the respawn is already the bed: success, nothing recorded again, at ${ticksPerSecond} tps`, async () => {
    for (const row of [
      { name: "slept at night, used by day where she stands", head: false },
      { name: "recorded at the foot, used at the head half", head: true },
    ]) {
      const h = sleeper({ server: { ticksPerSecond, timeOfDay: 15_000 }, cells: bedCells("red_bed", bed1Foot) });
      using _timers = h.clock.install();
      const night = await settleUse(h);
      assert.deepEqual(night.sleep?.bedPosition, { x: 1, y: 64, z: 0 }, `${row.name}: the night sleep recorded the foot half`);
      assert.equal(night.sleep?.morning, true, `${row.name}: ${JSON.stringify(night)}`);
      const serverRespawn = h.server.respawnPoint;
      await h.clock.advance(1_000); // the bed is freed one server tick after the wake (contract `bed-wake-occupied`): a use before that finds it occupied
      if (row.head) h.bot.entity.position = new Vec3(3.5, 64, 0.5); // the head half (2,64,0) is now the nearest bed block
      const day = await settleUse(h);
      assert.deepEqual(day.sleep?.bedPosition, row.head ? { x: 2, y: 64, z: 0 } : { x: 1, y: 64, z: 0 }, row.name);
      assert.equal(day.status, "succeeded", `${row.name}: ${JSON.stringify(day)}`);
      assert.equal(day.sleep?.respawnSet, true, row.name);
      assert.match(day.sleep?.observation ?? "", /already/i, row.name);
      assert.doesNotMatch(day.sleep?.observation ?? "", /not confirmed/i, row.name);
      assert.deepEqual(h.server.respawnPoint, serverRespawn, `${row.name}: the use changed nothing on the server`);
    }
  });

  test(`each day use after an already waits only for its answer, never a drain of an old use at ${ticksPerSecond} tps`, async () => {
    const h = sleeper({ server: { ticksPerSecond, timeOfDay: DAY }, lagMs: 300, cells: bedCells("white_bed", bed1Foot) });
    using _timers = h.clock.install();
    for (const use of [1, 2, 3, 4]) {
      const age = h.bot.time.age;
      const result = await settleUse(h);
      assert.equal(result.sleep?.respawnSet, true, `use ${use}: ${JSON.stringify(result)}`);
      assert.ok(h.bot.time.age - age < SERVER_ANSWER_TICKS, `use ${use} took ${h.bot.time.age - age} server ticks: a drain adds ${SERVER_ANSWER_TICKS}`);
    }
  });

  test(`repeated but obstructed: the refusal is not \`no_sleep\`, so the call still fails at ${ticksPerSecond} tps`, async () => {
    const h = sleeper({ server: { ticksPerSecond, timeOfDay: DAY }, cells: bedCells("white_bed", bed1Foot) });
    using _timers = h.clock.install();
    assert.equal((await settleUse(h)).sleep?.respawnSet, true, "the first use records the bed");
    h.world.setCell(new Vec3(1, 65, 0), "stone");
    h.world.setCell(new Vec3(2, 65, 0), "stone");
    const result = await settleUse(h);
    assert.equal(result.status, "failed", JSON.stringify(result));
    assert.equal(result.sleep?.respawnSet, false);
    assert.match(result.sleep?.observation ?? "", /BED_RESPAWN_REJECTED/);
  });

  test(`a use at a bed that is not the recorded one: only a changed spawn confirms it, at ${ticksPerSecond} tps`, async () => {
    for (const row of [
      { name: "the spawn changes: set_spawn", serverHoldsBed2: false, bed1Gone: false, confirmed: true },
      { name: "the server already holds bed 2: no_sleep alone", serverHoldsBed2: true, bed1Gone: false, confirmed: false },
      // A broken record cell and an unloaded one (`blockAt` answers null) take the same branch of `recordedRespawnIsBed`.
      { name: "the recorded bed is gone: no_sleep alone", serverHoldsBed2: true, bed1Gone: true, confirmed: false },
    ]) {
      const h = sleeper({ server: { ticksPerSecond, timeOfDay: DAY }, cells: { ...bedCells("white_bed", bed1Foot), ...bedCells("red_bed", bed2Foot) } });
      using _timers = h.clock.install();
      assert.equal((await settleUse(h)).sleep?.respawnSet, true, `${row.name}: record at bed 1`);
      if (row.bed1Gone) for (const cell of [bed1Foot, new Vec3(2, 64, 0)]) h.world.setCell(cell, "air");
      if (row.serverHoldsBed2) h.server.setRespawnPoint(bed2Stand);
      h.bot.entity.position = new Vec3(0.5, 64, 5.5);
      const result = await settleUse(h);
      assert.equal(result.status, row.confirmed ? "succeeded" : "failed", `${row.name}: ${JSON.stringify(result)}`);
      assert.equal(result.sleep?.respawnSet, row.confirmed, row.name);
      if (row.confirmed) assert.equal(result.sleep?.observation, sleepOutcomes.daytimeRespawnSet(DAY), `${row.name}: a changed spawn is not already`);
      else assert.match(result.sleep?.observation ?? "", /not confirmed.*sleep again/i, row.name);
      assert.deepEqual(h.server.respawnPoint, bed2Stand, row.name);
    }
  });
}

test("finds the bed in the diagonal section missed during the run 12 underground return", async () => {
  const bedPos = new Vec3(80, 66, 135);
  const h = sleeper({ position: { x: 71.51, y: 38, z: 144.49 }, cells: bedCells("white_bed", bedPos) });
  using _installed = h.clock.install();
  const navigation = {
    ...fakeNavigation,
    navigate: async () => {
      h.bot.entity.position = bedPos.offset(-1, 0, 0);
      return { status: "completed", elapsedMs: 0 };
    },
  } as NavigationRuntime;

  const result = await h.clock.settle(executeSleep(h.bot, navigation, {}), 60_000);
  assert.equal(result.status, "succeeded", JSON.stringify(result));
  assert.deepEqual(result.sleep?.bedPosition, { x: 80, y: 66, z: 135 });
});

test("parses sleep requests with zero arguments and rejects unknown keys", () => {
  assert.deepEqual(parseSleepRequest({}), {});
  assert.deepEqual(parseSleepRequest(undefined), {});
  assert.throws(() => parseSleepRequest({ unexpected: 123 }));
});

test("refuses to sleep in the Nether or the End to avoid explosions", async () => {
  const h = sleeper({ dimension: "the_nether" });
  using _installed = h.clock.install();
  const result = await h.clock.settle(executeSleep(h.bot, fakeNavigation, {}), 1_000);

  assert.equal(result.status, "failed");
  if (result.status === "failed") {
    assert.equal(result.error, sleepOutcomes.dimensionUnsafe);
  }
});

test("refuses if no bed is nearby and none is in inventory, advising wool and wood", async () => {
  const h = sleeper();
  using _installed = h.clock.install();
  const result = await h.clock.settle(executeSleep(h.bot, fakeNavigation, {}), 10_000);

  assert.equal(result.status, "failed");
  if (result.status === "failed") {
    assert.equal(result.error, sleepOutcomes.noBedFound);
  }
});

test("skips occupied beds and chooses an unoccupied one", async () => {
  // The taken bed lies west of the free one, so the nearest-first scan meets its halves, then the free bed's foot at 3,64,0.
  const h = sleeper({
    server: { timeOfDay: 15_000 },
    cells: { ...bedCells("red_bed", new Vec3(2, 64, 0), { facing: "west", occupied: true }), ...bedCells("blue_bed", new Vec3(3, 64, 0)) },
  });
  using _installed = h.clock.install();

  const result = await h.clock.settle(executeSleep(h.bot, fakeNavigation, {}), 60_000);

  assert.equal(result.status, "succeeded");
  assert.deepEqual(result.sleep?.bedPosition, { x: 3, y: 64, z: 0 });
  assert.equal(result.sleep?.morning, true);
});

test("sets respawn point during daytime when night sleep is unavailable", async () => {
  const bedPos = new Vec3(2, 64, 0);
  const h = sleeper({ server: { timeOfDay: DAY }, cells: bedCells("white_bed", bedPos) });
  using _installed = h.clock.install();

  const result = await h.clock.settle(executeSleep(h.bot, fakeNavigation, {}), 10_000);

  assert.equal(result.status, "succeeded");
  assert.equal(blockUses(h), 1, "the bed was used: the server's block_place");
  assert.equal(result.sleep?.respawnSet, true);
  assert.equal(result.sleep?.morning, false);
  assert.equal(result.sleep?.asleep, false);
  assert.equal(result.sleep?.timeOfDay, 6000);
  assert.equal(result.sleep?.ticksUntilNight, 6542);
  assert.equal(result.sleep?.minutesUntilNight, 6542 / 20 / 60);
  assert.equal(result.sleep?.observation, sleepOutcomes.daytimeRespawnSet(6000));
  assert.equal(result.sleep?.warning, "No bed remains in inventory; the white_bed at 2,64,0 stays where it is.");
  const markdown = formatSleepResult(result);
  assert.match(markdown, /Respawn point set at the bed/);
  assert.match(markdown, /Respawn set: true/);
  assert.match(markdown, /Ticks until night: 6542/);
  assert.match(markdown, /Time until night at 20 ticks\/second: 5\.45 minutes/);
  assert.match(markdown, /Bed: `2, 64, 0`/);
  assert.match(markdown, /Bed reminder/);
  assert.doesNotMatch(markdown, /collect_block/, "the reminder names no collect_block request: the take-back is the action's own");
});

test("does not warn when another bed remains in inventory", async () => {
  const h = sleeper({ server: { timeOfDay: DAY }, carried: { cyan_bed: 1 }, cells: bedCells("white_bed", new Vec3(1, 64, 0)) });
  using _installed = h.clock.install();

  const result = await h.clock.settle(executeSleep(h.bot, fakeNavigation, {}), 10_000);

  assert.equal(result.status, "succeeded");
  assert.equal(result.sleep?.warning, undefined);
  assert.doesNotMatch(formatSleepResult(result), /Bed reminder/);
});

test("does not claim a daytime respawn point when activation is rejected", async () => {
  const h = sleeper({
    server: { timeOfDay: DAY },
    cells: bedCells("white_bed", new Vec3(2, 64, 0)),
    overrides: { activateBlock: async () => { throw new Error("server refused interaction"); } },
  });
  using _installed = h.clock.install();

  const result = await h.clock.settle(executeSleep(h.bot, fakeNavigation, {}), 10_000);

  assert.equal(result.status, "failed");
  assert.equal(result.sleep?.respawnSet, false);
  if (result.status === "failed") {
    assert.equal(result.error, sleepOutcomes.respawnRejected("server refused interaction"));
  }
});

test("sleeps through the night and wakes up in the morning", async () => {
  const h = sleeper({
    server: { timeOfDay: 15_000 },
    // Bob is awake, so the server keeps the night: the morning comes by an operator's time set at the test's tick.
    players: { Alice: { sleeping: true }, Bob: { sleeping: false }, Carol: {} },
    cells: bedCells("red_bed", new Vec3(2, 64, 0)),
  });
  using _installed = h.clock.install();

  const execution = executeSleep(h.bot, fakeNavigation, {});
  await h.clock.advance(2_000);
  assert.equal(h.bot.isSleeping, true);
  h.server.setDayTime(24_000);
  const result = await h.clock.settle(execution, 30_000);

  assert.equal(result.status, "succeeded");
  assert.equal(result.sleep?.morning, true);
  assert.equal(result.sleep?.timeOfDay, 0);
  assert.equal(result.sleep?.respawnSet, true);
  assert.equal(result.sleep?.observation, sleepOutcomes.sleptMorning);
  assert.deepEqual(result.sleep?.otherPlayers, [
    { username: "Alice", sleepState: "sleeping" },
    { username: "Bob", sleepState: "awake" },
    { username: "Carol", sleepState: "unknown" },
  ]);
  const markdown = formatSleepResult(result);
  assert.match(markdown, /Alice: sleeping/);
  assert.match(markdown, /Bob: awake/);
  assert.match(markdown, /Carol: sleep state unknown/);
});

test("reports an observed nearby hostile instead of Mineflayer's generic sleep timeout", async () => {
  const h = sleeper({
    cells: bedCells("white_bed", new Vec3(2, 64, 0)),
    entities: { 17: { name: "zombie", position: new Vec3(4.5, 64, 1) } },
  });
  using _installed = h.clock.install();

  const result = await h.clock.settle(executeSleep(h.bot, fakeNavigation, {}), 10_000);

  assert.equal(result.status, "failed");
  assert.equal(blockUses(h), 0, "no sleep was tried");
  if (result.status === "failed") {
    assert.match(result.error, /^\[BED_HOSTILES_NEARBY\]/);
    assert.match(result.error, /zombie \(2\.69 blocks\)/);
    assert.equal(result.sleep?.nearbyHostiles?.[0]?.name, "zombie");
  }
  assert.match(formatSleepResult(result), /Nearby hostile mobs/);
  assert.match(formatSleepResult(result), /`4, 64, 1`/);
});

/**
 * A bot carrying one bed that places it on the stone at y 63 inside its own protected region (a site the gate allows, spec
 * D2); `placements` counts how many beds were put down. `extra` sets the server's options (a tick rate) or the world's cells.
 */
function bedPlacingBot(clock = createFakeClock({ mode: "mocked" }), walksOff = true, extra: { server?: FakeBotOptions["server"]; cells?: FakeBotOptions["cells"] } = {}) {
  const state = { placedAt: null as Vec3 | null, facing: "east" as Facing, placements: 0 };
  // The bot ends up eight blocks from the bed it places (placement walked it off), so every sleep has a route to take.
  const h = sleeper({ clock, cells: extra.cells, server: { timeOfDay: 15_000, startAge: 24_000, ...extra.server }, carried: { cyan_bed: 1 } });
  // The bot's own region covers the floor it places on and the walk-off cell; a bed beyond it is outside every safe zone.
  region(h, { x: -12, y: 55, z: -12 }, { x: 12, y: 75, z: 12 });
  // The fake server puts the bed whole, facing as she looks, and takes it from the stack (contract check `place-block-with-options`);
  // the test notes where and how, once the server has answered the click, and walks the bot off.
  h.server.onPacket("block_place", (data) => {
    const { location } = data as { location: Vec3 };
    // The use of a bed (to sleep in it) is a `block_place` too; only a click on any other block places the carried bed.
    if (h.bot.isABed(h.bot.blockAt(location)!)) return;
    h.server.answer(() => {
      state.placedAt = location.offset(0, 1, 0);
      state.placements += 1;
      state.facing = h.bot.blockAt(state.placedAt)!.getProperties().facing as Facing;
      if (walksOff) h.bot.entity.position = state.placedAt.offset(8, 0, 0);
    });
  });
  return { h, state };
}

test("places a carried bed and sleeps in it when no bed is around", async () => {
  const { h } = bedPlacingBot(undefined, false);
  using _installed = h.clock.install();

  const result = await h.clock.settle(executeSleep(h.bot, fakeNavigation, {}, undefined, undefined, noTakeBack), 60_000);

  assert.equal(result.status, "succeeded");
  assert.equal(result.sleep?.placedBed, true);
  assert.equal(result.sleep?.morning, true);
  assert.notEqual(ownBedAt(h.bot, result.sleep!.bedPosition!, "cyan_bed"), null, "the placed bed is remembered by its cell");
  assert.match(result.sleep?.warning ?? "", /^No bed remains in inventory; the cyan_bed at -?\d+,\d+,-?\d+ stays where it is\.$/);
});

/** A navigation that walks to the placed bed; given an owner, its first route is the one a reflex aborts. */
function walkToPlacedBed(h: FakeHarness, state: { placedAt: Vec3 | null }, owner?: AbortController): NavigationRuntime {
  let routes = 0;
  return {
    navigate: async () => {
      routes += 1;
      if (owner && routes === 1) { owner.abort(new Error("hunger reflex")); throw owner.signal.reason; }
      h.bot.entity.position = state.placedAt!.offset(-1, 0, 0);
      return { status: "completed", elapsedMs: 0 };
    },
  } as unknown as NavigationRuntime;
}

/** One request's attempts: `begin` once, then an executor call per attempt with its own signal, each run on the clock. */
function sleepAttempts(h: FakeHarness, navigation: NavigationRuntime) {
  const run = beginSleep(h.bot, navigation, {}, () => {});
  return (signal?: AbortSignal) => h.clock.settle(run({ signal }), 60_000);
}

test("a sleep cut off on the way to the bed it placed sleeps in that bed next time, without placing another", async () => {
  const { h, state } = bedPlacingBot();
  using _installed = h.clock.install();
  const owner = new AbortController();
  const attempt = sleepAttempts(h, walkToPlacedBed(h, state, owner));

  await assert.rejects(attempt(owner.signal), /hunger reflex/);
  const result = await attempt(new AbortController().signal);

  assert.equal(result.status, "succeeded");
  assert.equal(state.placements, 1);
  assert.equal(result.sleep?.placedBed, true);
  assert.equal(result.sleep?.morning, true);
});

/** The bot's next bed placement lands on the server, then the attempt is aborted before the bot learns of it. */
function abortAfterPlacement(h: FakeHarness, owner: AbortController, reason: string): { placeCalls: number } {
  const place = (h.bot as unknown as { _placeBlockWithOptions: (...args: unknown[]) => Promise<void> })._placeBlockWithOptions;
  const counter = { placeCalls: 0 };
  Object.assign(h.bot, {
    _placeBlockWithOptions: async (...args: unknown[]) => {
      counter.placeCalls += 1;
      await place(...args);
      owner.abort(new Error(reason));
      throw owner.signal.reason;
    },
  });
  return counter;
}

test("a bed placed just before the abort is found again by the next attempt, not replaced from an empty inventory", async () => {
  const { h, state } = bedPlacingBot();
  using _installed = h.clock.install();
  const owner = new AbortController();
  const placed = abortAfterPlacement(h, owner, "fall reflex");
  const attempt = sleepAttempts(h, walkToPlacedBed(h, state));

  await assert.rejects(attempt(owner.signal), /fall reflex/);
  const result = await attempt(new AbortController().signal);

  assert.equal(placed.placeCalls, 1);
  assert.equal(result.status, "succeeded");
  assert.equal(result.sleep?.placedBed, true);
  assert.notEqual(ownBedAt(h.bot, state.placedAt!, "cyan_bed"), null, "the bed placed before the abort is remembered");
});

test("a bed that was taken between attempts is reported missing, and no second bed is placed", async () => {
  const { h, state } = bedPlacingBot();
  using _installed = h.clock.install(); // the placement was sent a moment ago: "gone" is the answer once the world age moved 40 ticks
  const owner = new AbortController();
  const navigation = walkToPlacedBed(h, state, owner);
  const attempt = sleepAttempts(h, navigation);

  await assert.rejects(attempt(owner.signal), /hunger reflex/);
  for (const cell of [state.placedAt!, state.placedAt!.plus(HEAD_OFFSETS[state.facing])]) h.world.setCell(cell, "air");
  const result = await attempt(new AbortController().signal);

  assert.equal(result.status, "failed");
  assert.equal(state.placements, 1);
  if (result.status === "failed") assert.equal(result.error, sleepOutcomes.noBedFound);
});

test("a second call after a sleep that finished returns its success without sleeping again", async () => {
  const h = sleeper({ server: { timeOfDay: 15_000 }, cells: bedCells("red_bed", new Vec3(2, 64, 0)) });
  using _installed = h.clock.install();
  let sleeps = 0;
  const sleep = h.bot.sleep;
  h.bot.sleep = async (...args: Parameters<typeof sleep>) => { sleeps += 1; await sleep(...args); };
  const attempt = sleepAttempts(h, fakeNavigation);

  const first = await attempt();
  const second = await attempt();

  assert.equal(first.status, "succeeded");
  assert.deepEqual(second, first);
  assert.equal(sleeps, 1);
});

test("a bed another player now occupies is not ours: the free bed found instead is not reported as placed", async () => {
  const { h, state } = bedPlacingBot();
  using _installed = h.clock.install();
  const owner = new AbortController();
  let walksTo: Vec3 | null = null; // where a route ends; the first route is the one the reflex aborts
  let routes = 0;
  const navigation = {
    navigate: async () => {
      routes += 1;
      if (routes === 1) { owner.abort(new Error("hunger reflex")); throw owner.signal.reason; }
      h.bot.entity.position = walksTo!.offset(-1, 0, 0);
      return { status: "completed", elapsedMs: 0 };
    },
  } as unknown as NavigationRuntime;
  const attempt = sleepAttempts(h, navigation);

  await assert.rejects(attempt(owner.signal), /hunger reflex/);
  // Our bed is taken by someone else; another free bed stands nearby.
  setBed(h, "cyan_bed", state.placedAt!, { facing: state.facing, occupied: true });
  const otherBed = state.placedAt!.offset(4, 0, 0);
  // Its head lies away from the bot (which stands east of both beds), so the scan meets the foot first: the position asserted below.
  setBed(h, "cyan_bed", otherBed, { facing: "west" });
  walksTo = otherBed;
  const result = await attempt(new AbortController().signal);

  assert.equal(state.placements, 1);
  assert.deepEqual(result.sleep?.bedPosition, { x: otherBed.x, y: otherBed.y, z: otherBed.z });
  assert.equal(result.sleep?.placedBed, false, "the bed slept in is not the one this request put down");
});

test("a bed a reflex set down in the footprint before the send is not ours", async () => {
  // Where the request's bed would go: learned from a complete run on an identical world.
  const dry = bedPlacingBot();
  {
    using _dryInstalled = dry.h.clock.install();
    await dry.h.clock.settle(executeSleep(dry.h.bot, walkToPlacedBed(dry.h, dry.state), {}, undefined, undefined, noTakeBack), 60_000);
  }
  const footprint = dry.state.placedAt!;
  const footprintFacing = dry.state.facing;

  const { h, state } = bedPlacingBot();
  using _installed = h.clock.install();
  const owner = new AbortController();
  h.bot.look = async () => {
    owner.abort(new Error("hunger reflex")); // during the look: nothing was sent
    owner.signal.throwIfAborted();
  };
  const attempt = sleepAttempts(h, walkToPlacedBed(h, state));
  await assert.rejects(attempt(owner.signal), /hunger reflex/);
  assert.equal(state.placements, 0);

  // The reflex sets a bed down in that very footprint (the world now shows one), and the resume goes to sleep.
  state.placedAt = footprint;
  setBed(h, "cyan_bed", footprint, { facing: footprintFacing });
  h.bot.look = async () => undefined;
  const result = await attempt(new AbortController().signal);

  assert.equal(state.placements, 0, "the free bed found is used; this request placed none");
  assert.equal(result.sleep?.placedBed, false, "the reflex's bed is not reported as the one this request put down");
  assert.equal(ownBedAt(h.bot, footprint, "cyan_bed"), null, "the reflex's bed is not remembered as ours");
});

test("the bed this request placed, in a chunk that is no longer loaded, fails naming the cell and places no second bed", async () => {
  const { h, state } = bedPlacingBot();
  using _installed = h.clock.install();
  const owner = new AbortController();
  const attempt = sleepAttempts(h, walkToPlacedBed(h, state, owner));
  await assert.rejects(attempt(owner.signal), /hunger reflex/);
  const placedAt = state.placedAt!;
  for (const cell of [placedAt, placedAt.plus(HEAD_OFFSETS[state.facing])]) h.world.setCell(cell, "void");

  const result = await attempt(new AbortController().signal);

  assert.equal(result.status, "failed");
  if (result.status === "failed") assert.match(result.error, /BED_NOT_LOADED.*go back near it/su);
  assert.equal(state.placements, 1);
});

test("two sleep requests on two bots keep their own beds", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _installed = clock.install();
  const requests = [bedPlacingBot(clock), bedPlacingBot(clock)];
  const owners = requests.map(() => new AbortController());
  const attempts = requests.map(({ h, state }, index) => sleepAttempts(h, walkToPlacedBed(h, state, owners[index])));
  await Promise.all(attempts.map((attempt, index) => assert.rejects(attempt(owners[index]!.signal), /hunger reflex/)));

  const results = await Promise.all(attempts.map((attempt) => attempt(new AbortController().signal)));

  assert.deepEqual(results.map((result) => result.status), ["succeeded", "succeeded"]);
  assert.deepEqual(requests.map(({ state }) => state.placements), [1, 1]);
  assert.deepEqual(results.map((result) => result.sleep?.placedBed), [true, true]);
});

/** The foot of a bed whose head lies at `head` facing `facing`: the head is one block toward the facing from the foot. */
function bedFoot(head: Vec3, facing: Facing): Vec3 {
  return head.minus(HEAD_OFFSETS[facing]);
}

/** A navigation that finds no route and counts the routes asked for: a bed it is sent to is out of reach. */
function noRouteNavigation() {
  const routes = { count: 0 };
  const navigation = {
    navigate: async () => {
      routes.count += 1;
      return { status: "stopped", reason: "no route", elapsedMs: 0 };
    },
  } as unknown as NavigationRuntime;
  return { navigation, routes };
}

/** One night sleep of a bot carrying a bed, with the given free beds (by foot, facing east unless said). */
async function sleepWithCarriedBed(beds: readonly { foot: Vec3; facing?: Facing }[], server: FakeBotOptions["server"] = {}) {
  const { h, state } = bedPlacingBot(undefined, false, { server });
  using _installed = h.clock.install();
  for (const bed of beds) setBed(h, "white_bed", bed.foot, { facing: bed.facing ?? "east" });
  const nav = noRouteNavigation();
  const result = await h.clock.settle(executeSleep(h.bot, nav.navigation, {}, undefined, undefined, noTakeBack), 60_000);
  return { h, state, result, routes: nav.routes.count };
}

type CarriedBedRun = Awaited<ReturnType<typeof sleepWithCarriedBed>>;

/** The carried bed was put down where the bot stands and slept in: one placement, and no route walked. */
function assertPlacedAndSlept(run: { result: Awaited<ReturnType<typeof executeSleep>>; state: { placements: number }; routes: number }, why: string): void {
  assert.equal(run.result.status, "succeeded", `${why}: ${JSON.stringify(run.result)}`);
  assert.equal(run.result.sleep?.placedBed, true, why);
  assert.equal(run.state.placements, 1, why);
  assert.equal(run.routes, 0, `${why}: no route walked`);
}

/** The free bed was slept in, at one of `cells`: nothing placed, and no route walked. */
function assertUsedBed(run: CarriedBedRun, cells: Vec3[], why: string): void {
  assert.equal(run.result.status, "succeeded", `${why}: ${JSON.stringify(run.result)}`);
  assert.equal(run.result.sleep?.placedBed, false, why);
  assert.equal(run.state.placements, 0, why);
  assert.equal(run.routes, 0, `${why}: no route walked`);
  const bed = run.result.sleep?.bedPosition;
  assert.ok(cells.some((cell) => bed && cell.x === bed.x && cell.y === bed.y && cell.z === bed.z), `${why}: bed ${JSON.stringify(bed)}`);
}

test("a carried bed is placed where the bot stands, not after a walk to a free bed 20 blocks off, at 20 and 10 tps", async () => {
  for (const ticksPerSecond of [20, 10]) {
    assertPlacedAndSlept(await sleepWithCarriedBed([{ foot: new Vec3(20, 20, 0) }], { ticksPerSecond }), `free bed at 20,20,0, ${ticksPerSecond} tps`);
  }
});

test("a carried bed refused for want of flat ground fails with its prefix and a call-again hint, no route, and the next call places it", async () => {
  const cells: Record<string, string> = {};
  for (let x = -5; x <= 5; x += 1) for (let z = -5; z <= 5; z += 1) for (const y of [64, 65, 66]) cells[`${x},${y},${z}`] = "stone";
  delete cells["0,64,0"];
  delete cells["0,65,0"];
  const { h, state } = bedPlacingBot(undefined, false, { cells });
  using _installed = h.clock.install();
  setBed(h, "white_bed", new Vec3(20, 20, 0));
  const nav = noRouteNavigation();

  const refused = await h.clock.settle(executeSleep(h.bot, nav.navigation, {}), 60_000);

  assert.equal(refused.status, "failed");
  if (refused.status === "failed") {
    assert.ok(refused.error.startsWith("[BED_PLACEMENT_FAILED] No nearby supported 2-block flat ground"), refused.error);
    assert.ok(refused.error.includes("call sleep again"), refused.error);
  }
  assert.equal(nav.routes.count, 0, "no route walked to the far bed");
  assert.equal(state.placements, 0);
  for (const [key] of Object.entries(cells)) h.world.setCell(new Vec3(...(key.split(",").map(Number) as [number, number, number])), "air");

  const placed = await h.clock.settle(executeSleep(h.bot, nav.navigation, {}, undefined, undefined, noTakeBack), 60_000);
  assertPlacedAndSlept({ result: placed, state, routes: nav.routes.count }, "the next call, after the ground is clear");
});

// STOPGAP (code-changes.md, fake answers only measured answers): the fake accepts a bed use at x/z offset 2 and the diagonal
// row (2 up, foot 4.12 away), which no contract check measured. It waits for a bed-use reach contract check; these rows prove
// the runtime's ranking, not server acceptance.
test("a free bed whose head lies within 2 blocks of the bot in x and z is used, not replaced by the carried bed", async () => {
  const used: [Vec3, Facing][] = [
    [new Vec3(2, 64, 0), "east"],
    [new Vec3(0, 64, 2), "south"],
    [new Vec3(-2, 64, 1), "west"],
    [new Vec3(1, 64, -2), "north"],
    // The two tight edges of Mineflayer's click box: the head is reached first in the scan.
    [new Vec3(-2, 64, 0), "south"],
    [new Vec3(0, 64, -2), "east"],
    // A diagonal head 2 off in x and z and 2 up (foot 4.12 from the bot): used with no route walked.
    [new Vec3(-2, 66, -2), "east"],
  ];
  for (const [head, facing] of used) {
    const foot = bedFoot(head, facing);
    assertUsedBed(await sleepWithCarriedBed([{ foot, facing }]), [foot, head], `head ${head.toArray()} facing ${facing}`);
  }
});

test("a free bed whose head lies 3 blocks from the bot in x or z is not used: the carried bed is placed", async () => {
  const own: [Vec3, Facing][] = [
    [new Vec3(3, 64, 0), "east"],
    [new Vec3(-3, 64, 0), "west"],
    [new Vec3(0, 64, 3), "south"],
    [new Vec3(0, 64, -3), "north"],
  ];
  for (const [head, facing] of own) {
    assertPlacedAndSlept(await sleepWithCarriedBed([{ foot: bedFoot(head, facing), facing }]), `head ${head.toArray()} facing ${facing}`);
  }
});

// STOPGAP (code-changes.md): the y 62 and y 66 rows (bot 2 below or above the head, measured only 2.0 above, 3/3) and the
// bot-below rows reach the fake's bed use unmeasured, and the fake's buried-bed geometry is not the measured scene. It waits
// for a bed-use reach contract check; these rows prove the runtime's ranking, not server acceptance.
test("a free bed whose head lies 2 blocks above or below the bot is used in each facing, and 3 is not", async () => {
  const facings: Facing[] = ["east", "west", "north", "south"];
  for (const facing of facings) {
    for (const y of [66, 62]) {
      const head = new Vec3(0, y, 0);
      const foot = bedFoot(head, facing);
      assertUsedBed(await sleepWithCarriedBed([{ foot, facing }]), [foot, head], `head ${y} facing ${facing}`);
    }
    for (const y of [67, 61]) {
      const head = new Vec3(0, y, 0);
      assertPlacedAndSlept(await sleepWithCarriedBed([{ foot: bedFoot(head, facing), facing }]), `head ${y} facing ${facing}`);
    }
  }
});

test("the bot's height is read unfloored: at y 66.5, 2.5 above a free bed's head, the bed is not usable, so the carried bed is placed", async () => {
  // Stone at y 65 gives the own bed footing beside the test bed; the cells straight over the bed stay air.
  const cells: Record<string, string> = {};
  for (let x = -4; x <= 4; x += 1) for (let z = -4; z <= 4; z += 1) if (!(z === 0 && (x === -1 || x === 0))) cells[`${x},65,${z}`] = "stone";
  const { h, state } = bedPlacingBot(undefined, false, { cells });
  using _installed = h.clock.install();
  h.bot.entity.position = new Vec3(0, 66.5, 0);
  setBed(h, "white_bed", new Vec3(-1, 64, 0), { facing: "east" });
  const nav = noRouteNavigation();

  const result = await h.clock.settle(executeSleep(h.bot, nav.navigation, {}, undefined, undefined, noTakeBack), 60_000);

  assertPlacedAndSlept({ result, state, routes: nav.routes.count }, "bot at y 66.5, free bed head at 0,64,0");
});

test("a resumed sleep walks to its own bed when the head is in reach but the foot cannot be clicked (bot 5.26 from the foot)", async () => {
  // The own placement recorded [foot, head]; a resumed sleep takes the foot first, and bed.js asks canDigBlock of it.
  const foot = new Vec3(-3, 62, -2);
  const h = sleeper({ position: { x: 0.9, y: 64, z: 0.9 }, cells: bedCells("white_bed", foot) });
  using _installed = h.clock.install();
  const own: SentBed = Object.assign(startOwnPlacement(), { item: "white_bed", carriedAtSend: 1 });
  recordPlacementSent(own, [foot, foot.offset(1, 0, 0)], h.bot.time.age);
  let routes = 0;
  const navigation = {
    navigate: async () => {
      routes += 1;
      h.bot.entity.position = new Vec3(-3.5, 62, -1.5);
      return { status: "completed", elapsedMs: 0 };
    },
  } as unknown as NavigationRuntime;

  const result = await h.clock.settle(executeSleep(h.bot, navigation, {}, undefined, own, noTakeBack), 60_000);

  assert.equal(result.status, "succeeded", JSON.stringify(result));
  assert.equal(result.sleep?.placedBed, true);
  assert.equal(routes, 1, "one route to the own foot");
});

test("a carried bed refused inside another owner's region fails as no safe zone, and no route walks to a farther free bed", async () => {
  const { h, state } = bedPlacingBot(undefined, false);
  using _installed = h.clock.install();
  setProtectedRegionsProvider(h.bot, () => [
    { regionId: 5, dimension: "overworld", owner: "Tom", label: "Tom's yard", min: { x: -10, y: 60, z: -10 }, max: { x: 10, y: 70, z: 10 } },
  ]);
  setBed(h, "white_bed", new Vec3(20, 20, 0));
  const nav = noRouteNavigation();

  const result = await h.clock.settle(executeSleep(h.bot, nav.navigation, {}), 60_000);

  assert.equal(result.status, "failed");
  if (result.status === "failed") assert.match(result.error, /^\[BED_NO_SAFE_ZONE\] /, result.error);
  assert.equal(nav.routes.count, 0, "no route walked to the far bed");
  assert.equal(state.placements, 0);
});

/** One night sleep of a bot carrying a bed, standing at `position`, with one free bed at `foot`. */
async function sleepFromAt(position: Vec3, foot: Vec3, facing: Facing): Promise<CarriedBedRun> {
  const { h, state } = bedPlacingBot(undefined, false);
  using _installed = h.clock.install();
  h.bot.entity.position = position;
  setBed(h, "white_bed", foot, { facing });
  const nav = noRouteNavigation();
  const result = await h.clock.settle(executeSleep(h.bot, nav.navigation, {}, undefined, undefined, noTakeBack), 60_000);
  return { h, state, result, routes: nav.routes.count };
}

test("the bot's x and z are read floored: at (0.9, 64, 0.9) a head 2 blocks off in x or z is used, and the own bed is kept for 3", async () => {
  // Unfloored, head x -2 is 2.9 away: only the floored cell reads it as 2, so these used rows are what kills a float read.
  // The own rows (head 3 off) are the far boundary; a float read also places there.
  const used: [Vec3, Facing][] = [
    [new Vec3(-2, 64, 0), "east"],
    [new Vec3(0, 64, -2), "north"],
  ];
  for (const [head, facing] of used) {
    const foot = bedFoot(head, facing);
    assertUsedBed(await sleepFromAt(new Vec3(0.9, 64, 0.9), foot, facing), [foot, head], `head ${head.toArray()} facing ${facing}, bot at 0.9`);
  }
  const own: [Vec3, Facing][] = [
    [new Vec3(3, 64, 0), "east"],
    [new Vec3(0, 64, 3), "south"],
  ];
  for (const [head, facing] of own) {
    assertPlacedAndSlept(await sleepFromAt(new Vec3(0.9, 64, 0.9), bedFoot(head, facing), facing), `head ${head.toArray()} facing ${facing}, bot at 0.9`);
  }
});

test("with no bed carried, the nearest free bed out of reach is walked to once, and the error names its cell", async () => {
  const nav = noRouteNavigation();
  const h = sleeper({ cells: { ...bedCells("white_bed", new Vec3(12, 64, 0)), ...bedCells("white_bed", new Vec3(20, 64, 0)) } });
  using _installed = h.clock.install();

  const result = await h.clock.settle(executeSleep(h.bot, nav.navigation, {}), 60_000);

  assert.equal(result.status, "failed");
  assert.equal(nav.routes.count, 1);
  if (result.status === "failed") {
    assert.match(result.error, /\[BED_UNREACHABLE\] Could not navigate to bed at 12,64,0/);
    assert.match(result.error, /; the bed is 12\.0 blocks away at y 64/);
    assert.match(result.error, /call sleep again/);
  }
});

test("the bed this request placed is slept in before a free bed next to it that is in reach", async () => {
  const { h, state } = bedPlacingBot();
  using _installed = h.clock.install();
  const owner = new AbortController();
  abortAfterPlacement(h, owner, "fall reflex");
  const attempt = sleepAttempts(h, walkToPlacedBed(h, state));
  await assert.rejects(attempt(owner.signal), /fall reflex/);
  const placedAt = state.placedAt!;
  // A free bed in reach of the bot (which stands eight blocks east of its own bed) is loaded beside it.
  setBed(h, "white_bed", placedAt.offset(7, 0, 0), { facing: "west" });

  const result = await attempt(new AbortController().signal);

  assert.equal(result.status, "succeeded");
  assert.equal(state.placements, 1);
  assert.equal(result.sleep?.placedBed, true, "the bed slept in is the one this request placed");
  assert.deepEqual(result.sleep?.bedPosition, { x: placedAt.x, y: placedAt.y, z: placedAt.z });
});
