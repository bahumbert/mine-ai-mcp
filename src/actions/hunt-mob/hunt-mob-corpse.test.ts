// A hunt takes a quarry it saw die for no quarry: the hostile reflex can kill the selected target before the hunt engages it, and the
// corpse stays in `bot.entities` (valid, health 0) for the server's death animation. Plan 2026-12-20-goal-met-reads-done-a5 Task 1.
import minecraftData from "minecraft-data";
import assert from "node:assert/strict";
import test from "node:test";
import { Budgets } from "../../survival/state/budgets.js";
import { SurvivalPolicyState } from "../../survival/state/survival-policy.js";
import { carriedCountField } from "../../test-support/carried-counts.js";
import { createFakeClock, listenersAddedSince } from "../../test-support/fake-bot/index.js";
import { createDiscardedItems } from "../../world/discarded-items.js";
import { parseHuntMobRequest, type HuntMobRequest } from "./contract.js";
import { createCollectMobDropAction, huntMob, type HuntMobDependencies } from "./hunt-mob.js";
import { died, dependencies, fakeCombat, fakeNavigation, harnesses, huntBot, mob } from "./hunt-mob-fixtures.test.js";

const BLAZE = minecraftData("1.21.4").entitiesByName.blaze!.id;
const CORPSE = 7, LIVE = 8;
/** `gatherLoadedDrops` calls of a hunt that waits out its window after the reflex's kill: the gather of `collect` and the final one (measured, 20 and 10 tps). */
const EXPECTED_GATHERS = 2;
const REQUEST: HuntMobRequest = { campSpawner: false, allowBelowMargin: false, allowWithoutShield: false, observeForMs: 0, mobName: "blaze", dropName: "blaze_rod", count: 1 };

/**
 * The reflex's kill as the server sends it: `entity_status` 3 and `entityDead` (the fake's `combat.kill`), then the health metadata 0.
 * STOPGAP until a contract check of a mob's death packets (status 3, health metadata 0, removal after the death animation) at 20 and 10 tps:
 * the fake's `kill` leaves health 20, which no leg refuses; the order of the two packets is **(unverified)**. Source of the health 0 and the
 * corpse still valid at 4.1 blocks: trace of the scene `combat/hovering-blaze-contact` run t00139, 2026-12-20 (analysis
 * `reports/2026-12-20-blaze-contact-reds-analysis.md`).
 */
function reflexKills(bot: ReturnType<typeof huntBot>, id: number): void {
  harnesses.get(bot)!.combat.kill(id);
  harnesses.get(bot)!.combat.updateEntityHealth(id, 0);
}

/** A shielded, armed bot (the margin of a live blaze is 1.78, trace) that hunts blaze rods with the production margin policy. */
function scene(targets: ReturnType<typeof mob>[], { rate = 20, clock }: { rate?: number; clock?: ReturnType<typeof createFakeClock> } = {}) {
  const inventory = { count: 0 };
  const bot = huntBot(targets, inventory, 20, { dropName: "blaze_rod", ...(clock && { clock }), server: { ticksPerSecond: rate } });
  carriedCountField(harnesses.get(bot)!, "shield").count = 1;
  carriedCountField(harnesses.get(bot)!, "diamond_sword").count = 1;
  const combat = { ...fakeCombat, policy: new SurvivalPolicyState(bot) };
  const engaged: number[] = [];
  const gathers = { calls: 0 };
  const base: HuntMobDependencies = { ...dependencies(bot, inventory, []), fightMargin: () => combat.policy.combat.fight_margin,
    combatPolicy: () => combat.policy.combat, declareQuarry: (signal, species) => combat.policy.declareQuarry(signal, species),
    engageTarget: async (target) => { engaged.push(target.id); throw new Error("engaged a corpse"); } };
  /** Dependencies whose `n`th `gatherLoadedDrops` runs `during` (the reflex kills while the hunt gathers). */
  const gatheringAt = (n: number, during: () => void): HuntMobDependencies => ({ ...base, gatherLoadedDrops: async () => { if (++gathers.calls === n) during(); return 0; } });
  return { bot, inventory, base, engaged, gathers, gatheringAt };
}

const blaze = (id: number, x: number) => mob(id, BLAZE, "blaze", x, "Hostile mobs");

for (const [label, n] of [["before the pursuit selects it (the gather of `collect`)", 1], ["after the selection (the gather of `engage`)", 2]] as const) {
  test(`a blaze the reflex killed ${label} is priced by no leg and fought by no engagement`, async () => {
    const s = scene([blaze(CORPSE, 3)]);
    const result = await huntMob(s.bot, REQUEST, {}, s.gatheringAt(n, () => reflexKills(s.bot, CORPSE)));
    assert.equal(result.termination, "no_loaded_targets", JSON.stringify(result));
    assert.equal(result.status, "failed");
    assert.match(result.error, /HUNT_TARGET_NOT_LOADED/);
    assert.deepEqual(s.engaged, [], "no engagement of a corpse");
    assert.deepEqual(result.hunt.targets, [], "the census lists no corpse");
    assert.equal(result.hunt.attacks, 0);
    assert.equal(result.hunt.targetDeathsObserved, 0, "a reflex kill moves no death counter of the hunt");
  });
}

// The reflex killed the blaze before the hunt began: its corpse is in the entity list with health 0 when `huntMob` starts (s5 S1).
for (const rate of [20, 10]) {
  test(`a blaze the reflex killed before the hunt began is no quarry at ${rate} tps: no_loaded_targets, no engagement`, async () => {
    const clock = createFakeClock({ mode: "mocked" });
    using _timers = clock.install();
    const s = scene([blaze(CORPSE, 3)], { rate, clock });
    reflexKills(s.bot, CORPSE);
    const result = await clock.settle(huntMob(s.bot, REQUEST, {}, s.base), 30_000);
    assert.equal(result.termination, "no_loaded_targets", JSON.stringify(result));
    assert.match("error" in result ? result.error : "", /HUNT_TARGET_NOT_LOADED/);
    assert.deepEqual(s.engaged, [], "no engagement of a corpse");
    assert.deepEqual(result.hunt.targets, [], "the census lists no corpse");
  });
}

test("a corpse nearer than a live blaze does not shadow it: the hunt engages the live one", async () => {
  const s = scene([blaze(CORPSE, 3), blaze(LIVE, 5)]);
  const engaged: number[] = [];
  const effects = { ...s.gatheringAt(1, () => reflexKills(s.bot, CORPSE)), engageTarget: async (target: { id: number }) => { engaged.push(target.id); return died(2, 5); } };
  const result = await huntMob(s.bot, REQUEST, {}, effects);
  assert.deepEqual(engaged, [LIVE]);
  assert.equal(result.status, "succeeded");
  assert.equal(result.hunt.targetsEngaged, 1);
  assert.equal(result.hunt.targetDeathsObserved, 1);
});

test("a kill by the reflex with the rod picked up answers succeeded and moves no death counter", async () => {
  const s = scene([blaze(CORPSE, 3)]);
  const result = await huntMob(s.bot, REQUEST, {}, s.gatheringAt(1, () => { reflexKills(s.bot, CORPSE); s.inventory.count += 1; }));
  assert.equal(result.status, "succeeded");
  assert.equal(result.termination, "quantity_collected");
  assert.equal(result.hunt.gained, 1);
  assert.equal(result.hunt.targetDeathsObserved, 0, "the counter is the hunt's own engagements");
  assert.equal(result.hunt.attacks, 0);
});

// The observation window of a `t`-tick wait ends at the first time packet at or after `ceil((t + 20) / 20) * 20` ticks past its start age
// (hunt-mob.test.ts, `WINDOW_RATES`): 10 000 ms is 200 ticks, so 220 ticks at either rate (+20 ticks per second at 20 tps, per 2 s at 10 tps).
for (const { rate, maxMs } of [{ rate: 20, maxMs: 30_000 }, { rate: 10, maxMs: 50_000 }]) {
  test(`a blaze the reflex killed makes the observation window wait for nothing at ${rate} tps: failed, observation_exhausted, no leg priced`, async () => {
    const clock = createFakeClock({ mode: "mocked" });
    using _timers = clock.install();
    const s = scene([blaze(CORPSE, 3)], { rate, clock });
    const start = s.bot.time.age;
    const result = await clock.settle(huntMob(s.bot, { ...REQUEST, observeForMs: 10_000 }, {}, s.gatheringAt(1, () => reflexKills(s.bot, CORPSE))), maxMs);
    assert.equal(result.status, "failed", JSON.stringify(result));
    assert.equal(result.termination, "observation_exhausted");
    assert.deepEqual(s.engaged, []);
    assert.equal(s.bot.time.age - start, 220, "the window is 220 server ticks at either rate");
    assert.equal(s.gathers.calls, EXPECTED_GATHERS, "an `available` that still sees the corpse wakes the hunt into more gathers");
  });
}

test("a hunt of two rods that killed its own target and carries one asks no leg of the corpse while it observes", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const s = scene([blaze(CORPSE, 3)], { clock });
  const effects: HuntMobDependencies = { ...s.base, engageTarget: async (target) => { s.engaged.push(target.id); reflexKills(s.bot, target.id); return died(2, 3); } };
  const result = await clock.settle(huntMob(s.bot, { ...REQUEST, count: 2, observeForMs: 10_000 }, {}, effects), 30_000);
  assert.deepEqual(s.engaged, [CORPSE], "the one engagement is the hunt's own kill");
  assert.equal(result.status, "partial");
  assert.equal(result.termination, "observation_exhausted");
  assert.equal(result.hunt.targetDeathsObserved, 1);
  assert.equal(result.hunt.gained, 1);
});

// The real mode-B sequence: the reflex interrupts the hunt, kills while the hunt is suspended, and the same hunt resumes (T13).
for (const rate of [20, 10]) {
  test(`the same hunt resumed after a reflex killed its target while it was suspended skips the corpse at ${rate} tps`, async () => {
    const clock = createFakeClock({ mode: "mocked" });
    using _timers = clock.install();
    const s = scene([blaze(CORPSE, 3)], { rate, clock });
    const added = listenersAddedSince(s.bot);
    const cancel = new AbortController(), lifetime = new AbortController();
    const effects: HuntMobDependencies = { ...s.base, gatherLoadedDrops: async () => { if (++s.gathers.calls === 1) { cancel.abort(new Error("the reflex takes the body")); throw cancel.signal.reason; } return 0; } };
    const run = createCollectMobDropAction(s.bot, fakeNavigation, fakeCombat, createDiscardedItems(), effects, new Budgets())
      .begin(parseHuntMobRequest({ mob_name: "blaze", drop_name: "blaze_rod", count: 1, observe_for_ms: 0 }), lifetime.signal, () => {});
    const first = await clock.settle(run({ signal: cancel.signal }), 30_000);
    assert.equal(first.termination, "interrupted");
    reflexKills(s.bot, CORPSE);
    const second = await clock.settle(run({}), 30_000);
    assert.equal(second.termination, "no_loaded_targets", JSON.stringify(second));
    assert.match("error" in second ? second.error : "", /HUNT_TARGET_NOT_LOADED/);
    assert.deepEqual(s.engaged, []);
    assert.deepEqual(second.hunt.targets, []);
    assert.equal(added("entityDead"), 1, "the listener lives as long as the request's lifetime, not the run's signal");
    lifetime.abort();
    assert.equal(added("entityDead"), 0, "the lifetime's end releases the listener");
  });
}

// T6: the listener is gone after each exit.
for (const exit of ["completion", "a cancel of the run"] as const) {
  test(`no entityDead listener is left after ${exit}`, async () => {
    const s = scene([blaze(CORPSE, 3)]);
    const added = listenersAddedSince(s.bot);
    const stop = new AbortController();
    const effects = s.gatheringAt(1, () => { if (exit !== "completion") stop.abort(new Error("cancelled")); });
    await huntMob(s.bot, REQUEST, { signal: stop.signal }, effects).catch(() => undefined);
    assert.equal(added("entityDead"), 0);
  });
}

test("no entityDead listener is left when the lifetime was already over at begin", () => {
  const s = scene([blaze(CORPSE, 3)]);
  const added = listenersAddedSince(s.bot);
  const lifetime = new AbortController();
  lifetime.abort();
  createCollectMobDropAction(s.bot, fakeNavigation, fakeCombat, createDiscardedItems(), s.base, new Budgets())
    .begin(parseHuntMobRequest({ mob_name: "blaze", drop_name: "blaze_rod", count: 1 }), lifetime.signal, () => {});
  assert.equal(added("entityDead"), 0);
});
