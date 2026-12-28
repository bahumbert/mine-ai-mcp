import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { z } from "zod";
import { defineAction, actionResultSchema } from "../../actions/action.js";
import { ActionRunner } from "../../session/action-runner.js";
import { BodyAbort } from "../../session/abort.js";
import { createTestCombatController } from "../../test-support/combat.js";
import { createFakeClock, flush, itemOf, listenersAddedSince } from "../../test-support/fake-bot/index.js";
import { watch } from "../../test-support/pending.js";
import type { CombatController } from "../control/combat/contract.js";
import { COMBAT_LIMITS } from "../control/combat/limits.js";
import { observeHostileResponse } from "../control/combat/observation.js";
import { responseScope } from "../control/combat/scopes/response.js";
import { STALL_EVADES } from "../state/request-stall.js";
import { serverPacedWallMs } from "../../world/world-age.js";
import {
  died, encounterReceipts, hostile, occupiedHideJourney, reflexFixture, standoffScene, until, walkRequest, watchStalledCleanup,
} from "../../test-support/hostile-fixtures.js";

/** A stationary objective whose physical attempts yield to the real hostile reflex. */
function stalledJourney(ticksPerSecond: number, exhausted = false, exhaustedAt = STALL_EVADES, zombie = false) {
  let finishRoute: (() => void) | null = null;
  let attempts = 0;
  let routes = 0;
  const fixture = reflexFixture(async () => assert.fail("withdrawal must not fight"), async () => {
    routes++;
    await new Promise<void>((resolve) => { finishRoute = resolve; });
    finishRoute = null;
    if (!exhausted || routes < exhaustedAt) fixture.bot.entities[7]!.position.x = 100;
    return exhausted && routes === exhaustedAt
      ? { status: "stopped", reason: "no path", elapsedMs: 0 }
      : { status: "completed", elapsedMs: 0 };
  }, { clock: createFakeClock({ mode: "mocked" }), server: { ticksPerSecond, startAge: 1_000 },
    entities: zombie ? { 7: hostile("skeleton", 100), 9: hostile("zombie", 8) } : { 7: hostile("skeleton", 100) }, health: 11 });
  const input = z.strictObject({});
  const action = defineAction({ name: "navigate", description: "A journey without objective progress",
    inputSchema: input, resultSchema: actionResultSchema({}), parse: (value) => input.parse(value),
    formatResult: (result) => result.status, execution: { kind: "resumable_task" }, begin: (_request, _lifetime, observe) => {
      observe(() => ({ baseline: null, checkpoint: null, objective: { remaining: 100, tolerance: 1 },
        completion: { kind: "current", observed: false, owes: "reach the destination" } }));
      return async ({ signal }) => {
        attempts++;
        await new Promise<void>((resolve) => signal!.addEventListener("abort", () => resolve(), { once: true }));
        signal!.throwIfAborted();
        return { status: "succeeded" };
      };
    } });
  return { ...fixture, action, attempts: () => attempts, routes: () => routes,
    finishRoute: () => { assert.ok(finishRoute, "evade entered navigation"); finishRoute(); },
    async [Symbol.asyncDispose]() {
      fixture.runner.cancelActive("End stalled journey test");
      finishRoute?.();
      await fixture.observer.close();
      fixture.data.close();
    } };
}

for (const ticksPerSecond of [20, 10]) for (const exhausted of [false, true]) {
  test(`${exhausted ? "a stall at an exhausted evade returns instead of holding" : `${STALL_EVADES} separated evades on one navigate return HOSTILE_STALLED; a new navigate finishes`} (${ticksPerSecond} tps)`, async () => {
    await using fixture = stalledJourney(ticksPerSecond, exhausted);
    using _clock = fixture.clock.install();
    const assertClean = watchStalledCleanup(fixture);
    await fixture.controller.policy.edit({ operation: "set", expected_revision: fixture.controller.policy.snapshot().revision,
      changes: { combat: { hide: "never" } }, lifetime: { kind: "session" }, reason: "Exercise stalled withdrawal" });
    const pending = fixture.runner.run(fixture.action, {});
    const state = watch(pending);
    await flush();
    for (let evade = 1; evade <= STALL_EVADES; evade++) {
      fixture.bot.entities[7]!.position.x = 5;
      await fixture.clock.advance(50);
      assert.equal(fixture.observer.activeResponse(), "evade");
      fixture.finishRoute();
      assert.ok(await until(() => fixture.recorded().length === evade));
      await flush();
      if (evade < STALL_EVADES) {
        assert.equal(state.over, false);
        assert.equal(fixture.attempts(), evade + 1);
      }
    }
    assert.equal(fixture.attempts(), STALL_EVADES, "the stalled request must return instead of one more resume");
    assert.equal(state.over, true, "the last evade of the limit returns the request");
    assert.equal(fixture.runner.status().busy, false, "a stalled exhausted evade must release the request");
    const output = await pending;
    assert.equal(output.result.status, "cancelled");
    const error = output.result.status === "cancelled" ? output.result.error : "";
    assert.match(error, /\[HOSTILE_STALLED\].*skeleton#7/);
    assert.match(error, new RegExp(`\\(${STALL_EVADES} evades\\)`), "the evade limit, not the tick rule, returned it");
    if (exhausted) assert.doesNotMatch(error, /flights from/, "an exhausted evade's flight is not a separated one");
    else assert.match(error, /10 flights from skeleton#7 ended \d+ blocks from it/, "the flights' ends reach the reason");
    assert.ok(output.interruptions?.some((reason) => reason.includes("[HOSTILE_STALLED]") && reason.includes("skeleton#7")));
    assert.equal(output.request?.state.kind, "returned");
    assert.ok(fixture.bot.time.age >= 1_000 && fixture.bot.time.age < 2_680);
    fixture.entities.remove(7);
    const next = defineAction({ name: "navigate", description: "Next journey", inputSchema: z.strictObject({}),
      resultSchema: actionResultSchema({}), parse: () => ({}), formatResult: (result) => result.status,
      execution: { kind: "resumable_task" }, begin: () => async () => ({ status: "succeeded" as const }) });
    assert.equal((await fixture.clock.settle(fixture.runner.run(next, {}), 1_000)).result.status, "succeeded");
    await assertClean();
  });
}

// A fled mob killed during the flight has no end to state: the flights' range is the live mob's alone, not unknown.
for (const ticksPerSecond of [20, 10]) test(`a fled mob killed during its flight is left out of the flights' ends (${ticksPerSecond} tps)`, async () => {
  await using fixture = stalledJourney(ticksPerSecond, false, STALL_EVADES, true);
  using _clock = fixture.clock.install();
  const pending = fixture.runner.run(fixture.action, {});
  await flush();
  for (let evade = 1; evade <= STALL_EVADES; evade++) {
    fixture.bot.entities[7]!.position.x = 5;
    await fixture.clock.advance(50);
    if (evade === 1) fixture.combat.kill(9);
    fixture.finishRoute();
    assert.ok(await until(() => fixture.recorded().length === evade));
    await flush();
  }
  const output = await pending;
  const error = output.result.status === "cancelled" ? output.result.error : "";
  assert.match(error, /10 flights from skeleton#7 ended \d+ blocks from it/, "the live mob's flights still state their ends");
  assert.doesNotMatch(error, /zombie#9 ended/, "a mob dead at the flight's end has no end distance to state");
});

for (const during of [false, true]) test(during ? "a late finalize after death is ignored"
  : "death clears the stall count", async () => {
  await using fixture = stalledJourney(20);
  using _clock = fixture.clock.install();
  const assertClean = watchStalledCleanup(fixture);
  const outcomes = () => fixture.data.read(
    "SELECT json_extract(payload_json, '$.evidence.outcome') AS payload_json FROM events WHERE event_type = 'survival_outcome' AND json_extract(payload_json, '$.source') = 'hostile_reflex' ORDER BY event_id",
  ).map((row) => JSON.parse(String(row.payload_json)));
  const pending = fixture.runner.run(fixture.action, {});
  await flush();
  fixture.bot.entities[7]!.position.x = 5;
  await fixture.clock.advance(50);
  if (!during) {
    fixture.finishRoute();
    assert.ok(await until(() => outcomes().length === 1));
    assert.equal(outcomes()[0]?.stall?.evades, 1);
  }
  fixture.bot.entities[7]!.position.x = 100;
  fixture.combat.setHealth(0);
  await fixture.clock.advance(150);
  if (during) {
    fixture.finishRoute();
    assert.ok(await until(() => outcomes().length === 1));
    assert.equal(outcomes()[0]?.stall, null, "old-life finalization must leave stalls empty");
  }
  fixture.runner.cancelActive("Retire the old-life request");
  await fixture.clock.settle(pending, 1_000);
  fixture.driver.answered.clear();
  fixture.combat.setHealth(11);
  await fixture.controller.policy.edit({ operation: "set", expected_revision: fixture.controller.policy.snapshot().revision,
    changes: { combat: { hide: "never" } }, lifetime: { kind: "session" }, reason: "Exercise the new life" });
  const next = fixture.runner.run(fixture.action, {});
  await flush();
  fixture.bot.entities[7]!.position.x = 5;
  fixture.tick();
  await fixture.clock.advance(50);
  assert.equal(fixture.observer.activeResponse(), "evade", JSON.stringify({ health: fixture.bot.health,
    snapshot: fixture.driver.snapshot(), status: fixture.runner.status(), records: fixture.recorded() }));
  fixture.finishRoute();
  assert.ok(await until(() => outcomes().length === 2));
  assert.equal(outcomes()[1]?.stall?.evades, 1, "the next request starts with no old evades");
  fixture.runner.cancelActive("Finish death control");
  await fixture.clock.settle(next, 1_000);
  fixture.entities.remove(7);
  // Mineflayer resumes physics 1.5 s after a respawn position (fake-bot-physics.ts); await that answer timer.
  await fixture.clock.settle(new Promise<void>((resolve) => fixture.bot.once("physicsTick", resolve)), 2_000);
  await assertClean();
});

for (const rate of [20, 10, "stopped"] as const) test(`two evades return at the no-progress ${rate === "stopped" ? "wall backstop" : `tick bound (${rate} tps)`}`, async () => {
  await using fixture = stalledJourney(rate === "stopped" ? 20 : rate);
  using _clock = fixture.clock.install();
  const assertClean = watchStalledCleanup(fixture);
  const pending = fixture.runner.run(fixture.action, {});
  const state = watch(pending);
  await flush();
  fixture.bot.entities[7]!.position.x = 5;
  await fixture.clock.advance(50);
  fixture.finishRoute();
  assert.ok(await until(() => fixture.recorded().length === 1));
  await flush();
  if (rate === "stopped") fixture.server.stop();
  const firstAge = fixture.bot.time.age;
  await fixture.clock.advance(rate === "stopped" ? 255_000 : 1_680 * 1_000 / rate, 1_000);
  assert.equal(fixture.bot.time.age - firstAge, rate === "stopped" ? 0 : 1_680);
  fixture.bot.entities[7]!.position.x = 5;
  fixture.tick();
  await flush();
  fixture.finishRoute();
  assert.ok(await until(() => fixture.recorded().length === 2));
  await flush();
  assert.equal(state.over, true, "the no-progress limit must return instead of resume");
  const result = await fixture.clock.settle(pending, 1_000);
  assert.equal(result.result.status, "cancelled");
  assert.match(result.result.status === "cancelled" ? result.result.error : "", /\[HOSTILE_STALLED\] 2 hostile responses \(2 evades\)/);
  await assertClean();
});

for (const ticksPerSecond of [20, 10]) {
  for (const ending of ["ticks", "under", "cancel", "wall_decision", "wall_backstop"] as const) {
    test(`held stall: ${ending} at release (${ticksPerSecond} tps)`, async () => {
      await using fixture = stalledJourney(ticksPerSecond, true, 2);
      using _clock = fixture.clock.install();
      const assertClean = watchStalledCleanup(fixture);
      const phases: { outcome: string; resumed: boolean }[] = [];
      const stop = fixture.driver.onTransition((event) => {
        if (event.kind === "phase") phases.push(event.evidence as typeof phases[number]);
      });
      await fixture.controller.policy.edit({ operation: "set", expected_revision: fixture.controller.policy.snapshot().revision,
        changes: { combat: { hide: "never" } }, lifetime: { kind: "session" }, reason: "Exercise the held stall boundary" });
      const pending = fixture.runner.run(fixture.action, {});
      const state = watch(pending);
      await flush();
      fixture.bot.entities[7]!.position.x = 5;
      await fixture.clock.advance(50);
      fixture.finishRoute();
      assert.ok(await until(() => fixture.recorded().length === 1));
      await flush();
      const progressMs = fixture.clock.now();
      fixture.bot.physicsEnabled = false;
      const wall = ending === "wall_decision";
      if (wall) fixture.server.stop();
      await fixture.clock.advance(wall ? progressMs + 254_000 - fixture.clock.now() : 1_660 * 1_000 / ticksPerSecond, 1_000);
      assert.equal(fixture.bot.time.age, wall ? 1_000 : 2_660);
      fixture.bot.entities[7]!.position.x = 5;
      fixture.tick();
      await flush();
      fixture.finishRoute();
      assert.ok(await until(() => fixture.recorded().length === 2));
      await flush();
      assert.equal(phases.at(-1)?.outcome, "held", "the second evade exhausted below the stall bound");
      assert.equal(state.over, false);
      if (ending === "wall_backstop") {
        fixture.server.stop();
        await fixture.clock.advance(93_000, 1_000);
      } else if (wall) await fixture.clock.advance(progressMs + 255_000 - fixture.clock.now(), 1_000);
      else await fixture.clock.advance((ending === "ticks" ? 40 : 0) * 1_000 / ticksPerSecond, 1_000);
      assert.equal(fixture.bot.time.age, wall ? 1_000 : ending === "ticks" ? 2_700 : 2_660);
      if (ending === "cancel") fixture.runner.cancelRequest(fixture.runner.request()!.id, "Cancel during the held stall");
      fixture.entities.remove(7);
      fixture.tick();
      await flush();
      if (ending === "under") {
        assert.equal(fixture.attempts(), 3, "a hold below the limit resumes its objective");
        assert.equal(phases.at(-1)?.resumed, true);
        fixture.runner.cancelActive("Finish under-limit control");
      } else assert.equal(fixture.attempts(), 2, "a stalled or cancelled hold cannot resume");
      const output = await fixture.clock.settle(pending, 1_000);
      assert.equal(output.result.status, "cancelled");
      const error = output.result.status === "cancelled" ? output.result.error : "";
      if (ending === "ticks" || wall) {
        assert.match(error, /\[HOSTILE_STALLED\] 2 hostile responses \(2 evades\)/);
        assert.equal(output.request?.state.kind, "returned");
        assert.ok(output.interruptions?.some(reason => reason.includes("[HOSTILE_STALLED]")));
      }
      if (ending === "wall_backstop") assert.match(error, /server clock stood still/);
      const terminal = phases.filter(({ outcome }) => outcome === "released" || outcome === "backstop");
      assert.equal(terminal.length, 1, "the hold settles once");
      const next = defineAction({ name: "navigate", description: "Journey after a held return", inputSchema: z.strictObject({}),
        resultSchema: actionResultSchema({}), parse: () => ({}), formatResult: result => result.status,
        execution: { kind: "resumable_task" }, begin: () => async () => ({ status: "succeeded" as const }) });
      assert.equal((await fixture.clock.settle(fixture.runner.run(next, {}), 1_000)).result.status, "succeeded");
      await assertClean();
      assert.equal(phases.filter(({ outcome }) => outcome === "released" || outcome === "backstop").length, 1);
      stop();
    });
  }
}

// The unreachable premise counts world ticks (plan 2026-11-16-reflex-limits-ticks T3): 600 ticks from the age cached when the
// failure was remembered plus one packet, the packet of age A + 620 (31 s in at 20 tps, 62 s at 10 tps; old code: 30 s after it).
for (const ticksPerSecond of [20, 10]) for (const quarry of [true, false])
test(`${quarry ? "a reachable quarry with no confirmed damage retains its time-only answer" : "an unreachable fight is not chosen again until the packet of age A + 620 when bot and target step a block"} (${ticksPerSecond} tps)`, async () => {
  const fixture = reflexFixture(async id => ({ ...died(id), kind: "unreachable",
    ...(quarry ? { premise: "no_confirmed_damage" as const } : {}),
    observation: quarry ? "No confirmed damage to zombie#7 during 600 server ticks of fighting or 93 s." : "No route onto the pillar." }),
    async () => ({ status: "stopped", reason: "no path", elapsedMs: 0 }),
    { entities: { 7: quarry ? hostile("zombie", 2) : { ...hostile("skeleton", 6), position: new Vec3(6, 68, 0) } },
      cells: { "6,67,0": "obsidian" }, server: { ticksPerSecond } });
  try {
    await fixture.controller.policy.edit({ operation: "set", expected_revision: fixture.controller.policy.snapshot().revision,
      changes: { combat: { hide: "never" } }, lifetime: { kind: "session" }, reason: "Exercise the fight retry without a cornered hide." });
    fixture.tick();
    assert.ok(await until(() => fixture.recorded().length === 1));
    const remembered = fixture.driver.answered.snapshot().find((entry) => entry.response === "fight");
    assert.ok(remembered);
    assert.equal(remembered.temporal?.premise, "unreachable");
    const fights = () => fixture.recorded().filter(outcome => outcome.startsWith("fight ->")).length;
    if (quarry) {
      assert.equal(remembered.failure.kind, "no_confirmed_damage");
      assert.equal(remembered.temporal && (remembered.temporal.expiresAt - remembered.since) / 50, 600);
      assert.notEqual(observeHostileResponse(fixture.bot, fixture.observer.threats).kind, "fight", `reachable at age ${fixture.bot.time.age}`);
      const age = fixture.bot.time.age;
      await fixture.clock.advance(599 * 1000 / ticksPerSecond);
      assert.equal(fights(), 1, `age ${fixture.bot.time.age}, before ${age + 620}`);
      await fixture.clock.advance(41 * 1000 / ticksPerSecond);
      assert.ok(fights() >= 2, `answer expires at age ${fixture.bot.time.age}`);
      return;
    }
    fixture.bot.entity.position.x++;
    fixture.bot.entities[7]!.position.x++;
    const decision = observeHostileResponse(fixture.bot, fixture.observer.threats);
    assert.equal(decision.kind === "evade" ? decision.reason : decision.kind, "unreachable");
    fixture.tick();
    assert.ok(await until(() => fixture.recorded().length === 2));
    assert.deepEqual(fixture.recorded(), ["fight -> target_unreachable", "evade -> capability_limit"]);
    const readAge = fixture.bot.time.age; // the pause was remembered a few ticks ago, at this cached age or the packet before
    while (fixture.bot.time.age < readAge + 600) {
      assert.equal(fights(), 1, `age ${fixture.bot.time.age}, short of A + 600`);
      await fixture.clock.advance(50);
    }
    await fixture.clock.advance(50);
    assert.equal(fights(), 1, `age ${fixture.bot.time.age}: the packet of A + 620 has not come yet`);
    while (fixture.bot.time.age < readAge + 620) await fixture.clock.advance(50);
    await fixture.clock.advance(50);
    assert.equal(fights(), 2,
      JSON.stringify({ records: fixture.recorded(), snapshots: fixture.driver.snapshot(), answered: fixture.driver.answered.snapshot() }));
  } finally {
    await fixture.observer.close();
    fixture.data.close();
  }
});

/** A refused stance on an exposed contact; the real reflex owns the remembered answer and its clock. */
function refusedStanceFixture(ticksPerSecond: number) {
  return reflexFixture(async id => ({ ...died(id), kind: "unreachable", premise: "no_melee_stance",
    observation: "No supported melee stance: no path found." }),
    async () => ({ status: "stopped", reason: "no path", elapsedMs: 0 }),
    { clock: createFakeClock({ mode: "mocked" }), entities: { 7: hostile("zombie", 2) }, server: { ticksPerSecond } });
}

for (const ticksPerSecond of [20, 10])
test(`a refused stance in reach is not fought again until the packet of age A + 620 (${ticksPerSecond} tps)`, async () => {
  const fixture = refusedStanceFixture(ticksPerSecond);
  using _clock = fixture.clock.install();
  try {
    await fixture.controller.policy.edit({ operation: "set", expected_revision: fixture.controller.policy.snapshot().revision,
      changes: { combat: { hide: "never" } }, lifetime: { kind: "session" }, reason: "Observe the refused stance's retry." });
    fixture.tick();
    assert.ok(await until(() => fixture.recorded().length === 1));
    const remembered = fixture.driver.answered.snapshot().find(entry => entry.response === "fight");
    assert.ok(remembered);
    const age = fixture.bot.time.age;
    const fights = () => fixture.recorded().filter(outcome => outcome.startsWith("fight ->")).length;
    await fixture.clock.advance(50);
    assert.equal(fights(), 1, `age ${fixture.bot.time.age}, before ${age + 620}`);
    assert.equal(remembered.failure.kind, "no_melee_stance");
    assert.equal(remembered.temporal?.premise, "unreachable");
    assert.notEqual(observeHostileResponse(fixture.bot, fixture.observer.threats).kind, "fight");
    while (fixture.bot.time.age < age + 600) {
      assert.equal(fights(), 1, `age ${fixture.bot.time.age}, before ${age + 620}`);
      await fixture.clock.advance(50);
    }
    await fixture.clock.advance(50);
    assert.equal(fights(), 1, `age ${fixture.bot.time.age}, before ${age + 620}`);
    while (fixture.bot.time.age < age + 620) await fixture.clock.advance(50);
    await fixture.clock.advance(50);
    assert.equal(fixture.bot.time.age, age + 620);
    assert.equal(fights(), 2, `age ${fixture.bot.time.age}: the answer expired`);
  } finally {
    await fixture.observer.close();
    fixture.data.close();
  }
});

test("a refused stance on a stopped server holds until its wall backstop", async () => {
  const fixture = refusedStanceFixture(20);
  using _clock = fixture.clock.install();
  try {
    await fixture.controller.policy.edit({ operation: "set", expected_revision: fixture.controller.policy.snapshot().revision,
      changes: { combat: { hide: "never" } }, lifetime: { kind: "session" }, reason: "Observe the stopped-server retry." });
    fixture.tick();
    assert.ok(await until(() => fixture.recorded().length === 1));
    const age = fixture.bot.time.age;
    fixture.server.stop();
    const fights = () => fixture.recorded().filter(outcome => outcome.startsWith("fight ->")).length;
    await fixture.clock.advance(serverPacedWallMs(600) - 50, 50);
    assert.equal(fixture.bot.time.age, age);
    assert.equal(fights(), 1, `stopped at age ${age}, just before the wall backstop`);
    await fixture.clock.advance(100, 50);
    assert.equal(fixture.bot.time.age, age);
    assert.equal(fights(), 2, "the wall backstop reopens the fight with world age unchanged");
  } finally {
    await fixture.observer.close();
    fixture.data.close();
  }
});

for (const { description, targetId, distance } of [
  { description: "a formerly unreachable attacker in reach is fought by a healthy defender with a sword above fight_margin", targetId: 7, distance: 2 },
  { description: "a remembered unreachable fight against target 7 does not prevent fighting target 8", targetId: 8, distance: 6 },
]) {
  test(description, async () => {
    const fixture = reflexFixture(async (id) => { fixture.entities.remove(id); return died(id); }, undefined,
      { entities: { [targetId]: hostile("blaze", distance) } });
    try {
      fixture.driver.answered.remember(responseScope(fixture.bot, () => fixture.controller.policy.effective, "fight", 7),
        { kind: "unreachable", why: "Earlier approach stopped." },
        { premise: "unreachable", ticks: 600, why: "Earlier approach stopped." });
      fixture.tick();
      await fixture.clock.advance(50);
      assert.deepEqual(fixture.recorded(), ["fight -> target_died"]);
    } finally {
      await fixture.observer.close();
      fixture.data.close();
    }
  });
}

test("a cancel or a death mid-fight remembers nothing", async () => {
  for (const stop of ["cancel", "death"] as const) {
    const fixture = standoffScene(7);
    try {
      await fixture.pass(50);
      assert.equal(fixture.active(), true);
      if (stop === "death") fixture.combat.setHealth(0);
      else await fixture.driver.cancel("hostile_reflex", new BodyAbort({ kind: "cancelled", by: "model" }, "Stop fighting."));
      assert.ok(await until(() => !fixture.active()));
      assert.deepEqual(fixture.driver.answered.snapshot(), []);
      assert.equal(fixture.active(), false);
    } finally {
      await fixture.close();
    }
  }
});

for (const escapes of [true, false]) {
  test(`withdrawal ${escapes ? "resumes its request after safe separation" : "returns when escape has no path"}`, async () => {
    const fixture = reflexFixture(
      async () => {
        throw new Error("Withdrawal must not engage");
      },
      async () => {
        if (!escapes) return { status: "stopped", reason: "no path", elapsedMs: 1 };
        fixture.bot.entity.position.x = 60;
        return { status: "completed", elapsedMs: 1 };
      },
      { entities: { 7: hostile("blaze", 5) } },
    );
    let attempts = 0;
    const input = z.object({ destination: z.number() });
    const action = defineAction({
      name: "withdraw_test",
      description: "withdraw",
      inputSchema: input,
      resultSchema: actionResultSchema({}),
      formatResult: (result) => result.status,
      parse: (value: unknown) => input.parse(value),
      execution: { kind: "resumable_task" },
      begin: (request) => async (context) => {
        attempts++;
        if (attempts === 1) {
          const stopped = new Promise<void>((resolve) =>
            context.signal!.addEventListener("abort", () => resolve(), { once: true }),
          );
          fixture.tick();
          await stopped;
          return { status: "failed", error: "interrupted" };
        }
        assert.equal(request.destination, 70);
        return { status: "succeeded" };
      },
    });
    try {
      await fixture.controller.policy.edit({
        operation: "set",
        expected_revision: fixture.controller.policy.snapshot().revision,
        changes: { combat: { engagement: "defend_only" } },
        lifetime: { kind: "session" },
        reason: "test",
      });
      const output = await fixture.clock.settle(fixture.runner.run(action, { destination: 70 }), 1_000);
      assert.equal(output.result.status, escapes ? "succeeded" : "failed");
      assert.equal(attempts, escapes ? 2 : 1);
      assert.ok(await until(() => fixture.recorded().length > 0));
      assert.deepEqual(fixture.recorded(), escapes ? ["evade -> safe_separation"]
        : ["evade -> capability_limit", "hide -> capability_limit"]);
    } finally {
      await fixture.observer[Symbol.asyncDispose]();
      fixture.data.close();
    }
  });
}

test("an automatic target disappearing resumes the original request without claiming a kill", async () => {
  const fixture = reflexFixture(
    async (targetId) => {
      fixture.entities.remove(targetId);
      return { ...died(targetId), kind: "target_lost", attacks: 0 };
    },
    undefined,
    { entities: { 7: hostile("blaze", 5) } },
  );
  let attempts = 0;
  const input = z.object({ count: z.number() });
  const action = defineAction({
    name: "interrupted_collection",
    description: "preserve the requested collection",
    inputSchema: input,
    resultSchema: actionResultSchema({}),
    formatResult: (result) => result.status,
    parse: (value) => input.parse(value),
    execution: { kind: "resumable_task" },
    begin: (request) => async (context) => {
      if (++attempts === 1) {
        const stopped = new Promise<void>((resolve) =>
          context.signal!.addEventListener("abort", () => resolve(), { once: true }),
        );
        fixture.tick();
        await stopped;
        return { status: "failed", error: "interrupted" };
      }
      assert.equal(request.count, 12);
      return { status: "succeeded" };
    },
  });
  try {
    const result = await fixture.runner.run(action, { count: 12 });
    assert.equal(result.result.status, "succeeded");
    assert.equal(attempts, 2);
    assert.deepEqual(fixture.recorded(), ["fight -> target_lost"]);
    assert.equal(fixture.observer.threats.resolvedIds.has(7), false);
  } finally {
    await fixture.observer[Symbol.asyncDispose]();
    fixture.data.close();
  }
});

for (const ticksPerSecond of [20, 10]) for (const ending of ["evade", "fight", "failed", "deflect", "death", "no_floor"] as const)
test(`occupied shelter follow-up ${ending} settles once and releases the next navigate (${ticksPerSecond} tps)`, async () => {
  await using fixture = occupiedHideJourney(ticksPerSecond, ending);
  using _clock = fixture.clock.install();
  const added = listenersAddedSince(fixture.bot);
  const pending = fixture.runner.run(fixture.action, {});
  const output = await fixture.clock.settle(pending, 15_000);
  const receipts = encounterReceipts(fixture.data);
  assert.equal(receipts.length, 1, "one outer response settles");
  const receipt = receipts[0]!;
  const succeeded = ending === "evade" || ending === "fight";
  assert.equal(output.result.status, succeeded ? "succeeded" : "cancelled", JSON.stringify(receipt));
  assert.equal(receipt.outcome, succeeded ? ending === "evade" ? "safe_separation" : "target_died"
    : ending === "death" ? "bot_died" : "capability_limit");
  if (ending !== "death") {
    assert.equal(receipt.hide.kind, "failed");
    assert.equal(receipt.hide.refusal.cause, ending === "no_floor" ? "no_floor" : "occupied");
    assert.equal(receipt.followUp?.response ?? null, ending === "failed" ? "evade" : succeeded ? ending : null);
    assert.ok(fixture.driver.answered.snapshot().some(entry => entry.failure.kind === "enclosure_failed"));
    if (ending === "failed") assert.ok(fixture.driver.answered.snapshot().some(entry => entry.response === "evade"));
  }
  if (fixture.bot.entities[61]) fixture.entities.remove(61);
  if (fixture.bot.entities[62]) fixture.entities.remove(62);
  if (ending === "death") fixture.combat.setHealth(20);
  assert.equal((await fixture.clock.settle(fixture.runner.run(walkRequest(fixture.navigation, { count: 0 }, "navigate"), {}), 1_000)).result.status, "succeeded");
  assert.ok(fixture.bot.time.age >= 1_000, "construction and follow-up use the server's world age");
  for (const event of ["physicsTick", "time", "entityGone", "death"]) assert.equal(added(event), 0, event);
});

// The follow-up evade of a refused hide is the flight the stall counts: its ends reach the receipt, not only the hide's.
test("a hide's follow-up evade that got away states its end in the stall receipt (20 tps)", async () => {
  await using fixture = occupiedHideJourney(20, "evade");
  using _clock = fixture.clock.install();
  const journey = fixture.action;
  assert.ok(journey.execution.kind === "resumable_task" && journey.begin);
  const { execution, begin } = journey;
  const action = defineAction({ ...journey, execution, execute: undefined, begin: (request, lifetime, observe) => {
    observe(() => ({ baseline: null, checkpoint: null, objective: { remaining: 60, tolerance: 1 },
      completion: { kind: "current", observed: false, owes: "reach the shelter" } }));
    return begin(request, lifetime, observe);
  } });
  await fixture.clock.settle(fixture.runner.run(action, {}), 15_000);
  const receipt = encounterReceipts(fixture.data)[0]!;
  assert.equal(receipt.followUp?.response, "evade", "the hide was refused and its follow-up evaded");
  assert.notEqual(receipt.stall?.ends ?? null, null, JSON.stringify(receipt.stall));
});

for (const ticksPerSecond of [20, 10]) for (const exit of ["cancel", "preempt", "late", "stopped"] as const)
test(`occupied shelter follow-up ${exit} leaves no stale continuation (${ticksPerSecond} tps)`, async () => {
  let entered = false;
  let routeSignal: AbortSignal | undefined;
  let finishRoute: (() => void) | undefined;
  let removed = 0;
  await using fixture = occupiedHideJourney(ticksPerSecond, "evade", { navigate: async ({ signal, stopSignal }) => {
    entered = true;
    routeSignal = signal;
    const stop = exit === "stopped" ? AbortSignal.any([signal!, stopSignal!]) : signal;
    const pending = new Promise<void>(resolve => { finishRoute = resolve; });
    const finish = () => finishRoute!();
    if (exit !== "late") stop?.addEventListener("abort", finish, { once: true });
    try { await pending; return { status: "stopped", reason: "route released", elapsedMs: 0 }; }
    finally { stop?.removeEventListener("abort", finish); removed++; }
  } });
  using _clock = fixture.clock.install();
  const added = listenersAddedSince(fixture.bot);
  const clientAdded = listenersAddedSince(fixture.bot._client);
  const pending = fixture.runner.run(fixture.action, {});
  await fixture.clock.settle((async () => { while (!entered) await fixture.clock.sleep(50); })(), 15_000);
  const age = fixture.bot.time.age;
  let higher: ReturnType<ActionRunner["claim"]> | undefined;
  let releaseHigher: (() => void) | undefined;
  let higherSignal: AbortSignal | undefined;
  if (exit === "preempt") {
    higher = fixture.runner.claim("recover_footing", "Land before the old shelter response", async signal => {
      higherSignal = signal;
      await new Promise<void>(resolve => { releaseHigher = resolve; });
      return { value: null, continuation: { kind: "return", reason: "Footing owns the verdict" } };
    });
    assert.equal(higher.kind, "claimed");
  } else if (exit === "stopped") fixture.server.stop();
  else fixture.runner.cancelActive("Cancel the occupied-shelter request");
  if (exit !== "stopped") assert.equal(routeSignal?.aborted, true, "the follow-up borrows the outer signal");
  if (exit === "late") {
    await flush();
    assert.equal(fixture.recorded().length, 0, "a late route still owes its release");
    finishRoute!();
  }
  if (exit === "preempt") {
    await flush();
    assert.ok(higherSignal);
    assert.equal(higherSignal.aborted, false, "the higher reflex is untouched by the shelter cleanup");
    releaseHigher!();
    if (higher?.kind === "claimed") await fixture.clock.settle(higher.outcome, 1_000);
  }
  const output = await fixture.clock.settle(pending, exit === "stopped" ? serverPacedWallMs(COMBAT_LIMITS.ceilingTicks) : 1_000);
  assert.equal(output.result.status, "cancelled");
  assert.equal(removed, 1, "navigation cleanup runs once");
  assert.equal(fixture.recorded().length, 1, "one response settles");
  if (exit === "stopped") assert.equal(fixture.bot.time.age, age);
  fixture.entities.remove(61);
  assert.equal((await fixture.clock.settle(fixture.runner.run(walkRequest(fixture.navigation, { count: 0 }, "navigate"), {}), 1_000)).result.status, "succeeded");
  await fixture.clock.advance(serverPacedWallMs(COMBAT_LIMITS.noProgressTicks) + 1, 1_000);
  assert.equal(fixture.recorded().length, 1, "retired timers cannot settle the old response again");
  for (const event of ["physicsTick", "time", "entityGone", "death"]) assert.equal(added(event), 0, event);
  assert.equal(clientAdded("explosion"), 0);
  assert.equal(fixture.runner.status().busy, false);
});

for (const ticksPerSecond of [20, 10]) for (const change of ["policy", "stock"] as const)
test(`occupied shelter fight reads a ${change} change at execution (${ticksPerSecond} tps)`, async () => {
  let live: CombatController;
  await using fixture = occupiedHideJourney(ticksPerSecond, "fight", { engage: async (id, signal, movement) => {
    if (change === "policy") await live.policy.edit({ operation: "set", expected_revision: live.policy.snapshot().revision,
      changes: { combat: { melee: false, bow: false, retreat: false } }, lifetime: { kind: "session" },
      reason: "Permission withdrawn after selection" });
    else {
      fixture.inventory.clearAll();
    }
    return live.engage(id, signal, movement);
  } });
  using _clock = fixture.clock.install();
  live = createTestCombatController(fixture.bot, fixture.navigation, fixture.perception, undefined, fixture.driver);
  if (change === "stock") await live.policy.edit({ operation: "set", expected_revision: live.policy.snapshot().revision,
    changes: { combat: { melee: false, bow: true, retreat: false } }, lifetime: { kind: "session" }, reason: "Only carried ranged equipment is authorized" });
  if (change === "stock") {
    fixture.inventory.updateSlot(9, itemOf(fixture.bot.registry, "bow"));
    fixture.inventory.updateSlot(10, itemOf(fixture.bot.registry, "arrow", 8));
  }
  const output = await fixture.clock.settle(fixture.runner.run(fixture.action, {}), 15_000);
  assert.equal(output.result.status, "cancelled");
  const receipts = encounterReceipts(fixture.data);
  assert.equal(receipts.length, 1);
  assert.equal(receipts[0]!.followUp.response, "fight");
  assert.equal(receipts[0]!.followUp.result.kind, "capability_blocked");
  assert.equal(receipts[0]!.followUp.result.reason, "policy");
  assert.equal(receipts[0]!.outcome, "capability_limit");
  fixture.entities.remove(61);
  assert.equal((await fixture.clock.settle(fixture.runner.run(walkRequest(fixture.navigation, { count: 0 }, "navigate"), {}), 1_000)).result.status, "succeeded");
});

for (const ticksPerSecond of [20, 10]) test(`occupied shelter follow-up keeps its one 300-world-tick evade budget (${ticksPerSecond} tps)`, async () => {
  let startedAt = 0;
  let startedAge = 0;
  await using fixture = occupiedHideJourney(ticksPerSecond, "evade", { atRefusal: scene => { scene.bot.entities[61]!.position.x = 5; },
    navigate: async ({ stopSignal }) => {
    startedAt = fixture.clock.now();
    startedAge = fixture.bot.time.age;
    await new Promise<void>(resolve => stopSignal!.addEventListener("abort", () => resolve(), { once: true }));
    return { status: "stopped", reason: "evade budget spent", elapsedMs: 0 };
  } });
  using _clock = fixture.clock.install();
  const pending = fixture.runner.run(fixture.action, {});
  const output = await fixture.clock.settle(pending, 15_000 + 320 * 1_000 / ticksPerSecond);
  const [receipt] = encounterReceipts(fixture.data);
  assert.equal(output.result.status, "cancelled", JSON.stringify(receipt));
  assert.equal(receipt.followUp.result.kind, "exhausted");
  assert.equal(receipt.followUp.elapsedTicks, 300);
  assert.equal(fixture.bot.time.age - startedAge, 300);
  assert.equal(fixture.clock.now(), (startedAge - 1_000 + 300) * 1_000 / ticksPerSecond,
    `the packet of age ${startedAge + 300} ends the budget that began at fake time ${startedAt}`);
  assert.equal(fixture.recorded().length, 1, "the budget cannot reopen another response");
  fixture.entities.remove(61);
  assert.equal((await fixture.clock.settle(fixture.runner.run(walkRequest(fixture.navigation, { count: 0 }, "navigate"), {}), 1_000)).result.status, "succeeded");
});

for (const ticksPerSecond of [20, 10]) for (const revoke of [true, false])
test(`occupied shelter evade reconciles its own permissions, revoked ${revoke} (${ticksPerSecond} tps)`, async () => {
  let entered = false;
  let routeSignal: AbortSignal | undefined;
  let finishRoute!: () => void;
  await using fixture = occupiedHideJourney(ticksPerSecond, "evade", { navigate: async ({ signal }) => {
    entered = true;
    routeSignal = signal;
    const pending = new Promise<void>(resolve => { finishRoute = resolve; });
    signal!.addEventListener("abort", finishRoute, { once: true });
    try {
      await pending;
      fixture.bot.entities[61]!.position.x = 100;
      return { status: "completed", elapsedMs: 0 };
    } finally { signal!.removeEventListener("abort", finishRoute); }
  } });
  using _clock = fixture.clock.install();
  const pending = fixture.runner.run(fixture.action, {});
  await fixture.clock.settle((async () => { while (!entered) await fixture.clock.sleep(50); })(), 15_000);
  await fixture.controller.policy.edit({ operation: "set", expected_revision: fixture.controller.policy.snapshot().revision,
    changes: { combat: revoke ? { retreat: false } : { bow: false } }, lifetime: { kind: "session" }, reason: "Change during nested evade" });
  try { assert.equal(routeSignal?.aborted, revoke, "the active evade consumes retreat but not bow permission"); }
  finally { finishRoute(); }
  const output = await fixture.clock.settle(pending, 1_000);
  assert.equal(output.result.status, revoke ? "cancelled" : "succeeded");
  fixture.entities.remove(61);
  assert.equal((await fixture.clock.settle(fixture.runner.run(walkRequest(fixture.navigation, { count: 0 }, "navigate"), {}), 1_000)).result.status, "succeeded");
});

for (const ticksPerSecond of [20, 10])
test(`a changed keep leaves a running hide alone, a changed raw rule stops it (${ticksPerSecond} tps)`, async () => {
  let routeSignal: AbortSignal | undefined;
  let finishRoute!: () => void;
  await using fixture = occupiedHideJourney(ticksPerSecond, "evade", { navigate: async ({ signal }) => {
    routeSignal = signal;
    const pending = new Promise<void>(resolve => { finishRoute = resolve; });
    signal!.addEventListener("abort", finishRoute, { once: true });
    try {
      await pending;
      fixture.bot.entities[61]!.position.x = 100;
      return { status: "completed", elapsedMs: 0 };
    } finally { signal!.removeEventListener("abort", finishRoute); }
  } });
  using _clock = fixture.clock.install();
  const pending = fixture.runner.run(fixture.action, {});
  await fixture.clock.settle((async () => { while (!routeSignal) await fixture.clock.sleep(50); })(), 15_000);
  const change = (food: object) => fixture.controller.policy.edit({ operation: "set", expected_revision: fixture.controller.policy.snapshot().revision,
    changes: { food }, lifetime: { kind: "session" }, reason: "Change during the hide" });
  await change({ keep: [{ item: "bread", count: 2 }] });
  assert.equal(routeSignal!.aborted, false, "the keep list is no reason to stop the hide");
  await change({ raw: { allow: "never" } });
  assert.equal(routeSignal!.aborted, true, "the raw rule still is");
  finishRoute();
  const output = await fixture.clock.settle(pending, 1_000);
  assert.equal(output.result.status, "cancelled");
  fixture.entities.remove(61);
  assert.equal((await fixture.clock.settle(fixture.runner.run(walkRequest(fixture.navigation, { count: 0 }, "navigate"), {}), 1_000)).result.status, "succeeded");
});

for (const ticksPerSecond of [20, 10]) for (const stopped of [false, true])
test(`occupied shelter failed fight keeps its expiring answer, stopped ${stopped} (${ticksPerSecond} tps)`, async () => {
  await using fixture = occupiedHideJourney(ticksPerSecond, "fight", { engage: async id => ({ ...died(id),
    kind: "unreachable", premise: "no_confirmed_damage", observation: "No confirmed damage to blaze#61." }) });
  using _clock = fixture.clock.install();
  assert.equal((await fixture.clock.settle(fixture.runner.run(fixture.action, {}), 15_000)).result.status, "cancelled");
  const entry = fixture.driver.answered.snapshot().find(answer => answer.response === "fight");
  assert.ok(entry);
  assert.equal(entry.temporal?.premise, "unreachable");
  assert.equal(entry.failure.kind, "no_confirmed_damage");
  fixture.bot.entities[61]!.position.x = 100;
  const origin = fixture.bot.time.age;
  if (stopped) fixture.server.stop();
  const before = stopped ? serverPacedWallMs(600) - 1 : 599 * 1_000 / ticksPerSecond;
  await fixture.clock.advance(before, 1_000);
  assert.ok(fixture.driver.answered.find(entry.capability, entry.scope));
  await fixture.clock.advance(stopped ? 1 : 41 * 1_000 / ticksPerSecond, 1_000);
  assert.equal(fixture.driver.answered.find(entry.capability, entry.scope), null);
  assert.equal(fixture.bot.time.age - origin, stopped ? 0 : 640);
  fixture.entities.remove(61);
  assert.equal((await fixture.clock.settle(fixture.runner.run(walkRequest(fixture.navigation, { count: 0 }, "navigate"), {}), 1_000)).result.status, "succeeded");
});
