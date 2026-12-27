// Plan 2026-12-27-fix-hurt-no-food task 2: a protective hold spent in a cell (no food, a hostile in sight) is not chosen
// again there. The first test runs the hold through the real hide executor and reads the answer it left through
// `observeCombatDecision`, the wiring the reflex uses. The shooter test runs the real hostile reflex (a skeleton with a
// bow, in sight of the closed cell) and reads the stand-down receipt. Both at 20 and 10 tps.
import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { createNavigationRuntime } from "../../navigation/index.js";
import { combatTestContext, engagingCombat } from "../../test-support/combat.js";
import { createFakeBot, createFakeClock, itemOf } from "../../test-support/fake-bot/index.js";
import { hostile, reflexFixture, sealedCells, seeThroughShelter } from "../../test-support/hostile-fixtures.js";
import { SEALED_BOX } from "../../test-support/shelter-shell.js";
import { executeHostileResponse } from "../control/combat/respond.js";
import { observeCombatDecision } from "../control/combat/observation.js";
import { decideCombatResponse } from "../policy/combat/decision.js";
import { CombatPerception } from "../perception/combat/observations.js";
import { FoeMarks } from "../state/foe-marks.js";

/** Health the hold starts at: under `critical_health`, so a healing hide would be the answer if recovery existed. */
const HURT = 6;
/** A cell four blocks south of the shell: open air, outside the protected cell. */
const OPEN_CELL = new Vec3(0.5, 64, 4.5);
const SKELETON = 7;

/** A bot in a closed shell with no food, a zombie three blocks away, and a 10 s hold of game time. */
function spentScene(ticksPerSecond: number) {
  const harness = createFakeBot({ clock: createFakeClock({ mode: "mocked" }), health: HURT, food: 4,
    cells: SEALED_BOX, carried: { dirt: 64 }, server: { ticksPerSecond },
    entities: { 7: { name: "zombie", kind: "Hostile mobs", position: new Vec3(3, 64, 0.5) } } });
  const { bot } = harness;
  const navigation = createNavigationRuntime(bot);
  const base = combatTestContext(bot);
  const context = { ...base, attackerIds: new Set<number>(), perception: new CombatPerception(bot, new FoeMarks()),
    policy: { ...base.policy, recovery_timeout_ms: 10_000, hide: "when_exposed" as const } };
  const controller = engagingCombat(bot, async (targetId) => ({ kind: "unreachable", observation: "target is unreachable",
    targetId, attacks: 0, stylesUsed: [], weaponsUsed: [], shieldRaisedSwings: 0, projectileGuards: 0, explosions: 0 }));
  const request = { kind: "hide" as const, reason: "hurt" as const,
    threats: [{ id: 7, name: "zombie", position: { x: 3, y: 64, z: 0.5 }, distance: 3 }] };
  const hold = () => executeHostileResponse(bot, navigation, controller, request, context, HURT, new AbortController().signal);
  return { ...harness, navigation, context, controller, hold };
}

for (const ticksPerSecond of [20, 10]) {
  test(`a hold spent in a cell is not chosen again there: the walls keep the decision at none, a broken wall gives a flight, a new cell may hide again (${ticksPerSecond} tps)`, async () => {
    const scene = spentScene(ticksPerSecond);
    const { bot, clock, context } = scene;
    using _timers = clock.install();
    using _perception = context.perception;
    const result = await clock.settle(scene.hold(), 40_000);
    assert.equal(result.response, "hide");
    if (result.response !== "hide") return;
    assert.equal(result.result.kind, "held");
    assert.equal(result.result.recovery?.kind === "held" && result.result.recovery.stop, "exhausted");
    assert.deepEqual(context.survival.answered.snapshot().map((entry) => entry.capability), ["combat.protective_hold"]);

    // The sealed walls hide the zombie from the cell's centre (no ray leaves the box but through a wall): no contact, so
    // the spent hold alone leaves the decision at none. The perception snapshot renews on a physics tick, so one is emitted
    // after each change of the world.
    bot.emit("physicsTick");
    const sealed = observeCombatDecision(bot, context);
    assert.ok(sealed.answered.has("protective_hold"), "the decision reads the spent hold in this cell");
    assert.equal(decideCombatResponse(sealed, { kind: "automatic" }).kind, "none", "walled in and out of sight: no decision");

    // The east wall breaks: the zombie in the bot's row is in sight again while the cell is spent.
    scene.world.setCell(new Vec3(1, 64, 0), "air");
    scene.world.setCell(new Vec3(1, 65, 0), "air");
    bot.emit("physicsTick");
    const next = decideCombatResponse(observeCombatDecision(bot, context), { kind: "automatic" });
    assert.ok(next.kind === "evade", JSON.stringify(next));
    const flight = await clock.settle(executeHostileResponse(bot, scene.navigation, scene.controller, next, context,
      bot.health, new AbortController().signal), 60_000);
    assert.equal(flight.response, "evade", "the flight ends within its bound");

    bot.entity.position.set(OPEN_CELL.x, OPEN_CELL.y, OPEN_CELL.z);
    bot.emit("physicsTick");
    const moved = observeCombatDecision(bot, context);
    assert.equal(moved.answered.has("protective_hold"), false, "a new cell has no spent hold");
    assert.deepEqual(decideCombatResponse(moved, { kind: "automatic" }), { kind: "hide", threats: moved.contacts.map(({ id, name, position, distance }) => ({ id, name, position, distance })), reason: "hurt" });
  });
}

// The plan's shooter: a skeleton with a bow in sight of the closed cell (`seeThroughShelter`), no food, the real reflex.
// Before the change the hide repeats (`hide -> hidden` many times a second); now one hide, one flight, then it stands down.
for (const ticksPerSecond of [20, 10]) {
  test(`a shooter in sight of a spent cell gets one hide, one flight and a stand-down that names the spent hold, no second hide (${ticksPerSecond} tps)`, async () => {
    const fixture = reflexFixture(async () => { throw new Error("no fight is expected against a shooter"); }, undefined, {
      server: { ticksPerSecond }, cells: sealedCells(), entities: { [SKELETON]: hostile("skeleton", 12) },
      carried: { dirt: 64 }, health: HURT, food: 4, navigationOn: (bot) => createNavigationRuntime(bot),
    });
    seeThroughShelter(fixture.bot);
    fixture.bot.entities[SKELETON]!.equipment[0] = itemOf(fixture.bot.registry, "bow");
    const decisions: unknown[] = [];
    fixture.driver.onTransition((event) => { if (event.kind === "decision") decisions.push(event.evidence); });
    try {
      fixture.tick();
      // The first hold runs its default 90 s (`recovery_timeout_ms`) before its outcome is recorded.
      for (let second = 0; second < 200 && fixture.recorded().length === 0; second++) await fixture.clock.advance(1_000, 1_000);
      assert.equal(fixture.recorded()[0], "hide -> hidden", JSON.stringify(decisions));
      // One flight, then the spent second flight from its end (`evade_second`), then the stand-down: no third outcome.
      await fixture.clock.advance(400_000, 1_000);
      const settled = fixture.recorded();
      assert.deepEqual(settled, ["hide -> hidden", "evade -> capability_limit", "evade -> capability_limit"]);
      await fixture.clock.advance(400_000, 1_000);
      assert.deepEqual(fixture.recorded(), settled, "the cell is not hidden in again over the next 400 s");

      const hold = fixture.driver.answered.snapshot().find((entry) => entry.capability === "combat.protective_hold");
      assert.ok(hold, "the cell's hold is spent");
      const standDown = decisions.map((evidence) => (evidence as { decision: { kind: string; candidates?: { response: string; excluded: unknown }[] } }).decision)
        .find((decision) => decision.kind === "stand_down");
      assert.ok(standDown?.candidates, JSON.stringify(decisions));
      assert.deepEqual(standDown.candidates.find((row) => row.response === "hide")?.excluded, { kind: "answered", entry: hold.id });
    } finally {
      await fixture.observer.close();
      fixture.data.close();
    }
  });
}
