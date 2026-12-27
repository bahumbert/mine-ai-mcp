// Combat a3 Task 3, integration: the real hostile reflex, driver, settlement and evade with navigation stubbed at its
// runtime boundary. A hurt bot with no cover permitted and a shooter out of reach: its first flight runs out of server
// ticks (`flight_ran_out`), the second flight is admitted once from A, runs A -> B, is remembered at B and stands down
// there (no third flight, the entry on the receipt). A stopped server ends the first flight by wall
// (`flight_wall_expired`): no second flight. Own file: it imports nothing from the other hostile tests.
import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import type { NavigationRuntime } from "../../navigation/index.js";
import { MineflayerWorldView } from "../../navigation/mineflayer/world.js";
import { BodyAbort } from "../../session/abort.js";
import { ActionRunner } from "../../session/action-runner.js";
import { engagingCombat } from "../../test-support/combat.js";
import { createFakeBot, createFakeClock, flush, itemOf, listenersAddedSince } from "../../test-support/fake-bot/index.js";
import { serverTickPace } from "../../world/server-tick-pace.js";
import { answeredEvadeKind, answeredResponses, evadeStartScope, responseScope, secondFlightScope } from "../control/combat/scopes/response.js";
import { ReflexDriver } from "../control/driver.js";
import { CombatPerception } from "../perception/combat/observations.js";
import { swingReadiness } from "../weapons/swing-readiness.js";
import { attachHostileReflex } from "./hostile.js";
import { FoeMarks } from "../state/foe-marks.js";

/** A is where the first flight ends, B where the second one does. */
const CELL_A = new Vec3(0, 64, 0);
const MOVE_TO_B = 8;
const CELL_B = new Vec3(MOVE_TO_B, 64, 0);
const SKELETON = 7;
const HURT = 6; // under critical_health 8: the cover is not permitted here, so a flight is the answer

async function scene(ticksPerSecond: number,
  options: { readonly moveOnSecond?: boolean; readonly finishFirst?: boolean; readonly placesBlock?: boolean;
    readonly health?: number; readonly carried?: Record<string, number>; readonly keepsDefaultCover?: boolean } = {}) {
  const clock = createFakeClock({ mode: "mocked" });
  const installed = clock.install();
  const h = createFakeBot({ clock, server: { ticksPerSecond, startAge: 1_000 }, username: "SpentRangedBot", position: CELL_A.clone(),
    groundY: null, carried: options.carried ?? { diamond_sword: 1 }, health: options.health ?? HURT,
    entities: { [SKELETON]: { name: "skeleton", kind: "Hostile mobs", position: new Vec3(5.5, 64, 0) } } });
  const { bot } = h;
  // Ranged by what it holds (`isRangedAttacker`), not by its species.
  bot.entities[SKELETON]!.equipment[0] = itemOf(bot.registry, "bow");
  const addedListeners = listenersAddedSince(bot);
  const pace = serverTickPace(bot), readiness = swingReadiness(bot);
  const runner = new ActionRunner({ clock, worldAge: () => bot.time.age });
  const driver = new ReflexDriver(bot, runner, { now: clock.now });
  const perception = new CombatPerception(bot, new FoeMarks());
  const routes = { count: 0, starts: [] as string[] };
  const navigation = {
    world: new MineflayerWorldView(bot), onEvent: () => () => {}, active: false, cancel: () => undefined,
    // A flight nothing outruns: the route runs until the evade's own clock stops it.
    navigate: async ({ signal, stopSignal }: { signal?: AbortSignal; stopSignal?: AbortSignal }) => {
      routes.count++;
      routes.starts.push(bot.entity.position.floored().toString());
      if (routes.count === 2 && options.moveOnSecond) {
        bot.entity.position.x += MOVE_TO_B;
        bot.entities[SKELETON]!.position.x += MOVE_TO_B;
      }
      // Route 1 walks A -> B and returns completed; the flight goes on from B (a second leg) until its clock ends it there:
      // the settlement happens at B, the start at A. `placesBlock` puts a block one cell from A during that flight (the
      // flight's own construction beside its start cell).
      if (routes.count === 1 && options.finishFirst) {
        bot.entity.position.x += MOVE_TO_B;
        bot.entities[SKELETON]!.position.x += MOVE_TO_B;
        if (options.placesBlock) h.world.setCell(new Vec3(1, 63, 0), "cobblestone");
        return { status: "completed" as const, reason: "the route reached its goal", elapsedMs: 0 };
      }
      const stop = AbortSignal.any([signal!, stopSignal!]);
      if (!stop.aborted) await new Promise<void>((resolve) => stop.addEventListener("abort", () => resolve(), { once: true }));
      return { status: "stopped" as const, reason: "the clock ended the route", elapsedMs: 0 };
    },
  } as unknown as NavigationRuntime;
  const controller = engagingCombat(bot, async () => { throw new Error("no fight is expected against a shooter out of reach"); });
  const hostile = attachHostileReflex(bot, driver, navigation, controller, perception);
  const reasons: string[] = [];
  const decisions: unknown[] = [];
  const stopTransitions = driver.onTransition((event) => {
    if (event.kind !== "decision") return;
    decisions.push(event.evidence);
    const reason = (event.evidence as { decision?: { reason?: string } }).decision?.reason;
    if (reason) reasons.push(reason);
  });
  if (!options.keepsDefaultCover)
    await controller.policy.edit({ operation: "set", expected_revision: controller.policy.snapshot().revision,
      changes: { combat: { hide: "never" } }, lifetime: { kind: "session" }, reason: "No cover is permitted: the flight is the answer" });
  const policy = () => controller.policy.effective;
  /** Advance the fake clock until the condition holds; the bound is game time and holds at 10 tps too. */
  async function until(description: string, condition: () => boolean, maxMs = 90_000): Promise<void> {
    for (let passed = 0; !condition() && passed < maxMs; passed += 50) await clock.advance(50);
    assert.ok(condition(), `${description}: not reached within ${maxMs} ms of clock; ${JSON.stringify({ routes, active: hostile.activeResponse(),
      reasons, at: bot.entity.position.floored().toString(), last: JSON.stringify(decisions.at(-1)) })}`);
  }
  const answeredAt = (capability: "combat.evade" | "combat.evade_second") => driver.answered.find(capability,
    (capability === "combat.evade" ? responseScope(bot, policy, "evade") : secondFlightScope(bot, policy)).scope);
  return { ...h, driver, runner, controller, hostile, routes, reasons, decisions, until, answeredAt, policy, clock, addedListeners,
    async [Symbol.asyncDispose]() {
      runner.cancelActive("fixture closes");
      await clock.settle(Promise.resolve(hostile[Symbol.asyncDispose]()), 10_000);
      await driver[Symbol.asyncDispose]();
      stopTransitions(); controller.releasePolicyObservation?.();
      readiness[Symbol.dispose](); pace[Symbol.dispose](); perception[Symbol.dispose]();
      installed[Symbol.dispose]();
    } };
}

type Scene = Awaited<ReturnType<typeof scene>>;

/** The first flight, run until its clock ended it and its answer is retained at A. */
async function firstFlightSpent(f: Scene, kind: string): Promise<void> {
  await f.until("the first flight runs", () => f.hostile.activeResponse() === "evade" && f.routes.count === 1);
  assert.match(f.reasons.at(-1) ?? "", /evade response.*hurt: health is below the engagement minimum/);
  await f.until("the first flight is answered", () => f.answeredAt("combat.evade") !== null);
  assert.equal(f.answeredAt("combat.evade")?.failure.kind, kind);
}

for (const rate of [20, 10]) test(`a spent ranged flight gets one second flight A->B, then stands down at B with its entry (${rate} tps)`, async () => {
  await using f = await scene(rate, { moveOnSecond: true });
  await firstFlightSpent(f, "flight_ran_out");
  assert.equal(answeredEvadeKind(f.bot, f.policy, f.driver), "flight_ran_out");
  assert.equal(answeredResponses(f.bot, f.policy, f.driver, [SKELETON]).has("evade_second"), false, "the second flight is still open at A");

  await f.until("the second flight is admitted and runs", () => f.routes.count === 2);
  assert.match(f.reasons.at(-1) ?? "", /second_flight: the first flight ran out of time; one more before contact defence/);
  assert.equal(f.routes.starts[1], CELL_A.toString(), "the second flight starts at A, where the first ended");
  assert.equal(f.bot.entity.position.floored().x, MOVE_TO_B, "it moved A -> B");
  assert.equal(f.answeredAt("combat.evade"), null, "the first-flight scope is absent at B");

  await f.until("the second flight is remembered", () => f.answeredAt("combat.evade_second") !== null);
  const second = f.answeredAt("combat.evade_second")!;
  assert.equal(second.failure.kind, "second_flight_spent");
  await f.until("the stand-down at B names the second entry", () =>
    JSON.stringify(f.decisions.at(-1)).includes(`"evade_second","entry":${second.id}`));
  assert.equal(f.hostile.activeResponse(), null, "stood down: no response runs");
  assert.doesNotMatch(JSON.stringify(f.decisions.at(-1)), /"response":"evade","entry"/, "B has no ordinary first-flight entry");
  assert.match(JSON.stringify(f.decisions.at(-1)), /"a3DecisionVersion":2/, "the selection receipt carries the a3 version");
  await f.clock.advance(5_000);
  assert.equal(f.routes.count, 2, "no third flight under unchanged premises");
  // N1: the second flight's start cell A is answered with both entries; a walk back there starts no third flight.
  f.bot.entity.position.x = CELL_A.x;
  assert.deepEqual([...answeredResponses(f.bot, f.policy, f.driver, [SKELETON])].sort(), ["evade", "evade_second"],
    "the second flight's start cell A is answered too");
  await f.clock.advance(10_000);
  assert.equal(f.routes.count, 2, "no third flight from A");
  assert.match(JSON.stringify(f.decisions.at(-1)), /COMBAT_CONSTRAINED/);
});

const CREEPER = 9;
const SECOND_SKELETON = 8;
/** Health 20 and nothing carried: a creeper at 3 blocks is an explosive escape, and no weapon or block answers it. */
const BARE_HANDED = { health: 20, carried: {} };

/** Retain start answers at A, as a whole flight stores them, claimed against `claimed`. */
function seedStartAnswers(f: Scene, answers: readonly (readonly ["first" | "second", string])[], claimed: readonly number[] = [SKELETON]) {
  return answers.map(([flight, kind]) => {
    const base = flight === "first" ? responseScope(f.bot, f.policy, "evade") : secondFlightScope(f.bot, f.policy);
    return f.driver.answered.remember(evadeStartScope(f.bot, base, claimed), { kind, why: "seeded: a flight from A failed" });
  });
}

/** A creeper 3 blocks from A, after the start answers were claimed. */
function creeperWalksUp(f: Scene): void {
  f.entities.spawn({ id: CREEPER, name: "creeper", kind: "Hostile mobs", position: new Vec3(3, 64, 0) });
}

// B1 of the level 7 pre-push review: the start answer of a flight from the skeleton also refused the flight from a creeper
// that walked up later, and the bot fought it bare-handed or stood still.
for (const rate of [20, 10]) for (const row of [
  { name: "no start answer", answers: [], keepsDefaultCover: true },
  { name: "a first flight that ran out", answers: [["first", "flight_ran_out"]], keepsDefaultCover: true },
  { name: "a blocked first flight", answers: [["first", "blocked"]], keepsDefaultCover: true },
  { name: "both flights spent", answers: [["first", "flight_ran_out"], ["second", "second_flight_spent"]], keepsDefaultCover: true },
  { name: "a blocked first flight and no cover permitted", answers: [["first", "blocked"]], keepsDefaultCover: false },
] as const) test(`after ${row.name} against a skeleton still tracked, a new creeper is fled from A (${rate} tps)`, async () => {
  await using f = await scene(rate, { ...BARE_HANDED, keepsDefaultCover: row.keepsDefaultCover });
  f.bot.entities[SKELETON]!.position.x = 60;
  seedStartAnswers(f, row.answers);
  creeperWalksUp(f);
  await f.until("the flight from the creeper runs", () => f.routes.count === 1, 5_000);
  assert.match(f.reasons.at(-1) ?? "", /evade response for creeper#9 .*explosive: creeper at 3 blocks/);
});

for (const rate of [20, 10]) test(`the skeleton that only moved keeps the start answer, a creeper reads it as absent, and with the creeper gone it holds again (${rate} tps)`, async () => {
  await using f = await scene(rate, BARE_HANDED);
  const [start] = seedStartAnswers(f, [["first", "blocked"]]);
  f.bot.entities[SKELETON]!.position.x = 7.5;
  const standsDownOnStart = () => {
    const last = JSON.stringify(f.decisions.at(-1) ?? null);
    return last.includes("COMBAT_CONSTRAINED") && last.includes(`"evade","entry":${start!.id}`);
  };
  await f.until("the reflex stands down on the start answer", standsDownOnStart, 5_000);
  assert.equal(f.routes.count, 0, "the same shooter, moved, is still answered");
  assert.equal(answeredEvadeKind(f.bot, f.policy, f.driver, [SKELETON]), "blocked");

  creeperWalksUp(f);
  await f.until("the flight from the creeper runs", () => f.routes.count === 1, 5_000);
  assert.equal(answeredResponses(f.bot, f.policy, f.driver, [SKELETON, CREEPER]).has("evade"), false);
  assert.equal(answeredEvadeKind(f.bot, f.policy, f.driver, [SKELETON, CREEPER]), null);

  // A cancel stores no answer: what A holds after it is what was seeded.
  await f.driver.cancel("hostile_reflex", new BodyAbort({ kind: "cancelled", by: "runtime" }, "Test cancels the flight."));
  f.entities.remove(CREEPER);
  await f.until("the reflex stands down on the start answer again", standsDownOnStart, 5_000);
  await f.clock.advance(5_000);
  assert.equal(f.routes.count, 1, "the newcomer gone: no further flight");
});

// Attackers that take turns: the second failed flight from A must not drop the first attacker from A's start answer.
for (const rate of [20, 10]) test(`a failed flight from A against a creeper keeps A answered for the skeleton fled before (${rate} tps)`, async () => {
  await using f = await scene(rate, { ...BARE_HANDED, finishFirst: true });
  seedStartAnswers(f, [["first", "blocked"]]);
  f.bot.entities[SKELETON]!.position.x = 60;
  creeperWalksUp(f);
  await f.until("the flight from the creeper is settled at B", () => f.answeredAt("combat.evade") !== null);
  assert.equal(f.routes.starts[0], CELL_A.toString());
  await f.driver.cancel("hostile_reflex", new BodyAbort({ kind: "cancelled", by: "runtime" }, "Test walks the bot back."));
  f.bot.entity.position.x = CELL_A.x;
  for (const id of [SKELETON, CREEPER])
    assert.equal(answeredResponses(f.bot, f.policy, f.driver, [id]).has("evade"), true, `entity ${id} was fled from A`);
});

for (const rate of [20, 10]) test(`of two skeletons claimed, one that walked off keeps the start answer and one gone from the client ends it (${rate} tps)`, async () => {
  await using f = await scene(rate, BARE_HANDED);
  f.entities.spawn({ id: SECOND_SKELETON, name: "skeleton", kind: "Hostile mobs", position: new Vec3(6.5, 64, 1.5) });
  seedStartAnswers(f, [["first", "blocked"]], [SKELETON, SECOND_SKELETON]);
  f.bot.entities[SECOND_SKELETON]!.position.x = 60;
  await f.until("the reflex stands down", () => /COMBAT_CONSTRAINED/.test(JSON.stringify(f.decisions.at(-1))), 5_000);
  assert.equal(f.routes.count, 0, "the one left in contact was claimed: still answered");
  f.entities.remove(SECOND_SKELETON);
  await f.until("the flight runs once a claimed threat is gone", () => f.routes.count === 1, 5_000);
});

// A flight settled at B (route 1 completed there, its clock ended the flight at B) is also answered at A, where it started:
// a bot walked back to A finds the evade answered there, so the flight cannot be bought again by moving before it fails.
// The flight's own block change beside A (a placed block, a door, a dug bank) does not end that answer: it reads the cell
// as the flight left it. It lasts while the shooter it fled is there; once that one is gone, A is an ordinary cell again.
for (const rate of [20, 10]) test(`a flight that ends at B stays answered at its start cell A while its shooter lives (${rate} tps)`, async () => {
  await using f = await scene(rate, { finishFirst: true, placesBlock: true });
  await f.until("the flight is settled at B", () => f.answeredAt("combat.evade") !== null);
  assert.equal(f.answeredAt("combat.evade")?.failure.kind, "flight_ran_out");
  assert.equal(f.bot.entity.position.floored().x, MOVE_TO_B, "the flight ended at B");
  f.bot.entity.position.x = CELL_A.x;
  assert.ok(answeredResponses(f.bot, f.policy, f.driver, [SKELETON]).has("evade"),
    "the start cell A stays answered after the flight's own block placement");
  f.entities.remove(SKELETON);
  assert.equal(answeredResponses(f.bot, f.policy, f.driver, []).has("evade"), false,
    "the shooter gone: A is no longer answered, so an ordinary first flight may start there");
});

// The next action from the start cell: route 1 completed at B and the flight's clock ended it there (its second leg from B);
// its one second flight ran from B (admitted at once there, as the rig shows). Back at A the start answer admits one second
// flight from A, which settles at A (it does not move), so no third flight starts from that cell.
for (const rate of [20, 10]) test(`back at the start cell, one second flight runs from A and no third follows (${rate} tps)`, async () => {
  await using f = await scene(rate, { finishFirst: true });
  await f.until("the flight is settled at B", () => f.answeredAt("combat.evade") !== null);
  await f.until("the second flight from B is remembered at B and ended", () =>
    f.answeredAt("combat.evade_second") !== null && f.hostile.activeResponse() === null);
  assert.equal(f.routes.starts[2], CELL_B.toString(), "the second flight from B ran where the first one ended");
  const before = f.routes.count;
  f.bot.entity.position.x = CELL_A.x;
  await f.until("a flight from A runs", () => f.routes.count > before);
  assert.equal(f.routes.starts[before], CELL_A.toString(), "the flight after the walk back starts at A");
  assert.match(f.reasons.at(-1) ?? "", /second_flight/);
  await f.until("the second flight is remembered at A", () => f.answeredAt("combat.evade_second") !== null);
  assert.equal(f.answeredAt("combat.evade_second")?.failure.kind, "second_flight_spent");
  await f.clock.advance(5_000);
  assert.equal(f.routes.count, before + 1, "no third flight from A under unchanged premises");
});

// The claim fixes which threats the start answer lasts for: one gone before the settlement still ends it.
test("a shooter gone during the flight ends the answer of the flight's start cell", async () => {
  await using f = await scene(20);
  const start = evadeStartScope(f.bot, responseScope(f.bot, f.policy, "evade"), [SKELETON]);
  f.entities.remove(SKELETON);
  f.driver.answered.remember(start, { kind: "flight_ran_out", why: "seeded: the flight ran out after the shooter left" });
  assert.equal(f.driver.answered.find(start.capability, start.scope), null);
});

// The failure path: a response that throws after moving the body answers the cell it started in as well.
test("a response that throws after moving the body answers its start scope too", async () => {
  const { bot } = createFakeBot();
  await using driver = new ReflexDriver(bot, new ActionRunner());
  const scope = (cell: string) => ({ capability: "evade", response: "evade", scope: cell, facts: () => null, permissions: () => null });
  let cell = "A";
  driver.register({
    name: "hostile_reflex",
    sense: () => ({ kind: "observed", danger: true, evidence: true }),
    decide: () => ({ kind: "respond", response: true, name: "evade", reason: "Observed aggression." }),
    facts: () => scope(cell),
    startScope: () => scope(cell),
    act: async () => { cell = "B"; throw new Error("Native movement rejected"); },
    failure: () => null,
    continuation: () => ({ kind: "resume" }),
    describe: () => null,
    limits: () => ({ ceilingTicks: 12_000, noProgressTicks: 12_000, standDownTicks: 40 }),
  });
  bot.emit("physicsTick");
  await flush();
  assert.equal(driver.answered.find("evade", "B")?.failure.kind, "execution_failed", "the settled cell");
  assert.equal(driver.answered.find("evade", "A")?.failure.kind, "execution_failed", "the start cell");
});

// Under a stopped server the reflex runner's own no-progress limit ends the first flight before the evade's wall does
// (measured: `reflex_limit`); that answer keeps its old meaning and earns no second flight either.
for (const rate of [20, 10]) test(`a first flight a stopped server ended gets no second flight (${rate} tps)`, async () => {
  await using f = await scene(rate);
  f.server.stop();
  await f.until("the first flight runs", () => f.hostile.activeResponse() === "evade" && f.routes.count === 1);
  await f.until("the first flight is answered", () => f.answeredAt("combat.evade") !== null);
  assert.ok(f.bot.time.age <= 1_000 + 1, `the world age stood still at ${f.bot.time.age}`);
  assert.equal(f.answeredAt("combat.evade")?.failure.kind, "reflex_limit");
  await f.clock.advance(5_000);
  assert.equal(f.routes.count, 1, "no game budget was spent, so no second flight");
  assert.equal(f.answeredAt("combat.evade_second"), null);
  assert.equal(f.hostile.activeResponse(), null);
  assert.match(JSON.stringify(f.decisions.at(-1)), /COMBAT_CONSTRAINED/);
});

// `flight_wall_expired` is what settlement stores when the evade's wall backstop ended the flight (T3p, its own tests
// run the evade clock with a stopped server); here the reflex reads that retained kind at the same premises.
// The genuine ticks-ended case is the A->B test above.
for (const rate of [20, 10]) test(`a retained flight_wall_expired admits no second flight (${rate} tps)`, async () => {
  await using f = await scene(rate);
  f.driver.answered.remember(responseScope(f.bot, f.policy, "evade"), { kind: "flight_wall_expired", why: "seeded: the wall ended it" });
  await f.until("the reflex stands down", () => /COMBAT_CONSTRAINED/.test(JSON.stringify(f.decisions.at(-1))));
  await f.clock.advance(5_000);
  assert.equal(f.routes.count, 0, "no flight of any kind");
  assert.equal(f.hostile.activeResponse(), null);
});

for (const rate of [20, 10]) test(`a second flight cancelled at A stores no answer; it is permitted again from A and the first answer is kept (${rate} tps)`, async () => {
  await using f = await scene(rate);
  await firstFlightSpent(f, "flight_ran_out");
  await f.until("the second flight runs", () => f.routes.count === 2);
  await f.driver.cancel("hostile_reflex", new BodyAbort({ kind: "cancelled", by: "runtime" }, "Test cancels the second flight."));
  assert.equal(f.answeredAt("combat.evade_second"), null, "a cancel stores no second flight answer");
  assert.equal(f.answeredAt("combat.evade")?.failure.kind, "flight_ran_out", "the first flight's answer is kept");
  await f.until("the second flight runs again from A", () => f.routes.count === 3);
  assert.equal(f.routes.starts[2], CELL_A.toString());
  assert.match(f.reasons.at(-1) ?? "", /second_flight/);
});

for (const rate of [20, 10]) test(`a death during the second flight stores neither answer and the new life starts an ordinary first flight (${rate} tps)`, async () => {
  await using f = await scene(rate);
  await firstFlightSpent(f, "flight_ran_out");
  await f.until("the second flight runs", () => f.routes.count === 2);
  f.combat.setHealth(0);
  await f.clock.advance(150);
  assert.equal(f.answeredAt("combat.evade_second"), null);
  assert.equal(f.answeredAt("combat.evade"), null, "death ends the answered store");
  // The fake restarts physics 1.5 s after a respawn position; wait for that answer so teardown finds a settled bot.
  await f.clock.settle(new Promise<void>((resolve) => f.bot.once("physicsTick", resolve)), 2_000);
  // The respawned bot (20 health, bare hands) is a new life: its flight is an ordinary first one, never a second flight.
  assert.equal(f.routes.count, 3, "the new life's first flight is the only one started after the death");
  assert.match(f.reasons.at(-1) ?? "", /outmatched: killing 1 skeleton/);
  assert.equal(f.reasons.filter((reason) => /second_flight/.test(reason)).length, 1, "the one second flight was the pre-death one");
});

for (const rate of [20, 10]) test(`closing the reflex after the stand-down leaves nothing and fires nothing later (${rate} tps)`, async () => {
  const f = await scene(rate, { moveOnSecond: true });
  await firstFlightSpent(f, "flight_ran_out");
  await f.until("the second flight ran and its answer is kept", () => f.answeredAt("combat.evade_second") !== null);
  await f[Symbol.asyncDispose]();
  for (const event of ["physicsTick", "health", "entityDead", "entityGone", "death", "time"]) assert.equal(f.addedListeners(event), 0, event);
  const routes = f.routes.count, decisions = f.decisions.length;
  await f.clock.advance(100_000, 1_000);
  assert.equal(f.routes.count, routes, "no flight after the close");
  assert.equal(f.decisions.length, decisions, "no decision after the close");
  await flush();
});
