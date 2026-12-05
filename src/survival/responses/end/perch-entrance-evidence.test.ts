import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { createMovements, createNavigationRuntime, exactBlockGoal, isSafeSupport, isPassable, isHeadPassable } from "../../../navigation/index.js";
import { createFakeBot, createFakeClock, listenerCounts } from "../../../test-support/fake-bot/index.js";
import { TestEndCombat, createTestCombatController } from "../../../test-support/combat.js";
import { createAttackDragonPerchAction } from "../../../actions/attack-dragon-perch/index.js";
import { ActionRunner } from "../../../session/action-runner.js";
import { PerchObservation } from "../../perception/combat/perch.js";
import { FootingRecovery } from "../footing.js";
import { swingReadiness } from "../../weapons/swing-readiness.js";
import { currentPerchEntranceAttempt, readPerchEntranceSafety, selectPerchEntrance, withPerchEntranceAttempt } from "./perch-entrance.js";
import { cloudExposure } from "../../../world/dragon-hazards.js";
for (const cause of [new Error("ordinary"), Object.create(null), null, undefined]) test("diagnostics preserve any thrown value", async () => {
  const scene = createFakeBot(); using observation = new PerchObservation(scene.bot, 42);
  const records: { reason: string; details: { cause: unknown; threw: boolean } }[] = [];
  let caught: unknown = Symbol("not caught");
  try { await withPerchEntranceAttempt(observation, 42, event => records.push(event as typeof records[number]), async () => { throw cause; }); }
  catch (error) { caught = error; }
  assert.equal(caught, cause);
  assert.equal(currentPerchEntranceAttempt(observation), undefined);
  const release = records.find(record => record.reason === "entrance_attempt_released");
  assert.equal(release?.details.threw, true);
  assert.notEqual(release?.details.cause, null);
});
async function settleAndCancel<T>(clock: ReturnType<typeof createFakeClock>, pending: Promise<T>, stop: AbortController): Promise<T> {
  try { return await clock.settle(pending, 30_000); }
  finally { stop.abort(new Error("test cleanup")); await clock.settle(pending, 10_000); }
}

test("the occupied fallback is distinguished from a local winner at the same feet", async () => {
  const scene = createFakeBot({ dimension: "the_end", groundY: null, position: new Vec3(0.5, 64, 0.5),
    cells: { "0,63,0": "end_stone", "10,63,0": "end_stone" } });
  await using runtime = createNavigationRuntime(scene.bot);
  scene.bot.entity.onGround = true;
  const records: { branch: string; feet: { x: number }; column: boolean | null; ray: boolean | null }[] = [];
  const observe = (record: { branch: string; feet: { x: number }; column: boolean | null; ray: boolean | null }) => records.push(record);
  const pocket = new Vec3(0, 60, 0);
  selectPerchEntrance(scene.bot, runtime.world, pocket, [], new Vec3(0.5, 100, 0.5), observe);
  scene.world.setCell(new Vec3(0, 63, 0), "air");
  scene.bot.entity.position.set(10.5, 64, 0.5);
  selectPerchEntrance(scene.bot, runtime.world, pocket, [], new Vec3(10.5, 100, 0.5), observe);
  scene.world.setCell(new Vec3(10, 63, 0), "air");
  selectPerchEntrance(scene.bot, runtime.world, pocket, [], new Vec3(10.5, 100, 0.5), observe);
  scene.bot.entity.position.x = 50;
  assert.deepEqual(records.map(record => [record.branch, record.feet.x, record.column, record.ray]),
    [["pocket_columns", 0.5, null, null], ["current_surface", 10.5, true, true], ["none", 10.5, null, null]]);
});
for (const [support, body, head, expected] of [
  ["end_stone", "air", "air", true], ["magma_block", "air", "air", false],
  ["air", "air", "air", false], ["end_stone", "lava", "air", false],
  ["end_stone", "air", "cobweb", false],
] as const) test(`safety evidence retains ${support}/${body}/${head} observations`, async () => {
  const scene = createFakeBot({ groundY: null, cells: { "0,63,0": support, "0,64,0": body, "0,65,0": head } });
  await using runtime = createNavigationRuntime(scene.bot);
  const safety = readPerchEntranceSafety(runtime.world, new Vec3(0, 64, 0), []);
  assert.deepEqual([safety.safeSupport, safety.bodyPassable, safety.headPassable],
    [isSafeSupport(safety.support), isPassable(safety.body), isHeadPassable(safety.head)]);
  assert.equal(isSafeSupport(safety.support) && isPassable(safety.body) && isHeadPassable(safety.head), expected);
  assert.equal(safety.clear, expected);
});
for (const [x, clear] of [[7.8, true], [7.79, false]] as const) test(`safety evidence retains cloud exposure at x=${x}`, async () => {
  const scene = createFakeBot({ groundY: 63 });
  await using runtime = createNavigationRuntime(scene.bot);
  const safety = readPerchEntranceSafety(runtime.world, new Vec3(0, 64, 0), [{ id: 1, x, y: 64, z: 0.5, radius: 7 }]);
  assert.equal(safety.exposures[0]!.exposure, cloudExposure(safety.exposures[0]!.cloud, safety.centre));
  assert.equal(cloudExposure(safety.exposures[0]!.cloud, safety.centre) === 0, clear);
  assert.equal(safety.clear, clear);
});
for (const y of [63, 64, 65]) test(`unloaded observation at y=${y} remains unknown and unsafe`, async () => {
  const scene = createFakeBot({ groundY: 63 });
  await using runtime = createNavigationRuntime(scene.bot);
  const view = runtime.world;
  const world = { ...view, blockAt: (x: number, atY: number, z: number) => view.blockAt(atY === y ? 100_000 : x, atY, z) };
  const safety = readPerchEntranceSafety(world, new Vec3(0, 64, 0), []);
  assert.equal((y === 63 ? safety.support : y === 64 ? safety.body : safety.head).kind, "unloaded");
  assert.equal(safety.clear, false);
});
test("later cloud and world changes do not rewrite a safety snapshot", async () => {
  const scene = createFakeBot({ groundY: 63 });
  await using runtime = createNavigationRuntime(scene.bot);
  const cloud = { id: 1, x: 7.8, y: 64, z: 0.5, radius: 7 };
  const safety = readPerchEntranceSafety(runtime.world, new Vec3(0, 64, 0), [cloud]);
  scene.world.setCell(new Vec3(0, 63, 0), "air"); cloud.x = 0.5;
  assert.equal(isSafeSupport(safety.support), true);
  assert.equal(safety.exposures[0]!.cloud.x, 7.8);
  assert.equal(safety.clear, true);
});
for (const rate of [20, 10]) test(`a registered request retains its ledger through reflex preemption at ${rate} tps`, async () => {
  const scene = createFakeBot({ dimension: "the_end", clock: createFakeClock({ mode: "mocked" }),
    position: new Vec3(0.5, 64, 0.5), groundY: 63, simulatePhysics: true, server: { ticksPerSecond: rate },
    entities: { 42: { name: "ender_dragon", position: new Vec3(0.5, 120, 0.5), metadata: { 9: 200, 16: 1 } } } });
  using _timers = scene.clock.install();
  await using runtime = createNavigationRuntime(scene.bot);
  using footing = new FootingRecovery(scene.bot, runtime.world);
  const combat = createTestCombatController(scene.bot, runtime, undefined, footing);
  const runner = new ActionRunner({ clock: scene.clock, worldAge: () => scene.bot.time.age });
  const tick = () => runner.observePhysicsTick(); scene.bot.on("physicsTick", tick);
  using cleanup = new DisposableStack(); cleanup.defer(() => scene.bot.off("physicsTick", tick));
  let first!: () => void, second!: () => void, third!: () => void, reflexStart!: () => void, release!: () => void;
  const firstSeen = new Promise<void>(resolve => { first = resolve; }), secondSeen = new Promise<void>(resolve => { second = resolve; });
  const thirdSeen = new Promise<void>(resolve => { third = resolve; }), held = new Promise<void>(resolve => { reflexStart = resolve; });
  const releaseReflex = new Promise<void>(resolve => { release = resolve; });
  const selections: { requestId: number; attemptId: number; selectionSequence: number }[] = [];
  const admissions: (typeof selections[number] & { admitted: boolean })[] = [], starts: typeof selections = [];
  const summaries: (typeof selections[number] & { selections: number; admissions: number; firstSelectionSequence: number | null;
    lastSelectionSequence: number | null; totalSelections: number; totalAdmissions: number; threw: boolean; cause: string; result: unknown })[] = [];
  cleanup.defer(combat.onDecision(event => {
    if (event.kind !== "response") return;
    const record = event.evidence as { reason?: string; details: typeof admissions[number] & typeof summaries[number] };
    if (record.reason === "entrance_selection") {
      selections.push(record.details); if (selections.length === 3) third();
    }
    if (record.reason === "entrance_attempt_started") starts.push(record.details);
    if (record.reason === "entrance_admission") { admissions.push(record.details); if (admissions.length === 1) first(); if (admissions.length === 2) second(); }
    if (record.reason === "entrance_attempt_released") summaries.push(record.details);
  }));
  const action = createAttackDragonPerchAction(scene.bot, { ...combat, runEnd: (input, signal) => {
    if (input.kind === "perch") input.observation.preparationTarget ??= new Vec3(0, 60, 6);
    return combat.runEnd(input, signal);
  } });
  swingReadiness(scene.bot); createMovements(scene.bot);
  const census = () => [listenerCounts(scene.bot), listenerCounts(scene.bot._client), scene.clock.pendingTimers(), scene.clock.pendingGlobalTimers()];
  const before = census();
  let settlements = 0; const pending = runner.run(action, { entity_id: 42 }).finally(() => { settlements++; });
  try {
    await scene.clock.settle(firstSeen, 15_000);
    const claim = runner.claim("hostile_reflex", "test preemption", async () => {
      scene.bot.setControlState("jump", true); reflexStart(); await releaseReflex;
      assert.equal(scene.bot.getControlState("jump"), true); scene.bot.setControlState("jump", false);
      return { value: null, continuation: { kind: "resume" as const } };
    });
    assert.equal(claim.kind, "claimed"); if (claim.kind !== "claimed") throw new Error("reflex not claimed");
    await scene.clock.settle(held, 15_000); release(); await scene.clock.settle(claim.outcome, 15_000);
    await scene.clock.settle(secondSeen, 15_000);
    runner.cancelActive("test complete"); const receipt = await scene.clock.settle(pending, 15_000); if (receipt.result.status === "succeeded" || !receipt.interruptions) throw new Error("missing cancellation receipt");
    assert.deepEqual(summaries.map(s => [s.result, s.threw, s.cause]), [[null, true, `BodyAbort: ${receipt.interruptions[0]}`], [null, true, `BodyAbort: ${receipt.result.error}`]]);
    assert.deepEqual([receipt.action, receipt.result.status, receipt.result.error, receipt.interruptions, settlements], ["attack_dragon_perch", "cancelled", "test complete", ["test preemption"], 1]);
    assert.equal(selections[0]!.requestId, selections[1]!.requestId);
    assert.deepEqual(selections.map(s => [s.attemptId, s.selectionSequence]), [[1, 1], [2, 2]]);
    assert.deepEqual(admissions.map(s => [s.requestId, s.attemptId, s.selectionSequence]), selections.map(s => [s.requestId, s.attemptId, s.selectionSequence]));
    assert.ok(admissions.every(s => s.admitted));
    assert.deepEqual(starts.map(s => [s.requestId, s.attemptId]), summaries.map(s => [s.requestId, s.attemptId]));
    assert.deepEqual(summaries.map(s => [s.attemptId, s.selections, s.admissions, s.firstSelectionSequence,
      s.lastSelectionSequence, s.totalSelections, s.totalAdmissions]), [[1, 1, 1, 1, 1, 1, 1], [2, 1, 1, 2, 2, 2, 2]]);
    const next = runner.run(action, { entity_id: 42 }); await scene.clock.settle(thirdSeen, 15_000);
    runner.cancelActive("second request complete"); await scene.clock.settle(next, 15_000);
    assert.notEqual(selections[2]!.requestId, selections[0]!.requestId);
    assert.deepEqual([selections[2]!.attemptId, selections[2]!.selectionSequence], [1, 1]);
    assert.equal(runner.status().owner, "idle");
    const count = selections.length + admissions.length + summaries.length + starts.length;
    await scene.clock.advance(10_000);
    assert.equal(selections.length + admissions.length + summaries.length + starts.length, count); assert.equal(settlements, 1);
    assert.deepEqual(census(), before);
    for (const key of ["forward", "back", "left", "right", "jump", "sprint", "sneak"] as const)
      assert.equal(scene.bot.getControlState(key), false);
    const successor = await scene.clock.settle(runtime.navigate({ goal: exactBlockGoal(new Vec3(1, 64, 1)),
      movements: createMovements(scene.bot), signal: new AbortController().signal }), 15_000);
    assert.equal(successor.status, "completed");
  } finally { release(); runner.cancelActive("cleanup"); await scene.clock.settle(pending, 15_000).catch(() => {}); }
});
for (const rate of [20, 10]) for (const exit of ["sink", "stopped"] as const)
  test(`${exit} preserves cleanup and a successor route at ${rate} tps`, async () => {
    const scene = createFakeBot({ dimension: "the_end", clock: createFakeClock({ mode: "mocked" }),
      position: new Vec3(0.5, 64, 0.5), groundY: 63, simulatePhysics: true, server: { ticksPerSecond: rate },
      entities: { 42: { name: "ender_dragon", position: new Vec3(0.5, 120, 0.5), metadata: { 9: 200, 16: 1 } } } });
    using _timers = scene.clock.install();
    await using runtime = createNavigationRuntime(scene.bot);
    using footing = new FootingRecovery(scene.bot, runtime.world);
    const stop = new AbortController(), sentinel = new Error("stop after admission");
    let attempts = 0;
    const records: { reason?: string; atMs: number; details?: { selectionSequence?: number; destination?: unknown } }[] = [];
    const end = new TestEndCombat(scene.bot, runtime, footing, facts => {
      const record = facts as typeof records[number], reason = record.reason; records.push(record);
      if (reason?.startsWith("entrance_")) { attempts++; if (exit === "sink") throw new Error("diagnostic sink"); }
      if (reason === "moving_to_surface_entrance" && exit === "stopped") scene.server.stop();
      if (reason === "waiting_for_perched_head" && exit === "sink") stop.abort(sentinel);
    });
    using observation = new PerchObservation(scene.bot, 42);
    observation.preparationTarget = new Vec3(0, 60, 6);
    swingReadiness(scene.bot); createMovements(scene.bot);
    const census = () => [listenerCounts(scene.bot), listenerCounts(scene.bot._client), scene.clock.pendingTimers(), scene.clock.pendingGlobalTimers()];
    const before = census(), age = scene.bot.time.age;
    let settlements = 0; const pending = end.perch(42, stop.signal, observation).catch(error => error).finally(() => { settlements++; });
    if (exit === "stopped") {
      await scene.clock.advance(5_000);
      stop.abort(sentinel);
    }
    assert.equal(await settleAndCancel(scene.clock, pending, stop), sentinel);
    assert.ok(attempts >= 3);
    assert.equal(records.filter(record => record.reason === "entrance_attempt_started").length, 1);
    assert.equal(records.filter(record => record.reason === "entrance_attempt_released").length, 1);
    if (exit === "stopped") {
      assert.equal(scene.bot.time.age, age); scene.server.resume();
      const ids = records.filter(record => record.reason === "entrance_selection").map(record => record.details!.selectionSequence);
      assert.ok(ids.length > 1); assert.deepEqual(ids, ids.map((_, index) => index + 1));
      const selected = records.filter(record => record.reason === "entrance_selection");
      assert.ok(selected[1]!.atMs - selected[0]!.atMs < 2_000);
      assert.deepEqual(records.find(record => record.reason === "moving_to_surface_entrance")?.details,
        { destination: { x: 0, y: 64, z: 4 } });
    }
    assert.equal(runtime.active, false);
    const count = records.length;
    await scene.clock.advance(10_000);
    assert.equal(records.length, count); assert.equal(settlements, 1);
    assert.deepEqual(census(), before);
    for (const key of ["forward", "back", "left", "right", "jump", "sprint", "sneak"] as const)
      assert.equal(scene.bot.getControlState(key), false);
    const next = await scene.clock.settle(runtime.navigate({ goal: exactBlockGoal(new Vec3(1, 64, 1)),
      movements: createMovements(scene.bot), signal: new AbortController().signal }), 15_000);
    assert.equal(next.status, "completed");
  });
test("heartbeats during an outstanding route do not create selections", async () => {
  const scene = createFakeBot({ dimension: "the_end", clock: createFakeClock({ mode: "mocked" }), position: new Vec3(0.5, 64, 0.5),
    groundY: 63, simulatePhysics: true, entities: { 42: { name: "ender_dragon", position: new Vec3(0.5, 120, 0.5), metadata: { 9: 200, 16: 1 } } } });
  using _timers = scene.clock.install(); await using runtime = createNavigationRuntime(scene.bot);
  using footing = new FootingRecovery(scene.bot, runtime.world); using observation = new PerchObservation(scene.bot, 42);
  observation.preparationTarget = new Vec3(0, 60, 6);
  let entered!: () => void; const route = new Promise<void>(resolve => { entered = resolve; });
  const navigation = { ...runtime, world: runtime.world, navigate: (options: Parameters<typeof runtime.navigate>[0]) => {
    entered(); return new Promise<Awaited<ReturnType<typeof runtime.navigate>>>((_, reject) => options.signal!.addEventListener("abort", () => reject(options.signal!.reason), { once: true }));
  } };
  const records: { reason: string; details: unknown }[] = [], stop = new AbortController();
  const end = new TestEndCombat(scene.bot, navigation, footing, event => records.push(event as typeof records[number]));
  const pending = end.perch(42, stop.signal, observation).catch(error => error);
  try {
    await scene.clock.settle(route, 15_000); const count = records.filter(r => r.reason === "entrance_selection" || r.reason === "entrance_admission").length;
    await scene.clock.advance(6_000);
    assert.equal(records.filter(r => r.reason === "entrance_selection" || r.reason === "entrance_admission").length, count);
    assert.ok(records.filter(r => r.reason === "moving_to_surface_entrance").length >= 2);
  } finally { stop.abort(); await scene.clock.settle(pending, 15_000); }
});
for (const rate of [20, 10]) for (const exit of ["death", "dimension", "missing", "none"] as const)
  test(`early ${exit} records an empty attempt at ${rate} tps`, async () => {
    const scene = createFakeBot({ dimension: "the_end", groundY: null, server: { ticksPerSecond: rate },
      entities: { 42: { name: "ender_dragon", position: { x: 0, y: 120, z: 0 }, metadata: { 9: 200, 16: exit === "none" ? 1 : 0 } } } });
    await using runtime = createNavigationRuntime(scene.bot);
    using footing = new FootingRecovery(scene.bot, runtime.world);
    using observation = new PerchObservation(scene.bot, 42);
    if (exit === "death") scene.bot.emit("entityDead", scene.bot.entities[42]);
    if (exit === "dimension") scene.bot.game.dimension = "overworld";
    if (exit === "missing") scene.entities.remove(42);
    if (exit === "none") observation.preparationTarget = new Vec3(0, 60, 6);
    const records: { reason: string; details: { selections: number; admissions: number; firstSelectionSequence: number | null;
      lastSelectionSequence: number | null; totalSelections: number; totalAdmissions: number } }[] = [];
    const end = new TestEndCombat(scene.bot, runtime, footing, facts => records.push(facts as typeof records[number]));
    const result = await end.perch(42, new AbortController().signal, observation);
    assert.equal(result.outcome, exit === "death" ? "dragon_died" : "stopped");
    const summaries = records.filter(record => record.reason === "entrance_attempt_released");
    assert.equal(summaries.length, 1);
    const summary = summaries[0]!.details;
    const selections = exit === "none" ? 1 : 0;
    assert.deepEqual([summary.selections, summary.admissions, summary.firstSelectionSequence, summary.lastSelectionSequence,
      summary.totalSelections, summary.totalAdmissions], [selections, 0, selections || null, selections || null, selections, 0]);
    if (exit === "none") assert.equal((records.find(record => record.reason === "entrance_selection")?.details as { branch?: string }).branch, "none");
  });
for (const rate of [20, 10]) test(`cancellation at selection retains a zero-admission summary at ${rate} tps`, async () => {
  const scene = createFakeBot({ dimension: "the_end", clock: createFakeClock({ mode: "mocked" }),
    position: new Vec3(0.5, 70, 0.5), groundY: 63, simulatePhysics: true, server: { ticksPerSecond: rate },
    entities: { 42: { name: "ender_dragon", position: new Vec3(0.5, 120, 0.5), metadata: { 9: 200, 16: 1 } } } });
  using _timers = scene.clock.install();
  await using runtime = createNavigationRuntime(scene.bot);
  using footing = new FootingRecovery(scene.bot, runtime.world);
  using observation = new PerchObservation(scene.bot, 42);
  observation.preparationTarget = new Vec3(0, 60, 6);
  const stop = new AbortController(), sentinel = new Error("selection interrupted");
  scene.bot.entity.onGround = false;
  const records: { reason: string; details: { selections: number; admissions: number; cause: string } }[] = [];
  const end = new TestEndCombat(scene.bot, runtime, footing, facts => {
    const record = facts as typeof records[number]; records.push(record);
    if (record.reason === "entrance_selection") stop.abort(sentinel);
  });
  const pending = end.perch(42, stop.signal, observation).catch(error => error);
  const outcome = await settleAndCancel(scene.clock, pending, stop);
  assert.ok(records.some(record => record.reason === "entrance_selection"), "missing selection record");
  assert.equal(outcome, sentinel);
  const summary = records.find(record => record.reason === "entrance_attempt_released");
  assert.ok(summary, "missing attempt release");
  assert.deepEqual([summary.details.selections, summary.details.admissions, summary.details.cause], [1, 0, String(sentinel)]);
});
for (const rate of [20, 10]) for (const change of ["support", "phase", "cloud"] as const)
  test(`${change} change after selection is refused before navigation at ${rate} tps`, async () => {
    const scene = createFakeBot({ dimension: "the_end", clock: createFakeClock({ mode: "mocked" }),
      position: new Vec3(0.5, 70, 0.5), groundY: 63, simulatePhysics: true, server: { ticksPerSecond: rate },
      entities: { 42: { name: "ender_dragon", position: new Vec3(0.5, 120, 0.5), metadata: { 9: 200, 16: 1 } } } });
    using _timers = scene.clock.install();
    await using runtime = createNavigationRuntime(scene.bot);
    using footing = new FootingRecovery(scene.bot, runtime.world);
    using observation = new PerchObservation(scene.bot, 42);
    observation.preparationTarget = new Vec3(0, 60, 6);
    let routes = 0;
    const navigation = { ...runtime, world: runtime.world, navigate: async (options: Parameters<typeof runtime.navigate>[0]) => {
      routes++; return runtime.navigate(options);
    } };
    const stop = new AbortController(), sentinel = new Error("admission recorded");
    type Safety = ReturnType<typeof readPerchEntranceSafety>;
    const records: { reason: string; details: { requestId: number; attemptId: number; selectionSequence: number;
      destination: { x: number; y: number; z: number }; admitted: boolean; phase: number; targetId: number;
      targetValid: boolean; sameTarget: boolean; dimension: string; selectedDimension: string; safety: Safety } }[] = [];
    const end = new TestEndCombat(scene.bot, navigation, footing, facts => {
      const record = facts as typeof records[number]; records.push(record);
      if (record.reason === "entrance_selection") {
        if (change === "support") { const p = record.details.destination; scene.world.setCell(new Vec3(p.x, p.y - 1, p.z), "air"); }
        else if (change === "phase") Object.assign(scene.bot.entities[42]!.metadata, { 16: 0 });
        else { const p = record.details.destination; scene.entities.spawn({ id: 7, name: "area_effect_cloud",
          position: { x: p.x + 0.5, y: p.y, z: p.z + 0.5 }, metadata: { 8: 7, 10: { type: "dragon_breath" } } }); }
      }
      if (record.reason === "entrance_admission") stop.abort(sentinel);
    });
    await settleAndCancel(scene.clock, end.perch(42, stop.signal, observation).catch(error => error), stop);
    const selection = records.find(record => record.reason === "entrance_selection")!.details;
    const admission = records.find(record => record.reason === "entrance_admission")!.details;
    for (const safety of [selection.safety, admission.safety]) {
      assert.deepEqual([safety.safeSupport, safety.bodyPassable, safety.headPassable],
        [isSafeSupport(safety.support), isPassable(safety.body), isHeadPassable(safety.head)]);
      for (const exposure of safety.exposures) assert.equal(exposure.exposure, cloudExposure(exposure.cloud, safety.centre));
      assert.equal(safety.clear, safety.safeSupport && safety.bodyPassable && safety.headPassable && safety.exposures.every(e => e.exposure === 0));
    }
    assert.deepEqual([admission.requestId, admission.attemptId, admission.selectionSequence],
      [selection.requestId, selection.attemptId, selection.selectionSequence]);
    assert.deepEqual([admission.phase, admission.targetId, admission.targetValid, admission.sameTarget, admission.dimension, admission.selectedDimension],
      [change === "phase" ? 0 : 1, 42, true, true, "the_end", "the_end"]);
    assert.equal(selection.safety.clear, true);
    assert.equal(admission.safety.clear, change === "phase");
    assert.equal(admission.admitted, false);
    assert.equal(routes, 0);
  });
for (const rate of [20, 10]) for (const failure of ["navigation", "cleanup"] as const)
  test(`${failure} rejection retains its cause and attempt summary at ${rate} tps`, async () => {
    const scene = createFakeBot({ dimension: "the_end", clock: createFakeClock({ mode: "mocked" }),
      position: new Vec3(0.5, 64, 0.5), groundY: 63, simulatePhysics: true, server: { ticksPerSecond: rate },
      entities: { 42: { name: "ender_dragon", position: new Vec3(0.5, 120, 0.5), metadata: { 9: 200, 16: 1 } } } });
    using _timers = scene.clock.install();
    await using runtime = createNavigationRuntime(scene.bot);
    using footing = new FootingRecovery(scene.bot, runtime.world);
    using observation = new PerchObservation(scene.bot, 42);
    observation.preparationTarget = new Vec3(0, 60, 6);
    const sentinel = new Error(`${failure} sentinel`), clear = scene.bot.clearControlStates.bind(scene.bot);
    const navigation = { ...runtime, world: runtime.world, navigate: async (options: Parameters<typeof runtime.navigate>[0]) => {
      const result = await runtime.navigate(options); if (failure === "navigation") throw sentinel; return result;
    } };
    const records: { reason: string; details: { selections: number; admissions: number; cause: string } }[] = [];
    const end = new TestEndCombat(scene.bot, navigation, footing, facts => {
      const record = facts as typeof records[number]; records.push(record);
      if (failure === "cleanup" && record.reason === "waiting_for_perched_head") scene.combat.updateEntityHealth(42, 0);
      if (failure === "cleanup" && record.reason === "request_releasing") scene.bot.clearControlStates = () => { clear(); throw sentinel; };
    });
    try {
      const result = await scene.clock.settle(end.perch(42, new AbortController().signal, observation).catch(error => error), 30_000);
      assert.equal(result, sentinel);
      const summaries = records.filter(record => record.reason === "entrance_attempt_released");
      assert.equal(summaries.length, 1);
      assert.deepEqual([summaries[0]!.details.selections, summaries[0]!.details.admissions, summaries[0]!.details.cause], [1, 1, String(sentinel)]);
    } finally { scene.bot.clearControlStates = clear; }
  });
