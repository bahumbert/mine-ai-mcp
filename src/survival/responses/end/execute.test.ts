import assert from "node:assert/strict";
import type { Entity } from "prismarine-entity";
import test from "node:test";
import { Vec3 } from "vec3";
import { createMovements, createNavigationRuntime, exactBlockGoal, type NavigationRuntime } from "../../../navigation/index.js";
import { ActionRunner } from "../../../session/action-runner.js";
import { createDestroyEndCrystalAction } from "../../../actions/destroy-end-crystal/index.js";
import { TestEndCombat as EndCombat, attackedIds, createTestCombatController, onAttack } from "../../../test-support/combat.js";
import {
  type FakeBotOptions,
  type FakeEntitySpec,
  createFakeBot,
  createFakeClock,
  itemOf,
  listenersAddedSince,
} from "../../../test-support/fake-bot/index.js";
import { addItemsToServerTag } from "../../../test-support/datapack-tags.js";
import type { FootingRecovery } from "../footing.js";
import { enclosedInPlace } from "../hide.js";
import { closeShelter, fixtureCell, SHELTERED } from "../../../test-support/crystal-shelter-scene.js";
import { confirmFakeDigs } from "../../../test-support/life-saving-placements.js";
import towerFixture from "../../positioning/combat/first-entry-64510673-tower.fixture.json" with { type: "json" };
import { DRAGON_PROTECTION_BLOCKS } from "../../positioning/combat/hide-blocks.js";

import { PerchObservation } from "../../perception/combat/perch.js";
import { CrystalObservation } from "../../perception/combat/crystal.js";
import { DragonShotObservation } from "../../perception/combat/dragon-shot.js";
import { ReflexDriver } from "../../control/driver.js";
import { attachDragonReflex } from "../../reflexes/dragon.js";
import { attachBreathReflex } from "../../reflexes/breath.js";
import { serverTickPace } from "../../../world/server-tick-pace.js";
import { physicsTicksUntil } from "../../../utils/physics-ticks.js";
import { createAttackDragonPerchAction } from "../../../actions/attack-dragon-perch/index.js";
import { ALTERNATE_PERCH_STOP } from "./perch-targeting.js";
import { perchedDragonBodyParts, perchedDragonHead } from "../../../world/end-fight.js";
import { canMeleeTarget, meleeDistance } from "../../weapons/melee.js";

for (const rate of [20, 10]) for (const kind of ["dragon", "crystal"] as const) {
  test(`the End's ${kind} bow draw counts twenty server ticks at ${rate} tps`, async () => {
    const scene = endScene({ server: { ticksPerSecond: rate }, carried: { bow: 1, arrow: 3 },
      entities: { 42: kind === "dragon" ? dragonAt(new Vec3(30, 84, 0), 1) : { name: "end_crystal", position: new Vec3(20, 70, 0) } } });
    const { bot, clock, server, combat } = scene;
    using _timers = clock.install();
    using _pace = serverTickPace(bot);
    using _crystalReceipt = kind === "crystal" ? observeCrystalArrow(scene) : undefined;
    await clock.advance(40_000 / rate);
    let started = 0, releaseMs = 0, releaseTicks = 0, age = 0, speed = 0;
    let acquisitions = 0;
    if (kind === "crystal") {
      bot.findBlocks = () => { acquisitions++; return []; };
      const columns = bot.world.getColumns.bind(bot.world);
      bot.world.getColumns = () => { acquisitions++; return columns(); };
    }
    const activate = bot.activateItem.bind(bot), release = bot.deactivateItem.bind(bot);
    bot.activateItem = offHand => { started = clock.now(); age = server.gameTime; activate(offHand); };
    bot.deactivateItem = () => {
      if (started && releaseMs === 0) { releaseMs = clock.now() - started; releaseTicks = server.gameTime - age; }
      release();
    };
    bot.on("entitySpawn", entity => {
      if (entity.name !== "arrow") return;
      speed = entity.velocity.norm();
      if (kind === "dragon") combat.kill(42);
    });
    using observation = kind === "dragon" ? new DragonShotObservation(bot, 42) : new CrystalObservation(bot, 42, "bow");
    const end = new EndCombat(bot, {} as NavigationRuntime, { needed: false } as FootingRecovery);
    const signal = new AbortController().signal;
    const result = await clock.settle(observation instanceof DragonShotObservation
      ? end.shootDragon(signal, observation) : end.crystal(42, signal, observation), 15_000);
    assert.equal(result.attacks, 1);
    assert.equal(releaseMs, 20_000 / rate);
    assert.equal(releaseTicks, 20);
    assert.ok(Math.abs(speed - 3) < 0.01);
    if (kind === "crystal") assert.equal(acquisitions, 0, "the clear start never needs a firing search");
  });
}
import { swingReadiness } from "../../weapons/swing-readiness.js";
import { planCrystalStaircase } from "../../positioning/combat/crystal-staircase.js";
import { fightSwordAfter } from "../../../test-support/swing-handoff.js";
import { observation as navigationObservation, planningStart } from "../../../test-support/navigation.js";

for (const rate of [20, 10]) test(`a crystal melee swing leaves shared recovery for the next fight at ${rate} tps`, async () => {
  const cells: Record<string, string> = { "0,82,0": "bedrock" };
  for (let x = -2; x <= 2; x++) for (let z = -2; z <= 2; z++)
    if (x * x + z * z <= 5) for (let y = 61; y <= 81; y++) cells[`${x},${y},${z}`] = "obsidian";
  const { bot, clock, server, world } = createFakeBot({
    dimension: "the_end", position: new Vec3(2.5, 81, -1.5), groundY: 60, cells,
    clock: createFakeClock({ mode: "mocked" }), server: { ticksPerSecond: rate },
    slots: { 36: { name: "iron_sword" } },
    entities: { 42: { name: "end_crystal", position: new Vec3(0.5, 83, 0.5) },
      7: { name: "zombie", position: new Vec3(2.5, 81, 0.5) } },
  });
  using _timers = clock.install();
  using _pace = serverTickPace(bot);
  using _readiness = swingReadiness(bot);
  using observation = new CrystalObservation(bot, 42, "melee");
  // An already-built staircase keeps this command-handoff test independent of construction receipts.
  const plan = planCrystalStaircase(bot, bot.entities[42]!.position);
  for (const cell of plan.cells) world.setCell(new Vec3(cell.position.x, cell.position.y, cell.position.z), cell.blockName);
  await clock.advance(4_000);
  const caller = new AbortController();
  let attackedAt = -1;
  const stopWatching = onAttack(server, id => {
    if (id !== 42) return;
    attackedAt = server.gameTime;
    // The handoff follows the command; crystal explosion physics are not this test's subject.
    caller.abort(new Error("crystal swing handed off"));
  });
  const navigation = { navigate: async () => ({ status: "completed", elapsedMs: 1 }) } as unknown as NavigationRuntime;
  try {
    await assert.rejects(clock.settle(new EndCombat(bot, navigation, { needed: false } as FootingRecovery)
      .crystal(42, caller.signal, observation), SETTLE_LIMIT_MS), /crystal swing handed off/);
    assert.deepEqual(attackedIds(server), [42]);
    await clock.advance(5_000 / rate);
    bot.entities[7]!.position.set(2.5, 81, 0.5);
    assert.equal(await clock.settle(fightSwordAfter(bot, 7), 5_000), true);
    assert.equal(server.gameTime - attackedAt, 13, "the next sword waits thirteen server ticks from the crystal swing");
    assert.deepEqual(attackedIds(server), [42, 7]);
  } finally { stopWatching(); }
});

test("crystal stance and return refuse a mid-height tower break and allow the pillar's scaffold", async () => {
  const tower = new Vec3(0, 72, 0);
  const scaffold = new Vec3(3, 75, 0);
  const start = new Vec3(3.5, 76, 0.5);
  const cells: Record<string, string> = { "0,82,0": "bedrock", "3,75,0": "cobblestone" };
  for (let x = -2; x <= 2; x++) for (let z = -2; z <= 2; z++)
    if (x * x + z * z <= 5) for (let y = 61; y <= 81; y++) cells[`${x},${y},${z}`] = "obsidian";
  const { bot, clock, server, combat } = endScene({
    position: start, groundY: 60, cells, carried: { cobblestone: 64, diamond_pickaxe: 1, iron_sword: 1 },
    entities: { 42: { name: "end_crystal", position: new Vec3(0.5, 83, 0.5) } },
  });
  using _timers = clock.install();
  using observation = new CrystalObservation(bot, 42, "melee", "pillar");
  await using runtime = createNavigationRuntime(bot);
  const answers: string[][] = [];
  const navigate: NavigationRuntime["navigate"] = async ({ goal, movements }) => {
    const readBreak = (position: Vec3) => movements.evaluateBreak(
      runtime.world.blockAt(position.x, position.y, position.z), position, runtime.world,
    ).decision.kind;
    answers.push([readBreak(tower), readBreak(scaffold)]);
    assert.ok(observation.staircase);
    const stance = observation.staircase.stance.offset(0.5, 0, 0.5);
    const destination = answers.length === 1 ? stance : start;
    const feet = bot.entity.position.floored();
    const resolved = goal.resolve(navigationObservation(feet.x, feet.y, feet.z));
    assert.equal(resolved.kind, "active");
    assert.ok(resolved.isSatisfied(planningStart(destination.floored(), 0).node, runtime.world));
    server.sendPosition(destination);
    bot.entity.onGround = true;
    return { status: "completed", elapsedMs: 0 };
  };
  const off = onAttack(server, id => { if (id === 42) combat.kill(id); });
  try {
    const result = await clock.settle(new EndCombat(bot, { ...runtime, navigate }, { needed: false } as FootingRecovery)
      .crystal(42, new AbortController().signal, observation), SETTLE_LIMIT_MS);
    assert.equal(result.outcome, "crystal_destroyed", result.reason ?? "");
    assert.deepEqual(answers, [["prohibited", "penalized"], ["prohibited", "penalized"]]);
  } finally { off(); }
});

/** The saved first-entry tower with its bot shut in its own shelter (`closeShelter`), one crystal melee call against it. */
function shelteredCrystalScene(ticksPerSecond: number) {
  const cells = Object.fromEntries(Object.entries(towerFixture.cells).map(([key, state]) => [key, fixtureCell(state)]));
  const crystal = new Vec3(towerFixture.crystal.x, towerFixture.crystal.y, towerFixture.crystal.z);
  const scene = endScene({ cells, position: SHELTERED, groundY: null, simulatePhysics: true, server: { ticksPerSecond },
    carried: { end_stone: 64, stone_pickaxe: 1 }, entities: { 42: { name: "end_crystal", position: crystal } } });
  closeShelter({ ...scene, plan: planCrystalStaircase(scene.bot, crystal) });
  confirmFakeDigs(scene);
  return scene;
}

for (const rate of [20, 10]) test(`a crystal approach that starts in the bot's own closed shelter takes an exit leg with digging, then work legs that dig nothing at ${rate} tps`, async () => {
  const { bot, clock } = shelteredCrystalScene(rate);
  using _timers = clock.install();
  using observation = new CrystalObservation(bot, 42, "melee");
  await using runtime = createNavigationRuntime(bot);
  const legs: { leave: boolean; allowDigging: boolean; work: boolean }[] = [];
  const caller = new AbortController();
  const navigate: NavigationRuntime["navigate"] = options => {
    const work = options.onArrival !== undefined;
    const goal = work ? null : options.goal.resolve(navigationObservation(0, 0, 0));
    if (legs.length >= 2 && legs.some(leg => leg.work)) caller.abort(new Error("enough legs seen"));
    legs.push({ work, allowDigging: options.movements.allowDigging, leave: goal?.kind === "active" && goal.revision.startsWith("leave:") });
    return runtime.navigate(options);
  };
  // `needed: false`: no footing recovery is pending; the crystal call under test never reads it before the approach.
  const end = new EndCombat(bot, { ...runtime, navigate }, { needed: false } as FootingRecovery);
  await clock.settle(end.crystal(42, caller.signal, observation), 45_000).catch(error => {
    if (!caller.signal.aborted) throw error;
  });
  assert.equal(legs[0]?.leave, true, `the first leg is the exit leg: ${JSON.stringify(legs)}`);
  assert.equal(legs[0]?.allowDigging, true);
  assert.ok(legs.some(leg => leg.work));
  assert.ok(legs.filter(leg => leg.work).every(leg => !leg.allowDigging));
});

test("a reflex taking the caller's signal during the crystal approach's exit dig leaves no navigation running", async () => {
  const { bot, clock, server } = shelteredCrystalScene(20);
  using _timers = clock.install();
  using observation = new CrystalObservation(bot, 42, "melee");
  await using runtime = createNavigationRuntime(bot);
  const caller = new AbortController();
  using listeners = new DisposableStack();
  listeners.defer(server.onPacket("block_dig", data => {
    if ((data as { status: number }).status === 0) queueMicrotask(() => caller.abort(new Error("reflex took the body")));
  }));
  await clock.settle(new EndCombat(bot, runtime, { needed: false } as FootingRecovery).crystal(42, caller.signal, observation), 45_000)
    .catch(error => { if (!caller.signal.aborted) throw error; });
  assert.equal(caller.signal.aborted, true);
  assert.equal(runtime.active, false);
});

/**
 * A bot in the End on a mocked clock: the code under test reads `Date.now` and sets timers, so each test installs the
 * clock (`using _timers = clock.install()`) before it builds a `PerchObservation`.
 */
function endScene(options: FakeBotOptions = {}) {
  const harness = createFakeBot({
    dimension: "the_end",
    clock: createFakeClock({ mode: "mocked" }),
    ...options,
  });
  swingReadiness(harness.bot); // Installed before actions by the connected runtime.
  return harness;
}

/** An obsidian face blocks the in-band start; the supported walk goes sideways to see around its edge. */
function crystalBowDetour(rate: number) {
  const cells: Record<string, string> = {};
  for (let z = 0; z <= 24; z++) cells[`10,63,${z}`] = "end_stone";
  for (let z = -3; z <= 6; z++) for (let y = 64; y <= 99; y++) cells[`20,${y},${z}`] = "obsidian";
  return endScene({ cells, groundY: null, position: new Vec3(10.5, 64, 0.5), simulatePhysics: true,
    loadedColumns: [[0, 0], [0, 1], [1, -1], [1, 0]], carried: { bow: 1, arrow: 3 },
    server: { ticksPerSecond: rate }, entities: { 42: { name: "end_crystal", position: new Vec3(30.5, 64, 0.5) } } });
}

/** Script the selected crystal's exact explosion after flight as in after-10/t00030, separate from launch. */
function observeCrystalArrow({ bot, server, entities }: ReturnType<typeof endScene>, onRelease?: () => void) {
  const releases: Vec3[] = [];
  let stop = () => {};
  const launched = (entity: Entity) => {
    if (entity.name !== "arrow") return;
    releases.push(bot.entity.position.clone());
    if (onRelease) return onRelease();
    const impact = server.gameTime + 14;
    const target = bot.entities[42]!.position.clone();
    stop = server.onTick(() => {
      if (server.gameTime < impact) return;
      stop();
      entities.remove(42);
      bot._client.emit("explosion", { x: target.x, y: target.y, z: target.z });
    });
  };
  bot.on("entitySpawn", launched);
  return { releases, [Symbol.dispose]() { stop(); bot.off("entitySpawn", launched); } };
}

for (const [rate, limited] of [[20, false], [10, false], [20, true]] as const) test(limited
  ? "a bounded crystal search without a reachable opening spends no arrow"
  : `crystal bow clears an occluded start using a partial route at ${rate} tps`, async () => {
  const scene = crystalBowDetour(rate);
  const { bot, clock } = scene;
  using _timers = clock.install();
  using _pace = serverTickPace(bot);
  using arrows = observeCrystalArrow(scene);
  using observation = new CrystalObservation(bot, 42, "bow");
  await using runtime = createNavigationRuntime(bot);
  const partial: number[] = [];
  let reducedScore = false, matcherCalls = 0, hitLimit = false;
  bot.findBlocks = () => { matcherCalls++; return [new Vec3(10, 63, 16)]; };
  using cleanup = new DisposableStack();
  cleanup.defer(runtime.onEvent(event => {
    if (event.kind === "search_finished" && event.exhausted === "radius") hitLimit = true;
    if (event.kind === "route_committed" && !event.plan.complete) partial.push(event.plan.end.z);
    if (event.kind === "search_slice" && event.checkpoint?.outcome === "segment_ready")
      reducedScore ||= event.checkpoint.start.heuristic > event.checkpoint.selected.heuristic;
  }));
  const navigate: NavigationRuntime["navigate"] = options => runtime.navigate({
    ...options, searchLimits: limited ? { maximumRadius: 0 } : { primaryTimeoutMs: 0, failureTimeoutMs: 1_000 },
  });
  const result = await clock.settle(new EndCombat(bot, { ...runtime, navigate }, { needed: false } as FootingRecovery)
    .crystal(42, new AbortController().signal, observation), 15_000);
  assert.equal(result.outcome, limited ? "stopped" : "crystal_destroyed", result.reason ?? "");
  assert.equal(result.attacks, Number(!limited));
  assert.equal(arrows.releases.length, Number(!limited));
  assert.equal(bot.inventory.count(bot.registry.itemsByName.arrow!.id, null), limited ? 3 : 2);
  if (limited) assert.equal(hitLimit, true);
  else {
    assert.ok(partial.some(z => z >= 5 && z < 16), `a partial segment must make progress toward the opening: ${partial}`);
    assert.equal(reducedScore, true);
    assert.ok(arrows.releases[0]!.z >= 13, "the released arrow starts beyond the wall's occlusion");
    assert.equal(matcherCalls, 0);
  }
});

test("a crystal route retries an off-centre arrival before drawing", async () => {
  const scene = crystalBowDetour(20);
  const { bot, clock, server, world } = scene;
  using _timers = clock.install();
  using _pace = serverTickPace(bot);
  using arrows = observeCrystalArrow(scene);
  for (const x of [42, 43, 44, 94]) world.setCell(new Vec3(x, 63, 0), "end_stone");
  world.setCell(new Vec3(93, 63, 11), "end_stone"); // sqrt(63² + 11²) is just under 64 blocks.
  using observation = new CrystalObservation(bot, 42, "bow");
  await using runtime = createNavigationRuntime(bot);
  let paths = 0;
  const navigate: NavigationRuntime["navigate"] = async ({ goal, signal }) => {
    assert.equal(bot.usingHeldItem, false);
    const resolved = goal.resolve(navigationObservation(10, 64, 0));
    assert.equal(resolved.kind, "active");
    const eligible = (x: number, z = 0) => resolved.isSatisfied(planningStart(new Vec3(x, 64, z), 0).node, runtime.world);
    if (++paths === 1) {
      assert.deepEqual([eligible(42), eligible(43), eligible(93, 11), eligible(94)], [false, true, true, false]);
      server.sendPosition(new Vec3(43.1, 64, 0.5)); // 12.6 blocks away, despite the cell centre being exactly 13.
    } else {
      assert.equal(eligible(43), false);
      assert.equal(eligible(44), true);
      server.sendPosition(new Vec3(44.5, 64, 0.5));
    }
    assert.ok(await physicsTicksUntil(bot, () => bot.entity.onGround, 3, signal!));
    return { status: "completed", elapsedMs: 0 };
  };
  const result = await clock.settle(new EndCombat(bot, { ...runtime, navigate }, { needed: false } as FootingRecovery)
    .crystal(42, new AbortController().signal, observation), SETTLE_LIMIT_MS);
  assert.equal(paths, 2);
  assert.equal(result.outcome, "crystal_destroyed", result.reason ?? "");
  assert.deepEqual(arrows.releases, [new Vec3(44.5, 64, 0.5)]);
});

/** Verify action cleanup, including work that could fire after a previous wait. */
async function checkCrystalHandBack({ bot, clock }: ReturnType<typeof crystalBowDetour>, runtime: NavigationRuntime) {
  assert.equal(runtime.active, false);
  assert.equal(bot.usingHeldItem, false);
  assert.ok(Object.values(bot.controlState).every(state => !state));
  await clock.advance(10_050);
  const feet = bot.entity.position.floored();
  const z = feet.z >= 24 ? feet.z - 1 : feet.z + 1;
  const next = await clock.settle(runtime.navigate({ movements: createMovements(bot),
    goal: exactBlockGoal({ x: feet.x, y: feet.y, z }) }), SETTLE_LIMIT_MS);
  assert.equal(next.status, "completed");
  assert.equal(bot.entity.position.floored().z, z);
}

const APPROACH_STOPS = ["opening", "request", "active run", "target", "dimension", "footing", "dragon breath", "air reflex", "server stop"] as const;
for (const rate of [20, 10]) for (const stop of APPROACH_STOPS) {
  test(`crystal approach hands the body back after ${stop} at ${rate} tps`, async () => {
    const scene = crystalBowDetour(rate);
    const { bot, breath, clock, entities, server, world } = scene;
    using _timers = clock.install();
    let announceStop!: (age: number) => void;
    const frozen = new Promise<number>(resolve => { announceStop = resolve; });
    using arrows = observeCrystalArrow(scene, stop === "server stop" ? () => { server.stop(); announceStop(server.gameTime); } : undefined);
    await using runtime = createNavigationRuntime(bot);
    const runner = new ActionRunner({ clock, worldAge: () => bot.time.age, physicsStallMs: 1_000 });
    let request: CrystalObservation | undefined, attempts = 0, scans = 0, crystalSearches = 0, airControlTicks = 0;
    let localStop = false, recoveries = 0, footingNeeded = false, routes = 0;
    const footing = { get needed() { return footingNeeded; }, recover: async () => {
      recoveries++;
      footingNeeded = false;
      return "landed" as const;
    } } as unknown as FootingRecovery;
    const navigate: NavigationRuntime["navigate"] = async options => {
      const first = ++routes === 1;
      const result = await runtime.navigate({ ...options, searchLimits: { primaryTimeoutMs: 0 } });
      if (first && options.stopSignal?.aborted) localStop = true;
      return result;
    };
    const combat = createTestCombatController(bot, { ...runtime, navigate }, undefined, footing);
    const controller = { ...combat,
      async runEnd(input, signal) {
        if (input.kind === "crystal") {
          if (request) assert.equal(input.observation, request);
          request = input.observation;
          attempts++;
        }
        return combat.runEnd(input, signal);
      },
    } satisfies typeof combat;
    await using driver = new ReflexDriver(bot, runner, { now: clock.now });
    await using _dragon = attachDragonReflex(bot, driver, controller);
    await using _air = attachBreathReflex(bot, driver);
    const pool = [64, 65].flatMap(y => [0, 1, 2].map(z => new Vec3(10, y, z)));
    const onPhysics = () => {
      runner.observePhysicsTick();
      if (runner.status().activeAction?.action !== "breath_reflex" || !bot.getControlState("jump")) return;
      assert.equal(runtime.active, false);
      assert.equal(bot.usingHeldItem, false);
      if (++airControlTicks === 2) for (const cell of pool) world.setCell(cell, "air");
    };
    using cleanup = new DisposableStack();
    bot.on("physicsTick", onPhysics);
    cleanup.defer(() => bot.off("physicsTick", onPhysics));
    const botAdded = listenersAddedSince(bot), clientAdded = listenersAddedSince(bot._client);
    const cancelRequest = () => assert.equal(runner.cancelRequest(runner.request()!.id, "cancel crystal request").kind, "cancellation_requested");
    const getColumns = bot.world.getColumns.bind(bot.world);
    bot.world.getColumns = () => {
      if (++scans === 1 && stop === "opening") setImmediate(cancelRequest);
      return getColumns();
    };
    cleanup.defer(runtime.onEvent(event => {
      if (event.kind !== "search_started" || !event.goal.startsWith("crystal-shot:") || ++crystalSearches !== 1) return;
      if (stop === "request") queueMicrotask(cancelRequest);
      if (stop === "active run") queueMicrotask(() => runner.cancelActive("cancel crystal run"));
      if (stop === "target") queueMicrotask(() => entities.remove(42));
      if (stop === "dimension") queueMicrotask(() => { bot.game.dimension = "the_nether"; });
      if (stop === "footing") queueMicrotask(() => { footingNeeded = true; });
      if (stop === "dragon breath") queueMicrotask(() => entities.spawn({ ...breathCloud(bot.entity.position.clone(), 3), id: 7 }));
      if (stop === "air reflex") queueMicrotask(() => {
        assert.equal(combat.activeEngagement()?.kind, "end");
        for (const cell of pool) world.setCell(cell, "water");
        breath.setAirSupply(110);
      });
    }));
    let settled = 0;
    const pending = runner.run(createDestroyEndCrystalAction(bot, controller), { entity_id: 42, weapon: "bow" }).then(value => {
      settled++;
      return value;
    });
    let frozenAge: number | undefined;
    if (stop === "server stop") {
      frozenAge = await clock.settle(frozen, SETTLE_LIMIT_MS);
      await clock.advance(1_050);
      assert.equal(settled, 0, "the receipt remains pending while physics still ticks");
      bot.physicsEnabled = false;
    }
    const result = await clock.settle(pending, frozenAge === undefined ? 15_000 : 2_000);
    const resumes = stop === "footing" || stop === "dragon breath" || stop === "air reflex";
    const targetLost = stop === "target" || stop === "dimension";
    assert.equal(result.result.status, resumes ? "succeeded" : targetLost || frozenAge !== undefined ? "failed" : "cancelled");
    if (frozenAge !== undefined) {
      assert.equal(server.gameTime, frozenAge);
      assert.deepEqual([request?.attacks, request?.destroyed], [1, false]);
      assert.match("error" in result.result ? result.result.error : "", /physics/i);
      bot.physicsEnabled = true;
      server.resume();
    }
    if (targetLost) {
      assert.ok("combat" in result.result);
      assert.equal(result.result.combat.attacks, 0);
      assert.match(result.result.combat.reason ?? "", stop === "dimension" ? /Dimension changed/ : /Selected crystal is no longer observed/);
    }
    assert.equal(attempts, stop === "air reflex" ? 2 : 1);
    assert.equal(airControlTicks >= 2, stop === "air reflex");
    assert.equal(recoveries, stop === "footing" ? 1 : 0);
    assert.equal(localStop, targetLost || stop === "footing" || stop === "dragon breath");
    if (stop === "opening") assert.equal(routes, 0, "cancelled opening work never hands a goal to navigation");
    assert.equal(scans, resumes ? 2 : 1, "a resumed approach needs a fresh opening scan");
    const finishedScans = scans;
    await checkCrystalHandBack(scene, runtime);
    assert.equal(scans, finishedScans);
    const spent = Number(resumes || frozenAge !== undefined);
    assert.equal(arrows.releases.length, spent);
    assert.equal(bot.inventory.count(bot.registry.itemsByName.arrow!.id, null), 3 - spent);
    assert.equal(settled, 1);
    assert.equal(runner.status().owner, "idle");
    for (const event of ["physicsTick", "entityDead", "time", "blockUpdate", "diggingCompleted", "blockPlaced", "playerCollect", "health"])
      assert.equal(botAdded(event), 0, event);
    for (const event of ["explosion", "damage_event"]) assert.equal(clientAdded(event), 0, event);
  });
}

/** The ender dragon: metadata 9 is its health, 16 its native phase. */
function dragonAt(position: Vec3, phase: number, extra: { yaw?: number; health?: number } = {}): FakeEntitySpec {
  return { name: "ender_dragon", position, ...(extra.yaw === undefined ? {} : { yaw: extra.yaw }),
    metadata: { 9: extra.health ?? 200, 16: phase } };
}

/** A dragon breath cloud of `radius`. */
function breathCloud(position: Vec3, radius: number): FakeEntitySpec {
  return { name: "area_effect_cloud", position, metadata: { 8: radius, 10: { type: "dragon_breath" } } };
}

/** One breath cloud per height in `ys`, at x 0 and z 6.5, with the entity id equal to the height. */
function cloudColumn(ys: number[], radius: number): Record<number, FakeEntitySpec> {
  return Object.fromEntries(ys.map(y => [y, breathCloud(new Vec3(0, y, 6.5), radius)]));
}

/** The clock an End response may take before the test calls it stuck. */
const SETTLE_LIMIT_MS = 10_000;

/** Native t00734/call29, cached age 5340: parent 72 -> 42, neck 74 -> 44. */
function shortScanScene(rate: number, travelling = false, weapon = "diamond_sword") {
  return endScene({ server: { ticksPerSecond: rate }, groundY: 61,
    position: travelling ? new Vec3(0.4726461342258645, 62, -3.4944441442171432) : new Vec3(1.3911411088420917, 63, -3.4959835089931888),
    cells: Object.fromEntries(Array.from({ length: 6 }, (_, i) => [`1,62,${-3 - i}`, "end_stone"])), slots: { 36: { name: weapon } },
    entities: { 42: dragonAt(new Vec3(0.821017909844322, 67.68963479240222, 0.051160369561273455), 6,
      { yaw: Math.atan2(1.2991875732421623 - 0.821017909844322, -6.431227598850213 - 0.051160369561273455) }) } });
}

const SCAN_CHANGES = ["head blocked at reach", "head blocked beyond reach", "phase5", "phase7", "ceiling", "above ceiling",
  "airborne", "support removed", "support unloaded", "alternate too far", "alternate at reach", "carried only",
  "sword bystander", "axe bystander", "footing", "permission", "replacement", "dimension", "bot death", "dragon death",
  "takeoff", "danger", "gear", "ray", "reach", "cancel", "nearest", "tie", "new aim"] as const;

/** Change only observed pose/world/gear; parts and damage still come from the existing adapters. */
function changeScanScene(scene: ReturnType<typeof shortScanScene>, change: typeof SCAN_CHANGES[number], caller: AbortController) {
  const { bot, world, entities, inventory } = scene, dragon = bot.entities[42]!;
  if (change === "replacement") { entities.remove(42); entities.spawn({ id: 42, ...dragonAt(dragon.position.clone(), 6, { yaw: dragon.yaw }) }); }
  if (change === "dimension") bot.game.dimension = "the_nether";
  if (change === "bot death") bot.health = 0;
  if (change === "dragon death") Object.assign(dragon.metadata, { 9: 0 });
  if (change === "phase5" || change === "phase7" || change === "takeoff") Object.assign(dragon.metadata, { 16: change === "phase5" ? 5 : change === "phase7" ? 7 : 0 });
  if (change === "takeoff") dragon.position.set(30, 90, 0);
  if (change === "ceiling" || change === "above ceiling") { dragon.position.y = 66.8 - (change === "above ceiling" ? 0.000001 : 0); dragon.position.z -= 1; }
  if (change.startsWith("head blocked")) {
    const head = perchedDragonHead(bot, dragon)!, dy = head.position.y - 64.62;
    bot.entity.position.set(head.position.x, 63, head.position.z + 0.5 + Math.sqrt(9 - dy * dy) + (change.endsWith("beyond reach") ? 0.000001 : 0));
    for (let x = 0; x <= 2; x++) for (let y = 65; y <= 67; y++) world.setCell(new Vec3(x, y, -5), "obsidian");
    assert.equal(meleeDistance(bot, head) > 3, change.endsWith("beyond reach")); assert.equal(canMeleeTarget(bot, head), false);
  }
  if (change === "alternate at reach" || change === "alternate too far") {
    const neck = perchedDragonBodyParts(bot, dragon)[0]!, dy = neck.position.y - 64.62;
    bot.entity.position.z = neck.position.z + neck.width / 2 + Math.sqrt(9 - dy * dy) + (change === "alternate too far" ? 0.000001 : 0);
    assert.equal(meleeDistance(bot, neck) > 3, change === "alternate too far");
  }
  if (change === "nearest" || change === "tie") {
    dragon.position.set(0, 68.12, 0); dragon.yaw = 0; bot.entity.position.set(0, 64, change === "tie" ? 2 : 1.5);
    if (change === "tie") assert.equal(...perchedDragonBodyParts(bot, dragon).slice(0, 2).map(part => meleeDistance(bot, part)) as [number, number]);
  }
  if (change === "support unloaded") bot.entity.position.x = 2.01;
  else world.setCell(bot.entity.position.floored().offset(0, -1, 0), change === "support removed" ? "air" : "end_stone");
  if (change === "airborne") bot.entity.onGround = false;
  if (change === "carried only") inventory.setQuickBarSlot(1);
  if (change === "gear") inventory.updateSlot(36, itemOf(bot.registry, "iron_axe", 1));
  if (change.endsWith("bystander")) entities.spawn({ id: 60, name: "cow", position: bot.entity.position.offset(0, 0, 1) });
  if (change === "danger") entities.spawn({ id: 60, ...breathCloud(bot.entity.position.clone(), 3) });
  if (change === "ray") { bot.entity.position.x += 0.1; world.setCell(new Vec3(1, 65, -4), "obsidian"); }
  if (change === "reach") bot.entity.position.z += 0.49;
  if (change === "new aim") bot.entity.position.x += 0.01;
  if (change === "cancel") caller.abort(new Error("scan cancelled"));
}

for (const rate of [20, 10]) for (const when of ["route", "release", "look"] as const) for (const change of SCAN_CHANGES) test(`short scan ${when} revalidates ${change} at ${rate} tps`, async () => {
  const scene = shortScanScene(rate, when !== "look", change === "axe bystander" ? "iron_axe" : "diamond_sword");
  const { bot, clock, server, world } = scene; bot.setMaxListeners(40);
  using _timers = clock.install();
  if (change === "reach" && when === "look") bot.entity.position.z += 1.3;
  if (change === "support unloaded") world.setCell(new Vec3(2, 62, -4), "void");
  await using runtime = createNavigationRuntime(bot);
  const caller = new AbortController(), packets: number[] = [], reasons: unknown[] = [];
  let changed = false, needed = false, looks = 0, released = false, withdrawing = false;
  const footing = { get needed() { return needed; }, recover: async () => { caller.abort(new Error("fresh footing recovery")); } } as unknown as FootingRecovery;
  const mutate = async () => {
    if (changed) return; changed = true; changeScanScene(scene, change, caller); needed = change === "footing";
    if (change === "permission") await combat.policy.edit({ operation: "set", expected_revision: combat.policy.snapshot().revision,
      changes: { combat: { melee: false } }, lifetime: { kind: "session" }, reason: "final permission veto" });
  };
  const navigate: NavigationRuntime["navigate"] = async options => {
    if (changed) { caller.abort(new Error("fresh ordinary route")); caller.signal.throwIfAborted(); }
    const result = await runtime.navigate({ ...options, signal: AbortSignal.any([options.signal!, caller.signal]) });
    reasons.push(options.stopSignal?.reason); released = true;
    if (when === "release") await mutate();
    return result;
  };
  const combat = createTestCombatController(bot, { ...runtime, navigate }, undefined, footing);
  using subscriptions = new DisposableStack();
  subscriptions.defer(runtime.onEvent(event => {
    if (event.kind !== "step_started" || changed) return;
    queueMicrotask(async () => {
      server.sendPosition(new Vec3(1.3911411088420917, 63, -3.4959835089931888 + (change === "reach" ? 1.3 : 0))); bot.entity.onGround = true;
      if (when === "route") await mutate();
    });
  }));
  const look = bot.lookAt.bind(bot);
  bot.lookAt = async (...args) => { looks++; if (when === "look") await mutate(); return look(...args); };
  subscriptions.defer(combat.onDecision(event => {
    if (event.kind === "response" && (event.evidence as { reason?: string })?.reason === "takeoff_withdrawal") withdrawing = true;
  }));
  subscriptions.defer(onAttack(server, id => {
    packets.push(id); Object.assign(bot.entities[42]!.metadata, { 16: 0 }); bot.entities[42]!.position.set(30, 90, 0);
  }));
  subscriptions.defer(clock.after(500, () => caller.abort(new Error("bounded scan control"))));
  using observation = new PerchObservation(bot, 42);
  await clock.settle(combat.runEnd({ kind: "perch", targetId: 42, observation }, caller.signal), SETTLE_LIMIT_MS)
    .catch(error => { if (!caller.signal.aborted && change !== "bot death" && change !== "permission") throw error; });
  assert.equal(changed, true);
  const allowed = ["head blocked beyond reach", "ceiling", "axe bystander", "alternate at reach", "nearest", "tie", "new aim"].includes(change);
  const expected = change === "nearest" ? 45 : 44;
  assert.deepEqual(packets.filter(id => id !== 43), allowed ? [expected] : []);
  if (when === "route" && !allowed) assert.ok(reasons.every(reason => reason !== ALTERNATE_PERCH_STOP));
  if (when === "release") assert.equal(released, true);
  if (when === "look" && ["nearest", "new aim"].includes(change)) assert.equal(looks, 2);
  if (change === "takeoff") assert.equal(withdrawing, true);
  const sent = packets.slice(); await clock.advance(10_050); assert.deepEqual(packets, sent);
});

for (const rate of [20, 10]) for (const silent of [false, true]) test(`short scan stops head travel on the first ready body tick at ${rate} tps${silent ? " with age silence" : ""}`, async () => {
  const { bot, clock, server } = shortScanScene(rate);
  using _timers = clock.install(), _pace = serverTickPace(bot);
  await clock.advance(40_000 / rate);
  const mark = { ms: clock.now(), server: server.gameTime, cached: Number(bot.time.age) };
  swingReadiness(bot).restart();
  if (silent) server.stop();
  const caller = new AbortController();
  let stopAge = 0, sentAge = 0, sentMs = 0, sentCached = 0;
  using subscriptions = new DisposableStack();
  subscriptions.defer(onAttack(server, () => {
    sentAge = server.gameTime; sentMs = clock.now(); sentCached = Number(bot.time.age); caller.abort(new Error("ready strike"));
  }));
  const navigation = { navigate: async ({ stopSignal }: Parameters<NavigationRuntime["navigate"]>[0]) => {
    await new Promise<void>(resolve => stopSignal!.addEventListener("abort", () => { stopAge = server.gameTime; resolve(); }, { once: true }));
    return { status: "stopped", reason: String(stopSignal!.reason), elapsedMs: 0 } as const;
  } } as unknown as NavigationRuntime;
  using observation = new PerchObservation(bot, 42);
  const rejected = assert.rejects(new EndCombat(bot, navigation, { needed: false } as FootingRecovery).perch(42, caller.signal, observation), /ready strike/);
  await clock.advance(12_000 / rate);
  assert.equal(server.gameTime - mark.server, silent ? 0 : 12);
  assert.deepEqual([stopAge, sentAge], [0, 0]);
  await clock.settle(rejected, SETTLE_LIMIT_MS);
  assert.equal(stopAge - mark.server, silent ? 0 : 13); assert.equal(sentAge, stopAge);
  assert.equal(sentMs - mark.ms, 13_000 / rate);
  assert.equal(sentCached, mark.cached, "cached age has not received the next twenty-tick packet");
});

for (const rate of [20, 10]) for (const stop of ["release", "generic", "ordinary airborne", "gear", "request", "active", "reflex", "reflex request", "reflex active", "failure", "passage", "target", "server", "physics"] as const) test(`short scan real route hand-back: ${stop} at ${rate} tps`, async () => {
  const { bot, clock, server, entities, inventory } = shortScanScene(rate, true); bot.setMaxListeners(40);
  const source = { position: bot.entities[42]!.position.clone(), yaw: bot.entities[42]!.yaw };
  using _timers = clock.install();
  await using runtime = createNavigationRuntime(bot);
  const runner = new ActionRunner({ clock, worldAge: () => bot.time.age, physicsStallMs: 1_000 });
  const events: string[] = [], packets: number[] = [], claims: Promise<unknown>[] = [];
  const navigationEvents: { kind: string; runId: string }[] = [];
  let routeFacts: Record<string, unknown> | undefined;
  let routes = 0, releasedAt = -1, sentAt = -1, attempts = 0, settled = 0, changed = false, reflexTicks = 0;
  const routeFailure = stop === "failure" ? "native route failed" : `${ALTERNATE_PERCH_STOP}; passage restoration pending`;
  const failed = stop === "failure" || stop === "passage";
  using subscriptions = new DisposableStack();
  const onPhysics = () => runner.observePhysicsTick(); bot.on("physicsTick", onPhysics); subscriptions.defer(() => bot.off("physicsTick", onPhysics));
  subscriptions.defer(runtime.onEvent(event => {
    navigationEvents.push(event); events.push(event.kind);
    if (event.kind !== "step_started" || changed) return;
    changed = true;
    queueMicrotask(() => {
      if (["generic", "ordinary airborne", "failure"].includes(stop)) bot.entities[42]!.yaw += 0.3;
      else { server.sendPosition(new Vec3(1.3911411088420917, 63, -3.4959835089931888)); bot.entity.onGround = true; }
      if (stop === "server") { server.stop(); bot.physicsEnabled = false; }
      if (stop === "physics") bot.physicsEnabled = false;
      if (stop === "target") entities.remove(42);
    });
  }));
  const navigate: NavigationRuntime["navigate"] = async options => {
    const first = ++routes === 1;
    const interrupted = () => {
      if (["generic", "ordinary airborne", "failure"].includes(stop)) {
        bot.entities[42]!.yaw = source.yaw; server.sendPosition(new Vec3(1.3911411088420917, 63, -3.4959835089931888)); bot.entity.onGround = true;
      }
      if (stop === "request") runner.cancelRequest(runner.request()!.id, "cancel pending local stop");
      if (stop === "active") runner.cancelActive("cancel pending local stop");
      if (stop.startsWith("reflex")) {
        const claim = runner.claim("hostile_reflex", "contact control", async signal => {
          assert.equal(runtime.active, false); bot.setControlState("jump", true);
          if (stop === "reflex request") runner.cancelRequest(runner.request()!.id, "cancel under reflex");
          if (stop === "reflex active") runner.cancelActive("cancel reflex run");
          try {
            if (stop !== "reflex active") {
              const onTick = () => { reflexTicks++; }; bot.on("physicsTick", onTick);
              try { await physicsTicksUntil(bot, () => reflexTicks >= 2, 3, signal); } finally { bot.off("physicsTick", onTick); }
              assert.equal(signal.aborted, false); assert.equal(bot.getControlState("jump"), true);
            } else assert.equal(signal.aborted, true);
          } finally { bot.setControlState("jump", false); }
          return { value: null, continuation: { kind: "resume" as const } };
        });
        assert.equal(claim.kind, "claimed"); if (claim.kind === "claimed") claims.push(claim.outcome);
      }
    };
    if (first) options.stopSignal!.addEventListener("abort", interrupted, { once: true });
    try {
      const result = await runtime.navigate(options);
      if (first && stop === "ordinary airborne" && result.status === "stopped") { bot.entity.onGround = false; subscriptions.defer(clock.after(50, () => { bot.entity.onGround = true; })); return { ...result, reason: `${result.reason}; passage restoration pending` }; }
      if (first && stop === "gear") inventory.updateSlot(36, itemOf(bot.registry, "iron_axe", 1));
      if (first && failed) return { status: "stopped", reason: routeFailure, routeFailed: true, elapsedMs: 0 };
      return result;
    } finally {
      if (first) { assert.equal(runtime.active, false); releasedAt = clock.now(); events.push("released"); }
      options.stopSignal?.removeEventListener("abort", interrupted);
    }
  };
  const combat = createTestCombatController(bot, { ...runtime, navigate }, undefined, { needed: false } as FootingRecovery);
  subscriptions.defer(combat.onDecision(event => {
    if (event.kind !== "response") return;
    const facts = event.evidence as { reason?: string; details?: Record<string, unknown> };
    if (facts?.reason === "swinging") events.push("decision");
    if ((failed || stop === "ordinary airborne") && facts?.reason === "head_route_result") { routeFacts = facts.details; if (failed) runner.cancelRequest(runner.request()!.id, "failure observed"); }
  }));
  const controller = { ...combat, runEnd: (input, signal) => { attempts++; return combat.runEnd(input, signal); } } satisfies typeof combat;
  subscriptions.defer(onAttack(server, id => {
    assert.equal(runtime.active, false); packets.push(id); sentAt = clock.now(); events.push("packet");
    Object.assign(bot.entities[42]!.metadata, { 16: 0 }); bot.entities[42]!.position.set(30, 90, 0);
    bot.emit("entityUpdate", bot.entities[42]!);
  }));
  const botAdded = listenersAddedSince(bot), clientAdded = listenersAddedSince(bot._client);
  const pending = runner.run(createAttackDragonPerchAction(bot, controller), { entity_id: 42 }).then(value => { settled++; return value; });
  const result = await clock.settle(pending, 20_000);
  assert.equal(changed, true, events.join(","));
  const strikes = ["release", "generic", "ordinary airborne", "reflex", "gear"].includes(stop);
  assert.deepEqual(packets, strikes ? [44] : []);
  assert.equal(result.result.status, strikes ? "succeeded" : stop === "request" || stop === "active" || stop.startsWith("reflex") || failed ? "cancelled" : "failed");
  if (failed) assert.deepEqual([routeFacts?.result, routeFacts?.failure, routeFacts?.alternateStop], ["failed", routeFailure, null]);
  if (stop === "ordinary airborne") assert.deepEqual([routeFacts?.result, routeFacts?.routeReason, routeFacts?.alternateStop], ["changed", "End combat observations changed; passage restoration pending", null]);
  const firstRun = navigationEvents.find(event => event.kind === "run_started"); assert.ok(firstRun);
  assert.deepEqual(navigationEvents.filter(event => event.runId === firstRun.runId &&
    ["cleanup_completed", "run_settled"].includes(event.kind)).map(event => event.kind), ["cleanup_completed", "run_settled"]);
  if (strikes) {
    assert.ok(events.indexOf("cleanup_completed") < events.indexOf("released"));
    assert.ok(events.indexOf("decision") >= 0 && events.indexOf("run_settled") < events.indexOf("decision"));
    if (stop === "release" || stop === "generic") assert.equal(sentAt, releasedAt, "no extra physics tick after stable release");
    if (stop === "gear") assert.ok(sentAt - releasedAt >= 25_000 / rate, "cleanup hand change restarts recovery");
  }
  await Promise.all(claims);
  if (stop === "reflex" || stop === "reflex request") assert.equal(reflexTicks, 2);
  assert.equal(attempts, stop === "reflex" ? 2 : 1); assert.equal(settled, 1);
  assert.equal(runtime.active, false); assert.equal(runner.status().owner, "idle");
  assert.equal(runner.request(), null); assert.ok(Object.values(bot.controlState).every(state => !state));
  bot.physicsEnabled = true; if (stop === "server") server.resume();
  await clock.advance(10_050); assert.deepEqual(packets, strikes ? [44] : []);
  assert.equal((await clock.settle(runtime.navigate({ movements: createMovements(bot), goal: exactBlockGoal(bot.entity.position.floored()) }), SETTLE_LIMIT_MS)).status, "completed");
  if (stop === "release") {
    Object.assign(bot.entities[42]!, { position: source.position.clone(), yaw: source.yaw }); Object.assign(bot.entities[42]!.metadata, { 16: 6 });
    const again = await clock.settle(runner.run(createAttackDragonPerchAction(bot, controller), { entity_id: 42 }), SETTLE_LIMIT_MS);
    assert.equal(again.result.status, "succeeded"); assert.deepEqual(packets, [44, 44]);
  }
  for (const event of ["physicsTick", "entityDead", "entityUpdate", "heldItemChanged", "time"]) assert.equal(botAdded(event), 0, event);
  for (const event of ["damage_event", "explosion"]) assert.equal(clientAdded(event), 0, event);
});
for (const rate of [20, 10]) for (const carried of [false, true]) test(`short scan keeps the reachable head first at ${rate} tps, carried=${carried}`, async () => {
  const { bot, clock, server, inventory } = shortScanScene(rate);
  using _timers = clock.install(); bot.entity.position.z -= 1;
  if (carried) inventory.setQuickBarSlot(1);
  const equip = bot.equip.bind(bot); let equips = 0;
  bot.equip = async (...args) => { equips++; await equip(...args); };
  const caller = new AbortController();
  using subscriptions = new DisposableStack(); subscriptions.defer(onAttack(server, () => caller.abort(new Error("head first"))));
  using observation = new PerchObservation(bot, 42);
  await assert.rejects(clock.settle(new EndCombat(bot, {} as NavigationRuntime, { needed: false } as FootingRecovery)
    .perch(42, caller.signal, observation), SETTLE_LIMIT_MS), /head first/);
  assert.deepEqual(attackedIds(server), [43]); assert.equal(equips, Number(carried));
});

for (const rate of [20, 10]) for (const travelling of [false, true]) test(`short scan selects the reachable neck ${travelling ? "after releasing head travel" : "before head travel"} at ${rate} tps`, async () => {
  const { bot, clock, server } = shortScanScene(rate, travelling);
  using _timers = clock.install();
  const events: string[] = [], packets: number[] = [];
  const endAt = clock.now() + (travelling ? 100 : 50);
  using subscriptions = new DisposableStack();
  subscriptions.defer(clock.after(endAt - clock.now(), () => {
    Object.assign(bot.entities[42]!.metadata, { 16: 0 }); bot.entities[42]!.position.set(30, 90, 0);
    bot.emit("entityUpdate", bot.entities[42]!);
  }));
  subscriptions.defer(onAttack(server, id => { packets.push(id); events.push("swing"); }));
  let routes = 0, stopped = 0;
  const navigation = { navigate: async ({ stopSignal }: Parameters<NavigationRuntime["navigate"]>[0]) => {
    routes++; events.push("admit");
    if (travelling) {
      server.sendPosition(new Vec3(1.3911411088420917, 63, -3.4959835089931888)); bot.entity.onGround = true; events.push("pose");
    }
    await new Promise<void>(resolve => {
      const check = () => { if (stopSignal?.aborted || clock.now() >= endAt) { bot.off("physicsTick", check); resolve(); } };
      bot.on("physicsTick", check); check();
    });
    stopped += Number(stopSignal?.aborted); events.push("release");
    return { status: "stopped", reason: String(stopSignal?.reason), elapsedMs: 0 } as const;
  } } as unknown as NavigationRuntime;
  const observation = new PerchObservation(bot, 42);
  const result = await clock.settle(new EndCombat(bot, navigation, { needed: false } as FootingRecovery, facts => {
    const event = facts as { reason?: string; selectedPart?: { id: number } };
    if (event.reason === "swinging" && event.selectedPart?.id === 44) events.push("select");
  }).perch(42, new AbortController().signal, observation), SETTLE_LIMIT_MS);
  observation[Symbol.dispose]();
  assert.deepEqual(packets, [44], JSON.stringify(events));
  assert.equal(result.outcome, "perch_ended", JSON.stringify(result));
  assert.deepEqual([routes, stopped], [Number(travelling), Number(travelling)], "no new head travel before the reachable strike");
  if (travelling) assert.ok(events.indexOf("release") < events.indexOf("select"));
  await clock.advance(2_000); assert.deepEqual(packets, [44], "no late packet after release");
});

test("perch diagnostics explain cloud-rejected endpoints without attempting navigation", async () => {
  const { bot, clock } = endScene({ position: new Vec3(30.5, 63, 0.5), entities: {
    42: dragonAt(new Vec3(0, 68, 0), 6), ...cloudColumn([61, 63, 65, 67], 20) } });
  using _timers = clock.install();
  const caller = new AbortController();
  let reported = false;
  const listeners = bot.listenerCount("physicsTick");
  using observation = new PerchObservation(bot, 42);
  const navigation = { navigate: () => assert.fail("geometry rejected all endpoints") } as unknown as NavigationRuntime;
  await assert.rejects(clock.settle(new EndCombat(bot, navigation, { needed: false } as FootingRecovery, facts => {
    const event = JSON.parse(JSON.stringify(facts));
    if (event.reason !== "no_safe_striking_position") return;
    reported = true;
    assert.equal(event.digPermitted, true);
    assert.equal(event.nativePhase, 6);
    assert.equal(event.details.candidates.usable, 0);
    assert.ok(event.details.candidates.cloudBlocked > 0);
    assert.equal(event.currentCloudExposure, 0, "the bot is safe but all strike endpoints are clouded");
    caller.abort(new Error("diagnosis captured"));
  }).perch(42, caller.signal, observation), SETTLE_LIMIT_MS), /diagnosis captured/);
  assert.equal(reported, true);
  assert.equal(bot.listenerCount("physicsTick"), listeners + 1, "only the still-owned observation listener remains");
});

test("perch diagnostics retain a cached route failure and explain its retry condition", async () => {
  const { bot, clock } = endScene({ position: new Vec3(12.5, 64, 0.5), entities: { 42: dragonAt(new Vec3(0, 68, 0), 6) } });
  using _timers = clock.install();
  const caller = new AbortController();
  let routes = 0, cached = false;
  const navigation = { navigate: async () => { routes++; return { status: "failed", reason: "no path fixture" }; } } as unknown as NavigationRuntime;
  using observation = new PerchObservation(bot, 42);
  await assert.rejects(clock.settle(new EndCombat(bot, navigation, { needed: false } as FootingRecovery, facts => {
    const event = JSON.parse(JSON.stringify(facts));
    if (event.reason !== "cached_route_failure") return;
    cached = true;
    assert.match(event.details.failure, /no path fixture/);
    assert.match(event.details.retryWhen, /head moves/);
    caller.abort(new Error("cached diagnosis captured"));
  }).perch(42, caller.signal, observation), SETTLE_LIMIT_MS), /cached diagnosis captured/);
  assert.equal(cached, true);
  assert.equal(routes, 2, "try the head, then the body union once before waiting");
});

test("a cloud-blocked head searches safe body reach and swings the reached native part", async () => {
  const caller = new AbortController();
  let routes = 0, swings = 0;
  const { bot, clock, server } = endScene({ position: new Vec3(12.5, 64, 0.5), carried: { diamond_sword: 1 },
    entities: { 42: dragonAt(new Vec3(0, 68, 0), 6), ...cloudColumn([62, 64, 66], 5) } });
  // The dragon's parts are ids only the server holds: the hit at one is the packet the client writes.
  onAttack(server, part => {
    assert.equal(part, 45, "body is parent + 3, not the head or root");
    swings++;
    caller.abort(new Error("body swing observed"));
  });
  using _timers = clock.install();
  const navigation = { navigate: async ({ goal }: Parameters<NavigationRuntime["navigate"]>[0]) => {
    routes++;
    const resolved = goal.resolve({} as never);
    assert.equal(resolved.kind, "active");
    if (resolved.kind === "active") {
      assert.match(resolved.revision, /^dragon-body:/);
      assert.equal(resolved.isSatisfied({ feet: { x: 0, y: 64, z: -2 } } as never, {} as never), true);
      assert.equal(resolved.isSatisfied({ feet: { x: 0, y: 64, z: 6 } } as never, {} as never), false);
    }
    bot.entity.position.set(0.5, 64, -1.5);
    return { status: "completed", elapsedMs: 1 };
  } } as unknown as NavigationRuntime;
  using observation = new PerchObservation(bot, 42);
  await assert.rejects(clock.settle(new EndCombat(bot, navigation, { needed: false } as FootingRecovery)
    .perch(42, caller.signal, observation), SETTLE_LIMIT_MS), /body swing observed/);
  assert.equal(routes, 1, "do not restart head pursuit after reaching the body");
  assert.equal(swings, 1);
});

test("a late scanning request still pursues the head rather than preparing a tunnel", async () => {
  const { bot, clock } = endScene({ position: new Vec3(12.5, 64, 0.5), entities: { 42: dragonAt(new Vec3(0, 68, 0), 6) } });
  using _timers = clock.install();
  using observation = new PerchObservation(bot, 42);
  await clock.advance(75 * 50); // 75 physics ticks
  const caller = new AbortController();
  const navigation = { navigate: async ({ goal }: Parameters<NavigationRuntime["navigate"]>[0]) => {
    const resolved = goal.resolve({} as never);
    assert.equal(resolved.kind, "active");
    if (resolved.kind === "active") assert.match(resolved.revision, /^dragon-head:/);
    caller.abort(new Error("head pursuit observed"));
    caller.signal.throwIfAborted();
  } } as unknown as NavigationRuntime;
  await assert.rejects(clock.settle(new EndCombat(bot, navigation, { needed: false } as FootingRecovery)
    .perch(42, caller.signal, observation), SETTLE_LIMIT_MS), /head pursuit observed/);
});

test("head approach can walk below breath while a jump into the same cloud is refused", async () => {
  const { bot, clock } = endScene({ position: new Vec3(12.5, 63, 0.5), entities: {
    42: dragonAt(new Vec3(0, 68, 0), 6, { yaw: Math.PI / 2 }), 43: breathCloud(new Vec3(9.5, 65, 0.5), 5) } });
  using _timers = clock.install();
  const caller = new AbortController();
  const navigation = { navigate: async ({ goal, movements }: Parameters<NavigationRuntime["navigate"]>[0]) => {
    const resolved = goal.resolve({} as never);
    assert.equal(resolved.kind, "active");
    if (resolved.kind === "active") {
      assert.equal(resolved.isSatisfied({ feet: { x: 7, y: 63, z: 0 } } as never, {} as never), true);
      assert.equal(resolved.isSatisfied({ feet: { x: 7, y: 69, z: 0 } } as never, {} as never), false);
    }
    assert.equal(movements.decideMovement!("walk", { x: 10, y: 63, z: 0 }, { x: 9, y: 63, z: 0 }).kind, "allowed");
    assert.equal(movements.decideMovement!("drop", { x: 7, y: 69, z: 0 }, { x: 7, y: 63, z: 0 }).kind, "prohibited",
      "safe endpoints do not permit falling through the intervening breath layer");
    assert.equal(movements.decideMovement!("drop", { x: 30, y: 69, z: 0 }, { x: 30, y: 63, z: 0 }).kind, "allowed");
    assert.equal(movements.decideMovement!("step_up", { x: 10, y: 63, z: 0 }, { x: 9, y: 64, z: 0 }).kind, "prohibited");
    assert.equal(movements.decideMovement!("step_up", { x: 20, y: 64, z: 0 }, { x: 19, y: 65, z: 0 }).kind, "prohibited",
      "a route must not climb above its low strike height even outside current contact boxes");
    caller.abort(new Error("cloud route checked"));
    caller.signal.throwIfAborted();
  } } as unknown as NavigationRuntime;
  using observation = new PerchObservation(bot, 42);
  await assert.rejects(clock.settle(new EndCombat(bot, navigation, { needed: false } as FootingRecovery)
    .perch(42, caller.signal, observation), SETTLE_LIMIT_MS), /cloud route checked/);
});

test("a fireball dodge clears the growing cloud horizontally rather than dropping into a nearby shaft", async () => {
  const { bot, clock, entities } = endScene({ position: new Vec3(0.5, 64, 0.5), entities: {
    7: { name: "dragon_fireball", position: new Vec3(0.5, 65, 30), velocity: new Vec3(0, 0, -1) } } });
  using _timers = clock.install();
  const navigation = { navigate: async ({ goal }: Parameters<NavigationRuntime["navigate"]>[0]) => {
    const resolved = goal.resolve({} as never);
    assert.equal(resolved.kind, "active");
    if (resolved.kind === "active") {
      assert.equal(resolved.isSatisfied({ feet: { x: 8, y: 64, z: 0 } } as never, {} as never), false);
      assert.equal(resolved.isSatisfied({ feet: { x: 0, y: 54, z: 0 } } as never, {} as never), false);
      assert.equal(resolved.isSatisfied({ feet: { x: 10, y: 64, z: 0 } } as never, {} as never), true);
    }
    entities.remove(7);
    return { status: "completed", elapsedMs: 1 };
  } } as unknown as NavigationRuntime;
  const result = await clock.settle(new EndCombat(bot, navigation, { needed: false } as FootingRecovery)
    .evade(new AbortController().signal), SETTLE_LIMIT_MS);
  assert.equal(result.outcome, "evaded");
});

test("an ordinary scaffold blocking a resistant shelter sends retreat directly to escape", async () => {
  const { bot, clock } = endScene({ position: new Vec3(6.5, 63, 1.5),
    cells: { "6,62,1": "end_stone", "7,63,1": "cobbled_deepslate" },
    carried: { end_stone: 20 },
    entities: { 42: dragonAt(new Vec3(0, 67, 0), 4) },
    overrides: {
      // A guard, not a server answer: the test fails if the shelter starts placing (`placement.ts` calls `_placeBlockWithOptions`, a direct caller `placeBlock`).
      placeBlock: () => assert.fail("Do not start a shelter whose required wall cannot be placed"),
      _placeBlockWithOptions: () => assert.fail("Do not start a shelter whose required wall cannot be placed"),
    } });
  using _timers = clock.install();
  let moved = false;
  const navigation = { navigate: async () => {
    moved = true;
    bot.entity.position.set(20.5, 63, 1.5);
    return { status: "completed", elapsedMs: 1 };
  } } as unknown as NavigationRuntime;
  const result = await clock.settle(new EndCombat(bot, navigation, { needed: false } as FootingRecovery)
    .evade(new AbortController().signal), SETTLE_LIMIT_MS);
  assert.equal(result.outcome, "evaded");
  assert.equal(moved, true);
});

/**
 * A dragon escape from a fireball that never arrives: every route takes 1000 ms of the installed clock, and the
 * first steps the wall clock by `wallStepMs`. Returns what the escape budget lost between the first two routes
 * (the `timeoutMs` they were given) and what the clock ran between them: equal when the budget counts clock time.
 */
async function escapeBudgetAcrossWallStep(wallStepMs: number): Promise<{ budgetLostMs: number; clockRunMs: number }> {
  const clock = createFakeClock({ mode: "mocked", startMs: 1_000_000 });
  const { bot } = createFakeBot({
    dimension: "the_end", clock, position: new Vec3(0.5, 64, 0.5),
    entities: { 7: { name: "dragon_fireball", position: new Vec3(0.5, 65, 30), velocity: new Vec3(0, 0, -1) } },
  });
  using _installed = clock.install();
  // Live the two clocks read unrelated values (uptime vs epoch): a budget started on the wrong one cannot pass.
  clock.stepWallClock(5_000);
  const routes: { timeoutMs: number; at: number }[] = [];
  const navigation = { navigate: async ({ timeoutMs }: { timeoutMs?: number }) => {
    routes.push({ timeoutMs: timeoutMs ?? NaN, at: clock.now() });
    if (routes.length === 1) clock.stepWallClock(wallStepMs);
    await clock.sleep(1_000);
    return { status: "completed", elapsedMs: 1_000 };
  } } as unknown as NavigationRuntime;
  const result = await clock.settle(new EndCombat(bot, navigation, { needed: false } as FootingRecovery)
    .evade(new AbortController().signal), 60_000);
  assert.equal(result.outcome, "stopped");
  assert.match(result.reason!, /exhausted its 15000-millisecond/);
  return { budgetLostMs: routes[0]!.timeoutMs - routes[1]!.timeoutMs, clockRunMs: routes[1]!.at - routes[0]!.at };
}

for (const wallStepMs of [-800, 1_200]) {
  test(`the dragon escape budget counts monotonic time: a ${wallStepMs} ms wall step during a route changes none of its remaining time`, async () => {
    const { budgetLostMs, clockRunMs } = await escapeBudgetAcrossWallStep(wallStepMs);
    assert.ok(Math.abs(budgetLostMs - clockRunMs) <= 100, `the budget lost ${budgetLostMs} ms while the clock ran ${clockRunMs} ms`);
  });
}

/** A perch retreat on a body that never lands, the wall clock stepped by `wallStepMs` after 1 s; how long the clock ran before it gave up. */
async function perchRetreatDurationAcrossWallStep(wallStepMs: number): Promise<number> {
  const clock = createFakeClock({ mode: "mocked", startMs: 1_000_000 });
  const { bot } = createFakeBot({
    dimension: "the_end", clock, position: new Vec3(100.5, 64, 0.5), // far from the dragon: no danger, so no escape route is asked for
    entities: { 42: dragonAt(new Vec3(0, 68, 0), 6, { yaw: Math.PI / 2 }) },
  });
  using _installed = clock.install();
  clock.stepWallClock(5_000);
  const dragon = bot.entities[42]!;
  using observation = new PerchObservation(bot, 42);
  observation.swung(13);
  Object.assign(dragon.metadata, { 9: 193, 16: 4 });
  await clock.advance(50);
  // The body leaves the ground once the retreat has begun and never lands: only the deadline ends it.
  clock.after(100, () => { bot.entity.onGround = false; });
  clock.after(1_000, () => clock.stepWallClock(wallStepMs));
  const started = clock.now();
  const navigation = { navigate: async () => ({ status: "failed", reason: "no route" }) } as unknown as NavigationRuntime;
  // The request releases the body once the retreat has given up; it then waits for a landing, which comes late.
  let gaveUpAt: number | null = null;
  clock.after(20_000, () => { bot.entity.onGround = true; });
  const result = await clock.settle(new EndCombat(bot, navigation, { needed: false } as FootingRecovery, (facts) => {
    if ((facts as { reason?: string }).reason === "request_releasing") gaveUpAt ??= clock.now();
  }).perch(42, new AbortController().signal, observation), 60_000);
  assert.match(result.reason!, /PERCH_RETREAT_INCOMPLETE.*within the escape budget/);
  return gaveUpAt! - started;
}

for (const wallStepMs of [-800, 1_200]) {
  test(`the perch retreat deadline counts monotonic time: a ${wallStepMs} ms wall step leaves it at 15 s`, async () => {
    const tookMs = await perchRetreatDurationAcrossWallStep(wallStepMs);
    assert.ok(tookMs >= 15_000 && tookMs < 15_200, `the retreat gave up after ${tookMs} ms of clock, not at its 15000 ms deadline`);
  });
}

/**
 * The shelter window is 15 s of the clock. The wall clock steps 20 s back before the build (a deadline taken on it
 * lands before the monotonic now) and 40 s forward 200 ms in (a check read on it lands past the monotonic deadline);
 * the build takes 550 ms of clock, so the second step must land with the shelter still open.
 */
test("the dragon shelter window counts monotonic time: wall steps of -20 s then +40 s do not end the build", async () => {
  const clock = createFakeClock({ mode: "mocked", startMs: 1_000_000 });
  const { bot } = createFakeBot({ dimension: "the_end", clock, position: new Vec3(6.5, 63, 1.5),
    cells: { "6,62,1": "end_stone" }, carried: { end_stone: 20 },
    entities: { 42: dragonAt(new Vec3(0, 67, 0), 4) } });
  using _installed = clock.install();
  clock.stepWallClock(-20_000);
  let openAtSecondStep: boolean | null = null;
  clock.after(200, () => {
    openAtSecondStep = !enclosedInPlace(bot, DRAGON_PROTECTION_BLOCKS);
    clock.stepWallClock(40_000);
  });
  const navigation = { navigate: async () => ({ status: "failed", reason: "no route" }) } as unknown as NavigationRuntime;
  let ended: { state?: unknown; error?: unknown } = {};
  await clock.settle(new EndCombat(bot, navigation, { needed: false } as FootingRecovery, facts => {
    const record = facts as { response?: string; state?: unknown };
    if (record.response === "dragon_shelter" && record.state !== "started") ended = record;
  }).evade(new AbortController().signal), 120_000);
  assert.equal(openAtSecondStep, true, "the build finished before the second wall step: move the step earlier");
  assert.equal(ended.state, "held", `the shelter ended as ${String(ended.state)}: ${String(ended.error)}`);
});

/** A perch retreat that tries the prepared descent with the wall clock stepped by `wallStepMs`: the `timeoutMs` that route was given. */
async function preparedDescentTimeoutAcrossWallStep(wallStepMs: number): Promise<number | undefined> {
  const clock = createFakeClock({ mode: "mocked", startMs: 1_000_000 });
  const { bot } = createFakeBot({
    dimension: "the_end", clock, position: new Vec3(6.5, 64, 0.5),
    entities: { 42: dragonAt(new Vec3(0, 68, 0), 6, { yaw: Math.PI / 2 }) },
  });
  using _installed = clock.install();
  clock.stepWallClock(wallStepMs);
  using observation = new PerchObservation(bot, 42);
  observation.swung(13);
  observation.preparationTarget = new Vec3(30, 64, 0);
  observation.preparedPosition = new Vec3(30.5, 64, 0.5);
  Object.assign(bot.entities[42]!.metadata, { 9: 193, 16: 4 });
  await clock.advance(50);
  const timeouts: (number | undefined)[] = [];
  const navigation = { navigate: async ({ timeoutMs }: { timeoutMs?: number }) => {
    timeouts.push(timeoutMs);
    return { status: "failed", reason: "no route" };
  } } as unknown as NavigationRuntime;
  await clock.settle(new EndCombat(bot, navigation, { needed: false } as FootingRecovery)
    .perch(42, new AbortController().signal, observation), SETTLE_LIMIT_MS);
  return timeouts[0];
}

test("the prepared descent is given 4 s of the retreat budget though the wall clock is 20 s ahead of it", async () => {
  assert.equal(await preparedDescentTimeoutAcrossWallStep(20_000), 4_000);
});

test("takeoff observed during suspension still owes retreat, and failed retreat retains damage", async () => {
  const { bot, clock } = endScene({ position: new Vec3(6.5, 64, 0.5), entities: {
    42: dragonAt(new Vec3(0, 68, 0), 6, { yaw: Math.PI / 2 }) } });
  using _timers = clock.install();
  const dragon = bot.entities[42]!;
  using observation = new PerchObservation(bot, 42);
  observation.swung(13);
  Object.assign(dragon.metadata, { 9: 193, 16: 4 });
  await clock.advance(50);
  const navigation = { navigate: async () => ({ status: "failed", reason: "blocked return" }) } as unknown as NavigationRuntime;
  const result = await clock.settle(new EndCombat(bot, navigation, { needed: false } as FootingRecovery)
    .perch(42, new AbortController().signal, observation), SETTLE_LIMIT_MS);
  assert.equal(result.outcome, "stopped");
  assert.match(result.reason!, /PERCH_RETREAT_INCOMPLETE.*blocked return/);
  assert.equal(result.attacks, 1);
  assert.equal(result.healthAfter, 193);
  assert.equal(result.perch?.timing?.confirmedDamage, 7);
});

test("breath interrupts a local bite and reaches evasion without swallowing caller cancellation", async () => {
  const { bot, clock, server, entities } = endScene({ food: 17, carried: { cooked_beef: 1 }, entities: {
    42: dragonAt(new Vec3(0, 95, 0), 0),
  } });
  // The breath cloud comes over the bot as the bite starts: the server receives the item use.
  server.onPacket("use_item", () => void entities.spawn({ id: 7, ...breathCloud(new Vec3(0.5, 64, 0.5), 5) }));
  using _timers = clock.install();
  const listeners = bot.listenerCount("physicsTick");
  const caller = new AbortController();
  let escapes = 0;
  const navigation = {
    navigate: async () => {
      escapes++;
      assert.equal(bot.usingHeldItem, false);
      caller.abort(new Error("caller cancelled after escape admission"));
      caller.signal.throwIfAborted();
    },
  } as unknown as NavigationRuntime;
  const observation = new PerchObservation(bot, 42);
  await assert.rejects(
    clock.settle(new EndCombat(bot, navigation, { needed: false } as FootingRecovery).perch(42, caller.signal, observation), SETTLE_LIMIT_MS),
    /caller cancelled after escape admission/,
  );
  assert.equal(escapes, 1);
  observation[Symbol.dispose]();
  assert.equal(bot.listenerCount("physicsTick"), listeners);
});

test("waiting for a perch is cancellable and releases entity listeners and controls", async () => {
  const controller = new AbortController();
  const { bot, clock, server } = endScene({ position: new Vec3(0, 60, 6), entities: { 42: dragonAt(new Vec3(0, 90, 0), 0) } });
  using _timers = clock.install();
  let cleared = 0;
  const clearControlStates = bot.clearControlStates.bind(bot);
  bot.clearControlStates = () => {
    cleared++;
    clearControlStates();
  };
  const navigation = {
    navigate: async () => {
      throw new Error("A flying dragon has no melee approach");
    },
  } as unknown as NavigationRuntime;
  const footing = { needed: false } as FootingRecovery;
  const observation = new PerchObservation(bot, 42);
  observation.preparationTarget = new Vec3(0, 60, 6);
  observation.preparedPosition = observation.preparationTarget.clone();
  const pending = new EndCombat(bot, navigation, footing).perch(42, controller.signal, observation);
  const rejected = assert.rejects(pending, /caller cancelled/);
  await clock.advance(50);
  controller.abort(new Error("caller cancelled"));
  await rejected;
  observation[Symbol.dispose]();
  assert.deepEqual(attackedIds(server), []);
  assert.equal(cleared, 1);
  assert.equal(bot.listenerCount("entityDead"), 0);
});

test("a newly observed breath cloud aborts perch sightline digging before any swing", async () => {
  let escapes = 0,
    digAborted = false;
  const { bot, clock, server, entities } = endScene({ position: new Vec3(2, 64, 5), cells: { "2,66,4": "end_stone" },
    entities: {
      42: dragonAt(new Vec3(0, 68, 0), 6, { health: 190 }),
    } });
  using _timers = clock.install();
  const obstruction = bot.blockAt(new Vec3(2, 66, 4))!;
  const obstructionHit = Object.assign(obstruction, { x: 2, y: 66, z: 4, face: 1, intersect: new Vec3(2.25, 66, 4.9) });
  // Scripted: the ray the sightline check casts meets the end_stone at the point the dig will remove (x, y, z are
  // the fields the typings' `RaycastResult` names).
  bot.world.raycast = () => obstructionHit;
  const caller = new AbortController();
  const navigation = {
    breakBlockInPlace: async ({ signal }: { signal: AbortSignal }) => {
      entities.spawn({ id: 7, ...breathCloud(new Vec3(2, 64, 5), 5) }); // the breath cloud at the bot, seen as the dig starts
      await bot.waitForTicks(1);
      digAborted = signal.aborted;
      signal.throwIfAborted();
      return { status: "broken" };
    },
    navigate: async () => {
      escapes++;
      assert.equal(digAborted, true);
      assert.deepEqual(attackedIds(server), []);
      caller.abort(new Error("stop after danger handling"));
      caller.signal.throwIfAborted();
    },
  } as unknown as NavigationRuntime;
  const observation = new PerchObservation(bot, 42);
  try {
    await assert.rejects(
      clock.settle(new EndCombat(bot, navigation, { needed: false } as FootingRecovery).perch(42, caller.signal, observation), SETTLE_LIMIT_MS),
      /stop after danger handling/,
    );
    assert.equal(digAborted, true);
    assert.equal(escapes, 1);
    assert.deepEqual(attackedIds(server), []);
  } finally {
    observation[Symbol.dispose]();
  }
});

test("End escape waits for the observed landing before asking navigation for a route", async () => {
  const { bot, clock } = endScene({ entities: { 7: breathCloud(new Vec3(0.5, 64, 0.5), 5) } });
  using _timers = clock.install();
  bot.entity.onGround = false;
  let ticks = 0,
    calls = 0;
  const listeners = bot.listenerCount("physicsTick");
  // The landing, observed from the next tick on.
  clock.every(() => {
    ticks++;
    bot.entity.onGround = true;
  }, 50);
  const navigation = {
    navigate: async () => {
      assert.equal(bot.entity.onGround, true);
      assert.ok(ticks > 0);
      calls++;
      bot.entity.position.set(10, 64, 0);
      return { status: "completed", elapsedMs: 1 };
    },
  } as unknown as NavigationRuntime;
  const result = await clock.settle(new EndCombat(bot, navigation, { needed: false } as FootingRecovery).evade(
    new AbortController().signal,
  ), SETTLE_LIMIT_MS);
  assert.equal(result.outcome, "evaded");
  assert.equal(calls, 1);
  assert.equal(bot.listenerCount("physicsTick"), listeners);
});

test("a landing escape releases a safe bot when the dragon settles instead of finishing the obsolete route", async () => {
  const { bot, clock } = endScene({ position: new Vec3(0.5, 64, 0.5),
    cells: { "0,63,0": "end_stone" },
    // Only the chunk the bot stands in is loaded: the landing search for the exit portal's bedrock (128 blocks) reads it alone.
    loadedColumns: [[0, 0]],
    carried: { end_stone: 10 },
    entities: { 42: dragonAt(new Vec3(0, 68, 0), 3, { health: 190 }) },
    overrides: {
      // A guard, not a server answer: the test fails if the escape places a block (`placement.ts` calls `_placeBlockWithOptions`, a direct caller `placeBlock`).
      placeBlock: () => assert.fail("Landing must preserve the prepared head sightline, even with shelter supplies."),
      _placeBlockWithOptions: () => assert.fail("Landing must preserve the prepared head sightline, even with shelter supplies."),
    } });
  using _timers = clock.install();
  const dragon = bot.entities[42]!;
  let moves = 0;
  const navigation = {
    navigate: async ({ stopSignal }: { stopSignal: AbortSignal }) => {
      moves++;
      Object.assign(dragon.metadata, { 16: 6 });
      bot.emit("physicsTick"); // the dragon's settling is seen at once, while the route is being asked for
      assert.equal(stopSignal.aborted, true, "the now-safe approach must not be carried away from the head");
      return { status: "cancelled", reason: "landing ended" };
    },
  } as unknown as NavigationRuntime;
  const result = await clock.settle(new EndCombat(bot, navigation, { needed: false } as FootingRecovery)
    .evade(new AbortController().signal), SETTLE_LIMIT_MS);
  assert.equal(result.outcome, "evaded");
  assert.equal(moves, 1);
});

test("damage-interrupted breath excavation gives the next escape a route without digging", async () => {
  const { bot, clock, entities } = endScene({ entities: { 7: breathCloud(new Vec3(0.5, 64, 0.5), 5) } });
  using _timers = clock.install();
  const footing = {
    needed: false,
    async recover() {
      Object.assign(footing, { needed: false });
      return "landed";
    },
  } as unknown as FootingRecovery;
  let attempts = 0;
  const navigation = {
    async navigate(options: Parameters<NavigationRuntime["navigate"]>[0]) {
      attempts++;
      assert.equal(
        options.movements.allowPlacing,
        false,
        "escape must not extend an aerial bridge under dragon contact",
      );
      assert.equal(options.movements.scaffold, null);
      if (attempts === 1) {
        assert.equal(options.movements.allowDigging, true);
        bot.health = 17;
        Object.assign(footing, { needed: true });
        bot.emit("physicsTick"); // the damage is seen at once, while the route is being asked for
        assert.equal(options.stopSignal?.aborted, true);
        return { status: "stopped", reason: "knockback", elapsedMs: 500 } as const;
      }
      assert.equal(options.movements.allowDigging, false, "do not restart the same vulnerable excavation");
      assert.equal(footing.needed, false, "the next route still waits for physical recovery");
      entities.remove(7);
      return { status: "completed", elapsedMs: 500 } as const;
    },
  } as unknown as NavigationRuntime;
  const result = await clock.settle(new EndCombat(bot, navigation, footing).evade(new AbortController().signal), SETTLE_LIMIT_MS);
  assert.equal(result.outcome, "evaded");
  assert.equal(attempts, 2);
});

// A sword's sweep hits what stands within three blocks of the target: the check is "holds a member of the item family
// `sword`" (tag `swords`), not a name ending in `_sword`. A bystander the loadout never saw (it walked up while the bot
// aimed) is met by the withheld swing, so the cow arrives in `lookAt`.
for (const held of [
  { item: "diamond_sword", swordsTag: false },
  { item: "stick", swordsTag: true },
]) {
  test(`the perch fight withholds its swing from a bystander while holding ${held.item}${held.swordsTag ? ", a datapack's sword" : ""}`, async () => {
    const caller = new AbortController();
    const reasons: string[] = [];
    let swings = 0;
    const scene = endScene({ position: new Vec3(12.5, 64, 0.5), carried: { [held.item]: 1 },
      entities: { 42: dragonAt(new Vec3(0, 68, 0), 6), ...cloudColumn([62, 64, 66], 5) } });
    const { bot, clock, server, entities, inventory } = scene;
    if (held.swordsTag) addItemsToServerTag(scene, "swords", [held.item]);
    onAttack(server, () => {
      swings++;
      caller.abort(new Error("swung"));
    });
    using _timers = clock.install();
    const navigation = { navigate: async () => {
      bot.entity.position.set(0.5, 64, -1.5);
      return { status: "completed", elapsedMs: 1 };
    } } as unknown as NavigationRuntime;
    const lookAt = bot.lookAt.bind(bot);
    bot.lookAt = async (...args) => {
      // The server puts the held item in the hand (a loadout built before the tag change would not) and a cow beside the bot.
      inventory.updateSlot(bot.inventory.hotbarStart + bot.quickBarSlot, itemOf(bot.registry, held.item, 1));
      if (!bot.entities[60]) entities.spawn({ id: 60, name: "cow", kind: "Passive mobs", position: new Vec3(0.5, 64, -0.5) });
      return lookAt(...args);
    };
    using observation = new PerchObservation(bot, 42);
    const fight = new EndCombat(bot, navigation, { needed: false } as FootingRecovery, facts => {
      const reason = (JSON.parse(JSON.stringify(facts)) as { reason: string }).reason;
      reasons.push(reason);
      if (reason === "sweep_bystander") caller.abort(new Error("withheld"));
    });
    await assert.rejects(clock.settle(fight.perch(42, caller.signal, observation), SETTLE_LIMIT_MS), /withheld|swung/);
    assert.equal(swings, 0, "no swing while the cow stands within the sweep");
    assert.ok(reasons.includes("sweep_bystander"), `reasons: ${reasons.join(", ")}`);
  });
}
