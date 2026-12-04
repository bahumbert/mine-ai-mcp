/** Which surface cell beside the prepared passage the strafing dragon's sightline may use, and its owned route. */
import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { createMovements, createNavigationRuntime, exactBlockGoal, type NavigationRuntime } from "../../../navigation/index.js";
import { createAttackDragonPerchAction } from "../../../actions/attack-dragon-perch/index.js";
import { ActionRunner } from "../../../session/action-runner.js";
import { TestEndCombat, createTestCombatController } from "../../../test-support/combat.js";
import { swingReadiness } from "../../weapons/swing-readiness.js";
import { createFakeBot, createFakeClock, listenerCounts, type FakeBotOptions, type FakeCell, type FakeEntitySpec }
  from "../../../test-support/fake-bot/index.js";
import { dragonExposure, readDragonBreathHazards } from "../../../world/dragon-hazards.js";
import { physicsTicksUntil, waitForPhysicsTicks } from "../../../utils/physics-ticks.js";
import { PerchObservation } from "../../perception/combat/perch.js";
import { FootingRecovery } from "../footing.js";
import { selectPerchEntrance } from "./perch-entrance.js";

// Feet, cloud 123 and the requested cell (1,62,6) of full-10-b1 t00032 call 17
// (reports/2026-11-28-dragon-full-failure-analysis.md). The terrain around them was not recorded:
// the supports and the farther cell are arranged for the predicate.
const FEET = new Vec3(0.5067873928091149, 60, 6.352455373667999);
const POCKET = new Vec3(0, 60, 6);
const NEAR = new Vec3(1, 62, 6), FAR = new Vec3(2, 64, 6);
const SUPPORTS = { "0,59,6": "end_stone", "1,61,6": "end_stone", "2,63,6": "end_stone" };
const breath = (x: number, y: number, z: number, radius = 7): FakeEntitySpec =>
  ({ name: "area_effect_cloud", position: new Vec3(x, y, z), metadata: { 8: radius, 10: { type: "dragon_breath" } } });
const RECORDED = breath(2, 62.693065170322505, 6.442109866461404);
const OVER_FAR = breath(2.5, 63.7, 6.5);

/** The End on a mocked clock with real navigation: the shared fake answers every block, entity and tick. */
function entranceScene(options: FakeBotOptions) {
  const harness = createFakeBot({ dimension: "the_end", clock: createFakeClock({ mode: "mocked" }), groundY: null, ...options });
  const timers = harness.clock.install();
  const runtime = createNavigationRuntime(harness.bot);
  const footing = new FootingRecovery(harness.bot, runtime.world);
  return { ...harness, runtime, footing,
    async [Symbol.asyncDispose]() { footing[Symbol.dispose](); await runtime[Symbol.asyncDispose](); timers[Symbol.dispose](); } };
}

/** `unloaded` hides one cell from the selector's world view, answering as navigation's own view does far outside the sent chunks. */
function select(scene: ReturnType<typeof entranceScene>, unloaded?: Vec3): Vec3 | null {
  const view = scene.runtime.world;
  return selectPerchEntrance(scene.bot, { ...view, blockAt: (x, y, z) =>
    view.blockAt(unloaded?.equals(new Vec3(x, y, z)) ? 100_000 : x, y, z) }, POCKET, readDragonBreathHazards(scene.bot));
}

type Column = { readonly cells?: Record<string, FakeCell>; readonly clouds?: FakeEntitySpec[]; readonly feet?: Vec3; readonly unloaded?: Vec3; readonly entrance: Vec3 | null };
const OVER_LOWER = { ...SUPPORTS, "2,63,6": "air" };
const SELECTION: Record<string, Column> = {
  "the nearest clear cell": { entrance: NEAR },
  "the farther cell when the recorded cloud holds the nearer one": { clouds: [RECORDED], entrance: FAR },
  // The bot stands above these two clouds' tops (feet 64), west enough that (1,62,6) stays the nearer cell.
  "a cell whose feet are level with a cloud's top": { clouds: [breath(1.5, 61.5, 6.5)], feet: new Vec3(-4.5, 64, 6.5), entrance: NEAR },
  "not a cell just below a cloud's top": { clouds: [breath(1.5, 61.51, 6.5)], feet: new Vec3(-4.5, 64, 6.5), entrance: FAR },
  "a cell exactly on a cloud's horizontal edge": { clouds: [breath(8.8, 62, 6.5)], entrance: NEAR },
  "not a cell just inside a cloud's edge": { clouds: [breath(8.79, 62, 6.5)], entrance: FAR },
  "not a cell on damaging support": { cells: { "1,61,6": "magma_block" }, entrance: FAR },
  "not a cell with a cobweb at the head": { cells: { "1,63,6": "cobweb" }, entrance: FAR },
  "not a cell with lava at the feet": { cells: { "1,62,6": "lava" }, entrance: FAR },
  "not a cell on unloaded support": { unloaded: new Vec3(1, 61, 6), entrance: FAR },
  "not a cell with an unloaded body": { unloaded: NEAR, entrance: FAR },
  "not a cell with an unloaded head": { unloaded: new Vec3(1, 63, 6), entrance: FAR },
  "nothing below an unsafe highest surface": { cells: { ...OVER_LOWER, "1,65,6": "magma_block" }, entrance: null },
  "nothing below a clouded highest surface": { cells: { ...OVER_LOWER, "1,65,6": "end_stone" }, clouds: [breath(1.5, 66, 6.5)], entrance: null },
  "nothing below a surface obstructed above the search": { cells: { ...OVER_LOWER, "1,76,6": "end_stone", "1,77,6": "end_stone" }, entrance: null },
  "nothing on or below a bottom slab": { cells: { ...OVER_LOWER, "1,65,6": "end_stone_brick_slab" }, entrance: null },
  "the lower x of two equally near columns": { cells: { ...OVER_LOWER, "-1,61,6": "end_stone" }, feet: new Vec3(0.5, 60, 6.5), entrance: new Vec3(-1, 62, 6) },
  "the lower z of two equally near columns": { cells: { "0,59,6": "end_stone", "0,61,5": "end_stone", "0,61,7": "end_stone" }, feet: new Vec3(0.5, 60, 6.5), entrance: new Vec3(0, 62, 5) },
};
for (const [name, column] of Object.entries(SELECTION)) test(`the strafe entrance is ${name}`, async () => {
  await using scene = entranceScene({ position: (column.feet ?? FEET).clone(), cells: { ...SUPPORTS, ...column.cells },
    entities: Object.fromEntries((column.clouds ?? []).map((cloud, index) => [123 + index, cloud])) });
  assert.equal(dragonExposure(scene.bot, scene.bot.entity.position), 0, "the bot's own cell stays clear");
  assert.deepEqual(select(scene, column.unloaded), column.entrance);
});

for (const [height, accepted] of [[61, false], [62, true], [77, true], [78, false]] as const) {
  test(`occupied surface at y=${height} respects the inherited scan bounds`, async () => {
    const feet = new Vec3(10, height, 6);
    await using scene = entranceScene({ position: feet.offset(0.5, 0, 0.5), cells: { [`10,${height - 1},6`]: "end_stone" } });
    scene.bot.entity.onGround = true;
    assert.deepEqual(selectPerchEntrance(scene.bot, scene.runtime.world, POCKET, [], feet.offset(0.5, 20, 0.5)), accepted ? feet : null);
  });
}

const CURRENT = new Vec3(10, 64, 6), SIGHTLINE = new Vec3(10.5, 100, 6.5);
const CURRENT_SELECTION: Record<string, { cells?: Record<string, FakeCell>; feet?: Vec3; airborne?: true;
  noTarget?: true; cloudX?: number; unloaded?: Vec3; expected?: Vec3 }> = {
  "clear supported ground": { expected: CURRENT },
  "a local candidate wins": { cells: { "1,63,6": "end_stone" }, expected: new Vec3(1, 64, 6) },
  "feet at pocket height": { feet: new Vec3(10, 60, 6), cells: { "10,59,6": "end_stone" } },
  "feet below pocket height": { feet: new Vec3(10, 59, 6), cells: { "10,58,6": "end_stone" } },
  "airborne": { airborne: true }, "no target": { noTarget: true },
  "loaded roof": { cells: { "10,70,6": "end_stone" } },
  "roof beyond scan blocks ray": { cells: { "10,80,6": "end_stone" } },
  "unsafe support": { cells: { "10,63,6": "magma_block" } },
  "blocked body": { cells: { "10,64,6": "lava" } }, "blocked head": { cells: { "10,65,6": "cobweb" } },
  "unknown support": { unloaded: new Vec3(10, 63, 6) }, "unknown body": { unloaded: CURRENT },
  "unknown head": { unloaded: new Vec3(10, 65, 6) }, "unknown ray midpoint": { unloaded: new Vec3(10, 80, 6) },
  "centred breath": { cloudX: 10.5 }, "exact breath edge": { cloudX: 17.8, expected: CURRENT },
  "just inside breath edge": { cloudX: 17.79 },
};
for (const [name, row] of Object.entries(CURRENT_SELECTION)) test(`occupied entrance requires ${name}`, async () => {
  await using scene = entranceScene({ position: (row.feet ?? CURRENT).offset(0.5, 0, 0.5),
    cells: { "10,63,6": "end_stone", ...row.cells },
    entities: row.cloudX === undefined ? {} : { 123: breath(row.cloudX, 64, 6.5) } });
  scene.bot.entity.onGround = !row.airborne;
  const view = scene.runtime.world;
  const world = { ...view, blockAt: (x: number, y: number, z: number) =>
    view.blockAt(row.unloaded?.equals(new Vec3(x, y, z)) ? 100_000 : x, y, z) };
  assert.deepEqual(selectPerchEntrance(scene.bot, world, POCKET, readDragonBreathHazards(scene.bot),
    row.noTarget ? undefined : SIGHTLINE), row.expected ?? null);
});

// Recorded endpoints and the cloud covering all 25 centres: count-evidence.json in run-data-red-pe (2026-12-04).
// Only these observations are historical; the flat support and loaded clear sky are arranged, not a terrain replay.
const ENDPOINTS = [
  [-6, 0, -18.522346582858216, 0.5004506309291341, -9.410291676243471, 64, -0.6220723977191802],
  [0, -6, -6.51371896486441, 0.47794364707469134, -1.4956894929236955, 64, -7.679275013284882],
  [0, -6, -7.496475896672894, 2.3384142451662364, -1.5669281002717432, 63.7531999805212, -3.5659949320756845],
  [-6, 0, -14.385148422149488, 7.384530751575979, -5.217206750302391, 64, 2.929101476948294],
  [-6, 0, -16.49964729737516, 3.517891884835947, -7.571755660572947, 63.51181570231514, 0],
  [0, -6, 10.481908638056574, -8.500550649305127, 1.027550860666635, 64, -7.493955570264448],
] as const;
for (const [px, pz, x, z, cx, cy, cz] of ENDPOINTS) test(`recorded clear endpoint ${x},${z} is considered on arranged terrain`, async () => {
  await using scene = entranceScene({ position: new Vec3(x, 64, z), groundY: 63, entities: { 123: breath(cx, cy, cz) } });
  scene.bot.entity.onGround = true;
  const pocket = new Vec3(px, 60, pz), clouds = readDragonBreathHazards(scene.bot);
  assert.equal(selectPerchEntrance(scene.bot, scene.runtime.world, pocket, clouds), null);
  assert.deepEqual(selectPerchEntrance(scene.bot, scene.runtime.world, pocket, clouds, new Vec3(x, 100, z)), new Vec3(x, 64, z).floored());
});

/** A walkable roof over the pocket: from its near end the nearest entrance is (0,64,4). */
const ROOF = Object.fromEntries([-3, -2, -1, 0, 1, 2, 3].flatMap(x =>
  Array.from({ length: 12 }, (_, i) => [`${x},63,${i - 2}`, "end_stone"] as const)));
const FIRST = new Vec3(0, 64, 4);
function strafing(rate: number, airborne: boolean) {
  const scene = entranceScene({ cells: ROOF, server: { ticksPerSecond: rate },
    position: new Vec3(0.5, airborne ? 70 : 64, 0.5), simulatePhysics: true,
    entities: { 42: { name: "ender_dragon", position: new Vec3(0.5, 120, 0.5), metadata: { 9: 200, 16: 1 } } } });
  scene.bot.entity.onGround = !airborne;
  return scene;
}
const CONTROLS = ["forward", "back", "left", "right", "jump", "sprint", "sneak"] as const;
const heldControls = (scene: ReturnType<typeof entranceScene>) => CONTROLS.filter(control => scene.bot.getControlState(control));

async function occupied(rate: number) {
  const scene = entranceScene({ position: CURRENT.offset(0.5, 0, 0.5), server: { ticksPerSecond: rate },
    simulatePhysics: true, cells: { ...ROOF, "10,63,6": "end_stone", "11,63,6": "end_stone" }, entities: {
      123: breath(0.5, 64, 6.5),
      42: { name: "ender_dragon", position: SIGHTLINE.clone(), metadata: { 9: 200, 16: 1 } },
    } });
  // Let the real engine establish standing contact instead of starting with zero vertical velocity (E1, 2026-12-04).
  scene.bot.entity.onGround = false;
  assert.equal(await scene.clock.settle(physicsTicksUntil(scene.bot, () => scene.bot.entity.onGround, 20,
    new AbortController().signal), 1_000), true);
  return scene;
}

function currentSelection(facts: unknown): boolean {
  const decision = facts as { reason?: string; details?: unknown };
  return decision.reason === "waiting_for_perched_head" &&
    JSON.stringify(decision.details) === JSON.stringify({ destination: { x: 10, y: 64, z: 6 } });
}

for (const rate of [20, 10]) test(`a clear occupied surface is admitted after the pocket is clouded at ${rate} tps`, async () => {
  const current = CURRENT;
  await using scene = await occupied(rate);
  const { seen, navigation } = admissions(scene);
  const caller = new AbortController(), done = new Error("head wait reached");
  let triggered = false, settled = 0, receipt: unknown;
  const assertNothingLeft = cleanupCensus(scene);
  const end = new TestEndCombat(scene.bot, navigation, scene.footing, facts => {
    if (currentSelection(facts)) triggered = true;
  });
  using observation = new PerchObservation(scene.bot, 42);
  observation.preparationTarget = POCKET.clone();
  const pending = end.perch(42, caller.signal, observation).then(result => { receipt = result; return result; }).finally(() => { settled++; });
  await scene.clock.advance(3_000);
  assert.deepEqual([...new Set(seen.map(route => route.cell.toString()))], [current.toString()]);
  assert.deepEqual(seen[0]!.cell, current);
  assert.equal(triggered, true);
  assert.equal(settled, 0, `admission remains pending for a head, without an entrance refusal: ${JSON.stringify(receipt)}`);
  caller.abort(done);
  await scene.clock.settle(pending, 10_000).catch(error => { if (error !== done) throw error; });
  observation[Symbol.dispose]();
  await assertNothingLeft();
  assert.equal(settled, 1);
  await assertBodyReleasedForNextRoute(scene, CURRENT.offset(1, 0, 0));
});

/** Every entrance request that reaches real navigation, with the body's state as it was admitted. */
function admissions(scene: ReturnType<typeof entranceScene>) {
  const seen: { cell: Vec3; stop: AbortSignal; busy: boolean; controls: string[]; status?: string }[] = [];
  const navigation: NavigationRuntime = { ...scene.runtime, world: scene.runtime.world, navigate: async options => {
    const goal = options.goal.resolve({} as never);
    const cell = goal.kind === "active" && goal.endpoints?.(1)?.cells[0];
    if (!cell) return scene.runtime.navigate(options);
    const admitted: (typeof seen)[number] = { cell: new Vec3(cell.x, cell.y, cell.z), stop: options.stopSignal!,
      busy: scene.runtime.active, controls: heldControls(scene) };
    seen.push(admitted);
    const result = await scene.runtime.navigate(options);
    admitted.status = result.status;
    return result;
  } };
  return { seen, navigation };
}

/** Run once, on the first physics tick on which the entrance request is in the phase the case is about. */
function onPhase(scene: ReturnType<typeof entranceScene>, airborne: boolean | undefined, selected: () => boolean, change: () => void) {
  const tick = () => {
    if (!selected() || (airborne === undefined ? false : airborne ? scene.bot.entity.onGround : !scene.bot.getControlState("forward"))) return;
    scene.bot.off("physicsTick", tick);
    change();
  };
  scene.bot.prependListener("physicsTick", tick);
}

/** Read before a request exists; the check wants every listener and timer back, also after old deadlines pass. */
function cleanupCensus({ bot, clock }: ReturnType<typeof entranceScene>) {
  // Installed once per connection on first use and kept with it: swing readiness (with the tick pace and body ticks)
  // and the movement policy's own-effect watch.
  swingReadiness(bot);
  createMovements(bot);
  const owned = () => [listenerCounts(bot), listenerCounts(bot._client), clock.pendingTimers(), clock.pendingGlobalTimers()];
  const before = owned();
  return async () => {
    await clock.advance(10_000);
    assert.deepEqual(owned(), before);
  };
}

async function assertBodyReleasedForNextRoute(scene: ReturnType<typeof entranceScene>, destination = new Vec3(1, 64, 1)) {
  assert.equal(scene.runtime.active, false);
  assert.deepEqual(heldControls(scene), []);
  const next = await scene.clock.settle(scene.runtime.navigate({ goal: exactBlockGoal(destination),
    movements: createMovements(scene.bot), signal: new AbortController().signal }), 15_000);
  assert.equal(next.status, "completed", next.status === "completed" ? "" : next.reason);
}

const CHANGES: Record<string, { apply: (scene: ReturnType<typeof entranceScene>) => void; next: Vec3 | null; unavailable?: true }> = {
  "a new cloud covers it": { apply: scene => scene.entities.spawn({ id: 7, ...breath(0.5, 64, 9.5, 5) }), next: new Vec3(-2, 64, 4) },
  "its support is removed": { apply: scene => scene.world.setCell(FIRST.offset(0, -1, 0), "air"), next: new Vec3(-1, 64, 4) },
  "clouds cover every entrance": { apply: scene => {
    scene.entities.spawn({ id: 7, ...breath(0.5, 64, 11.5) });
    // The occupied cell is clear but roofed beyond the scan: preserve the local refusal case (E1, 2026-12-04).
    scene.world.setCell(new Vec3(0, 80, 0), "end_stone");
  }, next: null, unavailable: true },
  "the strafe ends": { apply: scene => Object.assign(scene.bot.entities[42]!.metadata, { 16: 0 }), next: null },
  "the dragon perches": { apply: scene => Object.assign(scene.bot.entities[42]!.metadata, { 16: 6 }), next: null },
};
for (const rate of [20, 10]) for (const airborne of [true, false]) for (const [name, change] of Object.entries(CHANGES)) {
  test(`a selected entrance is dropped when ${name} during ${airborne ? "settlement" : "travel"} at ${rate} tps`, async () => {
    await using scene = strafing(rate, airborne);
    const { seen, navigation } = admissions(scene);
    const caller = new AbortController(), seenEnough = new Error("outcome observed");
    let selected = false, changed = false;
    const assertNothingLeft = cleanupCensus(scene);
    onPhase(scene, airborne, () => selected, () => { changed = true; change.apply(scene); });
    const end = new TestEndCombat(scene.bot, navigation, scene.footing, facts => {
      const reason = (facts as { reason?: string }).reason;
      if (reason === "moving_to_surface_entrance") selected = true;
      // A dropped route reports waiting once before reselecting: with a next entrance, wait for the arrival there.
      else if (changed && !change.unavailable && (!change.next ||
        (reason === "waiting_for_perched_head" && scene.bot.entity.position.floored().equals(change.next)))) caller.abort(seenEnough);
    });
    using observation = new PerchObservation(scene.bot, 42);
    observation.preparationTarget = POCKET.clone();
    const result = await scene.clock.settle(end.perch(42, caller.signal, observation), 30_000)
      .catch(error => { if (error !== seenEnough) throw error; return null; });
    const requested = [...(airborne ? [] : [FIRST]), ...(change.next ? [change.next] : [])];
    assert.deepEqual(seen.map(route => route.cell), requested, "no stale admission");
    if (!airborne) assert.deepEqual([seen[0]!.stop.aborted, seen[0]!.status], [true, "stopped"], "the owned route is stopped");
    for (const route of seen) assert.deepEqual([route.busy, route.controls], [false, []], "released once before admission");
    if (change.next) assert.deepEqual([scene.bot.entity.position.floored(), seen.at(-1)!.status], [change.next, "completed"]);
    assert.equal(result?.outcome ?? null, change.unavailable ? "stopped" : null);
    if (change.unavailable) assert.match(result!.reason!, /^\[PERCH_ENTRANCE_UNAVAILABLE\] /);
    observation[Symbol.dispose]();
    await assertNothingLeft();
    await assertBodyReleasedForNextRoute(scene);
  });
}

for (const rate of [20, 10]) test(`a strafe with every observed entrance clouded stops before navigation at ${rate} tps`, async () => {
  await using scene = entranceScene({ position: FEET.clone(), server: { ticksPerSecond: rate }, simulatePhysics: true,
    cells: { ...SUPPORTS, "0,59,5": "end_stone" }, entities: { 123: RECORDED, 124: OVER_FAR,
      42: { name: "ender_dragon", position: new Vec3(0.5, 120, 0.5), metadata: { 9: 200, 16: 1 } } } });
  const { seen, navigation } = admissions(scene);
  const caller = new AbortController();
  // The old request is captured at the real navigation seam and abandoned there; no successful answer is scripted.
  const refusing: NavigationRuntime = { ...navigation, navigate: options => {
    const goal = options.goal.resolve({} as never);
    caller.abort(new Error(`requested ${goal.kind === "active" && goal.revision}`));
    return navigation.navigate(options);
  } };
  const end = new TestEndCombat(scene.bot, refusing, scene.footing);
  const assertNothingLeft = cleanupCensus(scene);
  using observation = new PerchObservation(scene.bot, 42);
  observation.preparationTarget = POCKET.clone();
  const result = await scene.clock.settle(end.perch(42, caller.signal, observation), 5_000);
  observation[Symbol.dispose]();
  await assertNothingLeft();
  assert.deepEqual(seen, []);
  assert.equal(result.outcome, "stopped");
  assert.match(result.reason!, /^\[PERCH_ENTRANCE_UNAVAILABLE\] No loaded, supported, breath-clear entrance .*perch attack again/);
  const next = await scene.clock.settle(scene.runtime.navigate({ goal: exactBlockGoal(new Vec3(0, 60, 5)),
    movements: createMovements(scene.bot), signal: new AbortController().signal }), 10_000);
  assert.equal(next.status, "completed");
});

const EXITS = ["request cancel", "active-run cancel", "reflex takeover", "physics silence", "stopped server"] as const;
for (const rate of [20, 10]) for (const mode of ["settlement", "travel", "occupied"] as const) for (const exit of EXITS) {
  test(`an entrance request releases the body on a ${exit} during ${mode} at ${rate} tps`, async () => {
    const airborne = mode === "settlement", current = mode === "occupied";
    await using scene = current ? await occupied(rate) : strafing(rate, airborne);
    const { bot, clock, server, runtime } = scene;
    const { seen, navigation } = admissions(scene);
    const runner = new ActionRunner({ clock, worldAge: () => bot.time.age, physicsStallMs: 1_000 });
    const combat = createTestCombatController(bot, navigation, undefined, scene.footing);
    let selected = false, changed = false, settled = 0, reflexHeldJump = false, frozenAge: number | undefined;
    combat.onDecision(event => {
      if (event.kind !== "response") return;
      const { reason } = event.evidence as { reason?: string };
      if (!current && reason === "moving_to_surface_entrance") selected = true;
      if (current && currentSelection(event.evidence)) selected = true;
    });
    using cleanup = new DisposableStack();
    const observe = () => runner.observePhysicsTick();
    bot.on("physicsTick", observe);
    cleanup.defer(() => bot.off("physicsTick", observe));
    const assertNothingLeft = cleanupCensus(scene);
    let reflex: Promise<unknown> = Promise.resolve();
    onPhase(scene, current ? undefined : airborne, () => selected && (!current || seen.some(route => route.status === "completed")), () => {
      changed = true;
      if (exit === "request cancel") runner.cancelRequest(runner.request()!.id, "cancel the perch request");
      if (exit === "active-run cancel") runner.cancelActive("cancel the perch run");
      if (exit === "physics silence") bot.physicsEnabled = false;
      if (exit === "stopped server") { server.stop(); frozenAge = server.gameTime; }
      if (exit !== "reflex takeover") return;
      const claim = runner.claim("hostile_reflex", "contact", async signal => {
        assert.deepEqual([runtime.active, heldControls(scene)], [false, []], "the entrance route released the body first");
        bot.setControlState("jump", true);
        await waitForPhysicsTicks(bot, 5, signal);
        reflexHeldJump = bot.getControlState("jump") && !runtime.active;
        bot.setControlState("jump", false);
        return { value: null, continuation: { kind: "return" as const, reason: "[CONTACT] the reflex kept the body" } };
      });
      assert.equal(claim.kind, "claimed");
      if (claim.kind === "claimed") reflex = claim.outcome;
    });
    const action = createAttackDragonPerchAction(bot, { ...combat, runEnd: (input, signal) => {
      if (input.kind === "perch") input.observation.preparationTarget ??= POCKET.clone();
      return combat.runEnd(input, signal);
    } });
    const pending = runner.run(action, { entity_id: 42 }).finally(() => { settled++; });
    if (exit === "stopped server") {
      // Client physics runs on: the route arrives and releases the body. The wait for the head that follows re-asks the
      // arrived cell and has no world-age bound (the runner watches physics silence only): pending until cancelled.
      await clock.advance(30_000);
      assert.deepEqual(new Set(seen.map(route => `${route.cell} ${route.status}`)), new Set([`${current ? CURRENT : FIRST} completed`]));
      assert.deepEqual([server.gameTime, settled, runtime.active, heldControls(scene)], [frozenAge, 0, false, []]);
      runner.cancelActive("the server stayed stopped");
    }
    const { result } = await clock.settle(pending, 15_000);
    await clock.settle(reflex, 5_000);
    assert.equal(result.status, exit === "physics silence" ? "failed" : "cancelled", JSON.stringify(result));
    if (exit === "physics silence") {
      assert.match("error" in result ? result.error : "", /physics/i);
      bot.physicsEnabled = true;
    }
    if (frozenAge !== undefined) server.resume();
    assert.equal(reflexHeldJump, exit === "reflex takeover");
    assert.equal(changed, true, "the injection fired after branch selection and real admission");
    if (current) assert.deepEqual([...new Set(seen.map(route => route.cell.toString()))], [CURRENT.toString()]);
    const routes = seen.length;
    if (airborne && exit !== "stopped server") assert.equal(routes, 0, "no admission after the body was taken");
    await clock.advance(10_000);
    assert.deepEqual([settled, seen.length, runner.status().owner], [1, routes, "idle"]);
    await assertNothingLeft();
    await assertBodyReleasedForNextRoute(scene, current ? CURRENT.offset(1, 0, 0) : undefined);
  });
}

for (const rate of [20, 10]) for (const change of ["cloud", "support", "phase0", "phase6"] as const) {
  test(`occupied entrance rechecks ${change} after admission at ${rate} tps`, async () => {
    await using scene = await occupied(rate);
    const { seen, navigation } = admissions(scene), caller = new AbortController(), done = new Error("change observed");
    let selected = false, changed = false, countAtChange = 0, observed = false;
    const census = cleanupCensus(scene);
    onPhase(scene, undefined, () => selected && seen.some(route => route.status === "completed"), () => {
      changed = true; countAtChange = seen.length;
      if (change === "cloud") scene.entities.spawn({ id: 7, ...breath(10.5, 64, 6.5) });
      if (change === "support") scene.world.setCell(CURRENT.offset(0, -1, 0), "air");
      if (change.startsWith("phase")) Object.assign(scene.bot.entities[42]!.metadata, { 16: change === "phase0" ? 0 : 6 });
    });
    const end = new TestEndCombat(scene.bot, navigation, scene.footing, facts => {
      const decision = facts as { reason?: string; nativePhase?: number };
      if (currentSelection(facts)) selected = true;
      if (!changed) return;
      if (change === "support" && decision.reason === "request_releasing") {
        observed = true; scene.world.setCell(CURRENT.offset(0, -1, 0), "end_stone");
      } else if ((change === "cloud" && decision.reason === "evading_danger") ||
        (change.startsWith("phase") && decision.nativePhase === (change === "phase0" ? 0 : 6))) {
        observed = true; caller.abort(done);
      }
    });
    using observation = new PerchObservation(scene.bot, 42);
    observation.preparationTarget = POCKET.clone();
    const result = await scene.clock.settle(end.perch(42, caller.signal, observation), 10_000)
      .catch(error => { if (error !== done) throw error; return null; });
    assert.deepEqual([changed, observed], [true, true]);
    assert.equal(seen.length, countAtChange, "no stale current-cell admission");
    if (change === "support") assert.match(result?.reason ?? "", /^\[PERCH_ENTRANCE_UNAVAILABLE\]/);
    if (change === "cloud") scene.entities.remove(7);
    observation[Symbol.dispose]();
    await census();
    await assertBodyReleasedForNextRoute(scene, CURRENT.offset(1, 0, 0));
  });
}

const TERMINALS = ["actor death", "dragon health zero", "dragon death", "invalidation", "dimension", "navigation rejection", "cleanup rejection"] as const;
for (const rate of [20, 10]) for (const registered of [false, true]) for (const terminal of TERMINALS) {
  test(`occupied head wait handles ${terminal} through ${registered ? "registered action" : "EndCombat"} at ${rate} tps`, async () => {
    await using scene = await occupied(rate);
    const { bot, clock } = scene, { seen, navigation } = admissions(scene);
    const runner = new ActionRunner({ clock, worldAge: () => bot.time.age });
    let selected = false, changed = false, settled = 0, released = 0, idle = 0, cleanupFaults = 0;
    const sentinel = new Error(`${terminal} sentinel`), clear = bot.clearControlStates.bind(bot);
    const routed: NavigationRuntime = { ...navigation, navigate: async options => {
      const result = await navigation.navigate(options);
      if (terminal === "navigation rejection" && !changed) { changed = true; throw sentinel; }
      return result;
    } };
    const controller = createTestCombatController(bot, routed, undefined, scene.footing);
    const census = cleanupCensus(scene);
    using cleanup = new DisposableStack();
    cleanup.defer(runner.onOwnershipChange(() => { if (runner.status().owner === "idle") idle++; }));
    cleanup.defer(() => { bot.clearControlStates = clear; });
    const record = (facts: unknown) => {
      if (currentSelection(facts)) selected = true;
      if ((facts as { reason?: string }).reason !== "request_releasing") return;
      released++;
      if (terminal === "cleanup rejection") bot.clearControlStates = () => {
        clear();
        if (cleanupFaults++ === 0) throw sentinel;
      };
    };
    controller.onDecision(event => { if (event.kind === "response") record(event.evidence); });
    if (terminal !== "navigation rejection") onPhase(scene, undefined, () => selected && seen.some(route => route.status === "completed"), () => {
      changed = true;
      if (terminal === "actor death") scene.combat.setHealth(0);
      if (terminal === "dragon health zero" || terminal === "cleanup rejection") scene.combat.updateEntityHealth(42, 0);
      if (terminal === "dragon death") scene.combat.kill(42);
      if (terminal === "invalidation") scene.entities.remove(42);
      if (terminal === "dimension") bot.game.dimension = "overworld";
    });
    const observation = new PerchObservation(bot, 42);
    observation.preparationTarget = POCKET.clone();
    const end = new TestEndCombat(bot, routed, scene.footing, record);
    // Both paths retain the real controller/runner mapping; fault injection changes an interface, never a game answer.
    const action = createAttackDragonPerchAction(bot, { ...controller, runEnd: (input, signal) => {
      if (input.kind === "perch") input.observation.preparationTarget = POCKET.clone();
      return controller.runEnd(input, signal);
    } });
    const pending = (registered ? runner.run(action, { entity_id: 42 }) : end.perch(42, new AbortController().signal, observation))
      .then(value => ({ value }), error => ({ error })).finally(() => { settled++; });
    const receipt = await clock.settle(pending, 10_000);
    assert.deepEqual([selected, changed, released, settled], [true, true, 1, 1]);
    if (terminal === "cleanup rejection") assert.equal(cleanupFaults, 1);
    if (terminal.endsWith("rejection")) {
      if (registered) assert.match(JSON.stringify("value" in receipt ? receipt.value : receipt), new RegExp(sentinel.message));
      else assert.equal("error" in receipt ? receipt.error : null, sentinel);
    } else {
      assert.ok("value" in receipt, JSON.stringify(receipt));
      const value = receipt.value;
      const result = "result" in value ? value.result : null;
      const combat = result && "combat" in result ? result.combat : "outcome" in value ? value : null;
      const won = terminal.startsWith("dragon");
      assert.equal(combat?.outcome, won ? "dragon_died" : "stopped", JSON.stringify(receipt));
      if (!won) assert.match(combat?.reason ?? "", terminal === "actor death" ? /^Bot died$/ :
        terminal === "dimension" ? /^Dimension changed during this perch request\.$/ : /^Dragon is no longer observed$/);
      if (result) assert.equal(result.status, won ? "succeeded" : "failed");
    }
    observation[Symbol.dispose]();
    bot.clearControlStates = clear;
    const packets = scene.server.packets.length;
    await census();
    assert.deepEqual([settled, released, runner.status().owner, controller.activeEngagement()], [1, 1, "idle", null]);
    if (registered) assert.equal(idle, 1, "the body releases once");
    assert.equal(scene.server.packets.slice(packets).filter(packet => packet.name === "use_entity").length, 0);
    assert.equal(bot.health, 20, "actor death uses the measured respawn/position/health handshake before navigation");
    await assertBodyReleasedForNextRoute(scene, CURRENT.offset(1, 0, 0));
  });
}
