/**
 * `use_gate` on the shared fake bot (plan 2026-12-14-animal-farm-pen, task a5). The fake answers a use on a fence gate as contract check
 * `gate-open-shut` measured it (facts `animal-farm.md` "Pen and gate"): the block update comes 0 or 1 tick after the use, a use toggles and
 * never asks for a state, a use from out of reach changes nothing. The server shuts a gate with a cow in its cell, 6 of 6.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { createNavigationRuntime } from "../../navigation/index.js";
import { ActionRunner } from "../../session/action-runner.js";
import { type FakeBotOptions, type FakeCell, type FakeHarness, blockUpdateEventOf, createFakeBot, createFakeClock, listenersAddedSince } from "../../test-support/fake-bot/index.js";
import { createNavigateAction } from "../navigate/navigate.js";
import { parseUseGateRequest, useGateCheckpointSchema, useGateResultSchema, GATE_REACH, type UseGateResult } from "./contract.js";
import { createUseGateAction, useGate } from "./use-gate.js";

const GATE = new Vec3(2, -60, 0);
const CLOSED = { name: "oak_fence_gate", properties: { facing: "north", open: false, powered: false, in_wall: false } } as const;
const OPEN = { name: "oak_fence_gate", properties: { ...CLOSED.properties, open: true } } as const;
/** The bot's feet, 2 blocks west of the gate and in the middle of its row. */
const NEAR = new Vec3(0.5, -60, 0.5);
const RATES = [20, 10] as const;
/** A use waits 40 server ticks (2 s at 20 tps, 4 s at 10 tps), and a stopped server's stall bound is 20 s: the clock a call may take. */
const SETTLE_MS = 90_000;
const EYE_HEIGHT = 1.62;
/** The eye is this much above the middle of the gate's cell (the feet stand on the gate's row). */
const EYE_ABOVE_CENTRE = EYE_HEIGHT - 0.5;

interface Yard extends Disposable {
  readonly h: FakeHarness;
  /** The `block_place` packets the client wrote, in order. */
  uses(): number;
  /** The settled result of one call. */
  run(input: { x?: number; y?: number; z?: number; open: boolean }, signal?: AbortSignal): Promise<UseGateResult>;
  /** A call started and not awaited (a test that cancels it). */
  start(input: { open: boolean }, signal: AbortSignal): Promise<UseGateResult>;
}

/** `using yard = gateYard(...)`: the fake clock is installed until the test body ends (the call reads the global timers), then nothing may be left. */
function gateYard(options: FakeBotOptions & { readonly tps?: number } = {}): Yard {
  const { tps = 20, ...botOptions } = options;
  const clock = createFakeClock({ mode: "mocked" });
  const installed = clock.install();
  const h = createFakeBot({
    clock, position: NEAR, cells: { "2,-60,0": CLOSED, "2,-60,1": "oak_fence" }, server: { ticksPerSecond: tps }, ...botOptions,
  });
  const added = listenersAddedSince(h.bot._client);
  const request = (input: { x?: number; y?: number; z?: number; open: boolean }) =>
    parseUseGateRequest({ x: GATE.x, y: GATE.y, z: GATE.z, ...input });
  return {
    h,
    // T6: every test ends with no listener of the server's block packets and no timer left, whatever way its call ended.
    [Symbol.dispose]: () => {
      try {
        for (const event of ["block_change", "multi_block_change", "map_chunk"]) assert.equal(added(event), 0, `${event} listeners left`);
        assert.equal(clock.pendingGlobalTimers(), 0, "timers left");
      } finally {
        installed[Symbol.dispose]();
      }
    },
    uses: () => h.server.packets.filter(({ name }) => name === "block_place").length,
    run: (input, signal) => clock.settle(useGate(h.bot, request(input), { signal }), SETTLE_MS),
    start: (input, signal) => useGate(h.bot, request(input), { signal }),
  };
}

const stateOf = (y: Yard, cell = GATE) => y.h.bot.blockAt(cell)!.getProperties();
const receiptOf = (result: UseGateResult) => ({ open: result.open, changed: result.changed, position: result.position });
const asSchema = (result: UseGateResult) => useGateResultSchema.parse(result);

/** Let the call's look and packet go out: the clock runs until `uses` packets were written. */
async function untilSent(y: Yard, uses = 1): Promise<void> {
  for (let step = 0; step < 100 && y.uses() < uses; step += 1) await y.h.clock.advance(50);
  assert.equal(y.uses(), uses, "the use packet was not written");
}

for (const tps of RATES) {
  const at = `at ${tps} tps`;

  // A gate of any wood is a gate: the game's fence_gates tag decides, no name (the crimson row).
  const crimson = { name: "crimson_fence_gate", properties: CLOSED.properties };
  for (const [name, from, open, text] of [
    ["opens a shut gate", CLOSED, true, "opened"], ["shuts an open gate", OPEN, false, "shut"], ["opens a crimson gate", crimson, true, "opened"],
  ] as const) {
    test(`${name} ${at}`, async () => {
      using y = gateYard({ tps, cells: { "2,-60,0": from } });
      const result = await y.run({ open });
      assert.equal(result.status, "succeeded", JSON.stringify(result));
      assert.deepEqual(receiptOf(result), { open, changed: true, position: { x: 2, y: -60, z: 0 } });
      assert.equal(createUseGateAction(y.h.bot, {} as never).formatResult(result), `gate at 2 -60 0 ${text}`);
      assert.equal(stateOf(y).open, open);
      assert.equal(y.uses(), 1);
      asSchema(result);
    });
  }

  test(`no answer: GATE_STATE_UNKNOWN once the world age is 40 ticks past the send, never earlier ${at}`, async () => {
    using y = gateYard({ tps, suppressGateAnswer: true });
    let sentAt: number | null = null;
    y.h.server.onPacket("block_place", () => { sentAt = y.h.server.gameTime; });
    const result = await y.run({ open: true });
    assert.equal(result.status, "partial", JSON.stringify(result));
    assert.match(result.status === "partial" ? result.error : "", /^\[GATE_STATE_UNKNOWN\] the gate at 2 -60 0 did not answer; read it again before using it$/);
    assert.deepEqual(receiptOf(result), { open: null, changed: false, position: { x: 2, y: -60, z: 0 } });
    assert.ok(sentAt !== null);
    // Literal bounds (T10): never under 40 server ticks; the age packet comes each 20 ticks and the first look may be 19 stale, so at most 40 + 20 + 20.
    const waited = y.h.server.gameTime - sentAt!;
    assert.ok(waited >= 40 && waited <= 80, `waited ${waited} server ticks`);
    assert.equal(y.uses(), 1, "no second toggle");
  });

  // The window's two sides: an answer 30 ticks after the send is read, one 100 ticks after is not waited for (the wait ends by 80).
  for (const [ticks, read] of [[30, true], [100, false]] as const) {
    test(`an answer ${ticks} ticks after the send is ${read ? "read" : "too late"} ${at}`, async () => {
      using y = gateYard({ tps, lagMs: (ticks * 1000) / tps });
      const result = await y.run({ open: true });
      assert.equal(result.status, read ? "succeeded" : "partial", JSON.stringify(result));
      assert.equal(result.open, read ? true : null);
    });
  }

  test(`a stopped server ends on the stall backstop: GATE_STATE_UNKNOWN, no second toggle ${at}`, async () => {
    using y = gateYard({ tps });
    y.h.server.stop();
    const age = y.h.bot.time.age;
    const result = await y.run({ open: true });
    assert.equal(result.status, "partial", JSON.stringify(result));
    assert.match(result.status === "partial" ? result.error : "", /^\[GATE_STATE_UNKNOWN\]/);
    assert.equal(result.open, null);
    assert.equal(y.h.bot.time.age, age, "the world age moved on a stopped server");
    assert.equal(y.uses(), 1);
  });
}

for (const [from, open, text] of [[CLOSED, false, "already shut"], [OPEN, true, "already open"]] as const) {
  test(`${text} sends nothing`, async () => {
    using y = gateYard({ cells: { "2,-60,0": from } });
    const result = await y.run({ open });
    assert.equal(result.status, "succeeded");
    assert.deepEqual(receiptOf(result), { open, changed: false, position: { x: 2, y: -60, z: 0 } });
    assert.equal(createUseGateAction(y.h.bot, {} as never).formatResult(result), `gate at 2 -60 0 ${text}`);
    assert.equal(y.uses(), 0);
  });
}

test("a fence is refused with no packet, the text names the block", async () => {
  using y = gateYard();
  const result = await y.run({ x: 2, z: 1, open: true });
  assert.equal(result.status, "failed");
  assert.equal(result.status === "failed" ? result.error : "", "[GATE_NOT_A_GATE] the block at 2 -60 1 is oak_fence, not a fence gate");
  assert.deepEqual(receiptOf(result), { open: null, changed: false, position: { x: 2, y: -60, z: 1 } });
  assert.equal(y.uses(), 0);
});

test("a cell that is not loaded is refused with no packet", async () => {
  using y = gateYard({ loadedColumns: [[0, 0]] });
  const result = await y.run({ x: 40, z: 40, open: true });
  assert.equal(result.status, "failed");
  assert.equal(result.status === "failed" ? result.error : "", "[GATE_NOT_LOADED] the cell at 40 -60 40 is not loaded; move closer and try again");
  assert.equal(result.open, null);
  assert.equal(y.uses(), 0);
});

/** The bot's feet so the eye is `distance` from the middle of the gate's cell, on the gate's row and column. */
const feetAtEyeDistance = (distance: number) => new Vec3(GATE.x + 0.5 - Math.sqrt(distance ** 2 - EYE_ABOVE_CENTRE ** 2), -60, GATE.z + 0.5);

// Reach is 4.5 from the eye to the cell's middle: each side of the bound, and a far gate says how far.
test("reach: just inside works", async () => {
  using y = gateYard({ position: feetAtEyeDistance(GATE_REACH - 0.01) });
  const used = await y.run({ open: true });
  assert.equal(used.status, "succeeded", JSON.stringify(used));
  assert.equal(y.uses(), 1);
});

for (const [distance, shown] of [[GATE_REACH + 0.01, "4.5"], [8, "8.0"]] as const) {
  test(`reach: ${distance} blocks away is refused with no packet and says ${shown}`, async () => {
    using y = gateYard({ position: feetAtEyeDistance(distance) });
    const refused = await y.run({ open: true });
    assert.equal(refused.status, "failed");
    assert.equal(refused.status === "failed" ? refused.error : "", `[GATE_OUT_OF_REACH] the gate at 2 -60 0 is ${shown} blocks away; within 4.5 is needed`);
    assert.deepEqual(receiptOf(refused), { open: false, changed: false, position: { x: 2, y: -60, z: 0 } }, "the state it read");
    assert.equal(y.uses(), 0);
    assert.equal(stateOf(y).open, false);
  });
}

test("an animal in the gate's cell: the gate is shut", async () => {
  // Measured: the server shuts a gate with a cow in the middle of its cell, 6 of 6 (facts `animal-farm.md`).
  using y = gateYard({ cells: { "2,-60,0": OPEN }, entities: { 10: { name: "cow", position: new Vec3(2.5, -60, 0.5) } } });
  const result = await y.run({ open: false });
  assert.equal(result.status, "succeeded", JSON.stringify(result));
  assert.equal(result.open, false);
  assert.equal(y.uses(), 1);
  assert.equal(stateOf(y).open, false);
});

test("the bot in the gate's cell: shutting is refused with no packet", async () => {
  using y = gateYard({ position: new Vec3(2.5, -60, 0.5), cells: { "2,-60,0": OPEN } });
  const refused = await y.run({ open: false });
  assert.equal(refused.status, "failed");
  assert.equal(refused.status === "failed" ? refused.error : "", "[GATE_DOORWAY_OCCUPIED] you stand in the gate at 2 -60 0; step out of its cell first");
  assert.deepEqual(receiptOf(refused), { open: true, changed: false, position: { x: 2, y: -60, z: 0 } });
  assert.equal(y.uses(), 0);
});

test("the bot in the gate's cell: opening is allowed", async () => {
  using shut = gateYard({ position: new Vec3(2.5, -60, 0.5) });
  const opened = await shut.run({ open: true });
  assert.equal(opened.status, "succeeded", JSON.stringify(opened));
  assert.equal(shut.uses(), 1);
});

/** The server's own `block_change` for the gate's cell, as sent when another actor changes it (or a chunk repeats it). */
function serverSends(y: Yard, cell?: FakeCell): void {
  if (cell !== undefined) y.h.world.setCell(GATE, cell);
  y.h.bot._client.emit("block_change", { location: { x: GATE.x, y: GATE.y, z: GATE.z }, type: y.h.world.getBlockStateId(GATE) });
}

/** Run `after` once each look the call turns has finished (the call looks, reads the cell, then sends). */
function afterEachLook(y: Yard, after: (look: number) => void): void {
  const { bot } = y.h;
  const lookAt = bot.lookAt.bind(bot);
  let looks = 0;
  bot.lookAt = async (...args: Parameters<typeof lookAt>) => {
    await lookAt(...args);
    after(looks++);
  };
}

/** Another actor's change of the gate's cell after our packet, sent while the call waits for its answer. */
function otherActorChanges(y: Yard, cell: FakeCell): void {
  y.h.server.onPacket("block_place", () => y.h.server.answer(() => serverSends(y, cell)));
}

for (const tps of RATES) {
  const at = `at ${tps} tps`;

  test(`a block that is no longer a gate when the packet would go is refused with no packet ${at}`, async () => {
    using y = gateYard({ tps });
    afterEachLook(y, () => serverSends(y, "stone"));
    const result = await y.run({ open: true });
    assert.equal(result.status, "failed");
    assert.equal(result.status === "failed" ? result.error : "", "[GATE_NOT_A_GATE] the block at 2 -60 0 is stone, not a fence gate");
    assert.equal(y.uses(), 0);
  });

  test(`an update that does not answer the use, sent during the look, is not read as the answer ${at}`, async () => {
    using y = gateYard({ tps });
    afterEachLook(y, () => serverSends(y));
    const result = await y.run({ open: true });
    assert.equal(result.status, "succeeded", JSON.stringify(result));
    assert.deepEqual(receiptOf(result), { open: true, changed: true, position: { x: 2, y: -60, z: 0 } });
    assert.equal(y.uses(), 1);
  });

  test(`another actor opens it during the look: it reads open, no toggle is sent ${at}`, async () => {
    using y = gateYard({ tps });
    afterEachLook(y, () => serverSends(y, OPEN));
    const result = await y.run({ open: true });
    assert.equal(result.status, "succeeded", JSON.stringify(result));
    assert.deepEqual(receiptOf(result), { open: true, changed: false, position: { x: 2, y: -60, z: 0 } });
    assert.equal(y.uses(), 0);
    assert.equal(stateOf(y).open, true);
  });

  test(`another toggle lands first: the result reads the server's state, not the one asked for ${at}`, async () => {
    // The fake's own answer is off: the only update is the other actor's, which leaves the gate shut but powered.
    using y = gateYard({ tps, suppressGateAnswer: true });
    otherActorChanges(y, { name: "oak_fence_gate", properties: { ...CLOSED.properties, powered: true } });
    const result = await y.run({ open: true });
    assert.equal(result.status, "partial", JSON.stringify(result));
    assert.equal(result.status === "partial" ? result.error : "", "[GATE_STATE_DIFFERS] the server's update left the gate at 2 -60 0 shut, not open as asked; read it again before using it");
    assert.deepEqual(receiptOf(result), { open: false, changed: false, position: { x: 2, y: -60, z: 0 } });
    assert.equal(y.uses(), 1, "no second toggle");
  });

  test(`another actor opened it first: the update shows the asked state, so it is read as done ${at}`, async () => {
    using y = gateYard({ tps, suppressGateAnswer: true });
    otherActorChanges(y, OPEN);
    const result = await y.run({ open: true });
    assert.equal(result.status, "succeeded", JSON.stringify(result));
    assert.deepEqual(receiptOf(result), { open: true, changed: true, position: { x: 2, y: -60, z: 0 } });
    assert.equal(y.uses(), 1);
  });

  test(`a gate replaced by another block while the call waits is not a gate: GATE_NOT_A_GATE, state null ${at}`, async () => {
    using y = gateYard({ tps, suppressGateAnswer: true });
    otherActorChanges(y, { name: "stone", properties: {} });
    const result = await y.run({ open: true });
    assert.equal(result.status, "failed", JSON.stringify(result));
    assert.equal(result.status === "failed" ? result.error : "", "[GATE_NOT_A_GATE] the block at 2 -60 0 is stone, not a fence gate");
    assert.equal(result.open, null);
  });

  test(`cancel before the send: no packet, cancelled ${at}`, async () => {
    using y = gateYard({ tps });
    const abort = new AbortController();
    const call = y.start({ open: true }, abort.signal);
    abort.abort(new Error("stop it"));
    const result = await y.h.clock.settle(call, SETTLE_MS);
    assert.equal(result.status, "cancelled", JSON.stringify(result));
    assert.equal(result.status === "cancelled" ? result.error : "", "stop it");
    assert.equal(result.open, false, "the state last read");
    assert.equal(y.uses(), 0);
  });

  test(`cancel when the look ends, right before the packet: no packet goes out ${at}`, async () => {
    using y = gateYard({ tps });
    const abort = new AbortController();
    afterEachLook(y, () => abort.abort(new Error("stop it")));
    const result = await y.h.clock.settle(y.start({ open: true }, abort.signal), SETTLE_MS);
    assert.equal(result.status, "cancelled", JSON.stringify(result));
    assert.equal(result.status === "cancelled" ? result.error : "", "stop it", "nothing was sent: no GATE_STATE_UNKNOWN");
    assert.equal(result.open, false, "the state last read");
    assert.equal(y.uses(), 0);
  });

  test(`cancel after the send: GATE_STATE_UNKNOWN and the listeners are removed ${at}`, async () => {
    using y = gateYard({ tps, suppressGateAnswer: true });
    const abort = new AbortController();
    const call = y.start({ open: true }, abort.signal);
    await untilSent(y);
    abort.abort(new Error("stop it"));
    const result = await y.h.clock.settle(call, SETTLE_MS);
    assert.equal(result.status, "cancelled", JSON.stringify(result));
    assert.equal(result.status === "cancelled" ? result.error : "", "[GATE_STATE_UNKNOWN] stop it; the gate at 2 -60 0 did not answer before then: read it again before using it");
    assert.deepEqual(receiptOf(result), { open: null, changed: false, position: { x: 2, y: -60, z: 0 } });
    assert.equal(y.uses(), 1);
  });

  test(`a late answer after the cancel changes no result, and the next use_gate reads the state it left ${at}`, async () => {
    using y = gateYard({ tps });
    y.h.server.stop();
    const abort = new AbortController();
    const call = y.start({ open: true }, abort.signal);
    await untilSent(y);
    abort.abort(new Error("stop it"));
    const result = await y.h.clock.settle(call, SETTLE_MS);
    const snapshot = structuredClone(result);
    const reached = new Promise((resolve) => y.h.bot.once(blockUpdateEventOf(GATE), resolve));
    y.h.server.resume();
    await y.h.clock.settle(reached, SETTLE_MS);
    assert.deepEqual(result, snapshot, "the returned result moved");
    assert.equal(stateOf(y).open, true, "the late answer reached the world");
    // Next action: reading again sees the gate open and sends nothing.
    const again = await y.run({ open: true });
    assert.equal(again.status, "succeeded", JSON.stringify(again));
    assert.deepEqual(receiptOf(again), { open: true, changed: false, position: { x: 2, y: -60, z: 0 } });
    assert.equal(y.uses(), 1, "no second toggle");
  });

  test(`the dimension changes while the call waits: nothing is claimed about the gate ${at}`, async () => {
    using y = gateYard({ tps, suppressGateAnswer: true });
    y.h.server.onPacket("block_place", () => { y.h.bot.game.dimension = "the_nether"; });
    const result = await y.run({ open: true });
    assert.equal(result.status, "partial", JSON.stringify(result));
    assert.match(result.status === "partial" ? result.error : "", /^\[GATE_STATE_UNKNOWN\]/);
    assert.equal(result.open, null);
  });
}

test("a running call shows its checkpoint: the phase, the cell and what was asked", async () => {
  using y = gateYard({ suppressGateAnswer: true });
  let read: (() => { readonly checkpoint: unknown; readonly completion: { readonly observed: boolean } }) | null = null;
  const call = useGate(y.h.bot, parseUseGateRequest({ x: 2, y: -60, z: 0, open: true }), { observeProgress: (evidence) => { read = evidence as typeof read; } });
  assert.deepEqual(useGateCheckpointSchema.parse(read!().checkpoint), { phase: "looking", position: { x: 2, y: -60, z: 0 }, asked: true });
  await untilSent(y);
  assert.deepEqual(useGateCheckpointSchema.parse(read!().checkpoint).phase, "sent");
  assert.equal(read!().completion.observed, false);
  await y.h.clock.settle(call, SETTLE_MS);
});

test("the input is strict: an unknown key, a fractional cell and a missing open are refused before the body", () => {
  assert.throws(() => parseUseGateRequest({ x: 1, y: 2, z: 3, open: true, extra: 1 }));
  assert.throws(() => parseUseGateRequest({ x: 1.5, y: 2, z: 3, open: true }));
  assert.throws(() => parseUseGateRequest({ x: 1, y: 2, z: 3 }));
  assert.throws(() => parseUseGateRequest({ x: 1, y: 2, z: 3, open: "yes" }));
  assert.deepEqual(parseUseGateRequest({ x: 1, y: 2, z: 3, open: false }), { x: 1, y: 2, z: 3, open: false });
});

// A ring of fences around the bot with its gate in the east side: the only way out is through the gate.
function ringCells(): Record<string, FakeCell> {
  const cells: Record<string, FakeCell> = {};
  for (let x = -2; x <= 3; x += 1) for (let z = -2; z <= 3; z += 1) {
    if (x === -2 || x === 3 || z === -2 || z === 3) cells[`${x},64,${z}`] = "oak_fence";
  }
  cells["3,64,0"] = { name: "oak_fence_gate", properties: { facing: "east", open: false, powered: false, in_wall: false } };
  return cells;
}

test("next action: navigate through the gate just opened runs to its end, and the gate is then shut from outside", async () => {
  using y = gateYard({ position: new Vec3(1.5, 64, 0.5), groundY: 63, simulatePhysics: true, cells: ringCells() });
  await using navigation = createNavigationRuntime(y.h.bot);
  const gate = new Vec3(3, 64, 0);
  const opened = await y.run({ x: gate.x, y: gate.y, z: gate.z, open: true });
  assert.equal(opened.status, "succeeded", JSON.stringify(opened));
  const walked = await y.h.clock.settle(new ActionRunner().run(createNavigateAction(y.h.bot, navigation), { x: 6, y: 64, z: 0 }), 60_000);
  assert.equal(walked.result.status, "succeeded", JSON.stringify(walked.result));
  assert.ok(y.h.bot.entity.position.x > 4, `stopped at ${y.h.bot.entity.position}`);
  // Navigation may have shut the gate behind it itself; either way the call leaves it shut.
  const shut = await y.run({ x: gate.x, y: gate.y, z: gate.z, open: false });
  assert.equal(shut.status, "succeeded", JSON.stringify(shut));
  assert.equal(shut.open, false);
  assert.equal(stateOf(y, gate).open, false);
});
