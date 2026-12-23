import assert from "node:assert/strict";
import { setImmediate, setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import type { Bot } from "mineflayer";
import { plugin as toolPlugin } from "mineflayer-tool";
import { scenarioDefinitionSchema } from "mine-labs";
import { Vec3 } from "vec3";
import { createFakeBot, createFakeClock, itemOf, listenersAddedSince, type FakeClock } from "../../src/test-support/fake-bot/index.ts";
import { createServer } from "node:net";
import type { AddressInfo } from "node:net";
import type { NodeClientSession } from "mine-labs/client";
import { heightHint } from "../../src/world/height-hints.ts";
import { closeScenarioBot, createScenarioBot, prepareScenarioBot } from "./scenario-bot.ts";

const FEET = new Vec3(0, 0, 0);

interface SlotOptions {
  readonly mainhand?: string;
  /** A mocked clock the test installs after `fixture` returns (its `await delay(0)` runs on real timers). */
  readonly clock?: FakeClock;
  /** The server's tick rate (the age of the world, not the client's 20 ticks a second). */
  readonly ticksPerSecond?: number;
}

/** The scenario's player at the origin, its column `"void"` until `terrain` loads it; `added` counts listeners beyond the idle bot's. */
async function fixture(terrain: "loaded" | "absent" = "loaded", options: SlotOptions = {}) {
  const { bot, world, clock, server, inventory } = createFakeBot({
    username: "Actor", position: FEET, food: 0, cells: terrain === "absent" ? { "0,0,0": "void" } : {},
    ...(options.clock && { clock: options.clock }),
    ...(options.ticksPerSecond && { server: { ticksPerSecond: options.ticksPerSecond } }),
  });
  // The tool plugin as the host loads it, which loads its pathfinder a tick later (`await delay(0)`): that plugin keeps a physics listener for good, so it is the idle bot's.
  bot.loadPlugin(toolPlugin);
  await delay(0);
  const added = listenersAddedSince(bot);
  const controller = new AbortController();
  const ready = Promise.withResolvers<void>();
  const arranged = Promise.withResolvers<void>();
  const session = {
    scenario: scenarioDefinitionSchema.parse({
      players: [{ name: "Actor", pos: [0, 0, 0], ...(options.mainhand && { equipment: { mainhand: options.mainhand } }) }],
      goal: { kind: "completion" },
    }),
    signal: controller.signal,
    ready: () => ready.resolve(),
    arranged: arranged.promise,
  };
  return { bot, world, clock, server, inventory, added, controller, ready, arranged, session };
}

/** Mineflayer takes the selected slot the server sends at login: the one the body's last trial left. */
async function joinedOnSlot(slot: number, terrain: "loaded" | "absent" = "loaded", options: SlotOptions = {}) {
  const harness = await fixture(terrain, options);
  harness.bot.setQuickBarSlot(slot);
  let reported = false;
  void harness.ready.promise.then(() => void (reported = true));
  return { ...harness, reported: () => reported };
}

/** Spawn and vitals, as the one packet of the server's join sends them. */
async function hearJoin(bot: Bot) {
  bot.emit("spawn");
  bot.emit("health");
  await setImmediate();
}

test("readiness observes vitals, accepts zero food, and ends physics control before execution", async () => {
  const { bot, world, added, session, ready, arranged } = await fixture("absent");
  const prepared = prepareScenarioBot(bot, session);
  bot.emit("spawn");
  await setImmediate();
  assert.equal(added("forcedMove"), 0, "arrangement must wait for an actual health packet");
  bot.emit("health");
  await ready.promise;
  bot.emit("forcedMove");
  arranged.resolve();
  await setImmediate();
  assert.equal(bot.physicsEnabled, false, "keep physics paused while terrain is absent");

  world.setCell(FEET, "air");
  await delay(60); // Let the 50 ms column observation see the loaded terrain.
  assert.equal(bot.physicsEnabled, true);
  for (let tick = 0; tick < 10; tick++) {
    bot.emit("physicsTick");
    await setImmediate();
  }
  await prepared;
  for (const event of ["spawn", "health", "forcedMove", "physicsTick"] as const) {
    assert.equal(added(event), 0, `${event} setup listener leaked`);
  }
  bot.emit("spawn");
  assert.equal(bot.physicsEnabled, true, "later spawns must not pause execution");
});

test("cancelling before spawn removes both startup waits and restores physics", async () => {
  const { bot, added, session, controller } = await fixture();
  const prepared = prepareScenarioBot(bot, session);
  const stopped = new Error("stop before spawn");
  controller.abort(stopped);
  await assert.rejects(prepared, (cause) => cause === stopped);
  assert.equal(bot.physicsEnabled, true);
  for (const event of ["spawn", "health", "error"] as const) assert.equal(added(event), 0);
});

test("cancellation interrupts both terrain and landing waits without another physics tick", async () => {
  for (const phase of ["terrain", "landing"]) {
    const { bot, added, session, ready, arranged, controller } = await fixture(phase === "terrain" ? "absent" : "loaded");
    bot.entity.onGround = false;
    const prepared = prepareScenarioBot(bot, session);
    bot.emit("spawn");
    bot.emit("health");
    await ready.promise;
    bot.emit("forcedMove");
    arranged.resolve();
    await setImmediate();
    assert.equal(bot.physicsEnabled, phase === "landing");
    controller.abort(new Error(`stop during ${phase}`));
    await assert.rejects(prepared);
    assert.equal(bot.physicsEnabled, true);
    assert.equal(added("physicsTick"), 0);
    assert.equal(added("forcedMove"), 0);
  }
});

test("a body that joined on slot 1 selects slot 0 and reports ready only after 40 server ticks", async () => {
  const { bot, session, clock, reported } = await joinedOnSlot(1);
  const prepared = prepareScenarioBot(bot, session);
  await hearJoin(bot);

  assert.equal(bot.quickBarSlot, 0, "the slot is selected before the player is reported ready");
  await clock.advance(1_000); // one time packet: 20 ticks
  await delay(60); // the wait looks at the age every 25 ms of wall clock
  assert.equal(reported(), false, "20 ticks do not show the server read the change: it sends no answer to it");
  await clock.advance(1_000);
  await delay(60);
  assert.equal(reported(), true);
  prepared.catch(() => undefined);
});

test("a body already on slot 0 is reported ready without waiting for a time packet", async () => {
  const { bot, session, reported } = await joinedOnSlot(0);
  const prepared = prepareScenarioBot(bot, session);
  await hearJoin(bot);
  await setImmediate();
  assert.equal(reported(), true);
  prepared.catch(() => undefined);
});

test("a slot change the server does not confirm in time fails the preparation", async () => {
  const { bot, session, server, reported } = await joinedOnSlot(1);
  server.stop(); // no time packet, so no tick is ever counted
  const prepared = prepareScenarioBot(bot, session, { slotChangeStallMs: 30 });
  prepared.catch(() => undefined);
  await hearJoin(bot);

  await assert.rejects(prepared, /slot 0 not confirmed by 40 server ticks: the world age stood still for 0\.03 s/);
  assert.equal(reported(), false, "never ready on a wrong slot");
  assert.equal(bot.physicsEnabled, true);
});

test("cancelling while the slot change is awaited ends the preparation with the cancel", async () => {
  const { bot, session, controller, reported } = await joinedOnSlot(1);
  const prepared = prepareScenarioBot(bot, session);
  await hearJoin(bot);
  const stopped = new Error("stop during the slot wait");
  controller.abort(stopped);
  await assert.rejects(prepared, (cause) => cause === stopped);
  assert.equal(reported(), false);
  assert.equal(bot.physicsEnabled, true);
});

test("a declared main hand is expected in slot 0, where the server fills it after the change", async () => {
  const { bot, session, clock, inventory, ready, arranged, reported } = await joinedOnSlot(1, "loaded", { mainhand: "stone" });
  const prepared = prepareScenarioBot(bot, session);
  await hearJoin(bot);
  await clock.advance(1_000);
  await clock.advance(1_000);
  await ready.promise;
  arranged.resolve();
  inventory.updateSlot(36, itemOf(bot.registry, "stone")); // the server's selected slot, which the change moved to 0
  bot.emit("forcedMove");
  await setImmediate();
  for (let tick = 0; tick < 10; tick++) {
    bot.emit("physicsTick");
    await setImmediate();
  }
  await prepared;
  assert.equal(reported(), true);
  assert.equal(bot.heldItem?.name, "stone");
});

test("a preparation stuck waiting for the arranged player fails inside the bound, naming the step and what the wait lacks", async () => {
  const { bot, session, ready, arranged } = await fixture();
  const prepared = prepareScenarioBot(bot, session, { arrangedWallMs: 80 });
  await hearJoin(bot);
  await ready.promise;
  arranged.resolve(); // Mine Labs says arranged; the player's position never arrives.

  await assert.rejects(prepared, /Bot 'Actor' was not prepared within 0\.08 s of the arrangement, stuck at 'arranged player': position update: never seen/u);
  assert.equal(bot.physicsEnabled, true);
});

test("a preparation stuck waiting to land fails inside the bound with the body's height, and leaves no listener behind", async () => {
  const { bot, session, ready, arranged, added } = await fixture();
  bot.entity.onGround = false;
  const prepared = prepareScenarioBot(bot, session, { arrangedWallMs: 80 });
  await hearJoin(bot);
  await ready.promise;
  bot.emit("forcedMove");
  arranged.resolve();

  await assert.rejects(prepared, /stuck at 'landing': onGround false, y -?\d/u); // No physics tick comes: only the wall clock can end it.
  for (const event of ["spawn", "health", "forcedMove", "physicsTick"] as const) assert.equal(added(event), 0, `${event} setup listener leaked`);
});

test("the bound starts when Mine Labs says arranged: an arrangement that takes longer than the bound is not a failure", async () => {
  const { bot, session, ready, arranged } = await fixture();
  const prepared = prepareScenarioBot(bot, session, { arrangedWallMs: 80 });
  await hearJoin(bot);
  await ready.promise;
  await delay(150); // Mine Labs is still arranging the world: it times that phase itself.
  bot.emit("forcedMove");
  arranged.resolve();
  await setImmediate();
  for (let tick = 0; tick < 10; tick++) {
    bot.emit("physicsTick");
    await setImmediate();
  }

  await prepared;
});

/**
 * Advances the mocked clock, then yields a real `setImmediate`, so the chain a server answer starts (its poll, the slot
 * step, arrangement, `ready`) and the outcome's own `then` have run before the asserts read them.
 */
async function advanced(clock: FakeClock, ms: number, stepMs?: number) {
  await clock.advance(ms, stepMs);
  await setImmediate();
}

/** Where the preparation stands: "pending", "ready", or the message it failed with. */
function outcomeOf(prepared: Promise<void>) {
  const outcome = { state: "pending" };
  prepared.then(() => { outcome.state = "ready"; }, (cause: Error) => { outcome.state = cause.message; });
  return outcome;
}

/**
 * Ends a preparation the test left pending, so its listeners and timers are released (T6). The abort ends the slot wait;
 * a preparation past it waits on `arranged`, which the abort does not reach, so `arranged` is rejected with the same reason.
 */
async function endPending(controller: AbortController, prepared: Promise<void>, arranged: PromiseWithResolvers<void>) {
  const reason = new Error("end of the check");
  controller.abort(reason);
  arranged.promise.catch(() => undefined); // handled here: a preparation that never reached `arranged` never awaits it
  arranged.reject(reason);
  await prepared.catch(() => undefined);
}

/**
 * Ends an off-cadence or on-cadence slot wait and checks it left nothing behind (T6): no listener added on the fake bot,
 * and no timer past the old deadline once the clock runs on.
 */
async function endSlotWait(
  clock: FakeClock,
  ended: { controller: AbortController; prepared: Promise<void>; arranged: PromiseWithResolvers<void> },
  added: (event: string) => number,
  baseline: number,
) {
  await endPending(ended.controller, ended.prepared, ended.arranged);
  for (const event of ["spawn", "health", "forcedMove", "physicsTick"]) assert.equal(added(event), 0, `${event} listener leaked`);
  await clock.advance(120_000);
  assert.equal(clock.pendingGlobalTimers(), baseline, "no timer left behind");
}

/**
 * The slot-change timing on a mocked clock at `ticksPerSecond`: the body joins on slot 1 at `joinAtMs` (the login time
 * packet of `resendTime` first, when `login` is "off-cadence"), and the test reads the age the server sends.
 */
async function slotWaitAt(ticksPerSecond: number, joinAtMs: number, login: "off-cadence" | "on-cadence") {
  const clock = createFakeClock({ mode: "mocked" });
  const harness = await joinedOnSlot(1, "loaded", { clock, ticksPerSecond });
  // The caller holds the install for its whole test (`using _timers = timers`): a helper's own `using` would give the
  // globals back when it returns, and the wait would run on real timers.
  const timers = clock.install();
  const baseline = clock.pendingGlobalTimers();
  const base = harness.server.gameTime;
  await clock.advance(joinAtMs, 100);
  const prepared = prepareScenarioBot(harness.bot, harness.session);
  const outcome = outcomeOf(prepared);
  // (unverified) stand-in: `resendTime` is the extra packet of a `/time set`, used here for a login age off the cadence;
  // the contract check that measures an off-cadence login age at 10 tps is still to write (test-writing T14).
  if (login === "off-cadence") harness.server.resendTime();
  await hearJoin(harness.bot);
  // A server answer resolves on a poll, and the chain behind it (wait, slot step, arrangement, `ready`) takes several
  // microtask hops that one `await` does not drain: each advance yields a real `setImmediate` before its asserts.
  const flushed = Object.assign(Object.create(clock) as FakeClock, {
    advance: async (ms: number, stepMs?: number) => {
      await clock.advance(ms, stepMs);
      await setImmediate();
    },
  });
  return { ...harness, clock: flushed, timers, base, baseline, prepared, outcome };
}

test("at 10 tps, a login age 4 ticks past the packet cadence is confirmed by the third packet", async () => {
  // Measured login ages at 10 tps: 392 -> 408, 428, 448 (.agent/reports/2026-12-19-paper-slot0-10tps-analysis.md): the packet that reaches entry + 40 is the third.
  const { bot, base, reported, clock, timers, outcome, prepared, controller, arranged, added, baseline } = await slotWaitAt(10, 400, "off-cadence");
  using _timers = timers;
  assert.equal(bot.time.age, base + 4, "the login age is 4 ticks past the cadence");
  await clock.advance(5_000, 100); // clock 5 400: the second packet (base + 40) is not the answer
  assert.deepEqual([bot.time.age, reported(), outcome.state], [base + 40, false, "pending"]);
  await clock.advance(700, 100); // clock 6 100: the third packet (base + 60)
  assert.deepEqual([bot.time.age, reported()], [base + 60, true]);
  await clock.advance(1_000, 100);
  assert.deepEqual([reported(), outcome.state], [true, "pending"], "nothing further is reported or rejected");
  await endSlotWait(clock, { controller, prepared, arranged }, added, baseline);
});

test("at 10 tps, the worst login age, 1 tick past the cadence, is confirmed 5.9 s after the join", async () => {
  const { bot, base, reported, clock, timers, outcome, prepared, controller, arranged, added, baseline } = await slotWaitAt(10, 100, "off-cadence");
  using _timers = timers;
  assert.equal(bot.time.age, base + 1);
  await clock.advance(5_800, 100); // clock 5 900: base + 40, the target is base + 41
  assert.deepEqual([bot.time.age, reported(), outcome.state], [base + 40, false, "pending"]);
  await clock.advance(200, 100); // clock 6 100
  assert.deepEqual([bot.time.age, reported()], [base + 60, true]);
  await endSlotWait(clock, { controller, prepared, arranged }, added, baseline);
});

test("at 10 tps, a login age on the packet cadence is confirmed by the second packet, 4.0 s after the join", async () => {
  const { bot, base, reported, clock, timers, outcome, prepared, controller, arranged, added, baseline } = await slotWaitAt(10, 0, "on-cadence");
  using _timers = timers;
  assert.equal(bot.time.age, base, "the login age is on the cadence");
  await clock.advance(3_900, 100); // clock 3 900
  assert.deepEqual([bot.time.age, reported(), outcome.state], [base + 20, false, "pending"]);
  await clock.advance(200, 100); // clock 4 100: the second packet, base + 40
  assert.deepEqual([bot.time.age, reported()], [base + 40, true]);
  await endSlotWait(clock, { controller, prepared, arranged }, added, baseline);
});

test("at 20 tps the same off-cadence start is confirmed within 3 s", async () => {
  const { bot, base, reported, clock, timers, outcome, prepared, controller, arranged, added, baseline } = await slotWaitAt(20, 200, "off-cadence");
  using _timers = timers;
  assert.equal(bot.time.age, base + 4);
  await clock.advance(2_700, 50); // clock 2 900
  assert.deepEqual([bot.time.age, reported(), outcome.state], [base + 40, false, "pending"]);
  await clock.advance(200, 50); // clock 3 100
  assert.deepEqual([bot.time.age, reported()], [base + 60, true]);
  await endSlotWait(clock, { controller, prepared, arranged }, added, baseline);
});

test("at 5 tps (stress, S2: recorded, never a gate) the same start is confirmed 11.2 s after the join", async () => {
  const { bot, base, reported, clock, timers, outcome, prepared, controller, arranged, added, baseline } = await slotWaitAt(5, 800, "off-cadence");
  using _timers = timers;
  assert.equal(bot.time.age, base + 4);
  await clock.advance(11_100, 200); // clock 11 900
  assert.deepEqual([bot.time.age, reported(), outcome.state], [base + 40, false, "pending"]);
  await clock.advance(200, 200); // clock 12 100
  assert.deepEqual([bot.time.age, reported()], [base + 60, true]);
  await endSlotWait(clock, { controller, prepared, arranged }, added, baseline);
});

test("a stopped server fails the slot wait at the stall bound, 20 s, and never reports ready on a wrong slot", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  const { bot, session, server, reported, added } = await joinedOnSlot(1, "loaded", { clock, ticksPerSecond: 10 });
  using _timers = clock.install();
  const baseline = clock.pendingGlobalTimers();
  server.stop(); // the age stays at its login value: no packet comes
  const prepared = prepareScenarioBot(bot, session);
  const outcome = outcomeOf(prepared);
  await hearJoin(bot);

  await advanced(clock, 19_900, 100);
  assert.deepEqual([reported(), outcome.state], [false, "pending"], "still waiting at 19 900 ms");
  await advanced(clock, 200, 100); // clock 20 100: the stall bound has passed
  assert.match(outcome.state, /slot 0 not confirmed by 40 server ticks: the world age stood still for 20 s/);
  assert.deepEqual([reported(), bot.physicsEnabled], [false, true], "never ready on a wrong slot; physics back on");
  await advanced(clock, 1_000, 100);
  assert.equal(reported(), false, "nothing further is reported");
  for (const event of ["spawn", "health", "physicsTick"] as const) assert.equal(added(event), 0, `${event} listener leaked`);
  await clock.advance(120_000);
  assert.equal(clock.pendingGlobalTimers(), baseline, "no timer left behind");
});

test("the scenario's own bot keeps the height a map_chunk packet gives after its creation, as the product's bot does", async () => {
  // A socket that accepts and says nothing: the bot is created and connecting, no Minecraft server runs (port from the system, T8).
  const idle = createServer((socket) => { socket.on("error", () => {}); });
  await new Promise<void>((done) => idle.listen(0, "127.0.0.1", done));
  const session = { host: "127.0.0.1", port: (idle.address() as AddressInfo).port, username: "Actor", version: "1.21.4", signal: new AbortController().signal, log: () => {}, chat: () => {} } as unknown as NodeClientSession;
  const bot = createScenarioBot(session);
  try {
    Object.assign(bot, { game: { minY: -64 } }); // what the join packet gives; the bot has none before it
    const words = Array.from({ length: 37 }, () => [16810048, 537921540]);
    assert.equal(heightHint(bot)(0, 0), null, "no packet yet");
    bot._client.emit("map_chunk", { x: 0, z: 0, heightmaps: { type: "compound", value: { WORLD_SURFACE: { type: "longArray", value: words } } } });
    assert.equal(heightHint(bot)(0, 0), -60, "the hint of the packet: a surface read answers its column");
  } finally {
    closeScenarioBot(bot);
    await new Promise<void>((done) => idle.close(() => done()));
  }
});
