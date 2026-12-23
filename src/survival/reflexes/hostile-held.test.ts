import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { z } from "zod";
import { defineAction, actionResultSchema } from "../../actions/action.js";
import { watch } from "../../test-support/pending.js";
import { type FakeEntitySpec, createFakeClock, flush } from "../../test-support/fake-bot/index.js";
import { observeCombatDecision } from "../control/combat/observation.js";
import { responseScope } from "../control/combat/scopes/response.js";
import { isIncomingArrow } from "../perception/combat/shield-projectiles.js";
import { heldThreatEnded, senseHostile } from "./hostile-sense.js";
import type { HostileScene } from "./hostile-scene.js";
import { ThreatChains } from "../state/threat-chains.js";
import { RequestStalls } from "../state/request-stall.js";
import { CoverObligations } from "../state/cover-obligation.js";
import { type FixtureOptions, died, hostile, reflexFixture, watchJourneyListeners } from "../../test-support/hostile-fixtures.js";

/** A resumable journey around real hostile decisions; only its navigation and fight results are contract stubs. */
function heldJourney(ticksPerSecond: number, ending: "resume" | "return" | "removed" | "hide" | "hunger" | "deflect" | "deflect_passed" | "higher",
  entities: Record<number, FakeEntitySpec> = { 7: hostile("zombie", 3) }, onHeldEnded?: () => void,
  options: Pick<FixtureOptions, "carried" | "slots"> & { startAge?: number; holds?: number } = {}) {
  let finishEvade!: () => void;
  let reachedEvade!: () => void;
  const entered = new Promise<void>((resolve) => { reachedEvade = resolve; });
  const route = new Promise<void>((resolve) => { finishEvade = resolve; });
  const fixture = reflexFixture(async (id, signal) => {
    if (ending === "higher") {
      await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
      return { ...died(id), kind: "cancelled" };
    }
    if (ending === "return" || ending === "hunger")
      return { ...died(id), kind: "capability_blocked", reason: "policy", observation: "Pursuit prohibited" };
    fixture.entities.remove(id);
    return died(id);
  }, async () => { reachedEvade(); await route; return { status: "stopped", reason: "no path", elapsedMs: 0 }; },
  { clock: createFakeClock({ mode: "mocked" }), server: { ticksPerSecond, startAge: options.startAge ?? 1_000 },
    ...options, entities, health: 11, food: ending === "hunger" ? 10 : 20, onHeldEnded });
  let attempts = 0;
  const phases: { phase: string; outcome: string; worldAge: number; generation: number; resumed: boolean; notEnded?: string }[] = [];
  fixture.driver.onTransition((event) => {
    if (event.kind === "phase" && event.reflex === "hostile_reflex")
      phases.push(event.evidence as typeof phases[number]);
  });
  const input = z.strictObject({});
  const action = defineAction({ name: "held_journey", description: "Journey interrupted by a hostile chain",
    inputSchema: input, resultSchema: actionResultSchema({}), parse: (value) => input.parse(value),
    formatResult: (result) => result.status, execution: { kind: "resumable_task" }, begin: () => async ({ signal }) => {
      if (++attempts <= (options.holds ?? 1)) {
        await new Promise<void>((resolve) => signal!.addEventListener("abort", () => resolve(), { once: true }));
        signal!.throwIfAborted();
      }
      return { status: "succeeded" };
    } });
  return { ...fixture, action, phases, finishEvade, attempts: () => attempts, async start() {
    await fixture.controller.policy.edit({ operation: "set", expected_revision: fixture.controller.policy.snapshot().revision,
      changes: { combat: { hide: ending === "hide" ? "when_recovery_possible" : "never" } },
      lifetime: { kind: "session" }, reason: "Exercise the response chain" });
    const pending = fixture.runner.run(action, {});
    await flush();
    fixture.tick();
    if (ending === "deflect" || ending === "deflect_passed") {
      await flush();
      assert.equal(fixture.observer.activeResponse(), "deflect");
      if (ending === "deflect_passed") fixture.bot.entities[7]!.position.x = -12;
      else fixture.entities.remove(7);
      fixture.tick();
      await flush();
      assert.equal(phases.at(-1)?.outcome, "held");
    } else await fixture.clock.settle(entered, 1_000);
    return { pending, state: watch(pending) };
  }, async [Symbol.asyncDispose]() {
    fixture.runner.cancelActive("End chain test");
    finishEvade();
    await fixture.observer.close();
    fixture.data.close();
  } };
}

/** A visible incoming fireball; its direction and size are read through the real projectile readers. */
function incomingBall(x: number): FakeEntitySpec {
  return { name: "fireball", kind: "Projectiles", position: new Vec3(x, 65, 0), velocity: new Vec3(-0.5, 0, 0) };
}

type HeldEvidenceCase = "deflect_gone" | "deflect_incoming" | "deflect_far_answered" | "arrow" | "arrow_gone"
  | "deflect_passed" | "deflect_passed_incoming" | "deflect_passed_far_incoming"
  | "alive" | "dead" | "mixed" | "all_dead" | "combat" | "policy_settlement" | "stand_down" | "cancel"
  | "at_range" | "outside_range" | "pursuer" | "live_arrow" | "live_arrow_gone"
  | "live_fireball" | "live_fireball_gone" | "live_far_fireball";

/** Change only server observations or existing controller contracts after the held response has ended. */
async function arrangeHeldEvidence(fixture: ReturnType<typeof heldJourney>, scenario: HeldEvidenceCase) {
  if (scenario.startsWith("deflect")) {
    fixture.entities.spawn({ id: 9, ...hostile("magma_cube", scenario.startsWith("deflect_passed") ? 9 : 12) });
    if (scenario === "deflect_passed_incoming") {
      fixture.bot.entities[7]!.position.x = 12;
      // Keep the deciding tick non-responsive so the hold must report why it returns.
      fixture.driver.answered.remember(responseScope(fixture.bot, () => fixture.controller.policy.effective, "deflect", 7),
        { kind: "execution_failed", why: "The still-incoming projectile's deflection was already answered" });
    }
    if (scenario === "deflect_incoming" || scenario === "deflect_far_answered" || scenario === "deflect_passed_far_incoming") {
      fixture.entities.spawn({ id: 8, ...incomingBall(scenario === "deflect_incoming" ? 12 : 20) });
      if (scenario === "deflect_far_answered") fixture.driver.answered.remember(
        responseScope(fixture.bot, () => fixture.controller.policy.effective, "deflect", 8),
        { kind: "execution_failed", why: "Already answered this incoming fireball" });
    }
    return;
  }
  fixture.finishEvade();
  await flush();
  assert.equal(fixture.phases.at(-1)?.outcome, "held");
  if (scenario === "alive" || scenario === "mixed") fixture.bot.entities[scenario === "mixed" ? 8 : 7]!.position.x = 12;
  if (["at_range", "outside_range", "pursuer"].includes(scenario)) {
    fixture.bot.entities[7]!.position.x = scenario === "at_range" ? 16 : scenario === "outside_range" ? 16.1 : 21.7;
    fixture.bot.entities[7]!.velocity.x = 0.2;
  }
  if (scenario.startsWith("live_")) {
    fixture.bot.entities[7]!.position.x = 6;
    const arrow = scenario.includes("arrow");
    fixture.entities.spawn({ id: 8, ...(arrow ? { name: "arrow", position: new Vec3(0, 67.3, 8), velocity: new Vec3(0, 0, -1) }
      : incomingBall(scenario === "live_far_fireball" ? 20 : 12)) });
    if (!arrow) fixture.driver.answered.remember(responseScope(fixture.bot, () => fixture.controller.policy.effective, "deflect", 8),
      { kind: "deflection_unobserved", why: "This shot's deflection was already answered" });
    if (scenario.endsWith("gone")) fixture.entities.remove(8);
  }
  if (scenario === "dead" || scenario === "mixed" || scenario === "all_dead") {
    fixture.combat.kill(7);
    if (scenario === "all_dead") fixture.combat.kill(8);
    fixture.entities.spawn({ id: 9, ...hostile("magma_cube", 12) });
  }
  if (scenario === "arrow" || scenario === "arrow_gone") {
    fixture.entities.remove(7);
    const arrow = fixture.entities.spawn({ id: 8, name: "arrow", position: new Vec3(0, 67.3, 8), velocity: new Vec3(0, 0, -1) });
    assert.equal(isIncomingArrow(fixture.bot, arrow), true);
    if (scenario === "arrow_gone") fixture.entities.remove(8);
  }
  if (scenario === "combat") {
    fixture.entities.remove(7);
    fixture.entities.spawn({ id: 9, ...hostile("magma_cube", 12) });
    fixture.controller.activeEngagement = () => ({ kind: "mob", targetId: 9 });
  }
  if (scenario === "policy_settlement") {
    const policy = fixture.controller.policy;
    const stop = policy.onChange(() => {
      fixture.tick();
      assert.deepEqual(fixture.driver.snapshot()[0]?.decision, { kind: "handled", by: "policy_settlement" });
    });
    try { await policy.edit({ operation: "set", expected_revision: policy.snapshot().revision,
      changes: { combat: { melee: false } }, lifetime: { kind: "session" }, reason: "Observe the admission barrier" }); }
    finally { stop(); }
  }
  if (scenario === "stand_down") await fixture.controller.policy.edit({ operation: "set",
    expected_revision: fixture.controller.policy.snapshot().revision,
    changes: { combat: { retreat: false, melee: false, bow: false } }, lifetime: { kind: "session" }, reason: "Stand down while a threat remains" });
  if (scenario === "cancel") {
    assert.equal(fixture.runner.cancelRequest(fixture.runner.request()!.id, "Cancel the held journey").kind, "cancellation_requested");
    fixture.entities.remove(7);
  }
}

for (const ticksPerSecond of [20, 10]) {
  for (const scenario of ["deflect_gone", "deflect_incoming", "deflect_far_answered", "arrow", "arrow_gone",
    "alive", "dead", "mixed", "all_dead", "combat", "policy_settlement", "stand_down", "cancel",
    "deflect_passed", "deflect_passed_incoming", "deflect_passed_far_incoming",
    "at_range", "outside_range", "pursuer", "live_arrow", "live_arrow_gone", "live_fireball",
    "live_fireball_gone", "live_far_fireball"] as const) {
    const label = scenario === "deflect_passed_far_incoming" ? "deflect_passed with a still incoming fireball beyond observation range" : scenario;
    test(`held threat evidence ${label} decides the walk at ${ticksPerSecond} tps`, async () => {
      const deflect = scenario.startsWith("deflect");
      const passedDeflect = scenario.startsWith("deflect_passed");
      const entities: Record<number, FakeEntitySpec> = { 7: deflect ? incomingBall(12) : hostile(scenario.startsWith("arrow") ? "skeleton" : "zombie", 3) };
      if (scenario === "mixed" || scenario === "all_dead") entities[8] = hostile("zombie", -3);
      await using fixture = heldJourney(ticksPerSecond, passedDeflect ? "deflect_passed" : deflect ? "deflect" : "removed", entities);
      using _clock = fixture.clock.install();
      const baseline = fixture.clock.pendingGlobalTimers();
      const assertListeners = watchJourneyListeners(fixture);
      const { pending, state } = await fixture.start();
      if (passedDeflect) {
        assert.deepEqual(fixture.recorded(), ["deflect -> capability_limit"]);
        assert.equal(fixture.bot.entities[7]!.isValid, true);
      }
      await arrangeHeldEvidence(fixture, scenario);
      let settlements = 0;
      void pending.then(() => settlements++);
      fixture.tick();
      await flush();
      if (scenario === "deflect_incoming") {
        assert.equal(state.over, false);
        assert.equal(fixture.phases.at(-1)?.outcome, "attached");
        assert.equal(fixture.observer.activeResponse(), "deflect");
        assert.equal(fixture.attempts(), 1);
        fixture.runner.cancelRequest(fixture.runner.request()!.id, "End the attached deflection");
        fixture.entities.remove(8);
        fixture.tick();
      }
      const output = await fixture.clock.settle(pending, 1_000);
      const resumes = ["deflect_gone", "deflect_passed", "arrow_gone", "dead", "all_dead", "alive", "mixed", "stand_down",
        "at_range", "outside_range", "pursuer", "live_arrow_gone", "live_fireball_gone"].includes(scenario);
      assert.equal(output.result.status, resumes ? "succeeded" : "cancelled");
      assert.equal(fixture.attempts(), resumes ? 2 : 1);
      assert.equal(fixture.clock.now(), 0, "the deciding body tick needs no grace period");
      assert.equal(fixture.bot.time.age, 1_000);
      assert.equal(fixture.phases.at(-1)?.resumed, resumes);
      const receipt = output.interruptions?.at(-1) ?? "";
      if (resumes) assert.match(receipt, /stood down \(no projectile in flight, (?:no hostile tracked|target .+)\): the walk resumes\.$/);
      if (scenario === "deflect_gone") assert.ok(receipt.endsWith("target fireball#7 gone): the walk resumes."));
      if (scenario === "deflect_passed") {
        assert.ok(receipt.endsWith("target fireball#7 passed): the walk resumes."));
        assert.equal(fixture.phases.at(-1)?.notEnded, undefined);
      }
      if (passedDeflect) assert.equal(fixture.phases.at(-1)?.outcome, "released");
      if (scenario === "deflect_passed_incoming") assert.equal(fixture.phases.at(-1)?.notEnded, "projectile fireball#7 incoming at 12.0");
      if (scenario === "deflect_passed_far_incoming") assert.equal(fixture.phases.at(-1)?.notEnded, "projectile fireball#8 incoming at 20.0");
      if (scenario === "dead") assert.ok(receipt.endsWith("target zombie#7 dead): the walk resumes."));
      if (scenario === "all_dead") assert.ok(receipt.endsWith("target zombie#7 dead, target zombie#8 dead): the walk resumes."));
      if (scenario === "combat" || scenario === "policy_settlement" || scenario === "deflect_far_answered")
        assert.match(receipt, /chose no further response \(handled\)\.$/);
      if (scenario === "arrow") assert.match(receipt, /chose no further response \(none_observed\)\.$/);
      if (scenario === "alive" || scenario === "mixed") assert.ok(receipt.includes(`target zombie#${scenario === "mixed" ? 8 : 7} alive at 12.0 blocks`));
      if (["at_range", "outside_range", "pursuer"].includes(scenario)) {
        assert.ok(receipt.includes(`target zombie#7 alive at ${fixture.bot.entities[7]!.position.distanceTo(fixture.bot.entity.position).toFixed(1)} blocks`));
        assert.equal(receipt.includes("no hostile tracked"), false);
      }
      if (scenario === "live_arrow") assert.equal(fixture.phases.at(-1)?.notEnded, "shield projectile arrow#8");
      if (scenario === "live_fireball" || scenario === "live_far_fireball")
        assert.equal(fixture.phases.at(-1)?.notEnded, `projectile fireball#8 incoming at ${scenario === "live_fireball" ? "12.0" : "20.0"}`);
      if (scenario === "arrow") assert.equal(fixture.phases.at(-1)?.notEnded, "shield projectile arrow#8");
      if (scenario === "stand_down") assert.ok(receipt.includes("target zombie#7 alive at 3.0 blocks"));
      assert.equal(settlements, 1);
      if (scenario === "policy_settlement") assert.equal(fixture.runner.releaseHold("hostile_reflex", "late", "late evidence"), false);
      for (const entity of Object.values(fixture.bot.entities)) if (entity.id !== fixture.bot.entity.id) fixture.entities.remove(entity.id);
      const next = await fixture.clock.settle(fixture.runner.run(fixture.action, {}), 1_000);
      assert.equal(next.result.status, "succeeded");
      const phases = fixture.phases.length;
      await fixture.clock.advance(100_000, 1_000);
      assert.equal(fixture.phases.length, phases);
      assert.equal(fixture.clock.pendingGlobalTimers(), baseline);
      assertListeners();
    });
  }
}

// Release-time inputs from a8 T4's four receipts, not the later idle-window observations (a8 T5, 2026-11-18).
for (const ticksPerSecond of [20, 10]) for (const capture of [
  { trial: "t00004", age: 420, id: 50, distance: 11.248794967740228, blaze: 69.64800147226045, contact: false },
  { trial: "t00007", age: 400, id: 50, distance: 6.7943847616726645, blaze: 55.12222432182629, contact: true },
  { trial: "t00009", age: 380, id: 46, distance: 5.982700363314753, blaze: 66.55278980762178, contact: true },
  { trial: "t00011", age: 440, id: 46, distance: 4.776674263424586, blaze: 71.74877596518783, contact: true },
]) test(`captured fortress ${capture.trial} resumes after its unchanged decision at ${ticksPerSecond} tps`, async () => {
  await using fixture = heldJourney(ticksPerSecond, "removed", {
    [capture.id]: hostile("wither_skeleton", 4), [capture.id + 1]: hostile("blaze", 10.44),
  }, undefined, { startAge: capture.age, carried: { iron_sword: 1, bow: 1, arrow: 32, cooked_beef: 16, cobblestone: 64 },
    slots: { 45: { name: "shield" } } });
  using _clock = fixture.clock.install();
  const baseline = fixture.clock.pendingGlobalTimers();
  const assertListeners = watchJourneyListeners(fixture);
  const { pending } = await fixture.start();
  fixture.bot.entities[capture.id]!.position.x = capture.distance;
  fixture.bot.entities[capture.id + 1]!.position.x = capture.blaze;
  fixture.finishEvade();
  await flush();
  assert.equal(fixture.phases.at(-1)?.outcome, "held");
  const facts = observeCombatDecision(fixture.bot, fixture.observer.threats);
  assert.deepEqual(facts.contacts.map(({ id, distance, inContact, inReach, defendsOnContact, ranged }) =>
    ({ id, distance, inContact, inReach, defendsOnContact, ranged })),
    [{ id: capture.id, distance: capture.distance, inContact: capture.contact, inReach: false, defendsOnContact: true, ranged: false }]);
  assert.equal(facts.health, 11);
  assert.equal(facts.hideAllowed, false);
  assert.equal(facts.answered.has("evade"), true);
  let settlements = 0;
  void pending.then(() => settlements++);
  fixture.tick();
  const output = await fixture.clock.settle(pending, 1_000);
  const decision = fixture.driver.snapshot().find(({ name }) => name === "hostile_reflex")?.decision;
  if (!capture.contact) assert.deepEqual(decision, { kind: "handled", by: "no_contact" });
  else assert.ok(decision && typeof decision === "object" && "kind" in decision && decision.kind === "stand_down");
  assert.equal(output.result.status, "succeeded");
  assert.equal(fixture.attempts(), 2);
  assert.equal(fixture.phases.filter(({ outcome }) => outcome === "released").length, 1);
  assert.equal(fixture.phases.at(-1)?.resumed, true);
  const receipt = output.interruptions!.at(-1)!;
  assert.ok(receipt.endsWith(`hostile_reflex stood down (no projectile in flight, target wither_skeleton#${capture.id} alive at ${capture.distance.toFixed(1)} blocks, target blaze#${capture.id + 1} alive at ${capture.blaze.toFixed(1)} blocks): the walk resumes.`));
  assert.equal(receipt.includes("no hostile tracked"), false);
  assert.equal(receipt.includes("saw the threat end"), false);
  assert.equal(fixture.clock.now(), 0);
  assert.equal(fixture.bot.time.age, capture.age);
  for (const id of [capture.id, capture.id + 1]) fixture.entities.remove(id);
  assert.equal((await fixture.clock.settle(fixture.runner.run(fixture.action, {}), 1_000)).result.status, "succeeded");
  const phases = fixture.phases.length;
  await fixture.clock.advance(100_000, 1_000);
  assert.equal(fixture.phases.length, phases);
  assert.equal(settlements, 1);
  assert.equal(fixture.clock.pendingGlobalTimers(), baseline);
  assertListeners();
});

for (const ticksPerSecond of [20, 10]) {
  test(`a held fight target walking away stays alive at ${ticksPerSecond} tps`, async () => {
    const fixture = reflexFixture(async (id) => died(id), undefined, {
      clock: createFakeClock({ mode: "mocked" }), server: { ticksPerSecond, startAge: 1_000 },
      entities: { 7: { ...hostile("zombie", 12), velocity: new Vec3(0.5, 0, 0) } },
    });
    using _clock = fixture.clock.install();
    try {
      const policy = fixture.controller.policy;
      const scene: HostileScene = { ...fixture, policy, activeResponse: null, chains: new ThreatChains(), stalls: new RequestStalls(), covers: new CoverObligations(),
        encounterThreats: new Set(), transition: (pending) => { void pending; },
        context: { survival: fixture.driver, policy: policy.combat, food: policy.food, perception: fixture.perception,
          resolvedIds: fixture.perception.resolvedIds, attackerIds: fixture.perception.attackerIds, foes: fixture.perception.foes } };
      const observed = senseHostile(scene);
      assert.equal(observed?.kind, "observed");
      assert.deepEqual(heldThreatEnded(scene, { kind: "fight", targetId: 7,
        threats: [{ id: 7, name: "zombie", position: { x: 12, y: 64, z: 3 }, distance: 12 }] }, observed!.danger),
      { ended: "no projectile in flight, target zombie#7 alive at 12.0 blocks" });
      assert.deepEqual(heldThreatEnded(scene, { kind: "evade", threats: [], safeRange: 36, reason: "hurt" }, observed!.danger),
        { ended: "no projectile in flight" });
      assert.deepEqual(heldThreatEnded(scene, { kind: "evade", threats: [], safeRange: 36, reason: "hurt" }, null),
        { ended: "no projectile in flight, no hostile tracked" });
      assert.equal(fixture.clock.now(), 0);
      assert.equal(fixture.bot.time.age, 1_000);
    } finally {
      await fixture.observer.close();
      fixture.data.close();
    }
  });

}

for (const ticksPerSecond of [20, 10]) {
  for (const ending of ["resume", "return"] as const)
    test(`a new deciding-tick contact attaches and its ${ending} verdict decides the held walk (${ticksPerSecond} tps)`, async () => {
      let evidenceCalls = 0;
      await using fixture = heldJourney(ticksPerSecond, ending, undefined, () => evidenceCalls++);
      using _clock = fixture.clock.install();
      const assertListeners = watchJourneyListeners(fixture);
      const { pending } = await fixture.start();
      fixture.finishEvade();
      await flush();
      fixture.entities.remove(7);
      fixture.entities.spawn({ id: 9, ...hostile("zombie", 3) });
      fixture.tick();
      const output = await fixture.clock.settle(pending, 1_000);
      assert.equal(output.result.status, ending === "resume" ? "succeeded" : "cancelled");
      assert.equal(fixture.attempts(), ending === "resume" ? 2 : 1);
      assert.deepEqual(fixture.phases.map(({ outcome }) => outcome), ["held", "attached", "released"]);
      assert.equal(evidenceCalls, 0, "a respond decision keeps its real verdict in charge");
      assert.ok(output.interruptions!.some(receipt => receipt.includes("fight response for zombie#9")));
      await flush();
      assert.ok(fixture.recorded().includes(ending === "resume" ? "fight -> target_died" : "fight -> capability_limit"));
      if (fixture.bot.entities[9]) fixture.entities.remove(9);
      assert.equal((await fixture.clock.settle(fixture.runner.run(fixture.action, {}), 1_000)).result.status, "succeeded");
      await fixture.clock.advance(100_000, 1_000);
      assertListeners();
    });

  test(`a resumed walk can be preempted into a fresh hostile hold (${ticksPerSecond} tps)`, async () => {
    await using fixture = heldJourney(ticksPerSecond, "removed", undefined, undefined, { holds: 2 });
    using _clock = fixture.clock.install();
    const assertListeners = watchJourneyListeners(fixture), timers = fixture.clock.pendingGlobalTimers();
    const { pending, state } = await fixture.start();
    fixture.finishEvade();
    await flush();
    fixture.bot.entities[7]!.position.x = 12;
    fixture.tick();
    await flush();
    assert.equal(fixture.attempts(), 2);
    assert.equal(state.over, false);
    assert.equal(fixture.phases.at(-1)?.resumed, true);
    fixture.entities.remove(7);
    fixture.bot.entity.position.x = 1; // A new cell is a real changed premise for the spent evade.
    fixture.entities.spawn({ id: 9, ...hostile("zombie", 4) });
    fixture.tick();
    await flush();
    assert.equal(fixture.phases.at(-1)?.outcome, "held");
    assert.equal(fixture.phases.at(-1)?.generation, 1);
    fixture.bot.entities[9]!.position.x = 13;
    fixture.tick();
    const output = await fixture.clock.settle(pending, 1_000);
    assert.equal(output.result.status, "succeeded");
    assert.equal(fixture.attempts(), 3);
    assert.deepEqual(fixture.phases.map(({ outcome }) => outcome), ["held", "released", "held", "released"]);
    assert.equal(output.interruptions!.filter(receipt => receipt.includes("stood down")).length, 2);
    assert.ok(output.interruptions![0]!.includes("zombie#7 alive at 12.0 blocks"));
    assert.ok(output.interruptions!.at(-1)!.includes("zombie#9 alive at 12.0 blocks"));
    assert.equal(fixture.clock.now(), 0);
    assert.equal(fixture.bot.time.age, 1_000);
    fixture.entities.remove(9);
    assert.equal((await fixture.clock.settle(fixture.runner.run(fixture.action, {}), 1_000)).result.status, "succeeded");
    await fixture.clock.advance(100_000, 1_000);
    assert.equal(fixture.clock.pendingGlobalTimers(), timers);
    assertListeners();
  });

  for (const ended of [true, false]) {
    test(`held threat evidence survives an attached fight yielding to footing, threat ended ${ended} (${ticksPerSecond} tps)`, async () => {
      let evidenceCalls = 0;
      await using fixture = heldJourney(ticksPerSecond, "higher", undefined, () => evidenceCalls++);
      using _clock = fixture.clock.install();
      const assertListeners = watchJourneyListeners(fixture);
      const { pending, state } = await fixture.start();
      fixture.finishEvade();
      await flush();
      fixture.tick();
      await flush();
      assert.equal(fixture.observer.activeResponse(), "fight");
      assert.equal(fixture.phases.at(-1)?.outcome, "attached");
      const higher = fixture.runner.claim("recover_footing", "Landing before combat continues",
        async () => ({ value: null, continuation: { kind: "resume" } }));
      assert.equal(higher.kind, "claimed");
      if (higher.kind === "claimed") await higher.outcome;
      await flush();
      assert.equal(state.over, false, "footing resume cannot itself decide the hostile hold");
      assert.equal(fixture.phases.at(-1)?.outcome, "held");
      assert.equal(fixture.phases.at(-1)?.generation, 2);
      if (ended) fixture.entities.remove(7);
      else fixture.bot.entities[7]!.position.x = 12;
      fixture.tick();
      const output = await fixture.clock.settle(pending, 1_000);
      assert.equal(output.result.status, "succeeded");
      assert.equal(fixture.attempts(), 2);
      assert.equal(evidenceCalls, 1);
      assert.equal(fixture.phases.at(-1)?.resumed, true);
      assert.equal(fixture.clock.now(), 0);
      assert.equal(fixture.bot.time.age, 1_000);
      assert.match(output.interruptions!.at(-1)!, ended
        ? /stood down \(no projectile in flight, no hostile tracked\): the walk resumes\.$/
        : /stood down \(no projectile in flight, target zombie#7 alive at 12.0 blocks\): the walk resumes\.$/);
      if (!ended) fixture.entities.remove(7);
      assert.equal((await fixture.clock.settle(fixture.runner.run(fixture.action, {}), 1_000)).result.status, "succeeded");
      await fixture.clock.advance(100_000, 1_000);
      assertListeners();
    });
  }
}

for (const ticksPerSecond of [20, 10]) {
  test(`a dimension change resumes a held journey when the driver observes game before the runner (${ticksPerSecond} tps)`, async () => {
    let evidenceChecks = 0;
    await using fixture = heldJourney(ticksPerSecond, "resume", undefined, () => evidenceChecks++);
    using _clock = fixture.clock.install();
    const assertListeners = watchJourneyListeners(fixture);
    const timers = fixture.clock.pendingGlobalTimers();
    await fixture.controller.policy.edit({ operation: "set", expected_revision: fixture.controller.policy.snapshot().revision,
      changes: { combat: { bow: false } }, lifetime: { kind: "standing" }, reason: "Keep the held journey's stance" });
    const { pending, state } = await fixture.start();
    fixture.finishEvade();
    await flush();
    assert.equal(state.over, false);
    assert.equal(fixture.phases.at(-1)?.outcome, "held");
    const from = fixture.bot.game.dimension;
    // Runtime installs retireWorld after the driver; Mineflayer game.js:118-121 updates the dimension before game.
    const retireWorld = () => fixture.runner.dimensionChanged(from, fixture.bot.game.dimension);
    fixture.bot.on("game", retireWorld);
    try {
      fixture.bot.game.dimension = "the_nether";
      fixture.bot.emit("game");
      const output = await fixture.clock.settle(pending, 1_000);
      assert.equal(output.result.status, "succeeded");
      assert.equal(fixture.attempts(), 2);
      assert.equal(fixture.runner.request(), null);
      assert.equal(fixture.controller.policy.combat.bow, false, "a held journey keeps its standing stance across dimensions");
      assert.equal(fixture.clock.pendingGlobalTimers(), timers);
      fixture.entities.remove(7);
      const next = await fixture.clock.settle(fixture.runner.run(fixture.action, {}), 1_000);
      assert.equal(next.result.status, "succeeded");
      const phases = fixture.phases.length;
      await fixture.clock.advance(100_000, 1_000);
      assert.equal(fixture.clock.pendingGlobalTimers(), timers);
      assert.equal(fixture.phases.length, phases, "the retired hold's backstop cannot publish later");
      assert.equal(evidenceChecks, 0, "a world change resumes through the runner without asking heldEnded");
    } finally {
      fixture.bot.off("game", retireWorld);
    }
    assertListeners();
  });
}

for (const ticksPerSecond of [20, 10]) {
  for (const ending of ["resume", "return", "removed", "hide", "hunger"] as const) {
    test(`an exhausted evade keeps its journey until ${ending} decides the chain (${ticksPerSecond} tps)`, async () => {
      await using fixture = heldJourney(ticksPerSecond, ending);
      using _clock = fixture.clock.install();
      const { pending, state } = await fixture.start();
      await fixture.clock.advance(20_000 / ticksPerSecond);
      assert.equal(fixture.bot.time.age, 1_020);
      let hungry = false;
      if (ending === "hunger") {
        fixture.driver.register({ name: "hunger_reflex", sense: () => fixture.bot.food < 18 && !hungry
          ? { kind: "observed", danger: true, evidence: { food: fixture.bot.food } } : null,
          decide: () => ({ kind: "respond", name: "eat", response: true, reason: "Hungry" }),
          facts: () => ({ capability: "hunger", response: "eat", scope: "meal", facts: () => null, permissions: () => null }),
          limits: () => ({ ceilingTicks: 400, noProgressTicks: 160, standDownTicks: 40 }),
          act: async () => { hungry = true; return null; }, continuation: () => ({ kind: "resume" }),
          failure: () => null, describe: () => null });
        fixture.runner.onOwnershipChange(() => {
          if (!hungry && fixture.runner.ownership().current === null && fixture.phases.at(-1)?.outcome === "held") fixture.tick();
        });
      }
      fixture.finishEvade();
      await flush();
      assert.equal(state.over, false, "the exhausted evade must not return the journey before the next decision");
      assert.equal(fixture.attempts(), 1, "a hunger resume cannot restart the held journey");
      if (ending === "hunger") assert.equal(hungry, true);
      if (ending === "removed") fixture.entities.remove(7);
      fixture.tick();
      const output = await fixture.clock.settle(pending, 1_000);
      assert.equal(output.result.status, ending === "resume" || ending === "removed" ? "succeeded" : "cancelled");
      assert.equal(fixture.attempts(), ending === "resume" || ending === "removed" ? 2 : 1);
      const interruptions = output.interruptions ?? [];
      assert.match(interruptions[0]!, /^\[HOSTILE_SETTLED\] evade ended with capability_limit at health 11:/);
      if (ending === "removed") {
        assert.match(interruptions.at(-1)!, /hostile_reflex stood down \(no projectile in flight, no hostile tracked\): the walk resumes\.$/);
        assert.equal(fixture.phases.at(-1)?.resumed, true);
        assert.equal(fixture.clock.now(), 20_000 / ticksPerSecond, "release needs no world-tick grace window");
      } else {
        assert.equal(interruptions.length, 3);
        assert.match(interruptions[1]!, ending === "hide" ? /^\[HOSTILE_CONTACT\] hide response/ : /^\[HOSTILE_CONTACT\] fight response/);
        assert.match(interruptions[2]!, ending === "resume" ? /fight ended with target_died at health 11; 2nd response to zombie#7/
          : ending === "hide" ? /hide ended with capability_limit.*2nd response to zombie#7/ : /fight ended with capability_limit.*2nd response to zombie#7/);
        if (output.result.status === "cancelled") {
          const positions = interruptions.map((receipt) => output.result.status === "cancelled" ? output.result.error.indexOf(receipt) : -1);
          assert.ok(positions.every((position, index) => position >= 0 && (index === 0 || position > positions[index - 1]!)));
        }
      }
      assert.deepEqual(fixture.phases.map(({ phase, outcome, worldAge, generation }) => ({ phase, outcome, worldAge, generation })), [
        { phase: "hold", outcome: "held", worldAge: 1_020, generation: 1 },
        { phase: "hold", outcome: ending === "removed" ? "released" : "attached", worldAge: 1_020, generation: 1 },
        ...(ending === "removed" ? [] : [{ phase: "hold", outcome: "released", worldAge: 1_020, generation: 1 }]),
      ]);
    });
  }
}
