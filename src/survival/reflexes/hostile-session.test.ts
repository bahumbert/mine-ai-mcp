import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import test from "node:test";
import { Vec3 } from "vec3";
import { z } from "zod";
import { defineAction, actionResultSchema } from "../../actions/action.js";
import { MemoryWorld } from "../../navigation/world/memory-world.js";
import type { NavigationRuntime } from "../../navigation/index.js";
import { attackedIds } from "../../test-support/combat.js";
import { createFakeClock, itemOf, listenersAddedSince, NEW_LIFE_SETTLE_MS, type FakeBotOptions } from "../../test-support/fake-bot/index.js";
import { watch } from "../../test-support/pending.js";
import { observation } from "../../test-support/navigation.js";
import { BodyAbort } from "../../session/abort.js";
import { CONTACT_GRACE_TICKS } from "../control/combat/respond.js";
import { observeHostileResponse } from "../control/combat/observation.js";
import type { CombatOutcome } from "../control/combat/contract.js";
import { until, reflexFixture, hostile, sealedCells, seeThroughShelter, died, evadeReceipt, ARROW_DAMAGE, ARROW_FLIGHT_MS, landed, watchStalledCleanup, walkRequest } from "../../test-support/hostile-fixtures.js";

test("a food-policy revocation cancels a protected automatic recovery bite", async () => {
  const fixture = reflexFixture(async () => { throw new Error("A hide must not engage"); }, undefined, {
    cells: sealedCells(),
    entities: { 7: hostile("zombie", 12) },
    carried: { beef: 2 },
    health: 2,
    food: 10,
  });
  seeThroughShelter(fixture.bot);
  try {
    fixture.tick();
    assert.ok(await until(() => fixture.bot.usingHeldItem));
    await fixture.controller.policy.edit({ operation: "set", expected_revision: fixture.controller.policy.snapshot().revision,
      changes: { food: { raw: { allow: "never" } } }, lifetime: { kind: "session" }, reason: "keep raw meat" });
    assert.equal(fixture.bot.usingHeldItem, false);
    assert.equal(fixture.runner.status().busy, false);
    assert.equal(fixture.controller.policy.settling, false);
    assert.equal(fixture.bot.inventory.items()[0]?.count, 2);
  } finally {
    await fixture.observer.close();
    fixture.data.close();
  }
});

for (const kind of ["mob", "end"] as const) {
  test(`hostile takeover ${kind === "end" ? "awaits End cleanup" : "leaves an ordinary fight in charge"}`, async () => {
    let active: { kind: "mob" | "end"; targetId: number } | null = { kind, targetId: 42 };
    let defenses = 0,
      cleaning = false,
      started = false;
    let releaseCleanup!: () => void;
    const cleanup = new Promise<void>((resolve) => {
      releaseCleanup = resolve;
    });
    const fixture = reflexFixture(async (id) => {
      assert.equal(active, null, "the old combat owner must release before a new fight starts");
      defenses++;
      return died(id);
    }, undefined, { entities: { 7: hostile("zombie", 2) } });
    fixture.controller.activeEngagement = () => active;
    const request = z.strictObject({});
    const action = defineAction({
      name: "occupied_combat_test",
      description: "Exercise physical handoff",
      inputSchema: request,
      resultSchema: actionResultSchema({}),
      formatResult: (result) => result.status,
      parse: (input) => request.parse(input),
      execution: { kind: "task" },
      execute: async (_, { signal }) => {
        started = true;
        await new Promise<void>((resolve) => signal!.addEventListener("abort", () => resolve(), { once: true }));
        cleaning = true;
        await cleanup;
        active = null;
        signal!.throwIfAborted();
        return { status: "succeeded" };
      },
    });
    const pending = fixture.runner.run(action, {});
    try {
      assert.ok(await until(() => started));
      fixture.tick();
      if (kind === "end") {
        assert.ok(await until(() => cleaning));
        assert.equal(fixture.runner.status().owner, "yielding");
        assert.equal(defenses, 0);
        fixture.tick();
      } else {
        assert.equal(fixture.runner.status().owner, "foreground");
        assert.equal(cleaning, false);
        fixture.runner.cancelActive("Test completed ordinary fight observation");
      }
      releaseCleanup();
      const output = await pending;
      assert.equal(output.result.status, "cancelled");
      if (kind === "end") assert.ok(await until(() => fixture.recorded().length === 1));
      assert.equal(defenses, kind === "end" ? 1 : 0);
      assert.equal(fixture.runner.status().owner, "idle");
    } finally {
      releaseCleanup();
      fixture.runner.cancelActive("Test cleanup");
      await pending;
      await fixture.observer[Symbol.asyncDispose]();
      fixture.data.close();
    }
  });
}

test("an incoming blaze projectile starts combat before damage beyond observation range", async () => {
  const fixture = reflexFixture(async (id) => died(id), undefined, {
    entities: {
      7: hostile("blaze", 26),
      8: { name: "small_fireball", kind: "Projectiles", position: new Vec3(20, 65, 0), velocity: new Vec3(0, 0, 0) },
    },
  });
  try {
    fixture.bot._client.emit("spawn_entity", {
      entityId: 8,
      type: fixture.bot.registry.entitiesByName.small_fireball!.id,
      objectData: 7,
      velocity: { x: -4000, y: 0, z: 0 },
    });
    fixture.tick();
    assert.equal(fixture.runner.status().owner, "takeover");
    assert.ok(await until(() => fixture.recorded().length === 1));
    assert.deepEqual(fixture.recorded(), ["fight -> target_died"]);
    assert.equal(fixture.bot.health, 20);
  } finally {
    await fixture.observer[Symbol.asyncDispose]();
    fixture.data.close();
  }
});

test("a blaze shot travelling away does not attribute another victim's combat to us", async () => {
  const fixture = reflexFixture(async (id) => died(id), undefined, {
    entities: {
      7: hostile("blaze", 26),
      8: { name: "small_fireball", kind: "Projectiles", position: new Vec3(20, 65, 0), velocity: new Vec3(0.5, 0, 0) },
    },
  });
  try {
    fixture.bot._client.emit("spawn_entity", {
      entityId: 8,
      type: fixture.bot.registry.entitiesByName.small_fireball!.id,
      objectData: 7,
      velocity: { x: 4000, y: 0, z: 0 },
    });
    fixture.tick();
    assert.equal(fixture.runner.status().busy, false);
    assert.equal(fixture.observer.threats.attackerIds.size, 0);
  } finally {
    await fixture.observer[Symbol.asyncDispose]();
    fixture.data.close();
  }
});

test("the automatic enderman response holds its stance across a teleport", async () => {
  const fixture = reflexFixture(
    async (targetId, signal, movement) => {
      assert.equal(movement, "hold");
      fixture.bot.entities[targetId]!.position.x = 8;
      fixture.tick();
      assert.equal(signal.aborted, false, "a teleport beyond melee reach does not cancel the guard");
      return died(targetId);
    },
    undefined,
    { entities: { 7: hostile("enderman", 3) } },
  );
  const enderman = fixture.bot.entities[7]!;
  Reflect.set(enderman.metadata, fixture.bot.registry.entitiesByName.enderman!.metadataKeys!.indexOf("creepy"), true);
  try {
    fixture.combat.hurtBot(1, 7);
    fixture.tick();
    assert.ok(await until(() => fixture.recorded().length === 1));
    assert.deepEqual(fixture.recorded(), ["fight -> target_died"]);
  } finally {
    await fixture.observer[Symbol.asyncDispose]();
    fixture.data.close();
  }
});

test("claims an idle body for a hostile in contact and records what happened", async () => {
  const fixture = reflexFixture(async (targetId) => died(targetId), undefined, { entities: { 7: hostile("zombie", 3) } });

  fixture.tick();
  assert.equal(fixture.runner.status().owner, "takeover");
  assert.ok(await until(() => fixture.recorded().length === 1));

  assert.deepEqual(fixture.recorded(), ["fight -> target_died"]);
  assert.equal(fixture.runner.status().busy, false);
  assert.ok(await until(() => fixture.bot.listenerCount("death") === fixture.deathListenersAtRest));
  await fixture.observer[Symbol.asyncDispose]();
  fixture.data.close();
});

test("a denied reflex claim removes its death listener", async () => {
  const fixture = reflexFixture(async (targetId) => died(targetId), undefined, { entities: { 7: hostile("zombie", 3) } });
  Object.defineProperty(fixture.runner, "claim", {
    value: () => ({ kind: "busy", activeAction: { action: "other", startedAt: new Date().toISOString() } }),
  });
  fixture.tick();
  assert.equal(fixture.bot.listenerCount("death"), fixture.deathListenersAtRest);
  assert.deepEqual(fixture.recorded(), []);
  await fixture.observer[Symbol.asyncDispose]();
  fixture.data.close();
});

test("an emergency retreat excludes momentum-dependent parkour while preserving supported movement", async () => {
  let called = false;
  const fixture = reflexFixture(
    async (targetId) => died(targetId),
    async ({ movements }) => {
      called = true;
      assert.equal(movements.allowParkour, false);
      assert.equal(movements.allowSprinting, true);
      assert.equal(movements.allowPlacing, true);
      fixture.bot.entity.position.x = -40;
      return { status: "completed", elapsedMs: 0 };
    },
    { entities: { 7: hostile("zombie", 3) } },
  );
  fixture.bot.health = 11;
  const directive = observeHostileResponse(fixture.bot, fixture.observer.threats);
  assert.equal(directive.kind, "evade");
  try {
    const result = await evadeReceipt(fixture, directive);
    assert.equal(called, true);
    assert.equal(result.outcome, "safe_separation");
  } finally {
    await fixture.observer[Symbol.asyncDispose]();
    fixture.data.close();
  }
});

test("an admitted low-health escape is not stopped for a stationary guard it cannot sustain", async () => {
  const fixture = reflexFixture(
    async (targetId) => died(targetId),
    async ({ stopSignal }) => {
      assert.equal(stopSignal?.aborted, false);
      fixture.bot.entity.position.x = -40;
      fixture.entities.remove(8);
      return { status: "completed", elapsedMs: 0 };
    },
    { entities: { 7: hostile("blaze", 3) } },
  );
  // Combat a2 v3: a hurt bot with a recovery source takes the healing hide past a shooter in reach; this test is about the evade.
  await fixture.controller.policy.edit({ operation: "set", expected_revision: fixture.controller.policy.snapshot().revision,
    changes: { combat: { hide: "never" } }, lifetime: { kind: "session" }, reason: "Exercise the admitted escape" });
  fixture.bot.health = 11;
  const directive = observeHostileResponse(fixture.bot, fixture.observer.threats);
  assert.equal(directive.kind, "evade");
  fixture.bot.health = 7;
  fixture.inventory.updateSlot(45, itemOf(fixture.bot.registry, "shield", 1));
  fixture.entities.spawn({
    id: 8,
    ...hostile("small_fireball", 8),
    position: new Vec3(8, 65, 0),
    velocity: new Vec3(-0.5, 0, 0),
  });
  try {
    const result = await evadeReceipt(fixture, directive);
    assert.equal(result.outcome, "safe_separation");
    assert.equal(result.projectileGuards, 0);
  } finally {
    await fixture.observer[Symbol.asyncDispose]();
    fixture.data.close();
  }
});

test("direct encounter cancellation cannot report safe separation after route cleanup", async () => {
  const cancellation = new AbortController();
  const fixture = reflexFixture(
    async (targetId) => died(targetId),
    async () => {
      cancellation.abort("operator cancellation");
      fixture.bot.entity.position.x = -40;
      return { status: "completed", elapsedMs: 0 };
    },
    { entities: { 7: hostile("zombie", 3) } },
  );
  fixture.bot.health = 11;
  const directive = observeHostileResponse(fixture.bot, fixture.observer.threats);
  assert.equal(directive.kind, "evade");
  const result = await evadeReceipt(fixture, directive, cancellation.signal);
  assert.equal(result.outcome, "cancelled");
  assert.equal(result.error, "operator cancellation");
  await fixture.observer[Symbol.asyncDispose]();
  fixture.data.close();
});

for (const floor of ["safe", "damaging", "airborne"] as const) {
  test(`an evade timeout beyond required separation checks ${floor} footing before its verdict`, async () => {
    const fixture = reflexFixture(
      async (id) => died(id),
      async () => {
        fixture.bot.entity.position.x = -40;
        fixture.bot.entity.onGround = floor !== "airborne";
        return { status: "stopped", reason: "navigation timeout", elapsedMs: 15_000 };
      },
      { entities: { 7: hostile("zombie", 3) } },
    );
    const world = new MemoryWorld();
    world.load({ x: -40, y: 63, z: 0 }, { stateId: 1, traits: { damaging: floor === "damaging" } });
    world.load({ x: -40, y: 64, z: 0 }, { stateId: 0 });
    world.load({ x: -40, y: 65, z: 0 }, { stateId: 0 });
    Object.defineProperty(fixture.navigation, "world", { value: world });
    fixture.bot.health = 11;
    const directive = observeHostileResponse(fixture.bot, fixture.observer.threats);
    assert.equal(directive.kind, "evade");
    const result = await evadeReceipt(fixture, directive);
    assert.equal(result.outcome, floor === "safe" ? "safe_separation" : "capability_limit");
    await fixture.observer[Symbol.asyncDispose]();
    fixture.data.close();
  });
}

test("a controller cancellation after a policy edit preserves the cancellation receipt", async () => {
  const fixture = reflexFixture(async (targetId) => {
    await fixture.controller.policy.edit({
      operation: "set",
      expected_revision: fixture.controller.policy.snapshot().revision,
      changes: { combat: { hide: "never" } },
      lifetime: { kind: "session" },
      reason: "test",
    });
    return { ...died(targetId), kind: "cancelled" };
  }, undefined, { entities: { 7: hostile("blaze", 3) } });
  try {
    fixture.tick();
    assert.ok(await until(() => fixture.recorded().length === 1));
    assert.deepEqual(fixture.recorded(), ["fight -> cancelled"]);
    assert.equal(fixture.runner.status().busy, false);
  } finally {
    await fixture.observer[Symbol.asyncDispose]();
    fixture.data.close();
  }
});

test("an unchanged out-of-reach failed fight stays suppressed when no alternate response is permitted", async () => {
  const fixture = reflexFixture(
    async () => {
      throw new Error("equipment unavailable");
    },
    undefined,
    { entities: { 7: hostile("blaze", 5) } },
  );
  await fixture.controller.policy.edit({
    operation: "set",
    expected_revision: fixture.controller.policy.snapshot().revision,
    changes: { combat: { retreat: false } },
    lifetime: { kind: "session" },
    reason: "test",
  });

  fixture.tick();
  assert.ok(await until(() => fixture.recorded().length === 1));
  fixture.tick();

  assert.equal(fixture.runner.status().busy, false);
  assert.equal(await until(() => fixture.recorded().length > 1, 5), false);
  await fixture.observer[Symbol.asyncDispose]();
  fixture.data.close();
});

test("the reflex awaits combat recovery and records its capability limit", async () => {
  let engaging = false;
  let recoveryBlocked = () => {};
  const fixture = reflexFixture(
    (targetId) =>
      new Promise((resolve) => {
        engaging = true;
        recoveryBlocked = () =>
          resolve({
            ...died(targetId),
            kind: "capability_blocked",
            reason: "recovery",
            observation: "No food remains.",
            attacks: 2,
          });
      }), undefined, { entities: { 7: hostile("skeleton", 5) } },
  );
  fixture.tick();
  assert.ok(await until(() => engaging));
  fixture.combat.setHealth(7);
  assert.equal(fixture.runner.status().busy, true, "health alone does not settle the encounter");
  recoveryBlocked();
  assert.ok(await until(() => !fixture.runner.status().busy));
  assert.deepEqual(fixture.recorded(), ["fight -> capability_limit"]);
  assert.equal(fixture.bot.listenerCount("health"), 0);

  fixture.tick();
  assert.ok(await until(() => fixture.recorded().length === 2));
  assert.deepEqual(fixture.recorded(), ["fight -> capability_limit", "hide -> capability_limit"]);
  await fixture.observer[Symbol.asyncDispose]();
  fixture.data.close();
});

test("melee contact ending after 20 ticks out of reach releases the reflex without marking the target unreachable", async () => {
  let engaging = false;
  const fixture = reflexFixture(
    (targetId, signal, movement) =>
      new Promise((resolve) => {
        assert.equal(movement, "hold");
        engaging = true;
        signal.addEventListener("abort", () => resolve({ ...died(targetId), kind: "cancelled" }), { once: true });
      }), undefined, { entities: { 7: hostile("magma_cube", 3) } },
  );
  fixture.combat.hurtBot(1, 7);
  fixture.tick();
  assert.ok(await until(() => engaging));
  fixture.bot.entities[7]!.position.y = 58;
  for (let tick = 0; tick < CONTACT_GRACE_TICKS; tick += 1) fixture.tick();
  assert.ok(await until(() => !fixture.runner.status().busy));
  assert.deepEqual(fixture.recorded(), ["fight -> contact_ended"]);
  assert.equal(fixture.driver.answered.snapshot().some((entry) => entry.response === "fight"), false);
  fixture.tick();
  assert.equal(fixture.runner.status().busy, false);
  await fixture.observer[Symbol.asyncDispose]();
  fixture.data.close();
});

test("ending the original melee contact cannot drop the owner while another fuse needs clearance", async () => {
  let engaging = false;
  const fixture = reflexFixture((targetId, signal) => new Promise(resolve => {
    engaging = true;
    signal.addEventListener("abort", () => resolve({ ...died(targetId), kind: "cancelled" }), { once: true });
  }), undefined, { entities: { 7: hostile("magma_cube", 3) } });
  fixture.combat.hurtBot(1, 7);
  fixture.tick();
  assert.ok(await until(() => engaging));
  const creeper = fixture.entities.spawn({ id: 8, ...hostile("creeper", 2) });
  const swell = fixture.bot.registry.entitiesByName.creeper!.metadataKeys!.indexOf("swell_dir");
  Reflect.set(creeper.metadata, swell, 1);
  fixture.perception.creeperClearance.require(fixture.perception.creeperClearance.observe(fixture.perception.tick, new Set()));
  fixture.bot.entities[7]!.position.y = 58;
  // The grace has run out while the fuse holds the owner: the contact ends the tick the clearance is discharged.
  for (let tick = 0; tick < CONTACT_GRACE_TICKS; tick += 1) fixture.tick();
  assert.equal(await until(() => !fixture.runner.status().busy, 5), false);
  fixture.entities.remove(8);
  fixture.tick();
  assert.equal(await until(() => !fixture.runner.status().busy, 5), false, "missing is not discharged");
  fixture.perception.creeperClearance.resolve(8);
  fixture.tick();
  assert.ok(await until(() => !fixture.runner.status().busy));
  assert.deepEqual(fixture.recorded(), ["fight -> contact_ended"]);
  await fixture.observer.close();
  fixture.data.close();
});

interface ContactSceneOptions {
  /**
   * A bow skeleton under defend-only instead of the zombie, the fight a walk meets on a bridge (P4-29 a5 C2): `retreat` says
   * whether withdrawal is open. Open, the decision admits the fight only because the skeleton is in reach and marks it
   * `endsOnContactLoss`; prohibited, it is plain shield-and-sword defence.
   */
  readonly shooter?: { readonly retreat: boolean };
  /** The fight suspends a resumable walk (the request a reflex interrupts) instead of an idle body. */
  readonly walk?: boolean;
  readonly server?: FakeBotOptions["server"];
}

/**
 * A mob in reach, a fight claimed that waits for its abort: `ticksOut` puts it out of reach for that many physics ticks,
 * `ticksIn` in reach (a knockback flight and its landing). The fight settles as `abortAs` and its abort reason is read
 * from `abortedBy()`. With `walk` the fight meets a walk that navigates once more when it resumes.
 */
async function contactScene(options: ContactSceneOptions = {}) {
  let engaged = false;
  let aborted = false;
  let abortedBy: unknown;
  let abortAs: "cancelled" | "bot_died" = "cancelled";
  const fixture = reflexFixture(
    (targetId, signal) =>
      new Promise((resolve) => {
        engaged = true;
        signal.addEventListener("abort", () => { aborted = true; abortedBy = signal.reason; resolve({ ...died(targetId), kind: abortAs }); }, { once: true });
      }), undefined, { entities: { 7: hostile(options.shooter ? "skeleton" : "zombie", 2) }, server: options.server },
  );
  const mob = fixture.bot.entities[7]!;
  if (options.shooter) {
    mob.equipment[0] = itemOf(fixture.bot.registry, "bow");
    await fixture.controller.policy.edit({
      operation: "set",
      expected_revision: fixture.controller.policy.snapshot().revision,
      changes: { combat: { engagement: "defend_only", retreat: options.shooter.retreat } },
      lifetime: { kind: "session" },
      reason: "test",
    });
  }
  const added = listenersAddedSince(fixture.bot);
  const navigations = { count: 0 };
  const navigateAction = (name: string, startReflex?: () => void) => walkRequest(fixture.navigation, navigations, name, startReflex);
  let walking: Promise<Awaited<ReturnType<typeof fixture.runner.run>>> | undefined;
  if (options.walk) {
    walking = fixture.runner.run(navigateAction("walk_test", () => fixture.tick()), {});
  } else fixture.tick();
  assert.ok(await until(() => engaged), "the fight is claimed");
  const ticksOut = (count: number) => {
    mob.position.x = 12;
    for (let tick = 0; tick < count; tick += 1) fixture.tick();
  };
  const ticksIn = (count: number) => {
    mob.position.x = 2;
    for (let tick = 0; tick < count; tick += 1) fixture.tick();
  };
  const close = async () => {
    fixture.runner.cancelActive("Test completed");
    await fixture.observer.close();
    fixture.data.close();
  };
  /** The encounters recorded once the fight settled (or after the turns given: a fight that goes on records none). */
  const settled = async () => {
    await until(() => fixture.recorded().length > 0, 30);
    return fixture.recorded();
  };
  /** After the fight: the watcher left none of its listeners, and a later bounded navigation runs and answers. */
  const assertNothingLeftAndNextActionRuns = async () => {
    for (const event of ["physicsTick", "entityGone", "time"]) assert.equal(added(event), 0, `${event} listeners the fight added`);
    const before = navigations.count;
    const next = await fixture.runner.run(navigateAction("next_action_test"), {});
    assert.equal(next.result.status, "succeeded");
    assert.equal(navigations.count, before + 1, "the next request navigated once");
  };
  return {
    ...fixture, ticksOut, ticksIn, settled, close, assertNothingLeftAndNextActionRuns, navigations,
    fighting: () => !aborted && fixture.runner.status().busy,
    walking: () => walking!,
    abortedBy: () => abortedBy,
    abortAs: (kind: typeof abortAs) => { abortAs = kind; },
    age: () => fixture.bot.time.age,
  };
}

const MOBS = [
  { mob: "zombie (melee)", options: {} },
  { mob: "bow skeleton (withdrawal open, marked)", options: { shooter: { retreat: true } } },
] as const satisfies readonly { mob: string; options: ContactSceneOptions }[];

// The 20th tick ending a melee contact (`contact_ended`) is held by "melee contact ending after 20 ticks out of reach".
for (const { mob, options } of MOBS) {
  test(`${mob}: 12 or 19 ticks out of reach then back keeps fighting, and 19 + 1 in + 19 out is not 20 in a row, the next tick out ends it`, async () => {
    for (const ticks of [12, 19]) {
      const scene = await contactScene(options);
      try {
        scene.ticksOut(ticks);
        scene.ticksIn(1);
        assert.deepEqual(await scene.settled(), [], `${ticks} ticks out of reach does not end the fight`);
        assert.equal(scene.fighting(), true);
      } finally {
        await scene.close();
      }
    }
    const scene = await contactScene(options);
    try {
      scene.ticksOut(CONTACT_GRACE_TICKS - 1);
      scene.ticksIn(1);
      scene.ticksOut(CONTACT_GRACE_TICKS - 1);
      assert.deepEqual(await scene.settled(), [], "the count restarted at the tick in reach");
      assert.equal(scene.fighting(), true);
      scene.ticksOut(1);
      assert.deepEqual(await scene.settled(), ["fight -> contact_ended"], "the 20th read in a row ends it");
    } finally {
      await scene.close();
    }
  });
}

test("a defend-only fight on a shooter that steps out of reach ends contact_ended after 20 ticks and the reflex is free", async () => {
  const scene = await contactScene({ shooter: { retreat: true } });
  try {
    scene.ticksOut(CONTACT_GRACE_TICKS);
    assert.ok(await until(() => !scene.runner.status().busy));
    assert.deepEqual(scene.recorded(), ["fight -> contact_ended"]);
    assert.equal(scene.driver.answered.snapshot().some((entry) => entry.response === "fight"), false, "a lost contact is not an answered fight");
    await scene.assertNothingLeftAndNextActionRuns();
  } finally {
    await scene.close();
  }
});

test("without withdrawal open the same shooter keeps the shield fight past 30 ticks out of reach", async () => {
  const scene = await contactScene({ shooter: { retreat: false } });
  try {
    scene.ticksOut(CONTACT_GRACE_TICKS + 10);
    assert.deepEqual(await scene.settled(), [], "no end after 30 ticks out of reach");
    assert.equal(scene.fighting(), true);
  } finally {
    await scene.close();
  }
});

// New end state `handed_over` (plan 2026-12-13-l6fix-fight-health Task 2): the fight leaves its walk held and the
// reflex's next decision (an evade here: no hide allowed) runs for the same threat.
for (const ticksPerSecond of [20, 10]) {
  test(`a fight handed over under critical_health settles disengaged, holds the walk, and the next tick claims the evade (${ticksPerSecond} tps)`, async () => {
    let engaged = false;
    let handOver: () => void = () => assert.fail("the fight is not claimed");
    let routes = 0;
    let finishRoute: () => void = () => assert.fail("no route is running");
    const fixture = reflexFixture(
      (targetId) => new Promise((resolve) => {
        engaged = true;
        handOver = () => resolve({ ...died(targetId), kind: "handed_over",
          observation: "Health 7.0 is under critical_health 8: the reflex's evade takes over." });
      }),
      async () => {
        routes++;
        await new Promise<void>((resolve) => { finishRoute = resolve; });
        return { status: "completed", elapsedMs: 0 };
      },
      { entities: { 7: hostile("zombie", 2) }, server: { ticksPerSecond } },
    );
    await fixture.controller.policy.edit({ operation: "set", expected_revision: fixture.controller.policy.snapshot().revision,
      changes: { combat: { hide: "never" } }, lifetime: { kind: "session" }, reason: "No hide in this scene" });
    const navigations = { count: 0 };
    const walking = fixture.runner.run(walkRequest(fixture.navigation, navigations, "walk_test", () => fixture.tick()), {});
    const state = watch(walking);
    try {
      assert.ok(await until(() => engaged), "the contact fight is claimed");
      fixture.combat.setHealth(7);
      handOver();
      assert.ok(await until(() => fixture.recorded().length === 1));
      assert.deepEqual(fixture.recorded(), ["fight -> disengaged"]);
      assert.equal(fixture.driver.answered.snapshot().some((entry) => entry.response === "fight"), false, "no answered fight");
      assert.equal(state.over, false, "the interrupted walk is held, not failed or resumed");
      assert.equal(routes, 0, "nothing navigated yet");
      fixture.tick();
      await fixture.clock.advance(50);
      assert.ok(await until(() => routes === 1), "the reflex's next decision claimed the evade");
      assert.equal(fixture.observer.activeResponse(), "evade");
      assert.equal(navigations.count, 0, "the walk waits while the evade runs");
      assert.equal(state.over, false);
      fixture.bot.entities[7]!.position.x = 100;
      finishRoute();
      assert.ok(await until(() => fixture.recorded().length === 2));
      assert.equal(fixture.recorded()[1], "evade -> safe_separation");
      assert.ok(await until(() => routes === 2), "the held walk resumed once the evade ended");
      finishRoute();
      assert.equal((await walking).result.status, "succeeded");
    } finally {
      finishRoute = () => {};
      fixture.runner.cancelActive("Test completed");
      await fixture.observer.close();
      fixture.data.close();
    }
  });
}

/** A walk the fight suspends, then one of three exits during the out-of-reach count: each settles the fight once with its own outcome. */
for (const exit of ["cancel", "death", "preemption"] as const) {
  test(`a ${exit} during the shooter fight's out-of-reach count settles it once, never resumes a cancelled walk, and leaves the body free`, async () => {
    const scene = await contactScene({ shooter: { retreat: true }, walk: true });
    try {
      scene.ticksOut(CONTACT_GRACE_TICKS - 8);
      if (exit === "cancel") {
        scene.runner.cancelActive("Caller cancelled the walk");
        const walked = (await scene.walking()).result;
        assert.equal(walked.status, "cancelled", JSON.stringify(walked));
      } else if (exit === "death") {
        scene.abortAs("bot_died");
        const cancelOnDeath = () => { scene.runner.cancelActive("bot died"); };
        scene.bot.on("death", cancelOnDeath);
        try {
          scene.combat.setHealth(0);
          await scene.clock.advance(150);
        } finally {
          scene.bot.off("death", cancelOnDeath);
        }
        assert.equal((await scene.walking()).result.status, "cancelled");
      } else {
        let release: () => void = () => assert.fail("the claim has not started");
        const held = new Promise<void>((resolve) => { release = resolve; });
        let successor: AbortSignal | undefined;
        const claim = scene.runner.claim("fire_reflex", "burning", async (signal) => {
          successor = signal;
          await held;
          return { value: "out", continuation: { kind: "resume" as const } };
        });
        assert.equal(claim.kind, "claimed");
        assert.ok(await until(() => successor !== undefined));
        const reason = scene.abortedBy();
        assert.ok(reason instanceof BodyAbort, "the fight was aborted with a body abort");
        assert.deepEqual(reason.detail, { kind: "preempted", by: "fire_reflex" });
        // The higher reflex keeps the body past the contact grace and the 600-tick limit: nothing of the old fight touches it.
        scene.ticksOut(CONTACT_GRACE_TICKS);
        await scene.clock.advance(35_000);
        assert.equal(successor!.aborted, false, "the higher reflex is untouched by the old fight's cleanup");
        release();
        if (claim.kind === "claimed") await claim.outcome;
        assert.equal((await scene.walking()).result.status, "succeeded", "the held reflex resumed the suspended walk");
        assert.equal(scene.navigations.count, 1, "the resumed walk navigated once");
      }
      assert.ok(await until(() => scene.recorded().length > 0));
      assert.deepEqual(scene.recorded(), [`fight -> ${exit === "death" ? "bot_died" : "cancelled"}`]);
      scene.ticksOut(CONTACT_GRACE_TICKS);
      await scene.clock.advance(35_000);
      assert.equal(scene.recorded().length, 1, "the old fight settled once");
      if (exit !== "preemption") assert.equal(scene.navigations.count, 0, "a cancelled walk is not resumed");
      await scene.assertNothingLeftAndNextActionRuns();
    } finally {
      await scene.close();
    }
  });
}

/** With the client's physics stopped the contact count never runs: the 600-tick no-progress limit ends the fight in world ticks, at any rate. */
for (const { mob, options } of MOBS) {
  for (const ticksPerSecond of [20, 10]) {
    test(`${mob}: with physics stopped the grace does not count and the 600-tick no-progress limit ends the fight (${ticksPerSecond} tps)`, async () => {
      const scene = await contactScene({ ...options, server: { ticksPerSecond } });
      const msPerTick = 1000 / ticksPerSecond;
      try {
        const start = scene.age();
        scene.bot.physicsEnabled = false; // a chunk unloaded under the bot: the client runs no tick
        scene.bot.entities[7]!.position.x = 12;
        await scene.clock.advance(500 * msPerTick);
        assert.ok(scene.age() - start >= 480 && scene.age() - start < 600, `${scene.age() - start} world ticks in`);
        assert.equal(scene.fighting(), true, "no tick, no grace: 500 world ticks later the fight is still held");
        await scene.clock.advance(140 * msPerTick); // the window is 600 world ticks and one packet: it ends at the packet of age A + 620
        await until(() => !scene.fighting());
        assert.ok(scene.age() - start >= 600, `${scene.age() - start} world ticks in`);
        assert.equal(scene.fighting(), false, "the 600-tick no-progress limit ended it");
        assert.equal(scene.driver.answered.snapshot()[0]?.failure.kind, "reflex_limit", "a limit, not contact_ended");
      } finally {
        await scene.close();
      }
    });
  }
}

test("a stopped server ends the shooter fight on the 20 s wall of its 600-tick no-progress window, the world age unmoved", async () => {
  const scene = await contactScene({ shooter: { retreat: true } });
  try {
    const start = scene.age();
    scene.server.stop();
    await scene.clock.advance(19_000);
    assert.equal(scene.fighting(), true, "19 s on a still clock: still held");
    await scene.clock.advance(2_000);
    await until(() => !scene.fighting());
    assert.equal(scene.fighting(), false, "20 s on a still clock ended it");
    assert.equal(scene.age(), start, "the age never moved");
    assert.equal(scene.driver.answered.snapshot()[0]?.failure.kind, "reflex_limit");
  } finally {
    await scene.close();
  }
});

test("damage below the hide threshold does not stop an already admitted escape", async () => {
  let escaping = false;
  let finish: () => void = () => assert.fail("escape has not started");
  const navigate: NavigationRuntime["navigate"] = async ({ signal, stopSignal, timeoutMs }) => {
    assert.equal(stopSignal?.aborted, false, "only an incoming projectile can pause this route");
    assert.ok(
      typeof timeoutMs === "number" && timeoutMs > 0 && timeoutMs <= 45_000,
      "the route shares the evade clock's wall (3x the 15 s of game time) with guards",
    );
    escaping = true;
    await new Promise<void>((resolve) => {
      finish = resolve;
    });
    assert.equal(signal?.aborted, false);
    assert.equal(stopSignal?.aborted, false, "health loss must not interrupt the admitted route");
    return { status: "completed", elapsedMs: 1000 };
  };
  const fixture = reflexFixture(async (targetId) => died(targetId), navigate, { entities: { 7: hostile("zombie", 3) } });
  fixture.bot.health = 9;
  fixture.tick();
  assert.ok(await until(() => escaping));
  fixture.combat.setHealth(7);
  fixture.tick();
  assert.equal(fixture.runner.status().busy, true);
  assert.deepEqual(fixture.recorded(), []);
  fixture.bot.entity.position.x = -40;
  finish();
  assert.ok(await until(() => !fixture.runner.status().busy));
  assert.deepEqual(fixture.recorded(), ["evade -> safe_separation"]);
  assert.equal(fixture.bot.listenerCount("health"), 0);
  await fixture.observer[Symbol.asyncDispose]();
  fixture.data.close();
});
test("one evade retains its first threat and records a new contact encountered along its route", async () => {
  let attempts = 0;
  const fixture = reflexFixture(
    async (targetId) => died(targetId),
    async ({ goal }) => {
      // The cover goal needs the body's actual position as well as the contacts (P4-29 a3 T1c, 2026-11-16).
      const snapshot = () => ({
        ...observation(),
        position: fixture.bot.entity.position,
        stance: fixture.bot.entity.onGround ? "supported" as const : "airborne" as const,
        entities: new Map(Object.values(fixture.bot.entities).map((entity) => [entity.id, entity])),
      });
      const initial = goal.resolve(snapshot());
      assert.equal(initial.kind, "active");
      if (initial.kind === "active" && attempts++ === 0) assert.doesNotMatch(initial.revision, /8@/);
      fixture.bot.entity.position = new Vec3(-12, 64, 0);
      fixture.tick();
      const revised = goal.resolve(snapshot());
      assert.equal(revised.kind, "active");
      if (revised.kind === "active") {
        assert.match(revised.revision, /7@/);
        assert.match(revised.revision, /8@/);
      }
      // With no standing cover, 14 blocks from threat 8 still owes separation: capability_limit, not safe_separation.
      fixture.bot.entity.position = new Vec3(-40, 64, 0);
      return { status: "completed", elapsedMs: 0 };
    },
    // A shield in the off hand admits guarded retreat; these assertions concern its contact bookkeeping.
    { entities: { 7: hostile("blaze", 4), 8: hostile("blaze", -26) }, slots: { 45: { name: "shield" } } },
  );
  fixture.bot.health = 11;
  const listeners = fixture.bot.listenerCount("physicsTick");
  fixture.tick();
  assert.ok(await until(() => !fixture.runner.status().busy));
  assert.deepEqual(fixture.recorded(), ["evade -> capability_limit"]);
  const payload = JSON.parse(
    String(
      fixture.data.read(
        "SELECT json_extract(payload_json, '$.evidence.outcome') AS payload_json FROM events WHERE event_type = 'survival_outcome' AND json_extract(payload_json, '$.source') = 'hostile_reflex' ORDER BY event_id",
      )[0]?.payload_json,
    ),
  );
  assert.deepEqual(
    payload.finalDistances.map((entry: { id: number }) => entry.id),
    [7, 8],
  );
  assert.equal(fixture.bot.listenerCount("physicsTick"), listeners);
  await fixture.observer[Symbol.asyncDispose]();
  fixture.data.close();
});

test("a hostile that has hurt the bot is in contact from beyond the contact range", async () => {
  const fixture = reflexFixture(async (targetId) => died(targetId), undefined, { entities: { 7: hostile("skeleton", 12) } });

  fixture.tick();
  assert.equal(fixture.runner.status().busy, false);
  fixture.combat.shootBot("arrow", 7, ARROW_DAMAGE);
  // The clock's slice that lands the arrow also runs the reflex's tick and the fight the stub ends at once: the body is idle again when the slice returns, so the takeover shows only in the record.
  await landed(fixture, ARROW_FLIGHT_MS);

  assert.ok(await until(() => fixture.recorded().length === 1));
  assert.deepEqual(fixture.recorded(), ["fight -> target_died"]);
  await fixture.observer[Symbol.asyncDispose]();
  fixture.data.close();
});

/**
 * The livelock of 2026-09-04, at the observer: a hide that could do nothing was
 * chosen again every second, and each choice claimed the body and cancelled
 * whatever the model had started. Eighty-four notifications in half a minute,
 * and a bot that did not move a block in a hundred and sixty ticks.
 */
test("a hide that could not be built is recorded once and then the reflex stands down", async () => {
  const fixture = reflexFixture(async (targetId) => died(targetId), undefined, { entities: { 7: hostile("zombie", 3) } });
  await fixture.controller.policy.edit({
    operation: "set",
    expected_revision: fixture.controller.policy.snapshot().revision,
    changes: { combat: { retreat: false, melee: false, shield: false } },
    lifetime: { kind: "session" },
    reason: "test",
  });
  fixture.bot.health = 7;

  fixture.tick();
  assert.ok(await until(() => fixture.recorded().length === 1));

  assert.deepEqual(fixture.recorded(), ["hide -> capability_limit"]);
  // The memory is what stops the next decision, and it is keyed on the state
  // the hide failed in rather than on a cooldown that expires.
  fixture.tick();
  assert.equal(fixture.runner.status().busy, false, "the body stays with the model");
  assert.ok(fixture.observer.threats.blockedResponses?.has("hide"));
  assert.equal(await until(() => fixture.recorded().length > 1, 5), false);
  await fixture.observer[Symbol.asyncDispose]();
  fixture.data.close();
});

test("a changed shelter permission retries a failed hide while an unrelated bow edit does not", async () => {
  const fixture = reflexFixture(async (targetId) => died(targetId), undefined, { entities: { 7: hostile("zombie", 3) } });
  // The shelter permission that changes is `dig`: a refused `place` is a hide the shell estimate no longer starts (P4-26 part 3),
  // so the failed hide this test retries is one the construction itself could not finish.
  const edit = (bow: boolean, dig: boolean) =>
    fixture.controller.policy.edit({
      operation: "set",
      expected_revision: fixture.controller.policy.snapshot().revision,
      changes: { combat: { retreat: false, melee: false, shield: false, bow, terrain: { dig, place: true } } },
      lifetime: { kind: "session" },
      reason: "test",
    });
  try {
    await edit(false, false);
    fixture.bot.health = 7;
    fixture.tick();
    assert.ok(await until(() => fixture.recorded().length === 1 && !fixture.runner.status().busy));

    await edit(true, false);
    fixture.tick();
    assert.equal(await until(() => fixture.recorded().length > 1, 5), false);

    await edit(true, true);
    fixture.tick();
    assert.ok(await until(() => fixture.recorded().length === 2));
    assert.deepEqual(fixture.recorded(), ["hide -> capability_limit", "hide -> capability_limit"]);
  } finally {
    await fixture.observer[Symbol.asyncDispose]();
    fixture.data.close();
  }
});

test("records a session teardown during a response as cancelled, not failed", async () => {
  const fixture = reflexFixture(
    (_targetId, signal) =>
      new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      }), undefined, { entities: { 7: hostile("zombie", 3) } },
  );
  fixture.tick();
  fixture.runner.cancelActive("Minecraft runtime closed");

  assert.ok(await until(() => fixture.recorded().length === 1));
  assert.deepEqual(fixture.recorded(), ["fight -> cancelled"]);
  await fixture.observer[Symbol.asyncDispose]();
  fixture.data.close();
});

test("an admitted low-health escape still yields to session cancellation", async () => {
  let escaping = false;
  const fixture = reflexFixture(
    async (targetId) => died(targetId),
    async ({ signal }) =>
      new Promise((resolve) => {
        escaping = true;
        signal!.addEventListener(
          "abort",
          () => resolve({ status: "stopped", reason: "session cancelled", elapsedMs: 0 }),
          { once: true },
        );
      }), { entities: { 7: hostile("zombie", 3) } },
  );
  fixture.bot.health = 9;
  fixture.tick();
  assert.ok(await until(() => escaping));
  fixture.combat.setHealth(7);
  fixture.runner.cancelActive("Minecraft runtime closed");
  assert.ok(await until(() => !fixture.runner.status().busy));
  assert.deepEqual(fixture.recorded(), ["evade -> cancelled"]);
  await fixture.observer[Symbol.asyncDispose]();
  fixture.data.close();
});

test("cancellation does not conceal a different failure while combat releases the body", async () => {
  let engaged = false;
  const fixture = reflexFixture(
    (_targetId, signal) =>
      new Promise((_resolve, reject) => {
        engaged = true;
        signal.addEventListener("abort", () => reject(new Error("shield release failed")), { once: true });
      }), undefined, { entities: { 7: hostile("zombie", 3) } },
  );
  try {
    fixture.tick();
    assert.ok(await until(() => engaged));
    fixture.runner.cancelActive("operator cancellation");
    assert.ok(await until(() => fixture.recorded().length === 1));
    assert.deepEqual(fixture.recorded(), ["fight -> failed"]);
    const row = fixture.data.read(
      "SELECT payload_json FROM events WHERE event_type = 'survival_outcome' AND json_extract(payload_json, '$.source') = 'hostile_reflex' ORDER BY event_id DESC LIMIT 1",
    )[0]!;
    assert.match(String(row.payload_json), /shield release failed/);
  } finally {
    await fixture.observer[Symbol.asyncDispose]();
    fixture.data.close();
  }
});

test("a cancelled escape preserves its attack and kill evidence when navigation throws", async () => {
  const fixture = reflexFixture(
    async (targetId) => died(targetId),
    async () => {
      fixture.tick();
      fixture.combat.kill(7);
      fixture.runner.cancelActive("footing recovery");
      throw new Error("navigation released during cancellation");
    },
    { carried: {}, entities: { 7: hostile("zombie", 2) } },
  );
  fixture.bot.health = 11;
  try {
    fixture.tick();
    assert.ok(await until(() => fixture.recorded().length === 1));
    assert.equal(attackedIds(fixture.server).length, 1);
    const row = fixture.data.read(
      "SELECT json_extract(payload_json, '$.evidence.outcome') AS payload_json FROM events WHERE event_type = 'survival_outcome' AND json_extract(payload_json, '$.source') = 'hostile_reflex' ORDER BY event_id",
    )[0]!;
    const evidence = JSON.parse(String(row.payload_json));
    assert.equal(evidence.outcome, "cancelled");
    assert.equal(evidence.attacks, 1);
    assert.deepEqual(evidence.weaponsUsed, ["hand"]);
    assert.deepEqual(evidence.killedTargetIds, [7]);
    assert.match(evidence.error, /footing recovery/);
  } finally {
    await fixture.observer[Symbol.asyncDispose]();
    fixture.data.close();
  }
});

for (const ticksPerSecond of [20, 10]) for (const reset of ["death", "dimension"] as const) {
  for (const sessionChange of [false, true]) test(`a ${reset} ${sessionChange ? "reconciles changed session combat" : "adds no cancellation for unchanged standing combat"} during a response (${ticksPerSecond} tps)`, async () => {
    let started = false, cleanups = 0;
    const cancellations: unknown[] = [];
    const fixture = reflexFixture(async (id, signal) => {
      started = true;
      const listeners = getEventListeners(signal, "abort").length;
      let release!: () => void;
      const pending = new Promise<void>(resolve => { release = resolve; });
      signal.addEventListener("abort", release, { once: true });
      try { await pending; return { ...died(id), kind: "cancelled" as const }; }
      finally { signal.removeEventListener("abort", release); cleanups++; assert.equal(getEventListeners(signal, "abort").length, listeners); }
    }, undefined, { clock: createFakeClock({ mode: "mocked" }), server: { ticksPerSecond, startAge: 1_000 }, entities: { 7: hostile("zombie", 2) } });
    using _clock = fixture.clock.install();
    const assertClean = watchStalledCleanup(fixture);
    const policy = fixture.controller.policy;
    const cancel = fixture.driver.cancel.bind(fixture.driver);
    fixture.driver.cancel = (name, reason) => { if (reason instanceof BodyAbort && reason.detail.kind === "policy_changed") cancellations.push(reason.detail); return cancel(name, reason); };
    try {
      await policy.edit({ operation: "set", expected_revision: policy.snapshot().revision,
        changes: { combat: { critical_health: 12 } }, lifetime: { kind: "standing" }, reason: "Keep my stance" });
      if (sessionChange) await policy.edit({ operation: "set", expected_revision: policy.snapshot().revision,
        changes: { combat: { shield: false, hide: "never" } }, lifetime: { kind: "session" }, reason: "No shield or hiding this life" });
      fixture.tick();
      await fixture.clock.settle((async () => { while (!started) await fixture.clock.sleep(25); })(), 1_000);
      const revision = policy.snapshot().revision;
      fixture.bot.emit("game");
      assert.equal(policy.snapshot().revision, revision, "the same dimension is not a new life");
      fixture.entities.remove(7);
      const respawnReady = reset === "death" ? new Promise<void>(resolve => fixture.bot.once("forcedMove", () => resolve())) : Promise.resolve();
      if (reset === "death") fixture.combat.setHealth(0);
      else { fixture.bot.game.dimension = "the_nether"; fixture.bot.emit("game"); }
      await fixture.clock.settle((async () => { while (policy.settling || fixture.runner.status().busy || fixture.bot.health === 0) await fixture.clock.sleep(25); })(), 1_000);
      await fixture.clock.settle(respawnReady, NEW_LIFE_SETTLE_MS);
      assert.equal(cancellations.length, sessionChange ? 1 : 0, "only changed response permissions add a policy_changed cancellation");
      assert.equal(policy.combat.critical_health, 12);
      assert.equal(policy.combat.hide, policy.snapshot().defaults.combat.hide);
      assert.deepEqual(policy.snapshot().overrides.map(({ path, lifetime }) => [path, lifetime.kind]), [["combat.critical_health", "standing"]]);
      if (sessionChange) assert.notEqual(policy.snapshot().revision, revision);
      assert.equal(cleanups, 1);
      assert.equal(fixture.recorded().length, 1);
      assert.equal((await fixture.clock.settle(fixture.runner.run(walkRequest(fixture.navigation, { count: 0 }, "navigate"), {}), 1_000)).result.status, "succeeded");
      await assertClean();
      assert.equal(cleanups, 1);
    } finally { await fixture.clock.settle(fixture.observer.close(), 1_000); fixture.data.close(); }
  });
}

for (const reset of ["death", "dimension"] as const) {
  test(reset === "death" ? "a death during a response records no chain into the next life"
    : "a dimension change during a response starts a new chain", async () => {
    let calls = 0;
    let finish: () => void = () => assert.fail("response not started");
    const fixture = reflexFixture((targetId): Promise<CombatOutcome> => {
      calls++;
      if (calls === 1) return new Promise((resolve) => {
        finish = () => resolve({ ...died(targetId), kind: "target_lost" });
      });
      return Promise.resolve(died(targetId));
    }, undefined, { clock: createFakeClock({ mode: "mocked" }), entities: { 7: hostile("zombie", 2) } });
    using _clock = fixture.clock.install();
    const outcomes = () => fixture.data.read(
      "SELECT json_extract(payload_json, '$.evidence.outcome') AS payload_json FROM events WHERE event_type = 'survival_outcome' AND json_extract(payload_json, '$.source') = 'hostile_reflex' ORDER BY event_id",
    ).map((row) => JSON.parse(String(row.payload_json)));
    try {
      fixture.tick();
      await fixture.clock.advance(50);
      assert.equal(calls, 1);
      if (reset === "death") {
        fixture.combat.setHealth(0);
        await fixture.clock.advance(150);
        assert.equal(fixture.bot.health, 20, "the shared fake respawn must precede response cleanup");
      } else {
        fixture.bot.game.dimension = "the_nether";
        fixture.bot.emit("game");
      }
      finish();
      await fixture.clock.advance(50);
      assert.equal(outcomes()[0]?.chain, null, "the old in-flight generation must not be recorded");
      // Admit the next response independently of the driver's retained target-lost answer.
      fixture.driver.answered.clear();
      fixture.tick();
      await fixture.clock.advance(50);
      assert.equal(outcomes()[1]?.chain, null, "the next response is the first in the new life or dimension");
    } finally {
      finish();
      await fixture.clock.settle(fixture.observer.close(), 2_000);
      fixture.data.close();
    }
  });
}
