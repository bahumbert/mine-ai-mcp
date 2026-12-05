// Final caller admission uses the physical adapter's issued aim and live pose.
import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { createFakeBot, createFakeClock, listenersAddedSince } from "../../test-support/fake-bot/index.js";
import { createMovements, createNavigationRuntime, DIG_REACH, exactBlockGoal, installNativeDigClock } from "../index.js";
import type { PlannedOperation } from "../movements/movement.js";
import type { Position3 } from "../world/world.js";
import { MineflayerBot, mineflayerBotSurface } from "./bot.js";

/** Shared game answers; only preparation awaits and caller policy are instrumented. */
function admissionRun(rate: number) {
  const run = createFakeBot({ clock: createFakeClock({ mode: "mocked" }),
    position: new Vec3(4.99, 64, 0.5), groundY: 63, simulatePhysics: true,
    cells: { "0,64,0": "stone", "4,66,0": "stone" }, carried: { stone_pickaxe: 1 },
    server: { ticksPerSecond: rate },
  });
  installNativeDigClock(run.bot);
  const port = mineflayerBotSurface(run.bot);
  let releases = 0;
  let equipped = false;
  let aimed: Position3 | null = null;
  const hold = port.holdWaterStance;
  port.holdWaterStance = (...args) => { const release = hold(...args); return () => { releases++; release(); }; };
  const equip = port.equip;
  port.equip = async (...args) => { await equip(...args); equipped = true; };
  const look = port.lookAt;
  port.lookAt = async (point, force) => { aimed = point; await look(point, force); };
  const actuator = new MineflayerBot(port, { revision: 1 });
  // Old-input seam: old PlannedOperation ignores the extra optional caller property.
  const operation: Extract<PlannedOperation, { kind: "break" }> & {
    admitDig?: (aim: Position3 | null) => string | null;
  } = { kind: "break", position: { x: 0, y: 64, z: 0 }, brings: [],
    expectedStateId: run.bot.registry.blocksByName.stone!.defaultState!,
    toolType: run.bot.registry.itemsByName.stone_pickaxe!.id,
  };
  const packets = () => run.server.packets.filter(p => p.name === "block_dig");
  return { ...run, port, actuator, operation, packets,
    preparation: () => ({ equipped, aimed, releases }) };
}

/** Every preparation exit releases its listeners, controls, hold and timers. */
function cleanupProof(run: ReturnType<typeof admissionRun>) {
  const added = listenersAddedSince(run.bot);
  const clientAdded = listenersAddedSince(run.bot._client);
  const timers = run.clock.pendingGlobalTimers();
  const localTimers = run.clock.pendingTimers();
  return () => {
    for (const event of ["block_change", "multi_block_change", "map_chunk", "end"]) assert.equal(clientAdded(event), 0, event);
    for (const event of ["physicsTick", "death", "end"]) assert.equal(added(event), 0, event);
    assert.equal(run.preparation().releases, 1);
    assert.equal(run.actuator.ownedControlCount, 0);
    assert.equal(run.clock.pendingGlobalTimers(), timers);
    assert.equal(run.clock.pendingTimers(), localTimers);
  };
}

for (const rate of [20, 10]) {
  for (const mode of ["refuse", "pose", "accept", "absent", "throw", "support", "vertical"] as const) {
    test(`final dig admission ${mode} at ${rate} tps leaves a real successor route`, async () => {
      const run = admissionRun(rate);
      using _clock = run.clock.install();
      const clean = cleanupProof(run);
      const calls: (Position3 | null)[] = [];
      if (mode === "support") {
        run.bot.entity.position.set(0.5, 65, 0.5);
        Object.assign(run.operation, { retainSupport: true });
      }
      if (mode === "vertical") Object.assign(run.operation, { position: { x: 4, y: 66, z: 0 } });
      if (mode === "pose") {
        const look = run.port.lookAt;
        run.port.lookAt = async (...args) => { await look(...args); run.bot.entity.position.x = 5.99; };
      }
      if (mode !== "absent") run.operation.admitDig = aim => {
        calls.push(aim);
        assert.equal(run.preparation().equipped, true);
        assert.deepEqual(aim, run.preparation().aimed, "admission must see the actual issued aim");
        if (mode === "throw") throw new Error("caller observation failed");
        if (mode === "pose") return run.bot.entity.position.x > 5.5 ? "Pose changed; choose another stance." : null;
        return mode === "accept" ? null : "Choose another stance.";
      };
      let settlements = 0;
      const effect = run.actuator.startEffect(run.operation,
        { runId: "admission", planId: "admission", stepId: mode, attempt: 0 }, new AbortController().signal);
      const result = await run.clock.settle(effect.completion.then(value => { settlements++; return value; }), 10_000);
      const accepted = mode === "accept" || mode === "absent";
      assert.equal(run.packets().length > 0, accepted, "a refused final admission must issue no physical dig");
      assert.equal(effect.issued, accepted);
      assert.equal(result.kind, accepted ? "accepted" : "failed");
      if (result.kind === "failed") {
        assert.equal(result.cause, mode === "support" ? "support" : mode === "throw" ? undefined : "stance");
        assert.match(result.observation, mode === "throw" ? /caller observation failed/ : mode === "support" ? /only support/ : /stance/);
      }
      assert.equal(calls.length, mode === "absent" || mode === "support" ? 0 : 1);
      if (mode === "refuse") {
        assert.equal(DIG_REACH, 5.1);
        assert.deepEqual(calls[0], new Vec3(0.5, 65, 0.5));
        assert.ok(run.bot.entity.position.offset(0, 1.62, 0).distanceTo(new Vec3(0.5, 65, 0.5)) > 4.5);
        assert.ok(run.bot.entity.position.offset(0, 1.62, 0).distanceTo(new Vec3(1, 64.5, 0.5)) < 4.5);
      }
      clean();
      const packets = run.packets().length;
      await run.clock.advance(21_000);
      assert.equal(settlements, 1);
      assert.equal(calls.length, mode === "absent" || mode === "support" ? 0 : 1);
      assert.equal(run.packets().length, packets);
      clean();
      await using navigation = createNavigationRuntime(run.bot);
      const next = await run.clock.settle(navigation.navigate({ movements: createMovements(run.bot),
        goal: exactBlockGoal({ x: 6, y: 64, z: 2 }) }), 10_000);
      assert.equal(next.status, "completed");
      assert.equal(Math.floor(run.bot.entity.position.x), 6);
    });
  }
  for (const stage of ["equip", "lookAt"] as const) for (const stop of ["abort", "death", "end"] as const) {
    test(`${stop} during ${stage} precedes final admission at ${rate} tps`, async () => {
      const run = admissionRun(rate);
      using _clock = run.clock.install();
      const clean = cleanupProof(run);
      const controller = new AbortController();
      const cancel = () => controller.abort(new Error(stop));
      if (stop !== "abort") run.bot.once(stop, cancel);
      const original = run.port[stage];
      // Caller owns lifetime cancellation; the physical adapter consumes its signal.
      if (stage === "equip") run.port.equip = async (...args) => {
        await (original as typeof run.port.equip)(...args);
        if (stop === "abort") cancel();
        else if (stop === "death") run.bot.emit("death");
        else run.bot.emit("end", "test disconnect");
      };
      else run.port.lookAt = async (...args) => {
        await (original as typeof run.port.lookAt)(...args);
        if (stop === "abort") cancel();
        else if (stop === "death") run.bot.emit("death");
        else run.bot.emit("end", "test disconnect");
      };
      let admitted = 0;
      run.operation.admitDig = () => { admitted++; return null; };
      let settlements = 0;
      const effect = run.actuator.startEffect(run.operation,
        { runId: "stop", planId: "stop", stepId: stage, attempt: 0 }, controller.signal);
      const result = await run.clock.settle(effect.completion.then(value => { settlements++; return value; }), 10_000);
      assert.equal(result.kind, "failed");
      clean();
      await run.clock.advance(21_000);
      assert.equal(settlements, 1);
      assert.equal(admitted, 0);
      assert.equal(run.packets().length, 0);
      assert.equal(effect.issued, false);
      clean();
    });
  }
}
