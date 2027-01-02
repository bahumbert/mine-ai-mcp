/**
 * The ten navigation scenes of plans 2026-12-11-l5-death-trips-a2 Task 0 and a3 Task 2c, checked without a server: their params read in a
 * lane, the call each leg sends on the old and the new `navigate` contract, the walk witness, and an offline model of each
 * dark-cost scene's light and route costs (the scene must prefer the tunnel before the price and the open way after it).
 */
import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { loadScenario, scenarioDefinitionSchema } from "mine-labs";
import { Vec3 } from "vec3";
import { navigateInputSchema } from "../../../src/actions/navigate/contract.ts";
import { HORIZONTAL_TICKS_PER_BLOCK, nearXzGoal } from "../../../src/navigation/goals/index.ts";
import { createFakeBot, createFakeClock, listenersAddedSince } from "../../../src/test-support/fake-bot/index.ts";
import { effectiveMeleeDps, itemAttack } from "../../../src/world/combat-data.ts";
import { exposureOf } from "../../../src/world/gear-exposure.ts";
import { observation, planningStart } from "../../../src/test-support/navigation.ts";
import { ZERO_ARENA, arenaActionInput, arenaFrame } from "../arena/frame.ts";
import { FRESH_SERVER_GAMERULES } from "../arena/gamerule-defaults.ts";
import { settingsOf } from "../arena/settings.ts";
import { scenarioTestContext } from "../scenario-test-context.ts";
import type { ScenarioContext } from "../scenario.ts";
import { OPEN_FLOOR_SUPPORTED, type Point, answerProblem, callInput, countDarkCells, navSceneParams, stateProblem, wayTouched, type NavLeg, type NavScene } from "./nav-scene.ts";
import { buildSceneModel, lightOf, routeCosts, solidAt } from "./nav-scene-model.ts";
import { protectScene, runLeg, runNavScene, setSceneHealth } from "./nav-scene-run.ts";

const MINECRAFT_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const SCENES = {
  "open-floor-day": "day", "open-floor-night": "night", "cave-only-way-kept": "day",
  "dark-cost-day": "day", "dark-cost-night": "night", "dark-cost-hunt": "day", "dark-cost-torch-placed": "night", "dark-cost-dark-start": "night",
  "walk-up-from-cave-shallow": "day", "walk-up-from-cave-deep": "day", "column-over-pit": "day", "pond-over-cave": "day",
  "house-floor-day": "day", "house-floor-closed-day": "day", "house-chest-day": "day", "chest-through-door": "day", "door-over-pit": "day",
  "lava-ledge-way-round": "day", "lava-ledge-only-way": "day", "gap-low-health-way-round": "day", "gap-low-health-held": "day",
  "dark-gear-poor": "day", "dark-gear-good": "day",
} as const;
/** The scenario folder of each scene that is not under `navigation/`. */
const SCENE_FOLDER: Readonly<Record<string, string>> = { "chest-through-door": "store" };
/** A lane's offset and an x offset no lane has: a driver that forgets or doubles either axis is seen. */
const SIDEWAYS = arenaFrame({ x: 64, z: 1536 });
const file = (name: string) => path.join(MINECRAFT_DIR, `scenarios/${SCENE_FOLDER[name] ?? "navigation"}/${name}.yaml`);

async function sceneOf(name: string, arena = arenaFrame(ZERO_ARENA)) {
  const scenario = await loadScenario(file(name));
  return { scenario, params: navSceneParams({ scenario, arena }) };
}

test("a walk sends open_floor only to a navigate contract that has the field", () => {
  const leg = { call: { action: "navigate", input: { x: 10, z: 0, near_y: -60, range: 0, dig: false, scaffold: false } }, openFloor: true };
  const sent = callInput(leg);
  assert.equal(OPEN_FLOOR_SUPPORTED, "open_floor" in navigateInputSchema.shape);
  assert.equal("open_floor" in sent, OPEN_FLOOR_SUPPORTED);
  assert.doesNotThrow(() => navigateInputSchema.parse(sent), "the call must parse on the contract of the code under test");
  assert.equal("open_floor" in callInput(leg, false), false, "an old contract: the same call without the field");
  assert.equal(callInput(leg, true).open_floor, true);
  assert.equal("open_floor" in callInput({ ...leg, openFloor: false }, true), false, "a leg that does not ask for it never sends it");
  assert.equal("open_floor" in callInput({ call: { action: "collect_mob_drop", input: { mob_name: "cow", drop_name: "beef" } }, openFloor: true }, true), false, "only navigate has the field");
});

test("the walk witness names each way a sample stood in, edges included", () => {
  const ways = { tunnel: [{ min: [20, -60, -1], max: [60, -59, 1] }], open: [{ min: [20, -60, 12], max: [60, -60, 40] }, { min: [20, -60, -40], max: [60, -60, -12] }] } as const;
  assert.deepEqual(wayTouched([[19.9, -60, 0]], ways), [], "just before the box");
  assert.deepEqual(wayTouched([[20, -60, 0]], ways), ["tunnel"], "the box's low x edge counts");
  assert.deepEqual(wayTouched([[60.99, -60, 1.99]], ways), ["tunnel"], "the cell of the high edge counts up to its far face");
  assert.deepEqual(wayTouched([[61, -60, 0]], ways), [], "the next cell does not");
  assert.deepEqual(wayTouched([[30, -60, -12.5], [31, -60, 13]], ways), ["open"], "two boxes of one way name it once");
  assert.deepEqual(wayTouched([[30, -60, 0], [30, -60, 13]], ways), ["open", "tunnel"], "a mixed walk names both, sorted");
});

for (const [name, hour] of Object.entries(SCENES)) {
  test(`${name}: params read in a lane are the zero run's moved by the offset, and the hour matches the world's time`, async () => {
    const zero = await sceneOf(name), lane = await sceneOf(name, SIDEWAYS);
    assert.equal(zero.params.hour, hour);
    const move = (p: readonly number[]) => SIDEWAYS.world(p as [number, number, number]);
    assert.deepEqual(lane.params.start, move(zero.params.start));
    assert.deepEqual(lane.params.air, zero.params.air.map(move));
    assert.deepEqual(lane.params.solid, zero.params.solid.map(move));
    assert.deepEqual(lane.params.light.map(({ at }) => at), zero.params.light.map(({ at }) => move(at)));
    assert.deepEqual(lane.params.legs.map((leg) => leg.call.input), zero.params.legs.map((leg) => arenaActionInput(leg.call.input, SIDEWAYS)));
    assert.deepEqual(lane.params.legs.map((leg) => leg.place.map(({ at }) => at)), zero.params.legs.map((leg) => leg.place.map(({ at }) => move(at))));
    assert.deepEqual(lane.params.legs.map((leg) => leg.fills.map(({ from, to }) => [from, to])), zero.params.legs.map((leg) => leg.fills.map(({ from, to }) => [move(from), move(to)])));
    assert.deepEqual(lane.params.legs.map((leg) => leg.staleLight.map(({ at }) => at)), zero.params.legs.map((leg) => leg.staleLight.map(({ at }) => move(at))));
    assert.deepEqual(lane.params.legs.map((leg) => leg.expect.endWithin?.at), zero.params.legs.map((leg) => leg.expect.endWithin && move(leg.expect.endWithin.at)));
    assert.deepEqual(lane.params.entities.map(({ at }) => at), zero.params.entities.map(({ at }) => move(at)));
    assert.deepEqual(lane.params.darkRun && [lane.params.darkRun.from, lane.params.darkRun.to], zero.params.darkRun && [move(zero.params.darkRun.from), move(zero.params.darkRun.to)]);
    assert.deepEqual(Object.values(lane.params.ways).flat().map(({ min, max }) => [min, max]), Object.values(zero.params.ways).flat().map(({ min, max }) => [move(min), move(max)]));
    assert.deepEqual(lane.params.states.map(({ at }) => at), zero.params.states.map(({ at }) => move(at)));
    assert.deepEqual(lane.params.legs.map((leg) => leg.expect.noSprintIn.map(({ min, max }) => [min, max])),
      zero.params.legs.map((leg) => leg.expect.noSprintIn.map(({ min, max }) => [move(min), move(max)])));
    assert.deepEqual(lane.params.protect && [lane.params.protect.corner_a, lane.params.protect.corner_b].map(({ x, y, z }) => [x, y, z]),
      zero.params.protect && [zero.params.protect.corner_a, zero.params.protect.corner_b].map(({ x, y, z }) => move([x, y, z])));
    const { settings } = settingsOf(zero.scenario, FRESH_SERVER_GAMERULES);
    assert.equal(settings.time, hour === "night" ? "midnight" : "noon", "the YAML's time is the params' hour");
    const { pos } = zero.scenario.players[0]!;
    assert.ok(Array.isArray(pos), "the Actor's position is a point");
    assert.deepEqual(pos.map(Math.floor), zero.params.start, "the Actor starts in the cell the driver expects");
  });

  test(`${name}: every cell the driver expects empty is not a model block and every solid one is`, async () => {
    const { scenario, params } = await sceneOf(name);
    const model = buildSceneModel(scenario, params);
    for (const cell of params.air) assert.equal(solidAt(model, cell), false, `air ${cell}`);
    for (const cell of params.solid) assert.equal(solidAt(model, cell), true, `solid ${cell}`);
    assert.equal(solidAt(model, params.start), false, "the Actor's feet cell is free");
  });
}

test("every light the scene expects is the light the game's rules give (sky and torch light fall by one a cell)", async () => {
  for (const name of Object.keys(SCENES)) {
    const { scenario, params } = await sceneOf(name);
    const model = buildSceneModel(scenario, params);
    for (const rule of params.light) {
      const light = lightOf(model, rule.at);
      if (rule.sky !== undefined) assert.equal(light.sky, rule.sky, `${name} sky at ${rule.at}`);
      if (rule.block !== undefined) assert.equal(light.block, rule.block, `${name} block at ${rule.at}`);
      if (rule.blockMin !== undefined) assert.ok(light.block >= rule.blockMin, `${name} block ${light.block} < ${rule.blockMin} at ${rule.at}`);
    }
    if (params.darkRun) {
      const dark = countDarkCells(params.darkRun, (cell) => lightOf(model, cell));
      assert.ok(dark >= params.darkRun.atLeast, `${name}: ${dark} dark cells on the line, ${params.darkRun.atLeast} wanted`);
    }
  }
});

const WAY_SCENES: readonly [string, NavScene["hour"]][] = [["dark-cost-day", "day"], ["dark-cost-hunt", "day"], ["dark-cost-night", "night"], ["dark-cost-torch-placed", "night"], ["dark-cost-dark-start", "night"], ["cave-only-way-kept", "day"]];

for (const [name] of WAY_SCENES) {
  test(`${name}: the model's cheapest route takes the way the scene says before the price and after it, by 10 % at least`, async () => {
    const { scenario, params } = await sceneOf(name);
    for (const [index, leg] of params.legs.entries()) {
      const model = buildSceneModel(scenario, params, index);
      const costs = routeCosts(model, params, leg);
      const expected = leg.expect;
      assert.ok(expected.way !== undefined && expected.wayBefore !== undefined, `${name} leg ${index} names its ways`);
      assert.equal(costs.before.best, expected.wayBefore, `${name} leg ${index} before the price`);
      assert.equal(costs.after.best, expected.way, `${name} leg ${index} after the price`);
      for (const phase of ["before", "after"] as const) {
        const [cheap, dear] = [costs[phase].byWay[costs[phase].best]!, Math.min(...Object.entries(costs[phase].byWay).filter(([way]) => way !== costs[phase].best).map(([, cost]) => cost))];
        if (Number.isFinite(dear)) assert.ok(dear >= cheap * 1.1, `${name} leg ${index} ${phase}: the other way costs ${dear}, the best ${cheap}: under 10 % apart`);
      }
      if (params.costs?.[leg.name]) assert.deepEqual(params.costs[leg.name], { before: roundAll(costs.before.byWay), after: roundAll(costs.after.byWay) }, `${name} leg ${index}: the YAML's stated costs are the model's`);
    }
  });
}

/** The two dark-gear scenes: the equipment the Actor must wear, the weight the spec gives it (`min(1, exposure)` at full health), and the way it must take. */
const GEAR_SCENES: readonly [string, Record<string, string> | undefined, Parameters<typeof exposureOf>[0], string][] = [
  ["dark-gear-poor", undefined, { armor: 0, toughness: 0, meleeDps: effectiveMeleeDps(itemAttack(null, "1.21.4")), bowReady: false, shield: false }, "open"],
  // Full diamond (20 armour points, 8 toughness), a diamond sword and a shield.
  ["dark-gear-good",
    { head: "diamond_helmet", chest: "diamond_chestplate", legs: "diamond_leggings", feet: "diamond_boots", mainhand: "diamond_sword", offhand: "shield" },
    { armor: 20, toughness: 8, meleeDps: effectiveMeleeDps(itemAttack("diamond_sword", "1.21.4")), bowReady: false, shield: true }, "tunnel"],
];

for (const [name, equipment, gear, way] of GEAR_SCENES) {
  test(`${name}: by the model today's price takes the tunnel, the gear's price takes the ${way} way, both by 10 % at least, and the YAML states those costs`, async () => {
    const { scenario, params } = await sceneOf(name);
    const [leg] = params.legs;
    const model = buildSceneModel(scenario, params);
    const { before } = routeCosts(model, params, leg!);
    const dark = countDarkCells(params.darkRun!, (cell) => lightOf(model, cell));
    // The unpriced walk and the dark cells, never the model's own dark price: Task 3 changes that one.
    const unpriced = before.byWay as { tunnel: number; open: number };
    const today = { tunnel: unpriced.tunnel + dark * HORIZONTAL_TICKS_PER_BLOCK, open: unpriced.open };
    const weighted = unpriced.tunnel + dark * HORIZONTAL_TICKS_PER_BLOCK * (1 + exposureOf(gear).exposure);
    assert.ok(today.open >= today.tunnel * 1.1, `today the open way ${today.open} is not 10 % over the tunnel ${today.tunnel}`);
    const [cheap, dear] = way === "tunnel" ? [weighted, today.open] : [today.open, weighted];
    assert.ok(dear >= cheap * 1.1, `weighted: ${way} ${cheap}, the other ${dear}: under 10 % apart`);
    assert.equal(leg!.expect.way, way);
    assert.deepEqual(params.costs![leg!.name], { before: roundAll(today), after: roundAll({ tunnel: weighted, open: today.open }) });
    const player = scenario.players[0]!;
    assert.deepEqual([player.equipment, player.inventory ?? []], [equipment, []], "the Actor's gear is the one the weight is taken from");
  });
}

test("dark-cost-dark-start: each leg starts dark with a lit cell within 8 cells in x and z (one level), and its goal estimate is 37 blocks at 4 ticks", async () => {
  // Plan 2026-12-11-l5-death-trips-a3 Task 2c: the careful scale applies only inside the reach and the 160-tick bound; the estimate is read from the
  // production navigate goal (`nearXzGoal`, range 1), so the scene is in the window the plan names.
  const { scenario, params } = await sceneOf("dark-cost-dark-start");
  let start: Point = params.start;
  for (const [index, leg] of params.legs.entries()) {
    const input = leg.call.input as { x: number; y: number; z: number; range: number };
    const model = buildSceneModel(scenario, params, index);
    assert.equal(lightOf(model, start).block, 0, `leg ${index}: the start is dark`);
    let lit = false;
    for (const dy of [-1, 0, 1]) for (let dx = -8; dx <= 8; dx += 1) for (let dz = -8; dz <= 8; dz += 1)
      if (lightOf(model, [start[0] + dx, start[1] + dy, start[2] + dz]).block > 0) lit = true;
    assert.ok(lit, `leg ${index}: a lit cell within 8 cells of the start`);
    const goal = nearXzGoal({ x: input.x, z: input.z }, input.range).resolve(observation(start[0], start[1], start[2]));
    assert.equal(goal.kind, "active", `leg ${index}: the goal resolves`);
    const feet = { x: start[0], y: start[1], z: start[2] };
    const estimate = goal.kind === "active" ? goal.heuristic(planningStart(feet).node) : Number.NaN;
    assert.equal(estimate, 37 * HORIZONTAL_TICKS_PER_BLOCK, `leg ${index}: 38 blocks less the range 1, at 4 ticks`);
    start = [input.x, input.y, input.z];
  }
});

/** A leg on the shared fake: the scene's own blocks are not in the fake's world, so only the driver's own bounds and cleanup are exercised. */
async function legRig(name: string, options: { ticksPerSecond?: number; call?: ScenarioContext["call"] } = {}) {
  const { client: _client, ...scene } = await loadScenario(file(name));
  const clock = createFakeClock({ mode: "mocked" });
  const harness = createFakeBot({ clock, server: { ticksPerSecond: options.ticksPerSecond ?? 20 } });
  const call: ScenarioContext["call"] = options.call ?? (async (action) => ({ action, durationMs: 0, result: { status: "succeeded" }, summary: "ok" }));
  const context = scenarioTestContext({ bot: harness.bot, scenario: scenarioDefinitionSchema.parse(scene), call });
  const params = navSceneParams({ scenario: scene as never, arena: context.arena });
  return { clock, harness, context, params, leg: params.legs[0]!, added: listenersAddedSince(harness.bot) };
}

test("a walk that returns and a walk that throws both release the position sampler", async () => {
  const rig = await legRig("open-floor-day");
  const outcome = await runLeg(rig.context, rig.params, rig.leg);
  assert.equal(outcome.ok, false, "the fake's bot never ends on the top floor");
  assert.equal(rig.added("physicsTick"), 0);
  const failing = await legRig("open-floor-day", { call: async () => { throw new Error("connection ended"); } });
  await assert.rejects(runLeg(failing.context, failing.params, failing.leg), /connection ended/u);
  assert.equal(failing.added("physicsTick"), 0);
});

for (const ticksPerSecond of [20, 10]) {
  test(`blocks the server never builds end the leg on a bounded precondition at ${ticksPerSecond} tps, and a stopped server ends it on its clock`, async () => {
    for (const stopped of [false, true]) {
      const rig = await legRig("dark-cost-torch-placed", { ticksPerSecond });
      using _timers = rig.clock.install();
      if (stopped) rig.harness.server.stop();
      const age = rig.context.bot.time.age;
      const outcome = await rig.clock.settle(runLeg(rig.context, rig.params, rig.leg), 31_000);
      const message = JSON.stringify(outcome.detail);
      assert.equal(outcome.ok, false);
      if (stopped) {
        assert.match(message, /the server's clock stood still/u);
        assert.equal(rig.context.bot.time.age, age, "the stopped server's age never moved");
      } else {
        assert.match(message, /is not torch yet/u);
        assert.ok(rig.context.bot.time.age - age >= rig.params.settleTicks, "the wait lasted the scene's settle ticks of server time");
      }
      assert.equal(rig.added("physicsTick"), 0);
      assert.equal(rig.clock.pendingGlobalTimers(), 0);
    }
  });
}

/** The scene's own after-call rule on a leg that sends no walk: its state rule is the only thing the leg's verdict reads. */
const DOOR_SHUT: NavScene["states"][number] = { at: [4, -60, -1], name: "open", value: "false" };
async function afterRig(ticksPerSecond: number) {
  const rig = await legRig("chest-through-door", { ticksPerSecond });
  const expect = { ...rig.leg.expect, endWithin: undefined, way: undefined, solidAfter: [], statesAfter: [DOOR_SHUT] };
  return { ...rig, leg: { ...rig.leg, expect } };
}

for (const ticksPerSecond of [20, 10]) {
  test(`a state the leg must leave and the world never shows is reported after the scene's settle ticks of server time at ${ticksPerSecond} tps, and a held rule ends the wait at once`, async () => {
    const unmet = await afterRig(ticksPerSecond);
    using _timers = unmet.clock.install();
    const age = unmet.context.bot.time.age;
    const outcome = await unmet.clock.settle(runLeg(unmet.context, unmet.params, unmet.leg), 31_000);
    assert.equal(outcome.ok, false);
    assert.match(JSON.stringify(outcome.detail), /4,-60,-1 has no open state/u);
    assert.ok(unmet.context.bot.time.age - age >= unmet.params.settleTicks, "the wait lasted the scene's settle ticks of server time");
    assert.equal(unmet.added("physicsTick"), 0);
    assert.equal(unmet.clock.pendingGlobalTimers(), 0);

    const held = await afterRig(ticksPerSecond);
    held.harness.world.setCell(new Vec3(...DOOR_SHUT.at), { name: "oak_door", properties: { open: false } });
    const heldAge = held.context.bot.time.age;
    const passed = await held.clock.settle(runLeg(held.context, held.params, held.leg), 31_000);
    assert.equal(passed.ok, true, JSON.stringify(passed.detail));
    assert.equal(held.context.bot.time.age, heldAge, "a rule that holds waits for no server tick");
    assert.equal(held.added("physicsTick"), 0);
    assert.equal(held.clock.pendingGlobalTimers(), 0);
  });
}

test("a stopped server ends the after-call wait on its clock with CLOCK_STOPPED, and leaves no listener or timer", async () => {
  const rig = await afterRig(20);
  using _timers = rig.clock.install();
  rig.harness.server.stop();
  const age = rig.context.bot.time.age;
  const outcome = await rig.clock.settle(runLeg(rig.context, rig.params, rig.leg), 31_000);
  assert.equal(outcome.ok, false);
  assert.match(JSON.stringify(outcome.detail), /the server's clock stood still/u);
  assert.equal(rig.context.bot.time.age, age, "the stopped server's age never moved");
  assert.equal(rig.added("physicsTick"), 0);
  assert.equal(rig.clock.pendingGlobalTimers(), 0);
});

test("a block state the scene expects is read as the game's property, whatever type the reader gives it, and a missing one is named", () => {
  const rule: NavScene["states"][number] = { at: [4, -60, -1], name: "open", value: "true" };
  assert.equal(stateProblem({ open: true }, rule), null, "a boolean property");
  assert.equal(stateProblem({ open: "true" }, rule), null, "a text property");
  assert.match(stateProblem({ open: false }, rule) ?? "", /4,-60,-1 has open=false, wanted true/u);
  assert.match(stateProblem({ half: "lower" }, rule) ?? "", /has no open state/u);
  assert.match(stateProblem(undefined, rule) ?? "", /has no open state/u);
});

test("house-floor-day protects its house region before the first leg, and a refused region fails the scene by its own text", async () => {
  const sent: { action: string; input: Record<string, unknown> }[] = [];
  const answer = (status: "succeeded" | "failed"): ScenarioContext["call"] => async (action, input) => {
    sent.push({ action, input: input as Record<string, unknown> });
    const result = status === "failed" ? { status, error: "refused: too big" } as const : { status } as const;
    return { action, durationMs: 0, result, summary: status === "failed" ? "refused: too big" : "ok" };
  };
  const rig = await legRig("house-floor-day", { call: answer("succeeded") });
  assert.equal(await protectScene(rig.context, rig.params), null);
  assert.equal(sent.length, 1);
  assert.equal(sent[0]!.action, "protect_region");
  const refused = await legRig("house-floor-day", { call: answer("failed") });
  assert.match(await protectScene(refused.context, refused.params) ?? "", /protect_region failed: refused: too big/u);
  const none = await legRig("open-floor-day", { call: answer("succeeded") });
  sent.length = 0;
  assert.equal(await protectScene(none.context, none.params), null, "a scene with no region sends nothing");
  assert.equal(sent.length, 0);
});

test("answerProblem: no expected error passes any answer; a matching answer passes; another answer is named with the expected pattern", () => {
  assert.equal(answerProblem("walked anywhere", undefined), null);
  assert.equal(answerProblem("[NAVIGATION_SLOW] Got 0 blocks nearer in 120 s", "\\[NAVIGATION_SLOW\\]"), null);
  assert.equal(answerProblem("No standable surface was observed in the destination column.", "\\[NAVIGATION_SLOW\\]"), "the answer does not match /\\[NAVIGATION_SLOW\\]/");
});

test("a leg's expect.error is a regular expression source the scene reads, and a non-string error is refused", async () => {
  const { scenario } = await sceneOf("house-floor-day");
  const params = scenario.params as { legs: { expect: Record<string, unknown> }[] };
  const withExpect = (expect: Record<string, unknown>) => navSceneParams({
    scenario: { ...scenario, params: { ...params, legs: [{ ...params.legs[0]!, expect: { ...params.legs[0]!.expect, ...expect } }, ...params.legs.slice(1)] } },
    arena: arenaFrame(ZERO_ARENA),
  });
  assert.equal(withExpect({ status: "failed", error: "\\[NAVIGATION_SLOW\\]" }).legs[0]!.expect.error, "\\[NAVIGATION_SLOW\\]");
  assert.throws(() => withExpect({ error: 5 }));
});

test("a leg's answer is held to the scene's expect.error, and a wrong leg keeps the whole answer in its detail", async () => {
  const answering = (summary: string): ScenarioContext["call"] => async (action) => ({ action, durationMs: 0, result: { status: "failed", error: summary } as const, summary });
  // No scene expects a failure now, so the leg's expectation is the case's own, on the door scene's first leg.
  const wantsSlow = <Leg extends { expect: object }>(leg: Leg) => ({ ...leg, expect: { ...leg.expect, status: "failed" as const, error: "\\[NAVIGATION_SLOW\\]" } });
  const slow = await legRig("door-over-pit", { call: answering("[NAVIGATION_SLOW] x") });
  assert.equal((await runLeg(slow.context, slow.params, wantsSlow(slow.leg))).ok, true);
  const summary = `${"x".repeat(400)} [NAVIGATION_TARGET_UNSUPPORTED]`;
  const other = await legRig("door-over-pit", { call: answering(summary) });
  const outcome = await runLeg(other.context, other.params, wantsSlow(other.leg));
  assert.equal(outcome.ok, false);
  assert.deepEqual(outcome.detail.wrong, ["the answer does not match /\\[NAVIGATION_SLOW\\]/"]);
  assert.equal(outcome.detail.summary, summary);
});

// Plan 2027-01-01-p5-routes Task 0: the checks the lava and gap scenes add to the shared navigation driver.
for (const ticksPerSecond of [20, 10]) {
  test(`a scene's health: the driver has the server damage the Actor down to it and waits until it reads at ${ticksPerSecond} tps; a server that never answers ends bounded`, async () => {
    for (const answers of [true, false]) {
      const rig = await legRig("gap-low-health-held", { ticksPerSecond });
      using _timers = rig.clock.install();
      const sent: string[] = [];
      rig.context.bot.chat = (message) => {
        sent.push(message);
        if (answers) rig.harness.server.onTick(() => { rig.harness.combat.setHealth(3, 20); });
      };
      const age = rig.context.bot.time.age;
      // The scene settles in 300 ticks: 30 s at 10 tps, and the age comes in jumps of 20.
      const problems = await rig.clock.settle(setSceneHealth(rig.context, rig.params), 40_000);
      assert.deepEqual(sent, ["/damage @s 17 minecraft:generic"]);
      if (answers) assert.deepEqual(problems, []);
      else {
        assert.deepEqual(problems, ["health reads 20, wanted 3"]);
        assert.ok(rig.context.bot.time.age - age >= rig.params.settleTicks, "the wait lasted the scene's settle ticks of server time");
      }
      assert.equal(rig.clock.pendingGlobalTimers(), 0);
    }
  });

  test(`a server that stops before the Actor's health reads ends the scene on its clock, never as a precondition, at ${ticksPerSecond} tps`, async () => {
    const rig = await legRig("gap-low-health-held", { ticksPerSecond });
    using _timers = rig.clock.install();
    const { x, y, z } = rig.context.bot.entity.position;
    const feet = [Math.floor(x), Math.floor(y), Math.floor(z)];
    // A premise the fake's world meets at once, so the run reaches the health wait.
    const params = { ...(rig.context.scenario.params as object), start: feet, air: [], solid: [] };
    rig.context.bot.chat = () => { rig.harness.server.stop(); };
    const completion = await rig.clock.settle(runNavScene({ ...rig.context, scenario: { ...rig.context.scenario, params } }), 40_000);
    assert.deepEqual(completion, { status: "failed", detail: "the server's clock stood still" });
    assert.equal(rig.clock.pendingGlobalTimers(), 0);
  });
}

const HEALTH_SCENES: readonly [string, string, number, string[]][] = [
  ["a scene with no health", "open-floor-day", 20, []],
  ["a body already at the scene's health", "gap-low-health-held", 3, []],
  ["a body under the scene's health", "gap-low-health-held", 2, ["health reads 2, wanted 3"]],
];

for (const [what, name, health, wanted] of HEALTH_SCENES) {
  test(`${what}: the driver damages nothing`, async () => {
    const rig = await legRig(name);
    using _timers = rig.clock.install();
    const sent: string[] = [];
    rig.context.bot.chat = (message) => { sent.push(message); };
    rig.harness.combat.setHealth(health, 20);
    assert.deepEqual(await rig.clock.settle(setSceneHealth(rig.context, rig.params), 40_000), wanted);
    assert.deepEqual(sent, []);
  });
}

test("a leg that accepts the held fall sends the damage the leg before was held at, and fails as a precondition when none was", async () => {
  const inputs: Record<string, unknown>[] = [];
  const heldAt = (damage: number): ScenarioContext["call"] => async (action, input) => {
    inputs.push(input as Record<string, unknown>);
    return { action, durationMs: 0, result: { status: "failed", error: "held", navigation: { heldDrop: { damage } } } as never, summary: "held" };
  };
  const rig = await legRig("gap-low-health-held", { call: heldAt(6) });
  const [first, second] = rig.params.legs;
  const held = await runLeg(rig.context, rig.params, first!);
  assert.equal(held.held, 6);
  await runLeg(rig.context, rig.params, second!, held.held);
  assert.equal(inputs[1]!.accept_fall_damage, 6);
  assert.equal("accept_fall_damage" in inputs[0]!, false, "the leg that is held sends none");
  const none = await runLeg(rig.context, rig.params, second!, undefined);
  assert.deepEqual([none.ok, none.detail.precondition], [false, ["the leg before was held at no fall to accept"]]);
  assert.equal(inputs.length, 2, "no call is sent without a number");
});

/** A leg of the fake's own spot, judged only by the watched rules: the call moves one physics tick in the state `during` sets. */
async function watchedLeg(rules: Partial<NavLeg["expect"]>, during: (harness: ReturnType<typeof createFakeBot>) => void) {
  let harness!: ReturnType<typeof createFakeBot>;
  const rig = await legRig("open-floor-day", { call: async (action) => {
    during(harness);
    harness.bot.emit("physicsTick");
    return { action, durationMs: 0, result: { status: "succeeded" }, summary: "ok" };
  } });
  harness = rig.harness;
  const expect = { ...rig.leg.expect, endY: undefined, endWithin: undefined, way: undefined, ...rules };
  return runLeg(rig.context, rig.params, { ...rig.leg, expect });
}
/** The fake bot's feet are in 0,64,0. */
const HERE = { min: [0, 64, 0], max: [0, 64, 0] } as const;

type During = Parameters<typeof watchedLeg>[1];
const sprint: During = (harness) => { harness.bot.setControlState("sprint", true); };
const burn: During = (harness) => { harness.combat.burn.igniteFor(100); };
const hurt: During = (harness) => { harness.combat.setHealth(14, 20); };
const nothing: During = () => {};

/** Each watched rule on both sides: what happens in the call, what the leg asks, what is wrong, and the ticks that hurt. */
const WATCHED: readonly [string, Partial<NavLeg["expect"]>, During, string[], number][] = [
  ["a sprint with the feet in a watched box", { noSprintIn: [HERE] }, sprint, ["sprinted 1 ticks in a box that must be walked"], 0],
  ["a walk in a watched box", { noSprintIn: [HERE] }, nothing, [], 0],
  ["a sprint outside the watched box", { noSprintIn: [{ min: [1, 64, 0], max: [3, 64, 0] }] }, sprint, [], 0],
  ["a burn on a leg that must stay unburnt", { unburnt: true }, burn, ["the body was on fire for 1 ticks"], 0],
  ["a burn on a leg that does not ask", {}, burn, [], 0],
  ["no burn on a leg that must stay unburnt", { unburnt: true }, nothing, [], 0],
  ["a hurt under the health the leg asks", { health: 20 }, hurt, ["health is 14, wanted 20"], 1],
  ["a hurt down to the health the leg asks", { health: 14 }, hurt, [], 1],
  ["a walk that keeps the health the leg asks", { health: 20 }, nothing, [], 0],
];

for (const [what, rules, during, wrong, contacts] of WATCHED) {
  test(`watched leg, ${what}: ${wrong.length > 0 ? "fails by its rule" : "passes"}`, async () => {
    const outcome = await watchedLeg(rules, during);
    assert.deepEqual([outcome.ok, outcome.detail.wrong, outcome.detail.contacts], [wrong.length === 0, wrong, contacts]);
  });
}

function roundAll(costs: Record<string, number>): Record<string, number> {
  return Object.fromEntries(Object.entries(costs).filter(([, cost]) => Number.isFinite(cost)).map(([way, cost]) => [way, Math.round(cost)]));
}
