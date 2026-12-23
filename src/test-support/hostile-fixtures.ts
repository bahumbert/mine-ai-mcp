// Shared fixtures of the four hostile test files (hostile.test.ts, hostile-session.test.ts, hostile-held.test.ts, hostile-engagement.test.ts): a fake world, the reflex stack and the scripted encounters.
import assert from "node:assert/strict";
import { Vec3 } from "vec3";
import { SqlBotData, readNotificationSummary } from "../bot-data/index.js";
import { ActionRunner, type ActionRunnerOptions } from "../session/action-runner.js";
import { engagingCombat } from "./combat.js";
import { type FakeBot, type FakeBotOptions, type FakeCell, type FakeEntitySpec, createFakeBot, createFakeClock, listenersAddedSince } from "./fake-bot/index.js";
import { MineflayerWorldView } from "../navigation/mineflayer/world.js";
import type { NavigationRuntime } from "../navigation/index.js";
import { CombatPerception } from "../survival/perception/combat/observations.js";
import { FoeMarks } from "../survival/state/foe-marks.js";
import { executeHostileResponse } from "../survival/control/combat/respond.js";
import { completeResponse, encounterReceipt } from "../survival/control/combat/settlement.js";
import type { CombatController, CombatOutcome } from "../survival/control/combat/contract.js";
import { ReflexDriver } from "../survival/control/driver.js";
import { attachSurvivalReceipts } from "../survival/evidence/receipts.js";
import { SurvivalObserver } from "../survival/evidence/status.js";
import type { HostileResponse } from "../survival/policy/combat/response.js";
import { attachHostileReflex } from "../survival/reflexes/hostile.js";
import { swingReadiness } from "../survival/weapons/swing-readiness.js";
import { evadeBudgetTicks, EVADE_WALL_FACTOR } from "../survival/responses/evade-clock.js";
import { COMBAT_LIMITS } from "../survival/control/combat/limits.js";
import { MS_PER_ON_TIME_TICK, serverPacedWallMs } from "../world/world-age.js";
import { z } from "zod";
import { defineAction, actionResultSchema } from "../actions/action.js";
import { exactBlockGoal } from "../navigation/goals/index.js";
import { createMovementPolicy } from "../navigation/movements/policy.js";

/** What a skeleton's arrow costs the bot (`projectile-hit-bot`: 3 on easy) and the most clock its flight takes in these scenes (48 blocks at 1.6 a tick: 30 server ticks). */
export const ARROW_DAMAGE = 3;
export const ARROW_FLIGHT_MS = 2_000;

/** The clock runs a slice at a time until the shot has landed on the bot (her health fell), at most `limitMs`: the test then reads the state the hit left. */
export async function landed(fixture: { readonly bot: FakeBot; readonly clock: { advance(ms: number): Promise<void> } }, limitMs: number): Promise<void> {
  const before = fixture.bot.health;
  for (let passed = 0; fixture.bot.health >= before && passed < limitMs; passed += 50) await fixture.clock.advance(50);
  assert.ok(fixture.bot.health < before, `the shot did not land within ${limitMs} ms of clock`);
}

/** A hostile the bot sees at the start, `x` blocks along the row the bot stands on (its size is the game's). */
export function hostile(name: string, x: number): FakeEntitySpec {
  return { name, kind: "Hostile mobs", position: new Vec3(x, 64, 0) };
}

/** The ten cells of a closed shelter around the bot at (0, 64, 0): four sides at two levels, the cap and the floor. */
export function sealedCells(): Record<string, FakeCell> {
  const cells: Record<string, FakeCell> = { "0,66,0": "stone", "0,63,0": "stone" };
  for (const [x, z] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) for (const y of [64, 65]) cells[`${x},${y},${z}`] = "stone";
  return cells;
}

/**
 * The hostile stays in sight of a bot sealed in stone. The game would hide it behind the walls (the fake's raycast
 * stops at them), but these tests are about the reflex's answer to a hostile in sight under the hide bar, so the
 * ray is scripted clear: what the old fixture's world did for every ray.
 */
export function seeThroughShelter(bot: FakeBot): void {
  bot.world.raycast = () => null;
}

/** Check response resources before fixture disposal, then outlive every retired response/claim deadline. */
export function watchStalledCleanup(fixture: ReflexFixture): () => Promise<void> {
  const assertListeners = watchJourneyListeners(fixture);
  const timers = fixture.clock.pendingTimers();
  const globals = fixture.clock.pendingGlobalTimers();
  let transitions = 0;
  const stop = fixture.driver.onTransition((event) => {
    if (event.kind === "outcome" || event.kind === "phase") transitions++;
  });
  return async () => {
    if (fixture.bot.entities[7]) fixture.entities.remove(7);
    assertListeners();
    assert.equal(fixture.clock.pendingTimers(), timers);
    assert.equal(fixture.clock.pendingGlobalTimers(), globals);
    const outcomes = fixture.recorded().length;
    const before = transitions;
    const evadeWall = evadeBudgetTicks(fixture.controller.policy.combat) * MS_PER_ON_TIME_TICK * EVADE_WALL_FACTOR;
    const claimWall = serverPacedWallMs(COMBAT_LIMITS.ceilingTicks);
    await fixture.clock.advance(Math.max(evadeWall, claimWall) + 1, 1_000);
    assert.equal(fixture.recorded().length, outcomes, "retired responses cannot settle again");
    assert.equal(transitions, before, "retired deadlines cannot publish another outcome or hold");
    assert.equal(fixture.runner.status().busy, false);
    assert.equal(fixture.clock.pendingTimers(), timers);
    assert.equal(fixture.clock.pendingGlobalTimers(), globals);
    assertListeners();
    stop();
  };
}

/** What a test sets on the fake bot at the start, and how its runner is configured (its clock is the fake bot's). */
export interface FixtureOptions extends Pick<FakeBotOptions, "clock" | "entities" | "carried" | "slots" | "cells" | "overrides" | "health" | "food" | "server" | "simulatePhysics"> {
  readonly runner?: Omit<ActionRunnerOptions, "clock">;
  readonly onHeldEnded?: () => void;
  /** Where the bot stands and the floor under it; the open-air origin of the reflex tests when omitted. */
  readonly stand?: { readonly position: Vec3; readonly groundY: number };
  /** The navigation the reflex and the runner use, made on the fixture's bot; a double that only answers `navigate` when omitted. */
  readonly navigationOn?: (bot: FakeBot) => NavigationRuntime;
  /** The marks the perception reads; none marked when omitted. */
  readonly foes?: FoeMarks;
}

/** The recorded encounter receipts, oldest first. */
export function encounterReceipts(data: SqlBotData) {
  return data
    .read(
      "SELECT json_extract(payload_json, '$.evidence.outcome') AS payload_json FROM events WHERE event_type = 'survival_outcome' AND json_extract(payload_json, '$.source') = 'hostile_reflex' ORDER BY event_id",
    )
    .map(row => JSON.parse(String(row.payload_json)));
}

/** The recorded encounters, oldest first, as `response -> outcome`. */
export function recordedEncounters(data: SqlBotData): string[] {
  return encounterReceipts(data).map(payload => `${payload.response} -> ${payload.outcome}`);
}

/** Observe the real callback without replacing its threat evidence or registration behavior. */
function watchHeldEnded(driver: ReflexDriver, onHeldEnded: () => void): void {
  const register = driver.register.bind(driver);
  driver.register = (definition) => {
    const heldEnded = definition.heldEnded;
    return register(heldEnded ? { ...definition, heldEnded: (held, observed, decision) => {
      onHeldEnded();
      return heldEnded(held, observed, decision);
    } } : definition);
  };
}

export function reflexFixture(engage: CombatController["engage"], navigate: NavigationRuntime["navigate"] = async () => ({ status: "completed", elapsedMs: 0 }), options: FixtureOptions = {}) {
  const { bot, clock, combat, world, inventory, entities, server } = createFakeBot({
    clock: options.clock,
    server: options.server,
    username: "ReflexBot",
    position: options.stand?.position ?? new Vec3(0, 64, 0),
    simulatePhysics: options.simulatePhysics,
    // Open air without building material: hiding cannot dig or place here.
    // A diamond sword keeps lifecycle tests above fight_margin; explicit equipment replaces it.
    groundY: options.stand?.groundY ?? null,
    entities: options.entities,
    // A cap block, so a hide the decision picks is one whose shell can close (P4-26 part 3); a test with its own `carried` says its own.
    carried: options.carried ?? { diamond_sword: 1, cobblestone: 32 },
    health: options.health,
    food: options.food,
    slots: options.slots,
    cells: options.cells,
    overrides: options.overrides,
  });
  swingReadiness(bot); // Installed before actions by the connected runtime.
  const data = SqlBotData.create({
    storage: { kind: "temporary" },
    identity: { worldId: "reflex-test", scope: { kind: "bot", botId: "reflex-bot" } },
  });
  const runner = new ActionRunner({ clock, worldAge: () => bot.time.age, ...options.runner });
  const navigation = options.navigationOn?.(bot) ?? {
    world: new MineflayerWorldView(bot),
    onEvent: () => () => {},
    active: false,
    cancel: () => undefined,
    navigate,
  } as unknown as NavigationRuntime;
  const controller = engagingCombat(bot, engage);
  const driver = new ReflexDriver(bot, runner, { now: clock.now });
  const perception = new CombatPerception(bot, options.foes ?? new FoeMarks());
  if (options.onHeldEnded) watchHeldEnded(driver, options.onHeldEnded);
  const attached = attachHostileReflex(bot, driver, navigation, controller, perception);
  const status = new SurvivalObserver(bot, runner, driver, controller);
  const receipts = attachSurvivalReceipts(bot, data, runner, driver, controller, status, navigation);
  // Connection services share the body pacer; capture their baseline before any response adds listeners.
  const deathListenersAtRest = bot.listenerCount("death");
  const observer = {
    ...attached,
    async close() {
      await attached[Symbol.asyncDispose]();
      await driver[Symbol.asyncDispose]();
      receipts[Symbol.dispose]();
      status[Symbol.dispose]();
      perception[Symbol.dispose]();
    },
  };
  return {
    bot,
    clock,
    /** What other actors do: hurt the bot, shoot her, kill a mob. */
    combat,
    world,
    inventory,
    /** The packets the client wrote, in order. */
    server,
    /** The server's entities after the start: `spawn` a mob the bot meets later, `remove` one. */
    entities,
    driver,
    runner,
    navigation,
    controller,
    observer,
    perception,
    data,
    summary: () => readNotificationSummary(data, bot.username),
    recorded: () => recordedEncounters(data),
    /** One client tick at once, with no time passing: a test reads the state the tick left before the promise queue runs. */
    tick: () => bot.emit("physicsTick"),
    /** The `death` listeners an idle bot has: the fake's own and the code under test's. */
    deathListenersAtRest,
  };
}

export type ReflexFixture = ReturnType<typeof reflexFixture>;

/** A real failed shell around blaze #61, with navigation and combat answering at their runtime boundary. */
export function occupiedHideJourney(ticksPerSecond: number, ending: "evade" | "fight" | "failed" | "deflect" | "death" | "no_floor",
  options: { navigate?: NavigationRuntime["navigate"]; atRefusal?: (fixture: ReflexFixture) => void;
    engage?: CombatController["engage"] } = {}) {
  const fixture = reflexFixture(async (id, signal, movement) => {
    if (options.engage) return options.engage(id, signal, movement);
    fixture.entities.remove(id);
    return died(id);
  }, async (input) => {
    if (fixture.observer.activeResponse() === "hide") {
      if (options.navigate) return options.navigate(input);
      if (ending === "failed") return { status: "stopped", reason: "withdrawal route unavailable", elapsedMs: 0 };
      fixture.bot.entities[61]!.position.x = 100;
    }
    return { status: "completed", elapsedMs: 0 };
  }, { clock: createFakeClock({ mode: "mocked" }), server: { ticksPerSecond, startAge: 1_000 },
    health: 2, carried: { cobblestone: 32, diamond_sword: 1 },
    cells: { ...sealedCells(), "0,63,0": ending === "no_floor" ? "air" : "bedrock", "1,64,0": "air" },
    entities: { 61: { name: "blaze", kind: "Hostile mobs", position: new Vec3(ending === "no_floor" ? 8 : 1.5, 64, 0.5) } } });
  fixture.bot.entity.position.set(0.5, 64, 0.5);
  const raycast = fixture.bot.world.raycast;
  const remember = fixture.driver.answered.remember.bind(fixture.driver.answered);
  let refusalSeen = false;
  fixture.driver.answered.remember = (scope, failure, temporal) => {
    const entry = remember(scope, failure, temporal);
    if (scope.response === "hide" && !refusalSeen) {
      refusalSeen = true;
      seeThroughShelter(fixture.bot);
      // An external hit invalidates the perception cached behind the shell before the new decision.
      fixture.combat.hurt(61, null, 1);
      if (ending === "fight") fixture.bot.health = 20;
      if (ending === "death") fixture.combat.setHealth(0);
      if (ending === "deflect" && !fixture.bot.entities[62]) fixture.entities.spawn({ id: 62, name: "fireball",
        position: new Vec3(2, 65, 0.5), velocity: new Vec3(-1, 0, 0) });
      options.atRefusal?.(fixture);
    }
    return entry;
  };
  const navigations = { count: 0 };
  return { ...fixture, navigations,
    action: walkRequest(fixture.navigation, navigations, "navigate", () => {
      seeThroughShelter(fixture.bot);
      fixture.tick();
      fixture.bot.world.raycast = raycast;
    }),
    async [Symbol.asyncDispose]() { await fixture.observer.close(); fixture.data.close(); } };
}

/** Request cleanup is checked before fixture disposal can retire any retained response listener. */
export function watchJourneyListeners(fixture: ReflexFixture): () => void {
  const botAdded = listenersAddedSince(fixture.bot);
  const clientAdded = listenersAddedSince(fixture.bot._client);
  return () => {
    for (const event of ["physicsTick", "entityHurt", "entityDead", "entityGone", "time", "health", "death", "game", "mount", "dismount", "end"])
      assert.equal(botAdded(event), 0, `request retained bot ${event} listener`);
    for (const event of ["entity_status", "explosion"])
      assert.equal(clientAdded(event), 0, `request retained client ${event} listener`);
  };
}

/** The response a bot at 11 health runs for `directive`, settled and read as its encounter receipt. */
export async function evadeReceipt(fixture: ReflexFixture, directive: HostileResponse, signal = new AbortController().signal) {
  const response = await executeHostileResponse(fixture.bot, fixture.navigation, fixture.controller, directive, fixture.observer.threats, 11, signal);
  return encounterReceipt(completeResponse(response, signal));
}

export function died(targetId: number): CombatOutcome {
  return {
    kind: "died",
    targetId,
    attacks: 1,
    stylesUsed: ["melee"],
    weaponsUsed: ["hand"],
    shieldRaisedSwings: 0,
    projectileGuards: 0,
    explosions: 0,
  };
}

/** Let the claimed response run to its recorded event, or give up after a bounded number of turns. */
export async function until(condition: () => boolean, turns = 50): Promise<boolean> {
  for (let turn = 0; turn < turns; turn += 1) {
    if (condition()) return true;
    await new Promise((resolve) => setImmediate(resolve));
  }
  return condition();
}

/**
 * A bounded walk request: its result is what the route answered. With `startReflex` its first run starts the reflex's
 * fight and ends `cancelled` once the reflex has taken its body; a resumed run (or a run with none) navigates once.
 */
export function walkRequest(navigation: NavigationRuntime, navigations: { count: number }, name: string, startReflex?: () => void) {
  const input = z.object({});
  let attempts = 0;
  return defineAction({
    name,
    description: "walk to a block",
    inputSchema: input,
    resultSchema: actionResultSchema({}),
    formatResult: (result) => result.status,
    parse: (value: unknown) => input.parse(value),
    execution: { kind: "resumable_task" },
    begin: () => async (context) => {
      if (++attempts === 1 && startReflex) {
        const preempted = new Promise<void>((resolve) => context.signal!.addEventListener("abort", () => resolve(), { once: true }));
        startReflex();
        await preempted;
        return { status: "cancelled" as const, error: "interrupted" };
      }
      const route = await navigation.navigate({ movements: createMovementPolicy(), goal: exactBlockGoal({ x: 60, y: 64, z: 0 }) });
      navigations.count += 1;
      return route.status === "completed" ? { status: "succeeded" as const } : { status: "failed" as const, error: `route ${route.status}` };
    },
  });
}

/** A fight neither side can win: the engage waits for its abort, then reports itself cancelled. Time is the fake bot's clock. */
export function standoffScene(...zombies: number[]) {
  return standoffSceneOn(undefined, ...zombies);
}

/** The same standoff on a server at `server.ticksPerSecond` (20 by default). */
export function standoffSceneOn(server: FakeBotOptions["server"], ...zombies: number[]) {
  const clock = createFakeClock({ mode: "mocked" });
  const installed = clock.install();
  const engaged: number[] = [];
  const fixture = reflexFixture(
    async (targetId, signal) => {
      engaged.push(targetId);
      await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
      return { ...died(targetId), kind: "cancelled", attacks: 0 };
    },
    undefined,
    {
      runner: { cancelGraceMs: 500 },
      clock,
      server,
      entities: Object.fromEntries(zombies.map((id, index) => [id, hostile("zombie", 3 + index)])),
    },
  );
  /** Time passes in 50 ms slices of the fake clock, with a physics tick at each. */
  const pass = (ms: number) => fixture.clock.advance(ms);
  const decision = () => JSON.stringify(fixture.driver.snapshot()[0]?.decision ?? null);
  const active = () => fixture.runner.status().activeAction?.action === "hostile_reflex";
  const close = async () => {
    try { await fixture.observer[Symbol.asyncDispose](); }
    finally { fixture.data.close(); installed[Symbol.dispose](); }
  };
  return { ...fixture, engaged, pass, active, decision, close };
}
