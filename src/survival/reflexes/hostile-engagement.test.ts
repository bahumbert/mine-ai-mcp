import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { z } from "zod";
import { defineAction, actionResultSchema } from "../../actions/action.js";
import { createNavigateAction } from "../../actions/navigate/navigate.js";
import { createCollectMobDropAction } from "../../actions/hunt-mob/hunt-mob.js";
import { dependencies as huntDependencies } from "../../actions/hunt-mob/hunt-mob-fixtures.test.js";
import { setCarriedCount } from "../../test-support/carried-counts.js";
import { createDiscardedItems } from "../../world/discarded-items.js";
import type { NavigateRequest } from "../../actions/navigate/contract.js";
import { cellsWithin, createNavigationRuntime, obstaclesOf, worldViewRaycaster, type BlockPosition, type NavigationEvent, type WorldView } from "../../navigation/index.js";
import { BodyAbort } from "../../session/abort.js";
import { type FakeEntitySpec, createFakeClock, flush, itemOf, listenersAddedSince } from "../../test-support/fake-bot/index.js";
import { entityDimensions } from "../../world/entity-dimensions.js";
import { shooterSeesBody, type EntityBody } from "../../world/entity-geometry.js";
import { observeHostileResponse } from "../control/combat/observation.js";
import { positionExposed } from "../positioning/combat/exposure.js";
import { positionThreat } from "../perception/combat/observations.js";
import type { HostileSettlement } from "../control/combat/response-result.js";
import { routeAroundHostiles } from "./hostile-routing.js";
import { recordCoverObligations } from "./hostile-cover.js";
import type { HostileScene } from "./hostile-scene.js";
import { ThreatChains } from "../state/threat-chains.js";
import { RequestStalls, STALL_EVADES, STALL_TICKS } from "../state/request-stall.js";
import { watch } from "../../test-support/pending.js";
import { CoverObligations } from "../state/cover-obligation.js";
import { FoeMarks } from "../state/foe-marks.js";
import {
  ARROW_DAMAGE, ARROW_FLIGHT_MS, died, encounterReceipts, evadeReceipt, hostile, landed,
  occupiedHideJourney, recordedEncounters, reflexFixture, sealedCells, seeThroughShelter, standoffScene, standoffSceneOn,
  until, walkRequest, type ReflexFixture,
} from "../../test-support/hostile-fixtures.js";

/** A health that leaves the bot between the engage bar (12) and the critical one (8) after one arrow, and after two. */
const HEALTH_BEFORE_ARROWS = 14.5;

/** Clock slices of 50 ms until the runner has released the body, at most `maxMs` of clock. */
async function advanceUntilIdle(fixture: ReflexFixture, maxMs: number): Promise<void> {
  for (let passed = 0; fixture.runner.status().busy && passed < maxMs; passed += 50) await fixture.clock.advance(50);
}

for (const cleanup of ["returns", "throws"] as const) {
  test(`encounter death evidence survives respawn before cleanup ${cleanup}`, async () => {
    let started = false;
    let finish: () => void = () => assert.fail("combat has not started");
    const fixture = reflexFixture(
      (targetId, signal) =>
        new Promise((resolve, reject) => {
          started = true;
          finish = () =>
            cleanup === "throws"
              ? reject(signal.reason ?? new Error("cleanup failed after death"))
              : resolve({ ...died(targetId), kind: "bot_died", attacks: 3 });
        }), undefined, { entities: { 7: hostile("zombie", 15) } },
    );
    fixture.bot.entity.position = new Vec3(12, 70, 9);
    fixture.bot.entities[7]!.position = new Vec3(15, 70, 9);
    // Real player-events cancellation happens on death, before cleanup settles.
    const cancelOnDeath = () => {
      fixture.runner.cancelActive("bot died");
    };
    fixture.bot.on("death", cancelOnDeath);
    fixture.tick();
    assert.ok(await until(() => started));
    fixture.bot.health = 0;
    fixture.bot.emit("death");
    fixture.bot.health = 20;
    fixture.bot.entity.position = new Vec3(79.5, 66, 134.5);
    fixture.bot.entities[7]!.position = new Vec3(200, 70, 9);
    fixture.bot.emit("respawn");
    finish();
    assert.ok(await until(() => fixture.recorded().length === 1));
    assert.deepEqual(fixture.recorded(), ["fight -> bot_died"]);
    const payload = JSON.parse(
      String(
        fixture.data.read(
          "SELECT json_extract(payload_json, '$.evidence.outcome') AS payload_json FROM events WHERE event_type = 'survival_outcome' AND json_extract(payload_json, '$.source') = 'hostile_reflex'",
        )[0]!.payload_json,
      ),
    );
    assert.equal(payload.healthBefore, 20);
    assert.equal(payload.healthAfter, 0);
    assert.deepEqual(payload.finalPosition, { x: 12, y: 70, z: 9 });
    assert.deepEqual(payload.finalDistances, [{ id: 7, distance: 3 }]);
    assert.equal(payload.attacks, cleanup === "returns" ? 3 : 0);
    fixture.bot.off("death", cancelOnDeath);
    assert.equal(fixture.bot.listenerCount("death"), fixture.deathListenersAtRest);
    await fixture.observer[Symbol.asyncDispose]();
    fixture.data.close();
  });
}

test("safe separation answers old distant attack contact, while later damage re-arms it", async () => {
  let routes = 0;
  const fixture = reflexFixture(
    async (id) => died(id),
    async () => {
      routes += 1;
      fixture.bot.entity.position.x = -20;
      return { status: "completed", elapsedMs: 0 };
    },
    // A shield in the off hand admits guarded retreat; these assertions concern its contact bookkeeping. A skeleton shoots arrows: a blaze's ball would set her on fire, and a burning bot under the engage bar hides instead of retreating.
    { entities: { 7: hostile("skeleton", 28) }, slots: { 45: { name: "shield" } }, health: HEALTH_BEFORE_ARROWS },
  );
  fixture.combat.shootBot("arrow", 7, ARROW_DAMAGE);
  await landed(fixture, ARROW_FLIGHT_MS);
  fixture.tick();
  assert.ok(await until(() => fixture.recorded().length === 1));
  assert.deepEqual(fixture.recorded(), ["evade -> safe_separation"]);
  for (let tick = 0; tick < 5; tick++) {
    fixture.tick();
    await until(() => !fixture.runner.status().busy);
  }
  assert.equal(routes, 1, "already answered contact must not repeatedly claim the same satisfied escape");
  // The bot is 48 blocks from the skeleton now: the second arrow lands 30 ticks after it is shot, past the first one's hurt window (20 ticks).
  fixture.combat.shootBot("arrow", 7, ARROW_DAMAGE);
  await landed(fixture, ARROW_FLIGHT_MS);
  assert.ok(await until(() => fixture.recorded().length === 2));
  assert.equal(routes, 2);
  await fixture.observer[Symbol.asyncDispose]();
  fixture.data.close();
});

test("safe separation cannot erase a new attack observed during the response", async () => {
  let routes = 0;
  const fixture = reflexFixture(
    async (id) => died(id),
    async () => {
      fixture.bot.entity.position.x = -20;
      // The first route ends when a second arrow has landed: the new attack is seen during it. A later route (the second arrow's own contact) is not waited on.
      if (++routes === 1) {
        fixture.combat.shootBot("arrow", 7, ARROW_DAMAGE);
        await new Promise<void>((resolve) => fixture.bot.once("entityHurt", () => resolve()));
      }
      return { status: "completed", elapsedMs: 0 };
    },
    // A shield in the off hand admits guarded retreat; these assertions concern its contact bookkeeping.
    { entities: { 7: hostile("skeleton", 28) }, slots: { 45: { name: "shield" } }, health: HEALTH_BEFORE_ARROWS },
  );
  fixture.combat.shootBot("arrow", 7, ARROW_DAMAGE);
  await landed(fixture, ARROW_FLIGHT_MS);
  await fixture.clock.advance(ARROW_FLIGHT_MS);
  // Before: one response recorded and the attacker still filed. With time passing the clock goes on into the answer to the new attack: a second response is recorded (the erased attack would leave one), and it ends the contact.
  assert.ok(await until(() => fixture.recorded().length === 2));
  assert.deepEqual(fixture.recorded(), ["evade -> safe_separation", "evade -> safe_separation"]);
  assert.equal(routes, 2);
  await fixture.observer[Symbol.asyncDispose]();
  fixture.data.close();
});

test("failed evade immediately yields to the newly chosen hide response", async () => {
  const fixture = reflexFixture(
    async (targetId) => died(targetId),
    async () => ({ status: "stopped", reason: "timeout", elapsedMs: 15_000 }), { entities: { 7: hostile("zombie", 3) } },
  );
  fixture.bot.health = 9;
  fixture.tick();
  assert.ok(await until(() => !fixture.runner.status().busy && fixture.recorded().length === 1));
  assert.deepEqual(fixture.recorded(), ["evade -> capability_limit"]);
  fixture.tick();
  assert.ok(await until(() => fixture.recorded().length === 2));
  assert.deepEqual(fixture.recorded(), ["evade -> capability_limit", "hide -> capability_limit"]);
  await fixture.observer[Symbol.asyncDispose]();
  fixture.data.close();
});

test("evade refreshes a completed route when a newly observed cube is still in contact", async () => {
  let routes = 0;
  const fixture = reflexFixture(
    async (targetId) => died(targetId),
    async () => {
      routes++;
      if (routes === 1) {
        fixture.bot.entity.position.x = 40;
        fixture.entities.spawn({ id: 8, ...hostile("magma_cube", 35) });
      } else fixture.bot.entity.position.x = 80;
      return { status: "completed", elapsedMs: 1 };
    }, { entities: { 7: hostile("magma_cube", 3) } },
  );
  fixture.bot.health = 11;
  const directive = observeHostileResponse(fixture.bot, fixture.observer.threats);
  assert.equal(directive.kind, "evade");
  try {
    const result = await evadeReceipt(fixture, directive);
    assert.equal(routes, 2);
    assert.equal(result.outcome, "safe_separation");
    assert.ok(result.finalDistances.every((entry) => entry.distance >= 36));
  } finally {
    await fixture.observer[Symbol.asyncDispose]();
    fixture.data.close();
  }
});

test("a cube killed during retreat does not fail separation against its last position", async () => {
  const fixture = reflexFixture(
    async (targetId) => died(targetId),
    async () => {
      fixture.combat.kill(7);
      fixture.entities.remove(7);
      return { status: "completed", elapsedMs: 1 };
    }, { entities: { 7: hostile("magma_cube", 3) } },
  );
  fixture.bot.health = 11;
  const directive = observeHostileResponse(fixture.bot, fixture.observer.threats);
  assert.equal(directive.kind, "evade");
  try {
    const result = await evadeReceipt(fixture, directive);
    assert.equal(result.outcome, "safe_separation");
    assert.deepEqual(result.finalDistances, []);
  } finally {
    await fixture.observer[Symbol.asyncDispose]();
    fixture.data.close();
  }
});

/**
 * The 2026-09-09 livelock, at the observer: a withdrawal interrupted by a hide
 * that left the bot under the hide bar was resumed, dug out of its own box into
 * the same sight line, and was hidden again - seven times, with the model
 * never told. The hide must hand the body back to the model instead.
 */
test("a hide that leaves the bot under the hide bar does not resume a withdrawal", async () => {
  const fixture = reflexFixture(async () => {
    throw new Error("A hide must not engage");
  }, undefined, { cells: sealedCells(), entities: { 7: hostile("zombie", 12) } });
  // Already sealed in (the cells around the bot), so the hide goes straight to the hold; two health with
  // hunger below the regeneration bar and nothing to eat, so the hold has
  // nothing to wait for and ends at once.
  fixture.bot.health = 2;
  fixture.bot.food = 10;
  seeThroughShelter(fixture.bot);
  // In sight and inside observation range, outside the contact range: under the
  // hide bar that is contact, and the answer is a hide.
  let attempts = 0;
  const input = z.object({});
  const action = defineAction({
    name: "withdraw_test",
    description: "withdraw",
    inputSchema: input,
    resultSchema: actionResultSchema({}),
    formatResult: (result) => result.status,
    parse: (value: unknown) => input.parse(value),
    execution: { kind: "resumable_task" },
    begin: () => async (context) => {
      attempts++;
      const stopped = new Promise<void>((resolve) =>
        context.signal!.addEventListener("abort", () => resolve(), { once: true }),
      );
      fixture.tick();
      await stopped;
      return { status: "failed", error: "interrupted" };
    },
  });
  try {
    await fixture.controller.policy.edit({
      operation: "set",
      expected_revision: fixture.controller.policy.snapshot().revision,
      changes: { combat: { engagement: "defend_only", hide: "when_exposed" } },
      lifetime: { kind: "session" },
      reason: "test",
    });
    const output = await fixture.runner.run(action, {});
    assert.equal(output.result.status, "failed");
    assert.equal(attempts, 1);
    assert.ok(await until(() => fixture.recorded().length > 0));
    assert.deepEqual(fixture.recorded(), ["hide -> hidden"]);
    assert.equal(fixture.runner.status().busy, false);
    const [payload] = fixture.data
      .read(
        "SELECT json_extract(payload_json, '$.evidence.outcome') AS payload_json FROM events WHERE event_type = 'survival_outcome' AND json_extract(payload_json, '$.source') = 'hostile_reflex' ORDER BY event_id",
      )
      .map((row) => JSON.parse(String(row.payload_json)) as { error: string; hide: { enclosed: boolean } });
    assert.equal(payload?.hide.enclosed, true);
    assert.match(payload?.error ?? "", /health is still 2: nothing carried can restore it/);
  } finally {
    await fixture.observer[Symbol.asyncDispose]();
    fixture.data.close();
  }
});

test("a recovered hide resumes the same admitted request", async () => {
  const fixture = reflexFixture(async () => {
    throw new Error("A hide must not engage");
  }, undefined, { cells: sealedCells(), entities: { 7: hostile("zombie", 12) } });
  fixture.bot.health = 2;
  seeThroughShelter(fixture.bot);
  let attempts = 0;
  const input = z.object({ count: z.number() });
  const action = defineAction({
    name: "recover_request_test",
    description: "Resume a request after native health recovery",
    inputSchema: input,
    resultSchema: actionResultSchema({}),
    formatResult: (result) => result.status,
    parse: (value: unknown) => input.parse(value),
    execution: { kind: "resumable_task" },
    begin: (request) => async (context) => {
      assert.equal(request.count, 12);
      if (++attempts === 2) return { status: "succeeded" };
      const stopped = new Promise<void>((resolve) =>
        context.signal!.addEventListener("abort", () => resolve(), { once: true }),
      );
      fixture.tick();
      await stopped;
      return { status: "failed", error: "interrupted" };
    },
  });
  try {
    await fixture.controller.policy.edit({
      operation: "set",
      expected_revision: fixture.controller.policy.snapshot().revision,
      changes: { combat: { engagement: "defend_only", hide: "when_exposed" } },
      lifetime: { kind: "session" },
      reason: "test",
    });
    const pending = fixture.runner.run(action, { count: 12 });
    assert.ok(await until(() => fixture.observer.activeResponse() === "hide"));
    fixture.bot.health = 18;
    fixture.tick();
    assert.equal((await pending).result.status, "succeeded");
    assert.equal(attempts, 2);
    assert.deepEqual(fixture.recorded(), ["hide -> hidden"]);
    assert.equal(fixture.runner.status().busy, false);
  } finally {
    await fixture.observer[Symbol.asyncDispose]();
    fixture.data.close();
  }
});

for (const inUse of [false, true]) {
  test(`nearby hostile shield preparation respects active item use (${inUse})`, async () => {
    const fixture = reflexFixture(async () => assert.fail("Preparation must not engage"), undefined, {
      entities: { 7: hostile("zombie", 12) },
      slots: { 10: { name: "shield" } },
    });
    fixture.bot.usingHeldItem = inUse;
    let equips = 0;
    // A spy on the fake's own `equip`, which moves the shield to the off hand.
    const equip = fixture.bot.equip;
    fixture.bot.equip = async (item, destination) => {
      assert.equal(destination, "off-hand");
      equips++;
      await equip(item, destination);
    };
    try {
      fixture.tick();
      if (!inUse) assert.ok(await until(() => equips === 1));
      else await fixture.clock.advance(50);
      fixture.tick();
      assert.equal(equips, inUse ? 0 : 1);
      assert.equal(fixture.bot.usingHeldItem, inUse);
    } finally {
      await fixture.observer.close();
      fixture.data.close();
    }
  });
}

for (const rate of [20, 10]) test(`an active quarry budget owns fight progress while a guard pauses it (${rate} tps)`, async () => {
  const scene = standoffSceneOn({ ticksPerSecond: rate }, 7);
  try {
    await scene.pass(50);
    const budget = scene.driver.budgets.progress({ name: "quarry_progress", scope: "target:7", unit: "ticks",
      measure: () => 0, startedAt: 0, limit: 600, progress: "confirmed_target_damage", exhaustion: "fight owns its no-hit bound" });
    await scene.pass(700 * 1000 / rate);
    assert.equal(scene.active(), true, `guard at wall ${scene.clock.now()}, age ${scene.bot.time.age}`);
    budget[Symbol.dispose]();
    await scene.pass(640 * 1000 / rate);
    assert.equal(scene.active(), false, "a fight without a live quarry budget still has the watchdog backstop");
  } finally { await scene.close(); }
});

test("a wounded defender after its fight's limit picks evade, and target A is not fought again during stand-down", async () => {
  const scene = standoffScene(7);
  try {
    await scene.pass(32_000); // the 30 s window is 600 world ticks and one packet: 31 s in at 20 tps
    assert.equal(scene.active(), false);
    scene.combat.setHealth(11);
    await scene.pass(500);
    assert.ok(scene.recorded().some((outcome) => outcome.startsWith("evade ->")), `an evade ran: ${scene.recorded().join(", ")}`);
    assert.deepEqual(scene.engaged, [7], "the standoff is not fought again while it stands down");
    assert.match(scene.decision(), /"answered"/, "the fight stays excluded as answered");
  } finally {
    await scene.close();
  }
});

/** Runs a standoff for 100 s, giving `mark` at second 20, 40, 60, 80; true when the fight is never released. */
async function keptAlive(mark: (scene: ReturnType<typeof standoffScene>) => void, ...zombies: number[]) {
  const scene = standoffScene(...(zombies.length === 0 ? [7] : zombies));
  try {
    for (let second = 1; second <= 100; second++) {
      if (second % 20 === 0) mark(scene);
      await scene.pass(1_000);
      if (!scene.active()) return false;
    }
    return true;
  } finally {
    await scene.close();
  }
}

test("fight liveness credits hurt and threat deaths, but not blocked hits, pacing, shuttling or shelter holds", async () => {
  type Scene = ReturnType<typeof standoffScene>;
  const rows: { name: string; mark(scene: Scene): void; alive: boolean; targets?: number[] }[] = [
    { name: "shield_block", mark: scene => scene.bot._client.emit("entity_status", { entityId: 1, entityStatus: 29 }), alive: false },
    { name: "hurt", mark: scene => scene.combat.hurt(7, null, 1), alive: true },
    { name: "pacing", mark: scene => { const target = scene.bot.entities[7]!; target.position.x = target.position.x === 3 ? 1.5 : 3; }, alive: false },
    { name: "shuttling", mark: scene => {
      const x = scene.bot.entity.position.x === 0 ? 1 : 0;
      scene.bot.entity.position.x = x;
      scene.bot.entities[7]!.position.x = x + 3;
    }, alive: false },
    { name: "threat_dead", mark: scene => {
      const id = [11, 10, 9, 8].find(id => scene.bot.entities[id]?.isValid);
      if (id !== undefined) scene.combat.kill(id);
    }, alive: true, targets: [7, 8, 9, 10, 11] },
    { name: "enclosed", mark: scene => {
      for (const [key, block] of Object.entries(sealedCells())) scene.world.setCell(new Vec3(...(key.split(",").map(Number) as [number, number, number])), block);
    }, alive: false },
  ];
  for (const row of rows) assert.equal(await keptAlive(row.mark, ...(row.targets ?? [7])), row.alive, row.name);
});

test("the probes of a limited fight are off after it: no listener is left on the bot or its connection", async () => {
  const scene = standoffScene(7);
  try {
    const before = [scene.bot._client.listenerCount("entity_status"), scene.bot.listenerCount("entityDead"), scene.bot.listenerCount("entityHurt")];
    await scene.pass(32_000);
    assert.equal(scene.active(), false);
    assert.deepEqual([scene.bot._client.listenerCount("entity_status"), scene.bot.listenerCount("entityDead"), scene.bot.listenerCount("entityHurt")], before);
  } finally {
    await scene.close();
  }
});

// The stand-down counts world ticks (plan 2026-11-16-reflex-limits-ticks T3): 200 ticks, doubled by each further limit against the
// target, capped at 6 000 (the sixth would be 6 400); each ends at the packet of age R + ticks + 20, R the age read at its limit.
for (const { ticksPerSecond, msPerTick } of [{ ticksPerSecond: 20, msPerTick: 50 }, { ticksPerSecond: 10, msPerTick: 100 }])
test(`a second no_progress limit against the same target stands down 400 ticks, a third 800, capped at 6 000 (${ticksPerSecond} tps)`, async () => {
  const scene = standoffSceneOn({ ticksPerSecond }, 7);
  /** The clock moves in whole seconds (a packet every 1 or 2 s) with the body's physics off, to age `age`. */
  const waitUntilAge = async (age: number) => {
    scene.bot.physicsEnabled = false;
    while (scene.bot.time.age < age) await scene.clock.advance(1_000, 1_000);
    scene.bot.physicsEnabled = true;
  };
  try {
    await scene.pass(50);
    await scene.pass(600 * msPerTick - 1_050);
    assert.ok(scene.active(), "the 600-tick window is open a second short of it (old code: its 30 s wall ended it)");
    for (const ticks of [200, 400, 800, 1_600, 3_200, 6_000, 6_000]) {
      for (let ms = 0; scene.active() && ms <= 640 * msPerTick; ms += 50) await scene.pass(50); // 600 world ticks and one packet
      assert.equal(scene.active(), false);
      const claims = scene.engaged.length;
      const readAge = scene.bot.time.age;
      await waitUntilAge(readAge + ticks);
      await scene.pass(50);
      assert.equal(scene.engaged.length, claims, `no claim at age R + ${ticks}: one packet of margin`);
      await waitUntilAge(readAge + ticks + 20);
      await scene.pass(50);
      assert.equal(scene.engaged.length, claims + 1, `claims at the packet of age R + ${ticks + 20}`);
    }
  } finally { await scene.close(); }
});

test("another target is not stood down", async () => {
  const scene = standoffScene(7);
  try {
    await scene.pass(32_000);
    scene.entities.remove(7);
    scene.entities.spawn({ id: 8, ...hostile("zombie", 2) });
    await scene.pass(100);
    assert.deepEqual(scene.engaged, [7, 8]);
  } finally { await scene.close(); }
});

test("a creeper that exploded and is no longer observed ends the fight by the stand-down, not the reflex limit", async () => {
  for (const ending of ["normal", "stopped", "reappeared", "cancelled"] as const) {
  const clock = createFakeClock({ mode: "mocked" });
  using _installed = clock.install();
  const fixture = reflexFixture((id, signal) => new Promise(resolve => {
    signal.addEventListener("abort", () => resolve({ ...died(id), kind: "cancelled" }), { once: true });
  }), undefined, { clock, entities: { 7: hostile("creeper", 3) } });
  try {
    await fixture.clock.advance(100);
    assert.equal(fixture.runner.status().busy, true);
    fixture.combat.explode(fixture.bot.entities[7]!.position.clone());
    fixture.bot.physicsEnabled = ending === "normal";
    fixture.entities.remove(7);
    if (ending === "reappeared") fixture.entities.spawn({ id: 7, ...hostile("creeper", 3) });
    if (ending === "cancelled") await fixture.driver.cancel("hostile_reflex", new BodyAbort({ kind: "cancelled", by: "model" }, "Stop fighting."));
    // The wait is 200 world ticks and one packet (1 to 39 ticks late): at most 239 ticks = 11 950 ms at 20 tps, so 12 000 ms
    // of clock bound it (plan 2026-11-16-reflex-limits-ticks T5; its tick-exact cases: respond-missing-quarry.test.ts).
    if (ending === "reappeared") {
      await fixture.clock.advance(12_000); // past the wait with the quarry back: the verdict must not come
      assert.equal(fixture.runner.status().busy, true, "same-id reappearance cancels the missing-target verdict");
      fixture.entities.remove(7);
    }
    await advanceUntilIdle(fixture, 12_000);
    assert.equal(fixture.runner.status().busy, false);
    assert.deepEqual(fixture.recorded(), [ending === "cancelled" ? "fight -> cancelled" : "fight -> target_lost"]);
    assert.equal(fixture.driver.answered.snapshot().some(entry => entry.failure.kind === "reflex_limit"), false);
  } finally { await fixture.observer.close(); fixture.data.close(); }
  }
});

// A resumed request owes the cover an evade took (plan 2026-11-18-evade-resume-bound T7). The world: a wall at x 10 (z -6..8,
// three high) with a one-cell gap at z 3, a skeleton east of it at (22.5, 64, 0.5) (within the reflex's 16 blocks of the bot), and
// the bot in the gap's line of sight at (8.5, 64, 3.5). The gap throws a band of sight west of it; with the safe range at 20 the
// band ends at x 2.5 (past 20 blocks from the shooter), so a route that keeps cover from the south side of the band to the north
// side goes around its end.
const COVER_SHOOTER = 7;
const COVER_SAFE_RANGE = 20;
// The mocked compute clock never ends a search (`computeMs: 0`), so the cover walks cap their searches here. 16 is the smallest
// of the radii tried (8, 10, 12, 16, 20) at which every cover walk commits as many complete routes as unbounded (at 12 the
// 10 tps Enderman walk commits an incomplete one). Planted faults F1-F4 of plan 2026-12-06-survival-test-speed were run only
// at 16 and unbounded: the same tests red in both.
const COVER_SEARCH_RADIUS = 16;

/**
 * The stimulus is scripted: the shared fake has no skeleton AI, so the test aims the skeleton at the bot and sets its bow-draw
 * flag at each server tick, drawing only within 15 blocks. That range and the aim are **(unverified)** against the game: no
 * contract check measures a skeleton's tracking or draw range (asked of the master; part 2's Mine Labs scenarios show the real
 * skeleton). What the tests rely on is only that a skeleton that sees the bot within its reach is contact, as the reflex reads it.
 */
function coverWalk(ticksPerSecond: number, shooter: "skeleton" | "enderman" = "skeleton", engageAfterEvade = false) {
  /** Every route asked of navigation, with whether the cover admission would veto it for the evade, a free request or an engagement. */
  const navigateCalls: { activeResponse: string | null; admitted: boolean; engagedAdmitted: boolean }[] = [];
  let sawEvade = false;
  const fixture: ReflexFixture = reflexFixture(async () => assert.fail("a cover evade must not fight"), undefined, {
    clock: createFakeClock({ mode: "mocked" }), simulatePhysics: true, health: 11,
    server: { ticksPerSecond, startAge: 1_000 },
    stand: { position: new Vec3(8.5, 64, 3.5), groundY: 63 },
    entities: { [COVER_SHOOTER]: { name: shooter, kind: "Hostile mobs",
      // An angry Enderman is contact only within 8 blocks: it stands east of the wall, in sight through the gap.
      position: shooter === "skeleton" ? new Vec3(22.5, 64, 0.5) : new Vec3(14.5, 64, 3.5) } },
    navigationOn: (bot) => {
      const navigation = createNavigationRuntime(bot);
      return { ...navigation, navigate: (options) => {
        const active = fixture.observer.activeResponse();
        // A requested engagement (a fight the model asked for) holds the body once the evade is over: the reflex stands down for it.
        if (active === "evade") sawEvade = true;
        else if (engageAfterEvade && sawEvade) fixture.controller.activeEngagement = () => ({ kind: "mob", targetId: COVER_SHOOTER });
        navigateCalls.push({ activeResponse: fixture.observer.activeResponse(),
          admitted: fixture.observer.coverAdmission(() => false) === null,
          engagedAdmitted: fixture.observer.coverAdmission(() => true) === null });
        // A search that sets its own radius keeps it (the evade's 48); the cover tests cap the rest at COVER_SEARCH_RADIUS.
        const radius = options.searchLimits?.maximumRadius ?? COVER_SEARCH_RADIUS;
        return navigation.navigate({ ...options, searchLimits: { ...options.searchLimits, maximumRadius: radius } });
      } };
    },
  });
  for (let z = -6; z <= 8; z++) if (z !== 3) for (let y = 64; y <= 66; y++) fixture.world.setCell(new Vec3(10, y, z), "stone");
  if (shooter === "skeleton") fixture.bot.entities[COVER_SHOOTER]!.equipment[0] = itemOf(fixture.bot.registry, "bow");
  else Reflect.set(fixture.bot.entities[COVER_SHOOTER]!.metadata, fixture.bot.registry.entitiesByName.enderman!.metadataKeys!.indexOf("creepy"), true);
  routeAroundHostiles(fixture.bot, fixture.navigation, fixture.observer, fixture.controller);
  // A skeleton only counts as contact beyond 8 blocks while it draws its bow at the bot; it keeps aiming at wherever the bot stands.
  const aim = () => {
    const entity = fixture.bot.entities[COVER_SHOOTER];
    if (!entity) return;
    const eye = entity.position.offset(0, entity.height * 0.85, 0);
    const target = fixture.bot.entity.position.offset(0, fixture.bot.entity.height / 2, 0);
    entity.yaw = Math.atan2(-(target.x - eye.x), -(target.z - eye.z));
    Reflect.set(entity, "headYaw", entity.yaw);
    entity.pitch = Math.atan2(target.y - eye.y, Math.hypot(target.x - eye.x, target.z - eye.z));
    const flags = fixture.bot.registry.entitiesByName[shooter]!.metadataKeys!.indexOf("living_entity_flags");
    // A skeleton shoots at what it sees within 15 blocks (its attack goal's range); further off it does not draw.
    if (shooter === "skeleton") Reflect.set(entity.metadata, flags, entity.position.distanceTo(fixture.bot.entity.position) <= 15 ? 1 : 0);
  };
  aim();
  const stopAiming = fixture.server.onTick(aim);
  const events: NavigationEvent[] = [];
  const stopEvents = fixture.navigation.onEvent((event) => events.push(event));
  /** Server ticks the body stood in the shooter's sight within the safe range, while no response held it and an obligation stood. */
  const watching = { exposedTicks: 0, obligationsSeen: 0 };
  const stopWatching = fixture.server.onTick(() => {
    const owed = fixture.observer.coverObligations();
    watching.obligationsSeen = Math.max(watching.obligationsSeen, owed.length);
    const entity = fixture.bot.entities[COVER_SHOOTER];
    if (!owed.length || fixture.observer.activeResponse() !== null || !entity) return;
    const within = entity.position.distanceTo(fixture.bot.entity.position) <= COVER_SAFE_RANGE;
    if (within && positionExposed(fixture.bot.world, fixture.bot.entity, positionThreat(fixture.bot, entity))) watching.exposedTicks++;
  });
  const navigate = createNavigateAction(fixture.bot, fixture.navigation);
  return { ...fixture, events, watching, navigateCalls, navigate,
    /** The routes the request asked of navigation once an evade had interrupted it. */
    resumedCalls: () => navigateCalls.slice(Math.max(0, navigateCalls.findIndex((call) => call.activeResponse === "evade"))).filter((call) => call.activeResponse === null),
    /** The wall of the test, quickly: the settings the evade needs, the request, and the clock run until it ends. */
    async walk(goal: { x: number; y: number; z: number }, limitMs = 90_000, options: Partial<Pick<NavigateRequest, "dig" | "scaffold">> = {}) {
      await fixture.controller.policy.edit({ operation: "set", expected_revision: fixture.controller.policy.snapshot().revision,
        changes: { combat: { hide: "never", evade_safe_range: COVER_SAFE_RANGE } }, lifetime: { kind: "session" }, reason: "Exercise the cover obligation" });
      return fixture.clock.settle(fixture.runner.run(navigate, { ...goal, ...options }), limitMs);
    },
    async [Symbol.asyncDispose]() {
      stopAiming();
      stopWatching();
      stopEvents();
      fixture.runner.cancelActive("End cover walk test");
      await fixture.observer.close();
      // The fixture made the navigation runtime: it removes its own listeners and closes its world view.
      await fixture.navigation.close();
      fixture.data.close();
    } };
}

/** What the navigation events after `from` said: the refusal came at a step boundary, after a step of the resumed route completed. */
function refusedAfterAStep(events: readonly NavigationEvent[], from: number): boolean {
  const kinds = events.slice(from).map((event) => event.kind).filter((kind) => kind === "step_completed" || kind === "route_refused");
  return kinds.includes("step_completed") && kinds.indexOf("route_refused") > kinds.indexOf("step_completed");
}

const refusals = (events: readonly NavigationEvent[]) => events.filter((event) => event.kind === "route_refused");

/** Check a cell centre independently of the admission, including whether its sight rays were loaded. */
function coverSightAt(world: WorldView, cell: BlockPosition, shooter: EntityBody, size: Omit<EntityBody, "position">) {
  let loaded = [cell.y, cell.y + 1].every((y) => world.blockAt(cell.x, y, cell.z).kind === "loaded");
  const ray = worldViewRaycaster((x, y, z) => {
    const boxes = obstaclesOf(world.blockAt(x, y, z), x, z);
    if (boxes === null) loaded = false;
    return boxes;
  });
  const position = new Vec3(cell.x + 0.5, cell.y, cell.z + 0.5);
  const seen = shooterSeesBody(ray, shooter, { position, ...size });
  return { loaded, seen, distance: position.distanceTo(shooter.position) };
}

/** Judge the actual root and range-one endpoints using the live world at the first cover receipt. */
function coverEndpointPremise(fixture: ReturnType<typeof coverWalk>, goal: BlockPosition) {
  const { bot, navigation: { world } } = fixture;
  const entity = bot.entities[COVER_SHOOTER]!;
  const shooter = { position: entity.position, ...entityDimensions(bot, entity) };
  const size = entityDimensions(bot, bot.entity);
  const { x, y, z } = bot.entity.position.floored();
  const start = { x, y, z };
  const endpoints = cellsWithin(goal, 1)!.map((cell) => {
    const feet = world.blockAt(cell.x, cell.y, cell.z);
    return { cell, floor: feet.kind === "loaded" && feet.geometry.fullCube, ...coverSightAt(world, cell, shooter, size) };
  });
  return { start, root: coverSightAt(world, start, shooter, size), endpoints, eventIndex: fixture.events.length };
}

for (const ticksPerSecond of [20, 10]) {
  test(`a resumed navigate takes the covered detour after a cover evade (${ticksPerSecond} tps)`, async () => {
    await using fixture = coverWalk(ticksPerSecond);
    using _clock = fixture.clock.install();
    const output = await fixture.walk({ x: 8, y: 64, z: 7 });
    assert.equal(output.result.status, "succeeded", JSON.stringify(output.result));
    assert.deepEqual(fixture.recorded(), ["evade -> safe_separation"], "one evade: no step of the resumed route was in sight");
    assert.equal(fixture.watching.obligationsSeen, 1, "the evade left an obligation to the skeleton");
    assert.equal(fixture.watching.exposedTicks, 0, "every tick of the resumed walk was out of its sight");
    assert.equal(refusals(fixture.events).length, 0);
    assert.ok(Math.hypot(fixture.bot.entity.position.x - 8.5, fixture.bot.entity.position.z - 7.5) < 1.5, "the body reached the goal");
    // The evade's own route is never asked (control); the resumed request's routes are.
    const evade = fixture.navigateCalls.filter((call) => call.activeResponse === "evade");
    assert.ok(evade.length > 0 && evade.every((call) => call.admitted), "no admission while the evade holds the body");
    const resumed = fixture.resumedCalls();
    assert.ok(resumed.length > 0 && resumed.every((call) => !call.admitted), "the resumed request's routes are asked");
  });

  test(`a resumed navigate with no covered route returns COVER_ROUTE_REFUSED (${ticksPerSecond} tps)`, async () => {
    await using fixture = coverWalk(ticksPerSecond);
    using _clock = fixture.clock.install();
    // The goal is east of the wall, in the skeleton's sight: no route to it keeps cover.
    const output = await fixture.walk({ x: 12, y: 64, z: 3 });
    assert.equal(output.result.status, "failed", JSON.stringify(output.result));
    const error = "error" in output.result ? output.result.error : "";
    assert.match(error, /\[COVER_ROUTE_REFUSED\]/);
    assert.match(error, /skeleton#7/);
    assert.equal(refusals(fixture.events).length, 1);
    assert.equal(fixture.watching.exposedTicks, 0, "the refused route was never walked");
    // The next request is a new request: the obligation is not its own (O3), and it finishes.
    const next = await fixture.clock.settle(fixture.runner.run(fixture.navigate, { x: 8, y: 64, z: 2 }), 60_000);
    assert.equal(next.result.status, "succeeded", JSON.stringify(next.result));
    assert.equal(fixture.runner.status().busy, false);
    assert.equal(refusals(fixture.events).length, 1, "the new request was not refused");
    assert.deepEqual(fixture.observer.coverObligations(), [], "the old request's obligation is gone");
  });

  for (const change of ["a shooter moving into the route", "a wall removed"] as const)
    test(`${change} after commit refuses at the next step boundary (${ticksPerSecond} tps)`, async () => {
      await using fixture = coverWalk(ticksPerSecond);
      using _clock = fixture.clock.install();
      let changedAt = -1;
      const stop = fixture.navigation.onEvent((event) => {
        // The route resumed after the evade is the one that starts a step with the obligation in force.
        if (event.kind !== "step_started" || changedAt >= 0 || fixture.observer.coverObligations().length === 0) return;
        changedAt = fixture.events.length;
        // Three blocks west: the band of sight now reaches the detour's northward leg, which is inside the 20 blocks again.
        if (change === "a shooter moving into the route") fixture.bot.entities[COVER_SHOOTER]!.position.x = 19.5;
        // The wall's northern part goes: the goal's side is in sight, the arrival behind its southern part still is not.
        else for (let z = 4; z <= 8; z++) for (let y = 64; y <= 66; y++) fixture.world.setCell(new Vec3(10, y, z), "air");
      });
      const output = await fixture.walk({ x: 8, y: 64, z: 7 });
      stop();
      assert.ok(changedAt >= 0, "the world changed after a step began");
      assert.equal(output.result.status, "failed", JSON.stringify(output.result));
      assert.match("error" in output.result ? output.result.error : "", /\[COVER_ROUTE_REFUSED\].*skeleton#7/);
      assert.equal(refusals(fixture.events).length, 1);
      assert.ok(refusedAfterAStep(fixture.events, changedAt), "the refusal came at a step boundary after a step completed, not at the commit");
    });

  test(`a resumed navigate with every endpoint in sight is refused before its search (${ticksPerSecond} tps)`, async () => {
    await using fixture = coverWalk(ticksPerSecond);
    using _clock = fixture.clock.install();
    const goal = { x: 12, y: 64, z: 3 };
    const observed: ReturnType<typeof coverEndpointPremise>[] = [];
    const stop = fixture.driver.onTransition((event) => {
      if (event.kind !== "outcome" || event.reflex !== "hostile_reflex") return;
      const receipt = encounterReceipts(fixture.data).at(-1);
      if (receipt?.ends?.some((end: { id: number; basis: string }) => end.id === COVER_SHOOTER && end.basis === "cover"))
        observed.push(coverEndpointPremise(fixture, goal));
    });
    try {
      const output = await fixture.walk(goal, undefined, { dig: false, scaffold: false });
      assert.equal(observed.length, 1, "one cover receipt");
      const { start, root, endpoints, eventIndex } = observed[0]!;
      assert.deepEqual(start, { x: 8, y: 64, z: 2 }, "the resumed root is the lee cell");
      assert.ok(root.loaded && !root.seen && root.distance <= COVER_SAFE_RANGE, JSON.stringify(root));
      assert.equal(endpoints.length, 7);
      assert.ok(endpoints.every(({ floor, loaded, seen, distance }) => floor || (loaded && seen && distance <= COVER_SAFE_RANGE)),
        JSON.stringify(endpoints));

      const resumed = fixture.events.slice(eventIndex).filter((event) => event.kind === "run_started");
      assert.equal(resumed.length, 1);
      const events = fixture.events.filter((event) => event.runId === resumed[0]!.runId);
      assert.equal(events.filter((event) => event.kind === "search_started" || event.kind === "route_committed").length, 0);
      assert.equal(output.result.status, "failed", JSON.stringify(output.result));
      assert.match("error" in output.result ? output.result.error : "", /\[COVER_ROUTE_REFUSED\].*skeleton#7/);
      assert.equal(refusals(events).length, 1);
      assert.equal(refusals(events)[0]!.planId, null);
      assert.equal(fixture.watching.exposedTicks, 0);

      const eventCount = fixture.events.length;
      await fixture.clock.advance(2_001);
      assert.equal(fixture.events.length, eventCount, "the retired run's old compute bound cannot publish more events");

      const from = fixture.bot.entity.position.clone();
      const next = { x: 8, y: 64, z: -2 };
      assert.ok(from.floored().distanceTo(new Vec3(next.x, next.y, next.z)) > 1);
      const result = await fixture.walk(next, undefined, { dig: false, scaffold: false });
      assert.equal(result.result.status, "succeeded", JSON.stringify(result.result));
      assert.ok(fixture.bot.entity.position.distanceTo(from) > 1);
      assert.deepEqual(fixture.observer.coverObligations(), []);
    } finally {
      stop();
    }
  });

  test(`a requested engagement's approach is never refused (${ticksPerSecond} tps)`, async () => {
    await using fixture = coverWalk(ticksPerSecond, "skeleton", true);
    using _clock = fixture.clock.install();
    // The goal is in sight and the route there starts in cover, so the engagement must hold at a step boundary too (each
    // check waives only a shooter that sees its own start). No digging: this fixture's server answers no dig (2026-12-22).
    const output = await fixture.walk({ x: 12, y: 64, z: -4 }, undefined, { dig: false, scaffold: false });
    assert.doesNotMatch(JSON.stringify(output.result), /COVER_ROUTE_REFUSED/);
    assert.equal(output.result.status, "succeeded", JSON.stringify(output.result));
    assert.equal(refusals(fixture.events).length, 0);
    const resumed = fixture.resumedCalls();
    assert.ok(resumed.length > 0, "the request asked for a route after the evade");
    assert.ok(resumed.every((call) => call.engagedAdmitted && !call.admitted), "the same routes would be asked without the engagement");
    assert.ok(fixture.events.some((event) => event.kind === "route_committed" && event.plan.steps.length > 0), "a route was committed to the exposed goal");
  });

  test(`an Enderman creates no obligation (${ticksPerSecond} tps)`, async () => {
    await using fixture = coverWalk(ticksPerSecond, "enderman");
    using _clock = fixture.clock.install();
    await fixture.walk({ x: 8, y: 64, z: 7 }, 30_000);
    assert.ok(fixture.recorded().length >= 1, "the Enderman was answered: an evade happened");
    assert.equal(fixture.watching.obligationsSeen, 0, "an Enderman is no shooter: no cover is owed from it");
  });
}

/**
 * The finalize of an evade that separated behind cover from a shooter, given to `recordCoverObligations` as the response
 * captured its request and life when it began. The settlement is the one fact built by hand (a response's evidence is
 * large and its other fields are not read here); the request, the reflex's runner and the skeleton are the fixture's own.
 */
async function coverFinalize(ticksPerSecond: number, species: "skeleton" | "zombie" = "skeleton") {
  const fixture = reflexFixture(async () => assert.fail("no fight"), undefined, { clock: createFakeClock({ mode: "mocked" }),
    server: { ticksPerSecond }, entities: { 7: hostile(species, 20) } });
  if (species === "skeleton") fixture.bot.entities[7]!.equipment[0] = itemOf(fixture.bot.registry, "bow");
  const hold = defineAction({ name: "navigate", description: "Hold the request", inputSchema: z.strictObject({}),
    resultSchema: actionResultSchema({}), parse: () => ({}), formatResult: (result) => result.status,
    execution: { kind: "resumable_task" }, begin: () => async ({ signal }) => {
      await new Promise<void>((resolve) => signal!.addEventListener("abort", () => resolve(), { once: true }));
      return { status: "cancelled" as const, error: "held" };
    } });
  const pending = fixture.runner.run(hold, {});
  await flush();
  const request = fixture.runner.request()!;
  const policy = fixture.controller.policy;
  const scene: HostileScene = { ...fixture, policy, activeResponse: null, chains: new ThreatChains(), stalls: new RequestStalls(),
    covers: new CoverObligations(), encounterThreats: new Set(), transition: (settled) => { void settled; }, context: fixture.observer.threats };
  const settlement = { kind: "completed", response: "evade", chain: null, stall: null, evidence: {}, physical: { response: "evade",
    result: { kind: "separated" }, ends: [{ id: 7, name: "skeleton", basis: "cover" }] } } as unknown as HostileSettlement;
  const capture = { request, generation: scene.chains.generation, safeRange: 36 };
  return { fixture, scene, settlement, capture, request,
    /** What the store holds for the request and life the response captured, read without the empties `current` does for others. */
    held: () => scene.covers.current(request.id, capture.generation, fixture.bot, new Set()),
    async [Symbol.asyncDispose]() {
      fixture.runner.cancelActive("End finalize test");
      await fixture.clock.settle(pending, 1_000);
      await fixture.observer.close();
      fixture.data.close();
    } };
}

for (const ticksPerSecond of [20, 10]) {
  test(`a finalize of a separated cover evade from a shooter creates the obligation (${ticksPerSecond} tps)`, async () => {
    await using scenario = await coverFinalize(ticksPerSecond);
    using _clock = scenario.fixture.clock.install();
    recordCoverObligations(scenario.scene, scenario.capture, scenario.settlement);
    assert.deepEqual(scenario.held().map((owed) => [owed.threatId, owed.requestId, owed.safeRange]), [[7, scenario.request.id, 36]]);
  });

  test(`a late finalize from a retired life creates no obligation (${ticksPerSecond} tps)`, async () => {
    await using scenario = await coverFinalize(ticksPerSecond);
    using _clock = scenario.fixture.clock.install();
    // Death and dimension changes both retire this generation (`watchHostilePolicy`).
    scenario.scene.chains.clear();
    recordCoverObligations(scenario.scene, scenario.capture, scenario.settlement);
    assert.deepEqual(scenario.held(), [], "the old life's settlement, otherwise eligible, left nothing for its own life or request");
  });

  test(`a finalize captured for another request creates no obligation (${ticksPerSecond} tps)`, async () => {
    await using scenario = await coverFinalize(ticksPerSecond);
    using _clock = scenario.fixture.clock.install();
    const other = { ...scenario.capture, request: { ...scenario.request, id: "another-request" } };
    recordCoverObligations(scenario.scene, other, scenario.settlement);
    assert.deepEqual(scenario.held(), []);
    assert.deepEqual(scenario.scene.covers.current("another-request", scenario.capture.generation, scenario.fixture.bot, new Set()), []);
  });

  test(`a finalize for a melee threat creates no obligation (${ticksPerSecond} tps)`, async () => {
    await using scenario = await coverFinalize(ticksPerSecond, "zombie");
    using _clock = scenario.fixture.clock.install();
    recordCoverObligations(scenario.scene, scenario.capture, scenario.settlement);
    assert.deepEqual(scenario.held(), [], "a cover end from a zombie is no obligation: only a direct shooter's sight is owed");
  });
}

// A reflex fight that continues a request whose own goal is met ends at its next decision, once per request (plan 2026-11-18-scenario-reds-part3-a4 T18j).
// Under the driver's 600-tick no-progress limit (`COMBAT_LIMITS.noProgressTicks`): the fake fight makes no attack to count as progress.
const GOAL_FIGHT_TICKS = 400;
const GOAL_READ_TICKS = 20;
const GOAL_RESUME_TICKS = 5;

interface GoalFight { readonly targetId: number; readonly from: number; readonly to: number; readonly ended: "target_lost" | "died" | "cancelled" }
/**
 * A reflex whose fights poll their request's goal: every 20 world ticks the fight reads `satisfied` and ends
 * `target_lost` when it is true, else `died` (the target removed) after 2,000 ticks. The running `navigate` publishes
 * `met.value` as its `goalMet` (absent when undefined); its first run waits for the reflex to take the body, a resumed run
 * waits 5 world ticks and succeeds. `metAfterTicks` makes the goal true that many world ticks into the first fight;
 * `onFightStart` runs as each fight begins (what another source does meanwhile).
 */
function goalReflex(rate: number, entities: Record<number, FakeEntitySpec>, metAfterTicks?: number, onFightStart?: (fight: number) => void) {
  const fights: GoalFight[] = [];
  const met: { value: boolean | undefined } = { value: false };
  const fixture: ReflexFixture = reflexFixture(async (targetId, signal, _movement, options) => {
    const from = fixture.bot.time.age;
    onFightStart?.(fights.length);
    const end = (ended: GoalFight["ended"]) => void fights.push({ targetId, from, to: fixture.bot.time.age, ended });
    if (fights.length === 0 && metAfterTicks !== undefined) void fixture.clock.sleep(metAfterTicks * 1_000 / rate).then(() => { met.value = true; });
    for (;;) {
      await fixture.clock.sleep(GOAL_READ_TICKS * 1_000 / rate);
      if (signal.aborted) { end("cancelled"); return { ...died(targetId), kind: "cancelled" }; }
      if (options?.satisfied?.()) { end("target_lost"); return { ...died(targetId), kind: "goal_met" }; }
      if (fixture.bot.time.age - from >= GOAL_FIGHT_TICKS) {
        fixture.entities.remove(targetId);
        end("died");
        return died(targetId);
      }
    }
  }, undefined, { clock: createFakeClock({ mode: "mocked" }), simulatePhysics: true, server: { ticksPerSecond: rate, startAge: 1_000 },
    stand: { position: new Vec3(0, 64, 0), groundY: 63 }, entities,
    // The shield a hostile-mob hunt's admission asks for (plan 2026-11-18-scenario-reds-part2-a6 T13q).
    // And a cap block: the hide's shell closes on this stone, so the reflex's answers are the ones this suite measured (P4-26 part 3).
    carried: { diamond_sword: 1, shield: 1, cobblestone: 1 } });
  const input = z.object({});
  let attempts = 0;
  const action = defineAction({ name: "navigate", description: "A journey that publishes whether its goal is met", inputSchema: input,
    resultSchema: actionResultSchema({}), formatResult: (result) => result.status, parse: (value: unknown) => input.parse(value),
    execution: { kind: "resumable_task" }, begin: (_request, _lifetime, observe) => {
      observe(() => ({ baseline: null, checkpoint: null, ...(met.value === undefined ? {} : { goalMet: met.value }),
        completion: { kind: "current", observed: false, owes: "reach the destination" } }));
      return async ({ signal }) => {
        const preempted = new Promise<void>((resolve) => signal!.addEventListener("abort", () => resolve(), { once: true }));
        if (++attempts > 1) await Promise.race([fixture.clock.sleep(GOAL_RESUME_TICKS * 1_000 / rate), preempted]);
        else await preempted;
        return signal!.aborted ? { status: "cancelled" as const, error: "interrupted" } : { status: "succeeded" as const };
      };
    } });
  return { fixture, fights, met, action, run: () => fixture.clock.settle(fixture.runner.run(action, {}), 2 * GOAL_FIGHT_TICKS * 1_000 / rate),
    async [Symbol.asyncDispose]() { await fixture.observer.close(); fixture.data.close(); } };
}

for (const rate of [20, 10]) test(`a reflex fight released by its met request is followed by one that runs to its end, then the request settles (${rate} tps)`, async () => {
  await using journey = goalReflex(rate, { 8: hostile("zombie", 1.5) });
  const { fixture, fights } = journey;
  using _clock = fixture.clock.install();
  const added = listenersAddedSince(fixture.bot);
  journey.met.value = true;
  const finished = await journey.run();
  assert.equal(finished.result.status, "succeeded");
  assert.deepEqual(fights.map((fight) => [fight.targetId, fight.ended, fight.to - fight.from]),
    [[8, "target_lost", GOAL_READ_TICKS], [8, "died", GOAL_FIGHT_TICKS]], "one release, then the same target fought to its end: no claim loop");
  assert.equal(encounterReceipts(fixture.data)[0].released, "goal_met");
  assert.equal(encounterReceipts(fixture.data)[0].outcome, "target_lost");
  assert.deepEqual(fixture.driver.answered.snapshot(), [], "the released fight left no remembered failure for its target");
  for (const event of ["physicsTick", "time", "entityGone", "death"]) assert.equal(added(event), 0, event);
});

for (const rate of [20, 10]) test(`a target out of reach that a met request released is fought again, not evaded (${rate} tps)`, async () => {
  await using journey = goalReflex(rate, { 8: hostile("blaze", 8) }, 300);
  const { fixture, fights } = journey;
  using _clock = fixture.clock.install();
  const added = listenersAddedSince(fixture.bot);
  const start = fixture.bot.entity.position.clone();
  const finished = await journey.run();
  assert.equal(finished.result.status, "succeeded");
  const [released, next] = fights;
  assert.deepEqual([released?.ended, next?.ended, next?.targetId], ["target_lost", "died", 8], JSON.stringify(fights));
  assert.ok(released!.to - released!.from >= 300 && released!.to - released!.from <= 300 + GOAL_READ_TICKS, "released at the first read at or after 300 ticks");
  assert.deepEqual(recordedEncounters(fixture.data), ["fight -> target_lost", "fight -> target_died"], "no evade between the two fights");
  assert.deepEqual(fixture.driver.answered.snapshot(), [], "no answered entry for the target: no `evade(unreachable)` followed");
  assert.deepEqual(fixture.bot.entity.position, start, "the release moved the body nowhere");
  for (const event of ["physicsTick", "time", "entityGone", "death"]) assert.equal(added(event), 0, event);
});

/** The real `collect_mob_drop` for one blaze rod on the journey's reflex; its pursuit waits for the abort, and a rod is carried as the first fight begins. */
function goalHunt(rate: number, entities: Record<number, FakeEntitySpec>, onFightStart?: (fight: number) => void) {
  let fixtureRef: ReflexFixture | undefined;
  const carryRod = () => {
    const { bot, inventory } = fixtureRef!;
    setCarriedCount(inventory, bot.registry, bot.registry.itemsByName.blaze_rod!.id, 1);
  };
  const journey = goalReflex(rate, entities, undefined, (fight) => { if (fight === 0) carryRod(); onFightStart?.(fight); });
  const { fixture } = journey;
  fixtureRef = fixture;
  const action = createCollectMobDropAction(fixture.bot, fixture.navigation, fixture.controller, createDiscardedItems(), {
    ...huntDependencies(fixture.bot, { count: 0 }, []),
    pursue: async (pursuit) => {
      await new Promise<void>((resolve) => pursuit.signal!.addEventListener("abort", () => resolve(), { once: true }));
      return { status: "stopped", reason: "interrupted by the reflex" };
    },
  });
  const request = { mob_name: "blaze", drop_name: "blaze_rod", count: 1 };
  /** The hunt's result and the world age it settled at. */
  const hunt = () => fixture.clock.settle(fixture.runner.run(action, request).then((result) => ({ result, age: fixture.bot.time.age })),
    2 * GOAL_FIGHT_TICKS * 1_000 / rate);
  return { ...journey, hunt };
}

for (const rate of [20, 10]) test(`a hunt whose count is carried during a reflex fight settles at the fight's release, and the next navigate finishes (${rate} tps)`, async () => {
  await using journey = goalHunt(rate, { 8: hostile("blaze", 8) });
  const { fixture, fights } = journey;
  using _clock = fixture.clock.install();
  const added = listenersAddedSince(fixture.bot);
  const { result, age } = await journey.hunt();
  assert.deepEqual([result.result.status, result.result.status === "succeeded" ? result.result.termination : null], ["succeeded", "quantity_collected"], JSON.stringify(result));
  assert.deepEqual(fights.map((fight) => [fight.targetId, fight.ended, fight.to - fight.from]), [[8, "target_lost", GOAL_READ_TICKS]]);
  assert.equal(age, fights[0]!.to, "the hunt settled at the age the fight was released");
  assert.deepEqual(fixture.controller.policy.quarry, [], "the hunt's quarry declaration ended with it");
  assert.deepEqual(fixture.driver.answered.snapshot(), []);
  const navigations = { count: 0 };
  const next = await fixture.clock.settle(fixture.runner.run(walkRequest(fixture.navigation, navigations, "navigate"), {}), 2 * GOAL_FIGHT_TICKS * 1_000 / rate);
  assert.equal(next.result.status, "succeeded");
  assert.equal(navigations.count, 1);
  for (const event of ["physicsTick", "time", "entityGone", "death"]) assert.equal(added(event), 0, event);
});

for (const rate of [20, 10]) test(`blazes entering contact after a hunt's release meet the reflex alone, which releases nothing more (${rate} tps)`, async () => {
  const spawned: Record<number, number> = {};
  const blaze = (id: number) => ({ id, ...hostile("blaze", 8) });
  await using journey = goalHunt(rate, { 8: hostile("blaze", 8) }, (fight) => {
    if (fight !== 0) return;
    for (const [id, afterTicks] of [[9, 100], [10, 200]] as const)
      void journey.fixture.clock.sleep(afterTicks * 1_000 / rate).then(() => { spawned[id] = journey.fixture.bot.time.age; journey.fixture.entities.spawn(blaze(id)); });
  });
  const { fixture, fights } = journey;
  using _clock = fixture.clock.install();
  const added = listenersAddedSince(fixture.bot);
  const { result, age } = await journey.hunt();
  assert.equal(result.result.status, "succeeded");
  assert.ok(age < 1_000 + 100 + GOAL_READ_TICKS, `the hunt settled at ${age}, before blaze #9 entered`);
  await fixture.clock.advance(3 * GOAL_FIGHT_TICKS * 1_000 / rate, 1_000);
  assert.ok(spawned[9]! > age && Object.keys(spawned).length === 2, `both blazes entered after the hunt settled at ${age}: ${JSON.stringify(spawned)}`);
  assert.deepEqual(fights.map((fight) => [fight.targetId, fight.ended]), [[8, "target_lost"], [8, "died"]],
    "the released target is fought to its end once no request is behind it");
  // Measured (plan T18j said #9 and #10 fight to `died`): with no quarry declared the reflex answers them with other responses.
  assert.deepEqual(recordedEncounters(fixture.data).slice(0, 2), ["fight -> target_lost", "fight -> target_died"]);
  const releases = encounterReceipts(fixture.data).map((receipt) => receipt.released);
  assert.ok(releases.length > 2, `the reflex answered #9 and #10 too: ${releases.length} responses`);
  assert.deepEqual(releases, ["goal_met", ...releases.slice(1).map(() => undefined)], "one goal-met release; no request is behind the later responses");
  for (const event of ["physicsTick", "time", "entityGone", "death"]) assert.equal(added(event), 0, event);
});

// A reflex fight that continues a stalled request ends at its next decision after the limit (plan 2026-11-18-scenario-reds-part3-a4 T18l).
const STALL_FIGHT_CEILING_TICKS = 4_000;
const STALL_PROGRESS_EVERY_TICKS = 300;
const STALL_TARGET_ID = 8;

/**
 * A reflex on a `navigate` that publishes a distance it never closes: its first fight completes at once (its target,
 * the nearest, is removed), its second polls `satisfied` every 20 world ticks up to 4,000 ticks (the target attacked every 300 ticks, so
 * the driver's no-progress limit stays out of it), the later ones end after 400 ticks with the target removed.
 */
function stallReflex(rate: number, target: FakeEntitySpec) {
  const fights: GoalFight[] = [];
  /** Each fight as it begins: its target, and the request it continues (null: none). */
  const starts: { readonly targetId: number; readonly request: string | null }[] = [];
  const fixture: ReflexFixture = reflexFixture(async (targetId, signal, _movement, options) => {
    const from = fixture.bot.time.age;
    starts.push({ targetId, request: fixture.runner.request()?.id ?? null });
    const end = (ended: GoalFight["ended"]) => void fights.push({ targetId, from, to: fixture.bot.time.age, ended });
    if (fights.length === 0) { // the mob that began the journey's hostile responses dies as the one that stalls it arrives
      fixture.entities.remove(targetId);
      fixture.entities.spawn({ id: STALL_TARGET_ID, ...target });
      end("died");
      return died(targetId);
    }
    const ceiling = fights.length === 1 ? STALL_FIGHT_CEILING_TICKS : GOAL_FIGHT_TICKS;
    for (let marked = 0; ; ) {
      await fixture.clock.sleep(GOAL_READ_TICKS * 1_000 / rate);
      const elapsed = fixture.bot.time.age - from;
      if (signal.aborted) { end("cancelled"); return { ...died(targetId), kind: "cancelled" }; }
      if (options?.satisfied?.()) { end("target_lost"); return { ...died(targetId), kind: "goal_met" }; }
      if (elapsed >= ceiling) { fixture.entities.remove(targetId); end("died"); return died(targetId); }
      if (elapsed >= (marked + 1) * STALL_PROGRESS_EVERY_TICKS) { marked++; fixture.combat.hurt(targetId, null, 1); }
    }
  }, undefined, { clock: createFakeClock({ mode: "mocked" }), server: { ticksPerSecond: rate, startAge: 1_000 },
    stand: { position: new Vec3(0, 64, 0), groundY: 63 }, entities: { 7: hostile("zombie", 1) }, carried: { diamond_sword: 1, shield: 1 } });
  const input = z.object({});
  const action = defineAction({ name: "navigate", description: "A journey that never gets closer", inputSchema: input,
    resultSchema: actionResultSchema({}), formatResult: (result) => result.status, parse: (value: unknown) => input.parse(value),
    execution: { kind: "resumable_task" }, begin: (_request, _lifetime, observe) => {
      observe(() => ({ baseline: null, checkpoint: null, objective: { remaining: 100, tolerance: 1 },
        completion: { kind: "current", observed: false, owes: "reach the destination" } }));
      return async ({ signal }) => {
        await new Promise<void>((resolve) => signal!.addEventListener("abort", () => resolve(), { once: true }));
        return signal!.aborted ? { status: "cancelled" as const, error: "interrupted" } : { status: "succeeded" as const };
      };
    } });
  return { fixture, fights, starts, action,
    run: () => fixture.clock.settle(fixture.runner.run(action, {}), 2 * STALL_FIGHT_CEILING_TICKS * 1_000 / rate),
    /** A fight still running (a failed assertion leaves one) ends on the clock before the reflex closes. */
    async [Symbol.asyncDispose]() {
      await fixture.clock.advance(STALL_FIGHT_CEILING_TICKS * 1_000 / rate, 1_000);
      await fixture.observer.close();
      fixture.data.close();
    } };
}

for (const rate of [20, 10]) for (const [where, target] of [["in reach", hostile("zombie", 1.5)], ["out of reach", hostile("blaze", 8)]] as const)
test(`a navigate returned stalled inside its second reflex fight leaves the reflex fighting the same ${where} target, and the next navigate finishes (${rate} tps)`, async () => {
  await using journey = stallReflex(rate, target);
  const { fixture, fights, starts } = journey;
  using _clock = fixture.clock.install();
  const added = listenersAddedSince(fixture.bot);
  const start = fixture.bot.entity.position.clone();
  const returned = await journey.run();
  const [, second] = fights;
  // The window, the text and the settlement of the stall return: hostile-respond.test.ts, one layer down.
  assert.deepEqual([returned.result.status, fights[0]?.targetId, second?.targetId, second?.ended], ["cancelled", 7, 8, "target_lost"], JSON.stringify([fights, returned.result, recordedEncounters(fixture.data)]));
  assert.ok(second!.to - second!.from < STALL_FIGHT_CEILING_TICKS, "the second fight ended before its own end");
  assert.match(returned.result.status === "cancelled" ? returned.result.error : "", /\[HOSTILE_STALLED\] 2 hostile responses/);
  assert.equal(returned.request?.state.kind, "returned");
  assert.equal(encounterReceipts(fixture.data)[1].released, "stalled");
  // The next decision on the same target is the one after any fight: a fight claim, with no request behind it.
  await fixture.clock.advance(3 * GOAL_READ_TICKS * 1_000 / rate, 1_000);
  assert.deepEqual([starts[2]?.targetId, starts[2]?.request, fixture.runner.request()], [8, null, null], JSON.stringify(starts));
  assert.deepEqual(fixture.driver.answered.snapshot(), [], "no remembered failure, so no evade of an out-of-reach target either");
  assert.deepEqual(fixture.bot.entity.position, start, "the return moved the body nowhere");
  const navigations = { count: 0 };
  // A model that calls an action at once finds the third claim holding the body: the answer is the claim's, never a second stall return.
  const during = await fixture.clock.settle(fixture.runner.run(walkRequest(fixture.navigation, navigations, "navigate"), {}), 1_000);
  assert.deepEqual([during.result.status, navigations.count], ["failed", 0]);
  assert.match(during.result.status === "failed" ? during.result.error : "", /^\[ACTION_BUSY\] hostile_reflex has been running since .*; no new action started\.$/);
  assert.equal(fixture.runner.request(), null, "the refused action left no request behind");
  await fixture.clock.advance(GOAL_FIGHT_TICKS * 1_000 / rate, 1_000);
  assert.deepEqual(fights.map((fight) => [fight.targetId, fight.ended]), [[7, "died"], [8, "target_lost"], [8, "died"]], "the third fight, with no request behind it, ran to its end");
  const next = await fixture.clock.settle(fixture.runner.run(walkRequest(fixture.navigation, navigations, "navigate"), {}), 2 * GOAL_FIGHT_TICKS * 1_000 / rate);
  assert.deepEqual([next.result.status, navigations.count], ["succeeded", 1], JSON.stringify(next.result));
  for (const event of ["physicsTick", "time", "entityGone", "death"]) assert.equal(added(event), 0, event);
});

// The durable receipt names the revision its response was admitted under, read back from the survival_outcome stream (plan 2026-11-08-p4-06d 2d0).
for (const ticksPerSecond of [20, 10]) test(`the encounter receipt on the stream names the policy revision its response was admitted under (${ticksPerSecond} tps)`, async () => {
  await using fixture = occupiedHideJourney(ticksPerSecond, "fight");
  using _clock = fixture.clock.install();
  await fixture.controller.policy.edit({ operation: "set", expected_revision: fixture.controller.policy.snapshot().revision,
    changes: { navigation: { hostile_avoidance_multiplier: 2 } }, lifetime: { kind: "session" }, reason: "Move the revision before the response" });
  const admitted = fixture.controller.policy.snapshot().revision;
  const output = await fixture.clock.settle(fixture.runner.run(fixture.action, {}), 15_000);
  const receipts = encounterReceipts(fixture.data);
  assert.equal(receipts.length, 1, JSON.stringify(output.result));
  assert.equal(receipts[0]!.policyRevision, admitted);
});

// A stance change cancels the live fight through the policy watcher: its receipt keeps the revision it was admitted under, and the next fight records the new one (plan 2026-11-08-p4-06d 2d0).
for (const ticksPerSecond of [20, 10]) test(`a stance change cancels a live fight; its receipt keeps the admitted revision and the next fight names the new one (${ticksPerSecond} tps)`, async () => {
  const stance: { first: boolean; edit: (() => Promise<unknown>) | null } = { first: true, edit: null };
  await using fixture = occupiedHideJourney(ticksPerSecond, "fight", { engage: async (id, signal) => {
    if (!stance.first) return died(id);
    stance.first = false;
    // The edit's watcher cancels this fight, and the cancel waits for it to return: both are awaited together.
    const aborted = new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
    // The edit is fired, not awaited: its watcher cancels this fight and waits for it to return (a wait here deadlocks).
    stance.edit!().catch(() => undefined);
    await aborted;
    return died(id);
  } });
  using _clock = fixture.clock.install();
  const added = listenersAddedSince(fixture.bot);
  stance.edit = () => fixture.controller.policy.edit({ operation: "set", expected_revision: fixture.controller.policy.snapshot().revision,
    changes: { combat: { melee: false } }, lifetime: { kind: "session" }, reason: "Stance change during the fight" });
  const admitted = fixture.controller.policy.snapshot().revision;
  const first = await fixture.clock.settle(fixture.runner.run(fixture.action, {}), 15_000);
  const changed = fixture.controller.policy.snapshot().revision;
  assert.notEqual(changed, admitted, "the stance edit moved the revision");
  const cancelled = encounterReceipts(fixture.data);
  assert.equal(cancelled.length, 1, JSON.stringify(first.result));
  assert.equal(cancelled[0]!.policyRevision, admitted, "the cancelled fight keeps the revision it was admitted under");
  // T6: past the old deadline the cancelled fight writes nothing more: the live reflex may answer the blaze again, but
  // only under the revision current after the edit, never under the admitted one.
  await fixture.clock.advance(2 * GOAL_FIGHT_TICKS * 1_000 / ticksPerSecond, 1_000);
  const after = encounterReceipts(fixture.data);
  assert.equal(after.filter((receipt) => receipt.policyRevision === admitted).length, 1, "no second receipt under the admitted revision");
  for (const receipt of after.slice(1)) assert.equal(receipt.policyRevision, changed, "a later response names the revision then current");
  for (const event of ["physicsTick", "time", "entityGone"]) assert.equal(added(event), 0, event);
});

/** The reflex beside the marked player Kevin (id 7, 2 blocks off), the targets it engaged and the evidence of its claims. */
function besideMarkedPlayer(ticksPerSecond: number) {
  const clock = createFakeClock({ mode: "mocked" });
  const installed = clock.install();
  const engaged: number[] = [];
  const foes = new FoeMarks();
  foes.mark("Kevin");
  const fixture = reflexFixture(
    async (targetId) => { engaged.push(targetId); return died(targetId); },
    undefined,
    { clock, server: { ticksPerSecond }, foes, entities: { 7: { name: "player", username: "Kevin", position: new Vec3(2, 64, 0) } } },
  );
  const claims: string[] = [];
  const dangers: { id: number; confirmedAttacker: boolean }[][] = [];
  fixture.driver.onTransition((event) => {
    if (event.kind === "claim") claims.push(JSON.stringify(event.evidence));
    if (event.kind === "danger") dangers.push((event.evidence as { danger: { threats?: { id: number; confirmedAttacker: boolean }[] } | null }).danger?.threats ?? []);
  });
  const close = async () => {
    try { await fixture.observer[Symbol.asyncDispose](); }
    finally { fixture.data.close(); installed[Symbol.dispose](); }
  };
  return { ...fixture, engaged, claims, dangers, close };
}

// The 400 silent server ticks and the answered hit are one case: a reflex that cannot sense at all would pass the silence alone.
for (const rate of [20, 10]) test(`a marked player starts no reflex for 400 server ticks, and their hit is answered by one (${rate} tps)`, async () => {
  const scene = besideMarkedPlayer(rate);
  try {
    const age = scene.bot.time.age;
    await scene.clock.advance((400 * 1000) / rate + 50);
    assert.ok(scene.bot.time.age - age >= 400, `${scene.bot.time.age - age} server ticks of world age`);
    assert.deepEqual([scene.claims, scene.engaged, scene.recorded()], [[], [], []], "a mark alone starts nothing");
    scene.combat.hurtBot(2, 7, undefined, "player_attack");
    await scene.clock.advance(500);
    assert.match(scene.claims[0] ?? "", /"response":"fight"/, "claimed");
    assert.ok(scene.dangers.flat().some((threat) => threat.id === 7 && threat.confirmedAttacker), "with their entity among the threats");
    assert.equal(scene.engaged[0], 7, "and fought back");
  } finally { await scene.close(); }
});

/** Server ticks each flight of a hunt lasts: ten of them outlast the tick limit, so only the evades can end the hunt. */
const HUNT_FLIGHT_TICKS = 200;

for (const rate of [20, 10]) test(`a navigate flight with an evades-only objective (a stand-in for a hunt's flight) returns HOSTILE_STALLED after ${STALL_EVADES} evades, past the tick limit, and the next action runs (${rate} tps)`, async () => {
  const route: { done: (() => void) | null } = { done: null };
  let attempts = 0;
  const fixture = reflexFixture(async () => assert.fail("the hunt's flights must not fight"), async () => {
    await new Promise<void>((resolve) => { route.done = resolve; });
    route.done = null;
    fixture.bot.entities[7]!.position.x = 100;
    return { status: "completed", elapsedMs: 0 };
  }, { clock: createFakeClock({ mode: "mocked" }), server: { ticksPerSecond: rate, startAge: 1_000 },
    entities: { 7: hostile("zombie", 100) }, health: 11 });
  const input = z.strictObject({});
  // The hunt's objective shape: no distance to close, a count of work owed that only the flight limit bounds.
  const hunt = defineAction({ name: "navigate", description: "A hunt whose zombie is fled each time", inputSchema: input,
    resultSchema: actionResultSchema({}), parse: (value) => input.parse(value), formatResult: (result) => result.status,
    execution: { kind: "resumable_task" }, begin: (_request, _lifetime, observe) => {
      observe(() => ({ baseline: null, checkpoint: null, objective: { remaining: 0, tolerance: 1, evadesOnly: true },
        completion: { kind: "current", observed: false, owes: "kill the zombie" } }));
      return async ({ signal }) => {
        attempts++;
        await new Promise<void>((resolve) => signal!.addEventListener("abort", () => resolve(), { once: true }));
        signal!.throwIfAborted();
        return { status: "succeeded" as const };
      };
    } });
  try {
    using _clock = fixture.clock.install();
    await fixture.controller.policy.edit({ operation: "set", expected_revision: fixture.controller.policy.snapshot().revision,
      changes: { combat: { hide: "never" } }, lifetime: { kind: "session" }, reason: "Exercise a hunt's flights" });
    const pending = fixture.runner.run(hunt, {});
    const state = watch(pending);
    await flush();
    for (let flight = 1; flight <= STALL_EVADES; flight++) {
      fixture.bot.entities[7]!.position.x = 5;
      await fixture.clock.advance((HUNT_FLIGHT_TICKS * 1_000) / rate, 1_000);
      assert.equal(fixture.observer.activeResponse(), "evade");
      assert.ok(route.done, "the flight entered navigation");
      route.done();
      assert.ok(await until(() => fixture.recorded().length === flight));
      await flush();
      if (flight < STALL_EVADES) assert.equal(state.over, false, `flight ${flight} does not end the hunt`);
    }
    assert.equal(attempts, STALL_EVADES, "the tenth flight returns the hunt instead of one more resume");
    assert.equal(state.over, true, "the tenth flight returns the hunt");
    const output = await pending;
    assert.equal(output.result.status, "cancelled");
    const error = output.result.status === "cancelled" ? output.result.error : "";
    assert.match(error, /\[HOSTILE_STALLED\].*zombie#7/);
    assert.match(error, new RegExp(`\\(${STALL_EVADES} evades\\)`), "the evade limit, not the tick rule, returned it");
    assert.ok(fixture.bot.time.age - 1_000 > STALL_TICKS, `the flights ran past the ${STALL_TICKS}-tick limit: world age ${fixture.bot.time.age}`);
    assert.equal(fixture.runner.status().busy, false, "the stalled hunt released the body");
    fixture.entities.remove(7);
    const next = defineAction({ name: "navigate", description: "The next action", inputSchema: z.strictObject({}),
      resultSchema: actionResultSchema({}), parse: () => ({}), formatResult: (result) => result.status,
      execution: { kind: "resumable_task" }, begin: () => async () => ({ status: "succeeded" as const }) });
    assert.equal((await fixture.clock.settle(fixture.runner.run(next, {}), 1_000)).result.status, "succeeded");
  } finally {
    fixture.runner.cancelActive("End hunt flight test");
    route.done?.();
    await fixture.observer.close();
    fixture.data.close();
  }
});
