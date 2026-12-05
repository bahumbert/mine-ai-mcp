// Preparation stance routes exercise real navigation and the shared server, including truthful route refusal.
import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { createMovements, createNavigationRuntime, exactBlockGoal, installNativeDigClock, type NavigationRuntime } from "../../../navigation/index.js";
import { TestEndCombat, createTestCombatController } from "../../../test-support/combat.js";
import { createFakeBot, createFakeClock, listenerCounts } from "../../../test-support/fake-bot/index.js";
import { createPrepareDragonPerchAction } from "../../../actions/prepare-dragon-perch/index.js";
import { ActionRunner } from "../../../session/action-runner.js";
import { waitForPhysicsTicks } from "../../../utils/physics-ticks.js";
import { observedDragonLandingCenter } from "../../../world/end-fight.js";
import { swingReadiness } from "../../weapons/swing-readiness.js";
import { PerchObservation } from "../../perception/combat/perch.js";
import { FootingRecovery } from "../footing.js";

/** Observed fractional start and high obstruction; unrecorded surrounding terrain is explicitly arranged. */
function sightlineScene(rate: number) {
  const scene = createFakeBot({ clock: createFakeClock({ mode: "mocked" }), server: { ticksPerSecond: rate },
    position: new Vec3(6.472829, 60, 0.503650), dimension: "the_end", groundY: 59, simulatePhysics: true,
    cells: { "0,63,0": "bedrock", "0,64,0": "bedrock", "0,65,0": "bedrock", "0,66,0": "bedrock",
      "3,63,0": "bedrock", "-3,63,0": "bedrock", "0,63,3": "bedrock", "0,63,-3": "bedrock",
      "3,65,0": "end_stone", "5,60,0": "end_stone", "4,61,0": "end_stone",
      "7,60,0": "end_stone", "8,61,0": "end_stone", "9,62,0": "end_stone" },
    carried: { diamond_pickaxe: 1, diamond_sword: 1, end_stone: 64 },
    entities: { 42: { name: "ender_dragon", position: new Vec3(0.5, 100, 0.5), metadata: { 9: 200, 16: 0 } } } });
  installNativeDigClock(scene.bot);
  // The arranged fountain is within sixteen blocks: retain the real query without a 128-block fixture census.
  const find = scene.bot.findBlocks.bind(scene.bot);
  scene.bot.findBlocks = options => find({ ...options, maxDistance: 16 });
  assert.deepEqual(observedDragonLandingCenter(scene.bot), new Vec3(0.5,67,0.5));
  return scene;
}

for (const rate of [20, 10]) test(`preparation selects a working stance before refusing its route at ${rate} tps`, async () => {
  const { bot, clock, server } = sightlineScene(rate);
  using _timers = clock.install();
  await using runtime = createNavigationRuntime(bot);
  using footing = new FootingRecovery(bot, runtime.world);
  using observation = new PerchObservation(bot, 42);
  observation.preparationTarget = new Vec3(6, 60, 0);
  let stanceRoutes = 0;
  const navigate: NavigationRuntime["navigate"] = options => {
    const goal = options.goal.resolve({} as never);
    if (goal.kind === "active" && goal.revision.startsWith("any(")) {
      stanceRoutes++;
      // Orchestration seam: no physical arrival is fabricated; SL2 supplies native qualification.
      return Promise.resolve({ status: "stopped", reason: "working stance route refused", elapsedMs: 0 });
    }
    return runtime.navigate({ ...options, searchLimits: { maximumRadius: 3 } });
  };
  const result = await clock.settle(new TestEndCombat(bot, { ...runtime, navigate }, footing)
    .preparePerch(42, new AbortController().signal, observation), 30_000);
  assert.equal(result.reason, "working stance route refused");
  assert.equal(stanceRoutes, 1);
  assert.equal(server.packets.filter(packet => packet.name === "block_dig").length, 0);
});

for (const rate of [20, 10]) test(`working preparation opens the window and releases a real successor at ${rate} tps`, async () => {
  const { bot, clock, world, server } = sightlineScene(rate);
  using _timers = clock.install();
  await using runtime = createNavigationRuntime(bot);
  using footing = new FootingRecovery(bot, runtime.world);
  using observation = new PerchObservation(bot, 42);
  observation.preparationTarget = new Vec3(6,60,0);
  const evidence: any[] = [];
  const startedAt = Date.now();
  const navigate: NavigationRuntime["navigate"] = options => runtime.navigate({ ...options, searchLimits: { maximumRadius: 4 } });
  const result = await clock.settle(new TestEndCombat(bot, { ...runtime, navigate }, footing, facts => evidence.push(facts))
    .preparePerch(42, new AbortController().signal, observation), 120_000);
  assert.equal(result.outcome, "perch_ready", result.reason ?? "");
  assert.equal(world.blockAt(new Vec3(3,65,0))!.name, "air");
  assert.ok(server.gameTime > 24_000);
  const endedAt = Date.now();
  const routeIndex = evidence.findIndex(row => row.details?.event === "stance_route");
  const route = evidence[routeIndex];
  assert.ok(route?.details.candidates.length > 0);
  assert.match(route.details.goalRevision, /^any\(/);
  const admissionIndex = evidence.findIndex((row, i) => i > routeIndex && row.details?.event === "dig_admission" && row.details.admitted);
  const admission = evidence[admissionIndex];
  assert.ok(admission, "captured actual aim at the physical issue boundary");
  assert.ok(new Vec3(...[admission.details.actualEye.x, admission.details.actualEye.y, admission.details.actualEye.z] as [number,number,number])
    .distanceTo(new Vec3(admission.details.selectedAim.x, admission.details.selectedAim.y, admission.details.selectedAim.z)) <= 4.5);
  const resultIndex = evidence.findIndex((row, i) => i > admissionIndex && row.details?.event === "dig_result");
  const windowIndex = evidence.findIndex((row, i) => i > resultIndex && row.details?.event === "window_reobserved");
  assert.ok(windowIndex > resultIndex && resultIndex > admissionIndex && admissionIndex > routeIndex);
  for (const row of [route, admission, evidence[resultIndex], evidence[windowIndex]]) {
    assert.deepEqual([row.boundary, row.reason, row.targetId], ["dragon_perch", "preparation_sightline", 42]);
    assert.ok(row.atMs >= startedAt && row.atMs <= endedAt);
    for (const key of ["sourceBlock", "stateId", "originalRayDistance", "goalRevision", "candidates"])
      assert.deepEqual(row.details[key], route.details[key], `joined ${key}`);
  }
  assert.deepEqual(route.details.sourceBlock, { x: 3, y: 65, z: 0 });
  assert.ok(route.details.originalRayDistance > 4.5);
  assert.deepEqual(evidence[resultIndex].details.actualArrival, admission.details.actualArrival);
  assert.equal(evidence[resultIndex].details.result.kind, "arrived");
  assert.notEqual(evidence[resultIndex].details.afterStateId, route.details.stateId);
  assert.equal(evidence[windowIndex].details.afterStateId, evidence[resultIndex].details.afterStateId);
  assert.equal(typeof evidence[windowIndex].details.clear, "boolean");
  const next = await clock.settle(runtime.navigate({ goal: exactBlockGoal(new Vec3(7,61,0)), movements: createMovements(bot) }), 10_000);
  assert.equal(next.status, "completed");
});

const EXITS = ["request cancel", "active cancel", "reflex", "silence", "stopped", "death", "disconnect",
  "dimension", "identity", "landing", "damage", "cloud", "support", "timeout", "cleanup throws"] as const;
// Only the route has a separate configured deadline. Dig/aim/equip use the existing stopped-server dig backstop.
for (const rate of [20, 10]) for (const stage of ["route", "dig", "aim", "equip"] as const) for (const exit of EXITS.filter(exit => exit !== "timeout" || stage === "route"))
  test(`preparation ${stage} releases on ${exit} at ${rate} tps`, async () => {
    const scene = sightlineScene(rate), { bot, clock, server } = scene;
    using _timers = clock.install();
    await using runtime = createNavigationRuntime(bot);
    using footing = new FootingRecovery(bot, runtime.world);
    createMovements(bot); swingReadiness(bot);
    const runner = new ActionRunner({ clock, worldAge: () => bot.time.age, physicsStallMs: 1_000 });
    const observe = () => runner.observePhysicsTick();
    bot.on("physicsTick", observe);
    const disconnected = () => { bot.physicsEnabled = false; server.stop(); runner.disconnect("test disconnect"); };
    bot._client.on("end", disconnected);
    using cleanup = new DisposableStack();
    cleanup.defer(() => bot.off("physicsTick", observe));
    cleanup.defer(() => bot._client.off("end", disconnected));
    const baseline = () => [listenerCounts(bot), listenerCounts(bot._client), clock.pendingGlobalTimers(), clock.pendingTimers()];
    let selected = false, inStage = false, injected = false, settled = 0, routes = 0, digs = 0, reflexSafe = false;
    let frozenAge = 0, reflex: Promise<unknown> = Promise.resolve();
    let digSignal: AbortSignal | undefined;
    const clear = bot.clearControlStates.bind(bot);
    cleanup.defer(() => { bot.clearControlStates = clear; });
    const look = bot.lookAt.bind(bot), equip = bot.equip.bind(bot);
    bot.lookAt = async (point, force) => {
      await look(point, force);
      if (stage === "aim" && digSignal && !injected) { inStage = true; await waitForPhysicsTicks(bot, 1, digSignal); }
    };
    bot.equip = async (item, destination) => {
      await equip(item, destination);
      if (stage === "equip" && digSignal && !injected) { inStage = true; await waitForPhysicsTicks(bot, 1, digSignal); }
    };
    const navigation: NavigationRuntime = { ...runtime,
      navigate: options => {
        routes++;
        const goal = options.goal.resolve({} as never);
        inStage = stage === "route" && selected && goal.kind === "active" && goal.revision.startsWith("any(");
        return runtime.navigate({ ...options, ...(exit === "timeout" && inStage && { timeoutMs: 1 }), searchLimits: { maximumRadius: 4 } });
      },
      breakBlockInPlace: async options => {
        digs++; inStage = stage === "dig";
        if (stage === "equip") await equip(bot.inventory.items().find(item => item.name === "diamond_sword")!, "hand");
        digSignal = options.signal;
        return runtime.breakBlockInPlace(options);
      } };
    const controller = createTestCombatController(bot, navigation, undefined, footing);
    controller.onDecision(event => {
      if (event.kind === "response" && (event.evidence as { reason?: string }).reason === "preparation_sightline") selected = true;
    });
    const before = baseline();
    const tick = () => {
      if (!inStage || injected) return;
      injected = true;
      if (exit === "request cancel") runner.cancelRequest(runner.request()!.id, "request stop");
      if (exit === "active cancel") runner.cancelActive("active stop");
      if (exit === "silence") bot.physicsEnabled = false;
      if (exit === "stopped") { server.stop(); frozenAge = server.gameTime; }
      if (exit === "death") scene.combat.setHealth(0);
      if (exit === "disconnect") bot._client.emit("end", "test disconnect");
      if (exit === "dimension") bot.game.dimension = "overworld";
      if (exit === "identity") scene.entities.remove(42);
      if (exit === "landing") Object.assign(bot.entities[42]!.metadata, { 16: 2 });
      if (exit === "damage") scene.combat.setHealth(19);
      if (exit === "cloud") scene.entities.spawn({ id: 7, name: "area_effect_cloud", position: bot.entity.position.offset(0,2,0),
        metadata: { 8: 7, 10: { type: "dragon_breath" } } });
      if (exit === "support") scene.world.setCell(bot.entity.position.floored().offset(0,-1,0), "air");
      if (exit === "cleanup throws") {
        bot.clearControlStates = () => { clear(); bot.clearControlStates = clear; throw new Error("cleanup sentinel"); };
        runner.cancelActive("cleanup test");
      }
      if (exit === "reflex") {
        const claim = runner.claim("hostile_reflex", "test handoff", async signal => {
          assert.equal(runtime.active, false);
          assert.ok(Object.values(bot.controlState).every(value => !value));
          bot.setControlState("jump", true);
          await waitForPhysicsTicks(bot, 5, signal);
          reflexSafe = bot.getControlState("jump"); bot.setControlState("jump", false);
          return { value: null, continuation: { kind: "return" as const, reason: "reflex retained authority" } };
        });
        assert.equal(claim.kind, "claimed");
        if (claim.kind === "claimed") reflex = claim.outcome;
      }
    };
    bot.prependListener("physicsTick", tick);
    cleanup.defer(() => bot.off("physicsTick", tick));
    const action = createPrepareDragonPerchAction(bot, { ...controller, runEnd: (input, signal) => {
      if (input.kind === "prepare_perch") input.observation.preparationTarget = new Vec3(6,60,0);
      return controller.runEnd(input, signal);
    } });
    const pending = runner.run(action, { entity_id: 42 }).finally(() => { settled++; });
    if (["stopped", "dimension", "identity", "cloud", "support", "disconnect", "timeout"].includes(exit)) {
      await clock.advance(exit === "stopped" ? 30_000 : 15_000);
      if (frozenAge) {
        assert.equal(server.gameTime, frozenAge);
        assert.equal(scene.world.blockAt(new Vec3(3,65,0))!.name, "end_stone", "a stopped server confirms no excavation");
      }
      if (exit === "timeout" || (exit === "stopped" && stage !== "route") || exit === "disconnect")
        assert.equal(settled, 1, "the existing deadline/connection must settle without fallback cancellation");
      else runner.cancelActive("end bounded observation");
    }
    const receipt = await clock.settle(pending, 30_000);
    await clock.settle(reflex, 5_000);
    assert.equal(injected, true, `never entered ${stage}: ${JSON.stringify(receipt)}`);
    assert.equal(settled, 1);
    if (["request cancel", "active cancel", "reflex"].includes(exit)) assert.equal(receipt.result.status, "cancelled");
    if (exit === "silence") assert.match(JSON.stringify(receipt.result), /physics/i);
    if (exit === "landing") assert.match(JSON.stringify(receipt.result), /perch_approaching/);
    if (exit === "damage") assert.match(JSON.stringify(receipt.result), /PERCH_PREPARATION_DAMAGED/);
    if (exit === "timeout") assert.match(JSON.stringify(receipt.result), /timeout|timed out/i);
    if (exit === "stopped" && stage !== "route") assert.match(JSON.stringify(receipt.result), /DIG_SERVER_CLOCK_STOPPED/);
    if (exit === "disconnect") assert.match(JSON.stringify(receipt.result), /DISCONNECTED/);
    assert.equal(reflexSafe, exit === "reflex");
    assert.equal(runner.status().owner, "idle");
    bot.off("physicsTick", tick); bot.clearControlStates = clear;
    if (exit !== "disconnect") { bot.physicsEnabled = true; server.resume(); }
    bot.game.dimension = "the_end";
    if (bot.entities[7]) scene.entities.remove(7);
    scene.world.setCell(bot.entity.position.floored().offset(0,-1,0), "end_stone");
    const counts = [routes, digs];
    await clock.advance(45_000);
    assert.deepEqual([settled, routes, digs], [1, ...counts], "old deadlines cannot restart a route or dig");
    assert.equal(runtime.active, false);
    assert.ok(Object.values(bot.controlState).every(value => !value));
    if (exit === "disconnect") {
      const after = baseline();
      for (let emitter = 0; emitter < 2; emitter++) for (const [event, count] of Object.entries(after[emitter] as Record<string, number>))
        assert.ok(count <= ((before[emitter] as Record<string, number>)[event] ?? 0), `${event} leaked`);
      assert.equal(after[2], before[2], "disconnect also disposes connection-lifetime watches");
      assert.equal(after[3], before[3], "no injected-clock body watch survives disconnection");
      const refused = await runner.run(action, { entity_id: 42 });
      assert.equal(refused.result.status, "failed");
      assert.match(JSON.stringify(refused.result), /MINECRAFT_DISCONNECTED/);
    } else assert.deepEqual(baseline(), before);
    // End is terminal for the old runner/client. Success after it uses a fresh connected lifecycle on the same clock.
    const successor = exit === "disconnect" ? createFakeBot({ clock, groundY: 63, simulatePhysics: true, position: new Vec3(0.5,64,0.5) }) : scene;
    await using connected = exit === "disconnect" ? createNavigationRuntime(successor.bot) : null;
    const destination = successor.bot.entity.position.floored().offset(0,0,1);
    successor.world.setCell(destination.offset(0,-1,0), "end_stone");
    const next = await clock.settle((connected ?? runtime).navigate({ goal: exactBlockGoal(destination), movements: createMovements(successor.bot) }), 10_000);
    assert.equal(next.status, "completed");
    assert.deepEqual(successor.bot.entity.position.floored(), destination);
  });
