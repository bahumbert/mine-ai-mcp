import assert from "node:assert/strict";
import test from "node:test";
import { ActionRunner } from "../session/action-runner.js";
import { stubAction } from "../session/action-runner-fixtures.test.js";
import type { ReflexActivityObservation } from "../session/progress.js";
import type { CombatDecision } from "../survival/control/combat/contract.js";
import type { SurvivalTransition } from "../survival/control/contract.js";
import type { NavigationRuntime } from "../navigation/index.js";
import { MemoryWorld } from "../navigation/world/memory-world.js";
import { Vec3 } from "vec3";
import { createTestCombatController, onAttack } from "../test-support/combat.js";
import { createFakeBot, createFakeClock, type FakeClock } from "../test-support/fake-bot/index.js";
import { decisionStates, observeReflexActivity } from "./reflex-activity.js";

function harness() {
  const observed: ReflexActivityObservation[] = [];
  let transition: ((event: SurvivalTransition) => void) | null = null;
  let decision: ((event: CombatDecision) => void) | null = null;
  const runner: Pick<ActionRunner, "recordReflexActivity"> = { recordReflexActivity: (observation) => { observed.push(observation); } };
  const stop = observeReflexActivity(
    { onTransition: (observer) => { transition = observer; return () => {}; } },
    { onDecision: (listener) => { decision = listener; return () => {}; } },
    runner,
  );
  return {
    stop,
    transition: (event: SurvivalTransition) => transition?.(event),
    decision: (event: CombatDecision) => decision?.(event),
    drain: () => observed.splice(0).map((entry) => `${entry.kind} ${entry.state.kind}:${entry.state.reflex}/${entry.state.name}${entry.state.exclusion ? ` ${entry.state.exclusion}=${entry.state.detail}` : ""}`),
  };
}

test("a stand-down decision occupies one withheld state per candidate with its exclusion", () => {
  assert.deepEqual(
    decisionStates("hostile", { kind: "stand_down", candidates: [
      { response: "fight", excluded: { kind: "prohibited", field: "melee,bow" } },
      { response: "hide", excluded: { kind: "missing_equipment", item: "food" } },
      { response: "evade", excluded: { kind: "answered", entry: 4 } },
    ] }),
    [
      { kind: "withheld", reflex: "hostile", name: "fight", exclusion: "prohibited", detail: "melee,bow" },
      { kind: "withheld", reflex: "hostile", name: "hide", exclusion: "missing_equipment", detail: "food" },
      { kind: "withheld", reflex: "hostile", name: "evade", exclusion: "answered", detail: "4" },
    ],
  );
  assert.deepEqual(decisionStates("hostile", { kind: "respond", response: "fight", reason: "in reach" }),
    [{ kind: "response", reflex: "hostile", name: "fight", exclusion: null, detail: null }]);
  assert.deepEqual(decisionStates("hostile", { kind: "handled", by: "combat" }), [], "delegation occupies no state");
  assert.deepEqual(decisionStates("hostile", null), []);
});

test("decision changes emit only the states that actually changed, per reflex", () => {
  const h = harness();
  const standDown = (candidates: unknown) => h.transition({ kind: "decision", reflex: "hostile_reflex", evidence: { decision: { kind: "stand_down", candidates } as never, inputs: null } });
  standDown([{ response: "hide", excluded: { kind: "prohibited", field: "hide" } }, { response: "evade", excluded: { kind: "prohibited", field: "retreat" } }]);
  assert.deepEqual(h.drain(), ["entered withheld:hostile_reflex/hide prohibited=hide", "entered withheld:hostile_reflex/evade prohibited=retreat"]);
  standDown([{ response: "hide", excluded: { kind: "prohibited", field: "hide" } }, { response: "evade", excluded: { kind: "answered", entry: 2 } }]);
  assert.deepEqual(h.drain(), ["left withheld:hostile_reflex/evade prohibited=retreat", "entered withheld:hostile_reflex/evade answered=2"], "an unchanged candidate is not re-entered");
  h.transition({ kind: "decision", reflex: "hunger_reflex", evidence: { decision: { kind: "respond", response: "eat", reason: "low" }, inputs: null } });
  assert.deepEqual(h.drain(), ["entered response:hunger_reflex/eat"], "another reflex does not disturb the first");
  h.transition({ kind: "danger", reflex: "hostile_reflex", evidence: { danger: null, missing: null } });
  assert.deepEqual(h.drain(), [], "danger and outcome transitions carry no state");
  h.transition({ kind: "decision", reflex: "hostile_reflex", evidence: { decision: null, inputs: null } });
  assert.deepEqual(h.drain(), ["left withheld:hostile_reflex/hide prohibited=hide", "left withheld:hostile_reflex/evade answered=2"]);
  h.stop();
  assert.deepEqual(h.drain(), ["left response:hunger_reflex/eat"], "stopping closes every occupied state");
});

test("combat phases occupy one state at a time and close when the engagement ends", () => {
  const h = harness();
  h.decision({ kind: "phase", targetId: 7, phase: "approach", completedEffects: 0 });
  h.decision({ kind: "phase", targetId: 7, phase: "swing", completedEffects: 1 });
  h.decision({ kind: "phase", targetId: 7, phase: "approach", completedEffects: 2 });
  assert.deepEqual(h.drain(), [
    "entered combat_phase:combat/approach", "left combat_phase:combat/approach", "entered combat_phase:combat/swing",
    "left combat_phase:combat/swing", "entered combat_phase:combat/approach",
  ]);
  h.decision({ kind: "retarget", from: 7, to: 8 });
  assert.deepEqual(h.drain(), []);
  h.decision({ kind: "engagement", state: "ended", targetId: 8, targetDistance: null, execution: null as never, outcome: "died", observation: null });
  assert.deepEqual(h.drain(), ["left combat_phase:combat/approach"]);
});

/** A route that only ends when its signal aborts, so a response that walks stays in its phase until something stops it. */
const heldRoute: NavigationRuntime["navigate"] = ({ signal }) =>
  new Promise((_resolve, reject) => signal!.addEventListener("abort", () => reject(signal!.reason), { once: true }));

function flatNavigation(navigate: NavigationRuntime["navigate"]): NavigationRuntime {
  const world = new MemoryWorld();
  for (let x = -8; x <= 8; x++)
    for (let z = -8; z <= 8; z++) {
      world.load({ x, y: 63, z }, { stateId: 1 });
      for (let y = 64; y <= 70; y++) world.load({ x, y, z }, { stateId: 0 });
    }
  return { world, active: false, cancel: () => undefined, onEvent: () => () => undefined, navigate } as unknown as NavigationRuntime;
}

/** The real controller, action runner and reflex-activity observer on a flat floor; `zombieAt` blocks off stands a zombie (#99). */
function combatScene(clock: FakeClock, options: { zombieAt?: number; health?: number; ticksPerSecond?: number } = {}) {
  const harness = createFakeBot({ clock, server: { ticksPerSecond: options.ticksPerSecond ?? 20 },
    ...(options.health !== undefined && { health: options.health }) });
  const { bot, entities } = harness;
  if (options.zombieAt !== undefined)
    entities.spawn({ id: 99, name: "zombie", position: bot.entity.position.offset(options.zombieAt, 0, 0) });
  const combat = createTestCombatController(bot, flatNavigation(heldRoute));
  const runner = new ActionRunner();
  const stopObserving = observeReflexActivity({ onTransition: () => () => {} }, combat, runner);
  const events: CombatDecision[] = [];
  combat.onDecision((event) => events.push(event));
  const phases = () => events.flatMap((event) => (event.kind === "phase" ? [event.phase] : []));
  const boundaries = () => events.flatMap((event) => (event.kind === "engagement" ? [[event.state, event.outcome]] : []));
  return { ...harness, serverCombat: harness.combat, combat, runner, events, phases, boundaries, [Symbol.dispose]: stopObserving };
}

/** Run one action through the real runner while `during` happens; the combat phases its receipt reads. */
async function actionPhases(clock: FakeClock, runner: ActionRunner, during: () => Promise<void> = () => clock.sleep(1_000)) {
  const action = stubAction(async () => {
    await during();
    return { status: "succeeded" };
  });
  const output = await clock.settle(runner.run(action, { block_name: "stone" }), 60_000);
  return output.progress!.reflexActivity.flatMap(({ kind, name, entries, activeMs }) =>
    kind === "combat_phase" ? [{ name, entries, activeMs }] : [],
  );
}

const handoff = (combat: ReturnType<typeof combatScene>["combat"], signal = new AbortController().signal) =>
  combat.finish(signal).then(
    (result) => ({ ok: true as const, result }),
    (cause: unknown) => ({ ok: false as const, cause }),
  );

test("a settled combat handoff reports its engagement with no outcome, and a later action reads no combat phase", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  using scene = combatScene(clock);
  const settled = await clock.settle(handoff(scene.combat), 60_000);
  assert.equal(settled.ok && settled.result.kind, "safe", "a handoff with nothing to withdraw from settles");
  assert.deepEqual(scene.phases(), ["withdraw"]);
  assert.deepEqual(scene.boundaries(), [["started", null], ["ended", null]]);
  assert.deepEqual(await actionPhases(clock, scene.runner), []);
});

type Scene = ReturnType<typeof combatScene>;

/** Each way a handoff throws: what ends it, and the outcome its engagement reports. */
const thrownHandoffs = [
  {
    how: "aborted by its signal", outcome: "cancelled", cause: /abort/i, zombieAt: undefined,
    end: (scene: Scene, clock: FakeClock) => {
      const signal = new AbortController();
      signal.abort();
      return clock.settle(handoff(scene.combat, signal.signal), 60_000);
    },
  },
  {
    how: "stopped mid-withdrawal by combat.stop", outcome: "cancelled", cause: /closed/, zombieAt: 2,
    end: async (scene: Scene, clock: FakeClock) => {
      const running = handoff(scene.combat);
      await clock.advance(500);
      assert.equal(scene.combat.activeEngagement()?.kind, "mob", "the handoff is still withdrawing");
      await clock.settle(scene.combat.stop("closed"), 60_000);
      return running;
    },
  },
  {
    how: "that throws on its own", outcome: "failed", cause: /planted listener failure/, zombieAt: 2,
    end: (scene: Scene, clock: FakeClock) => {
      // The response the handoff records is published to every listener inside the handoff: a listener that throws fails it.
      scene.combat.onDecision((event) => {
        if (event.kind === "response") throw new Error("planted listener failure");
      });
      return clock.settle(handoff(scene.combat), 60_000);
    },
  },
];

for (const ticksPerSecond of [20, 10]) for (const { how, outcome, cause, zombieAt, end } of thrownHandoffs)
  test(`a combat handoff ${how} reports ${outcome}, and a later action reads no combat phase at ${ticksPerSecond} tps`, async () => {
    const clock = createFakeClock({ mode: "mocked" });
    using _timers = clock.install();
    using scene = combatScene(clock, { zombieAt, ticksPerSecond });
    const settled = await end(scene, clock);
    assert.match(String(!settled.ok && settled.cause), cause, "the handoff throws");
    assert.deepEqual(scene.boundaries(), [["started", null], ["ended", outcome]]);
    assert.deepEqual(await actionPhases(clock, scene.runner), []);
  });

for (const ticksPerSecond of [20, 10]) test(`an action running during a combat handoff reads the withdraw phase with the time the handoff took at ${ticksPerSecond} tps`, async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  using scene = combatScene(clock, { zombieAt: 2, ticksPerSecond });
  const phases = await actionPhases(clock, scene.runner, async () => {
    await clock.sleep(1_000);
    const running = handoff(scene.combat);
    await clock.sleep(2_000);
    await scene.combat.stop("closed");
    await running;
    await clock.sleep(1_000);
  });
  assert.deepEqual(phases, [{ name: "withdraw", entries: 1, activeMs: 2_000 }]);
});

for (const ticksPerSecond of [20, 10]) test(`an engagement stopped while it recovers closes its recover phase at ${ticksPerSecond} tps`, async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  // Under engage_min_health (12) and over critical_health (8): the pursuit recovers inside the engagement.
  using scene = combatScene(clock, { zombieAt: 3, health: 10, ticksPerSecond });
  const running = scene.combat.engage(99, new AbortController().signal, "pursue");
  await clock.advance(500);
  assert.deepEqual(scene.phases(), ["recover"]);
  await clock.settle(scene.combat.stop("closed"), 60_000);
  assert.equal((await running).kind, "cancelled");
  assert.deepEqual(await actionPhases(clock, scene.runner), [], "no phase stays open after the engagement");
  assert.deepEqual(scene.boundaries(), [["started", null], ["ended", "cancelled"]]);
});

for (const ticksPerSecond of [20, 10]) test(`an engagement whose last effect is a deflection closes its defend phase at ${ticksPerSecond} tps`, async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  using scene = combatScene(clock, { zombieAt: 8, ticksPerSecond });
  const ball = scene.serverCombat.launchFireball(scene.bot.entity.position.offset(6, 1, 0), new Vec3(-0.3, 0, 0));
  let reflected = false;
  using _hits = { [Symbol.dispose]: onAttack(scene.server, (id) => {
    if (id !== ball.id) return;
    reflected = true;
    // The server flies the hit ball off along the bot's look (`deflect-fireball`); the scene bursts it far from her.
    scene.serverCombat.explode(scene.bot.entity.position.offset(20, 1, 0));
  }) };
  const result = await clock.settle(
    scene.combat.engage(99, new AbortController().signal, "hold", { satisfied: () => reflected }), 60_000);
  // A caller's goal met is its own result kind since main's fight_player (`engagement.ts`); it was "target_lost" before.
  assert.equal(result.kind, "goal_met");
  assert.deepEqual(scene.phases(), ["defend"]);
  assert.deepEqual(await actionPhases(clock, scene.runner), [], "no phase stays open after the engagement");
  assert.deepEqual(scene.boundaries(), [["started", null], ["ended", null]]);
});
