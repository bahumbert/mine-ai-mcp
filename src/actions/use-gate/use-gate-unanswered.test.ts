/**
 * `use_gate` while an earlier use of the gate has no answer yet (plan 2026-12-22-level6-e-fixes Task T1, review 2026-12-22-p4-level6-e s2 F1): a use
 * toggles, so a second one sent meanwhile turns the gate back. Calls go through the real action and the real navigation runtime on the shared fake bot,
 * whose gate answers are contract check `gate-open-shut`'s, late by `setLag`.
 * Stopgap: a use whose answer is lost is one the fake answers after `LOST_MS`, past everything a test waits; it waits for a contract check of a gate
 * use the server never answers.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { createMovements, createNavigationRuntime, nearGoal } from "../../navigation/index.js";
import { ActionRunner } from "../../session/action-runner.js";
import { createFakeBot, createFakeClock, listenersAddedSince } from "../../test-support/fake-bot/index.js";
import { createNavigateAction } from "../navigate/navigate.js";
import type { UseGateResult } from "./contract.js";
import { createUseGateAction, useGate } from "./use-gate.js";

const RATES = [20, 10] as const;
const GATE = { x: 2, y: 64, z: 0 };
/** A second gate three blocks south, within reach of the bot's start. */
const OTHER = { x: 2, y: 64, z: 2 };
const gateCell = (open: boolean) => ({ name: "oak_fence_gate", properties: { facing: "east", open, powered: false, in_wall: false } } as const);
const LOST_MS = 600_000;
/** `serverPacedWallMs(40)` as a literal (T10): the longest a call may wait on a clock that stands still. */
const HOLD_WALL_MS = 9_000;
const SETTLE_MS = 120_000;

/** A wall across the whole way with the gate its one gap (the other gate walled up too): a walk to the east side goes through the gate or not at all. */
const WALL = Object.fromEntries(
  Array.from({ length: 25 }, (_, index) => index - 12).filter((z) => z !== 0).flatMap((z) => [64, 65, 66].map((y) => [`2,${y},${z}`, "stone"])),
);

/**
 * The bot west of a shut or open gate in a fence line, the other gate open, the real navigator. `timePacketYet` false: no world age is known.
 * `walled`: the wall in place of the fence line.
 */
function gateYard(tps: number, open = true, timePacketYet = true, walled = false) {
  const clock = createFakeClock({ mode: "mocked" });
  const installed = clock.install();
  const h = createFakeBot({
    clock, position: new Vec3(0.5, 64, 0.5), groundY: 63, simulatePhysics: true, server: { ticksPerSecond: tps, timePacketYet },
    cells: { "2,64,0": gateCell(open), "2,64,2": gateCell(true), "2,64,1": "oak_fence", "2,64,-1": "oak_fence", ...(walled ? WALL : {}) },
  });
  const navigation = createNavigationRuntime(h.bot);
  const added = listenersAddedSince(h.bot._client);
  const runner = new ActionRunner();
  const start = async (asked: boolean, signal?: AbortSignal): Promise<UseGateResult> =>
    (await runner.run(createUseGateAction(h.bot, navigation), { ...GATE, open: asked }, signal)).result as UseGateResult;
  const uses = () => h.server.packets.filter(({ name }) => name === "block_place").length;
  const advance = (ticks: number) => clock.advance((ticks * 1_000) / tps);
  /** Let the call's look and packet go out. */
  const untilSent = async (count: number) => {
    for (let step = 0; step < 100 && uses() < count; step += 1) await clock.advance(50);
    assert.equal(uses(), count, "the use packet was not written");
  };
  return {
    h, clock, navigation, start, uses, advance, untilSent,
    open: (cell = GATE) => h.bot.blockAt(new Vec3(cell.x, cell.y, cell.z))!.getProperties().open,
    run: (asked: boolean, signal?: AbortSignal) => clock.settle(start(asked, signal), SETTLE_MS),
    /** A call cancelled on the tick its use is written. */
    async cut(asked: boolean): Promise<UseGateResult> {
      const cancel = new AbortController();
      const count = uses() + 1;
      const call = start(asked, cancel.signal);
      await untilSent(count);
      cancel.abort(new Error("reflex takeover"));
      return await clock.settle(call, SETTLE_MS);
    },
    /** The next use only is never answered. */
    loseNextAnswer(): void {
      h.server.setLag(LOST_MS);
      const off = h.server.onPacket("block_place", () => { h.server.setLag(0); off(); });
    },
    /** The gates of each `keepLeftOpen` call from here on, in order; the navigator still keeps them. */
    handOvers(): unknown[] {
      const calls: unknown[] = [];
      const keep = navigation.keepLeftOpen;
      Object.assign(navigation, { keepLeftOpen: (gates: Parameters<typeof keep>[0]) => { calls.push(gates); return keep(gates); } });
      return calls;
    },
    async walk(x: number): Promise<void> {
      const walked = await clock.settle(runner.run(createNavigateAction(h.bot, navigation), { x, y: 64, z: 0, range: 0, dig: false, scaffold: false }), SETTLE_MS);
      assert.equal(walked.result.status, "succeeded", JSON.stringify(walked.result));
    },
    // T6: every test ends with no listener of the server's block packets and no timer left.
    async [Symbol.asyncDispose]() {
      try {
        for (const event of ["block_change", "multi_block_change"]) assert.equal(added(event), 0, `${event} listeners left`);
        await navigation[Symbol.asyncDispose]();
        assert.equal(clock.pendingGlobalTimers(), 0, "timers left");
      } finally {
        installed[Symbol.dispose]();
      }
    },
  };
}

const UNKNOWN = /^\[GATE_STATE_UNKNOWN\]/u;
const receiptOf = (result: UseGateResult) => ({ status: result.status, open: result.open, changed: result.changed });
const errorOf = (result: UseGateResult) => ("error" in result ? result.error : "");

for (const tps of RATES) {
  const at = `at ${tps} tps`;

  for (const lagMs of [300, 1_000]) {
    for (const delayMs of [0, 50, 100, 200]) {
      test(`a shut cut after its packet, lag ${lagMs} ms, a second one ${delayMs} ms later: the gate ends shut with one use ${at}`, async () => {
        await using y = gateYard(tps);
        y.h.server.setLag(lagMs);
        assert.equal((await y.cut(false)).status, "cancelled");
        await y.clock.advance(delayMs);
        const second = await y.run(false);
        y.h.server.setLag(0);
        await y.advance(200);
        assert.equal(second.status, "succeeded", JSON.stringify(second));
        assert.equal(y.open(), false, "a shut that says succeeded leaves the gate shut");
        assert.equal(y.uses(), 1);
      });
    }
  }

  test(`the first use is never answered: the second call holds past the deadline, sends one use and the gate is shut ${at}`, async () => {
    await using y = gateYard(tps);
    const sentAt: number[] = [];
    y.h.server.onPacket("block_place", () => sentAt.push(y.h.server.gameTime));
    y.loseNextAnswer();
    assert.match(errorOf(await y.run(false)), UNKNOWN);
    const handedAt = y.h.server.gameTime;
    const second = await y.run(false);
    assert.deepEqual(receiptOf(second), { status: "succeeded", open: false, changed: true });
    assert.equal(y.uses(), 2);
    assert.ok(sentAt[1]! - handedAt >= 40, `the second use went ${sentAt[1]! - handedAt} server ticks after the hand-over`);
    assert.equal(y.open(), false);
  });

  test(`a server that stops after the first use: the next calls send nothing and end unknown inside ${HOLD_WALL_MS} ms ${at}`, async () => {
    await using y = gateYard(tps);
    const off = y.h.server.onPacket("block_place", () => { y.h.server.stop(); off(); });
    assert.match(errorOf(await y.run(false)), UNKNOWN);
    const calls = y.handOvers();
    for (const call of ["second", "third"]) {
      const from = y.clock.now();
      const result = await y.run(false);
      assert.deepEqual(receiptOf(result), { status: "partial", open: null, changed: false }, call);
      assert.match(errorOf(result), UNKNOWN);
      assert.equal(y.uses(), 1, `the ${call} call sent a use to a stopped server`);
      assert.ok(y.clock.now() - from <= HOLD_WALL_MS + 100, `the ${call} call took ${y.clock.now() - from} ms`);
    }
    assert.deepEqual(calls, [], "a call that sent nothing handed a use over");
    y.h.server.resume();
    await y.advance(200);
    assert.equal(y.open(), false, "the late answer shut it");
    assert.deepEqual(receiptOf(await y.run(false)), { status: "succeeded", open: false, changed: false }, "the next call after the unknown ones");
    assert.equal(y.uses(), 1);
  });

  test(`a walk past the real-time backstop keeps a shut a stopped server still holds: the next shut sends nothing ${at}`, async () => {
    await using y = gateYard(tps);
    await y.advance(2 * tps);
    const off = y.h.server.onPacket("block_place", () => { y.h.server.stop(); off(); });
    await y.cut(false);
    await y.clock.advance(12_000);
    // Out of reach of the gate: the run takes the entry and hands it back.
    y.h.bot.entity.position.set(-8.5, 64, 0.5);
    await y.walk(-12);
    y.h.bot.entity.position.set(0.5, 64, 0.5);
    assert.match(errorOf(await y.run(false)), UNKNOWN);
    assert.equal(y.uses(), 1);
    y.h.server.resume();
    await y.advance(200);
    assert.equal(y.open(), false);
  });

  test(`with no world age known the real-time backstop keeps the use awaited: the second shut sends nothing ${at}`, async () => {
    await using y = gateYard(tps, true, false);
    y.h.server.setLag(1_000);
    await y.cut(false);
    assert.equal((await y.run(false)).status, "succeeded");
    assert.equal(y.uses(), 1);
  });

  test(`a use that turns up during the look is waited for ${at}`, async () => {
    await using y = gateYard(tps);
    let asks = 0;
    let released = false;
    const call = useGate(y.h.bot, { ...GATE, open: false }, {}, { awaitsUse: () => ++asks > 1 && !released });
    await y.advance(30);
    assert.equal(y.uses(), 0, "a use went out though one turned up under the look");
    released = true;
    assert.equal((await y.clock.settle(call, SETTLE_MS)).status, "succeeded");
    assert.equal(y.uses(), 1);
  });

  test(`a call that holds twice has one bound, from its first hold ${at}`, async () => {
    await using y = gateYard(tps);
    await y.advance(40);
    let awaited = true;
    const lookAt = y.h.bot.lookAt.bind(y.h.bot);
    // Another sender's use turns up under the look and is never answered.
    y.h.bot.lookAt = async (...args: Parameters<typeof lookAt>) => { await lookAt(...args); awaited = true; };
    const from = y.h.server.gameTime;
    const call = useGate(y.h.bot, { ...GATE, open: false }, {}, { awaitsUse: () => awaited });
    await y.advance(30);
    awaited = false;
    const result = await y.clock.settle(call, SETTLE_MS);
    assert.deepEqual(receiptOf(result), { status: "partial", open: null, changed: false });
    assert.equal(y.uses(), 0);
    assert.ok(y.h.server.gameTime - from <= 70, `the two holds took ${y.h.server.gameTime - from} server ticks`);
  });

  test(`an open asked while a shut is unanswered sends one use after the answer and stays open over the next walk, and a shut then sends one at once ${at}`, async () => {
    await using y = gateYard(tps);
    y.h.server.setLag(300);
    await y.cut(false);
    const opened = await y.run(true);
    assert.deepEqual(receiptOf(opened), { status: "succeeded", open: true, changed: true });
    assert.equal(y.uses(), 2);
    assert.equal(y.open(), true);
    y.h.server.setLag(0);
    await y.advance(100);
    await y.walk(-1);
    assert.equal(y.uses(), 2, "the walk shut a gate somebody asked to be open");
    assert.equal(y.open(), true);
    await y.walk(0);
    const from = y.h.server.gameTime;
    const shut = await y.run(false);
    assert.deepEqual(receiptOf(shut), { status: "succeeded", open: false, changed: true });
    assert.equal(y.uses(), 3);
    assert.ok(y.h.server.gameTime - from <= 20, `the shut waited ${y.h.server.gameTime - from} server ticks for a use already answered`);
  });

  test(`a run that took a closing gate and has not settled: use_gate sends nothing while it is awaited ${at}`, async () => {
    await using y = gateYard(tps);
    assert.equal(y.navigation.keepLeftOpen([{ ...GATE, unanswered: "closing" }]), 1);
    const walking = y.navigation.navigate({ goal: nearGoal({ x: -12, y: 64, z: 0 }, 0), movements: createMovements(y.h.bot) });
    await y.advance(2);
    const cancel = new AbortController();
    const call = useGate(y.h.bot, { ...GATE, open: false }, { signal: cancel.signal }, {
      awaitsUse: (cell) => y.navigation.awaitsUse(cell),
    });
    await y.advance(10);
    assert.equal(y.uses(), 0, "a use went out while the run's gate still waited for its answer");
    assert.equal(y.navigation.awaitsUse(GATE), true);
    cancel.abort(new Error("test over"));
    y.navigation.cancel("test over");
    await y.clock.settle(Promise.allSettled([call, walking]), SETTLE_MS);
  });

  test(`no use awaited: one use, the same packets and receipt as before ${at}`, async () => {
    await using y = gateYard(tps);
    const result = await y.run(false);
    assert.deepEqual(receiptOf(result), { status: "succeeded", open: false, changed: true });
    // The body taken (the item let go, the sneak released), the use, the arm: the four the code before the hold sent.
    // The `look` packets of the turn towards the gate are left out: main's fake sends the turn a tick at a time (`fake-bot-gates.test.ts` `USE_MS`).
    assert.deepEqual(y.h.server.packets.map(({ name }) => name).filter((name) => name !== "look"), ["block_dig", "entity_action", "block_place", "arm_animation"]);
  });

  for (const asked of [false, true]) {
    test(`a cancel during the hold of ${asked ? "an open" : "a shut"} ends cancelled with nothing sent and nothing handed over ${at}`, async () => {
      await using y = gateYard(tps);
      y.h.server.setLag(5_000);
      await y.cut(false);
      const calls = y.handOvers();
      const cancel = new AbortController();
      const held = y.start(asked, cancel.signal);
      await y.advance(10);
      cancel.abort(new Error("stop it"));
      const result = await y.clock.settle(held, SETTLE_MS);
      assert.deepEqual(receiptOf(result), { status: "cancelled", open: true, changed: false });
      assert.equal(errorOf(result), "stop it", "nothing was sent: no GATE_STATE_UNKNOWN");
      assert.equal(y.uses(), 1);
      assert.deepEqual(calls, []);
    });
  }

  // Plan 2026-12-22-gate-owed T2 (review 2026-12-22-p4-level6-e s11 F5): an opening with no answer is known to the navigator too.
  test(`an open cut after its packet, then a shut at once: the shut waits for the opening and the gate ends shut ${at}`, async () => {
    await using y = gateYard(tps, false);
    y.h.server.setLag(1_000);
    assert.equal((await y.cut(true)).status, "cancelled");
    const shut = await y.run(false);
    y.h.server.setLag(0);
    await y.advance(200);
    assert.deepEqual(receiptOf(shut), { status: "succeeded", open: false, changed: true });
    assert.equal(y.uses(), 2);
    assert.equal(y.open(), false, "a shut that says succeeded leaves the gate shut");
  });

  test(`an open cut after its packet, then a walk through the gate: the one use, and the gate stays open ${at}`, async () => {
    await using y = gateYard(tps, false, true, true);
    y.h.server.setLag(1_000);
    await y.cut(true);
    await y.walk(4);
    y.h.server.setLag(0);
    await y.advance(200);
    assert.equal(y.uses(), 1, "the walk used a gate whose opening was on its way, or shut a gate somebody asked to be open");
    assert.equal(y.open(), true);
  });

  test(`another gate's unanswered use, and one of another dimension, hold nothing ${at}`, async () => {
    await using y = gateYard(tps);
    assert.equal(y.navigation.keepLeftOpen([{ ...OTHER, unanswered: "closing" }]), 1);
    const from = y.h.server.gameTime;
    assert.equal((await y.run(false)).status, "succeeded");
    assert.equal(y.uses(), 1);
    assert.equal(y.navigation.keepLeftOpen([{ ...GATE, unanswered: "opening" }]), 1);
    y.h.bot.game.dimension = "the_nether";
    assert.equal((await y.run(true)).status, "succeeded");
    assert.equal(y.uses(), 2);
    assert.ok(y.h.server.gameTime - from <= 20, `held ${y.h.server.gameTime - from} server ticks`);
  });

  test(`the dimension changes during the hold: unknown, nothing sent ${at}`, async () => {
    await using y = gateYard(tps);
    y.h.server.setLag(5_000);
    await y.cut(false);
    const held = y.start(false);
    await y.advance(10);
    y.h.bot.game.dimension = "the_nether";
    const result = await y.clock.settle(held, SETTLE_MS);
    assert.deepEqual(receiptOf(result), { status: "partial", open: null, changed: false });
    assert.match(errorOf(result), UNKNOWN);
    assert.equal(y.uses(), 1);
  });

  for (const [asked, from, name, handed] of [
    [false, true, "shut is handed to the navigator once", { ...GATE, unanswered: "closing" }],
    [true, false, "opening is handed to the navigator once, owed no close", { ...GATE, unanswered: "opening", owed: false }],
  ] as const) {
    test(`an unanswered ${name} ${at}`, async () => {
      await using y = gateYard(tps, from);
      const calls = y.handOvers();
      y.loseNextAnswer();
      assert.match(errorOf(await y.run(asked)), UNKNOWN);
      assert.deepEqual(calls, [[handed]]);
    });
  }

  for (const [asked, name, end] of [
    [false, "a shut that ends unanswered", "lost"],
    [false, "a shut that is cancelled", "cut"],
    [true, "an open that ends unanswered", "lost"],
  ] as const) {
    test(`${name} in another dimension is not handed over ${at}`, async () => {
      await using y = gateYard(tps, !asked);
      y.h.server.setLag(LOST_MS);
      const off = y.h.server.onPacket("block_place", () => { y.h.bot.game.dimension = "the_nether"; off(); });
      const result = end === "lost" ? await y.run(asked) : await y.cut(asked);
      assert.match(errorOf(result), UNKNOWN);
      assert.equal(y.navigation.awaitsUse(GATE), false, "the gate of another dimension was kept where the bot is now");
      y.h.bot.game.dimension = "overworld";
      assert.equal(y.navigation.awaitsUse(GATE), false);
    });
  }

  test(`a shut handed over and answered in time gets no second use from the next walk ${at}`, async () => {
    await using y = gateYard(tps);
    y.h.server.setLag(1_000);
    await y.cut(false);
    await y.walk(-1);
    await y.advance(100);
    assert.equal(y.uses(), 1);
    assert.equal(y.open(), false);
  });

  test(`a shut handed over and never answered is shut by a walk only past the deadline ${at}`, async () => {
    await using y = gateYard(tps);
    y.loseNextAnswer();
    await y.cut(false);
    await y.walk(-1);
    assert.equal(y.uses(), 1, "the walk sent a use inside the deadline");
    await y.advance(100);
    await y.walk(0);
    assert.equal(y.uses(), 2);
    assert.equal(y.open(), false);
  });
}
