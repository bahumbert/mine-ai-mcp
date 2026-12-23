/**
 * The navigator's use of a gate or a door (`MineflayerBot` activate effect) on the shared fake: the bot looks, then sends (plan
 * 2026-12-22-level6-d-fixes-runtime Task R4, review 2026-12-22-p4-level6-d s5 B1). A stop or a change under the look sends nothing, so no run
 * ends with a use it does not know it sent, and no use undoes another one.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { createFakeBot, createFakeClock, listenersAddedSince } from "../../test-support/fake-bot/index.js";
import type { PlannedOperation } from "../movements/movement.js";
import { MineflayerBot, mineflayerBotSurface } from "./bot.js";

const GATE = new Vec3(2, -60, 0);
const CLOSED = { name: "oak_fence_gate", properties: { facing: "north", open: false, powered: false, in_wall: false } } as const;
const PASSAGE = { description: "a passage", matches: () => true };
const OPEN_GATE: Extract<PlannedOperation, { kind: "activate" }> = { kind: "activate", position: { x: 2, y: -60, z: 0 }, before: PASSAGE, after: PASSAGE };

/** The bot 2 blocks west of a shut gate, facing north (away from it), so the look at the gate takes client ticks. */
function yard(tps: number) {
  const clock = createFakeClock({ mode: "mocked" });
  const installed = clock.install();
  const h = createFakeBot({ clock, position: new Vec3(0.5, -60, 0.5), cells: { "2,-60,0": CLOSED }, server: { ticksPerSecond: tps } });
  const actuator = new MineflayerBot(mineflayerBotSurface(h.bot), { revision: 1 });
  const use = (cell: Vec3) => (h.bot as unknown as { _sendBlockUse(block: unknown): void })._sendBlockUse(h.bot.blockAt(cell));
  // The fake installs its window plugins, and their listeners, at its first window call: one use of the floor first, so they are not counted as the effect's.
  use(new Vec3(0, -61, 0));
  const added = listenersAddedSince(h.bot);
  return {
    h,
    /** Every exit leaves no listener and no timer behind, past the effect's own deadlines. */
    async nothingLeft(): Promise<void> {
      await clock.advance(10_000, 25);
      assert.deepEqual([h.bot.eventNames().filter((event) => added(String(event)) > 0), clock.pendingGlobalTimers()], [[], 0]);
    },
    [Symbol.dispose]: () => installed[Symbol.dispose](),
    start: (signal = new AbortController().signal) => actuator.startEffect(OPEN_GATE, { runId: "run", planId: "plan", stepId: "gate", attempt: 1 }, signal),
    use,
    uses: () => h.server.packets.filter(({ name, data }) => name === "block_place" && (data as { location: { y: number } }).location.y === GATE.y).length,
    open: () => h.bot.blockAt(GATE)!.getProperties().open,
  };
}

for (const tps of [20, 10]) {
  const rate = `at ${tps} tps`;

  test(`a use not stopped looks at the gate, sends once, and the gate opens ${rate}`, async () => {
    using y = yard(tps);
    const effect = y.start();
    assert.equal(effect.issued, false, "nothing is sent before the look ends");
    const finished = await y.h.clock.settle(effect.completion, 10_000);
    await y.h.clock.advance(1_000, 5);
    assert.deepEqual(finished, { kind: "accepted" });
    assert.deepEqual([effect.issued, y.uses(), y.open()], [true, 1, true]);
  });

  for (const stop of ["the run's signal aborted", "the effect cancelled"] as const) {
    test(`${stop} during the look sends nothing ${rate}`, async () => {
      using y = yard(tps);
      const run = new AbortController();
      const effect = y.start(run.signal);
      await y.h.clock.advance(50, 5);
      assert.equal(y.uses(), 0, "the look is still turning");
      if (stop === "the effect cancelled") effect.cancel();
      else run.abort(new Error("reflex takeover"));
      const finished = await y.h.clock.settle(effect.completion, 10_000);
      await y.h.clock.advance(2_000, 25);
      assert.equal(finished.kind, "failed");
      assert.deepEqual([effect.issued, y.uses(), y.open()], [false, 0, false]);
      await y.nothingLeft();
    });
  }

  test(`a gate another use turned under the look is not used again ${rate}`, async () => {
    using y = yard(tps);
    const effect = y.start();
    // Another actor's use, sent as the look starts: the server answers it within a tick, long before the look ends.
    y.use(GATE);
    const finished = await y.h.clock.settle(effect.completion, 10_000);
    await y.h.clock.advance(1_000, 5);
    assert.equal(finished.kind, "failed");
    assert.deepEqual([effect.issued, y.uses(), y.open()], [false, 1, true], "only the other use was sent, and the gate stays open");
    await y.nothingLeft();
  });
}
