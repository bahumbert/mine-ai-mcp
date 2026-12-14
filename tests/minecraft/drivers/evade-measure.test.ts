// The evade measurement driver and its land and water scenes, with no server: the path metrics, the receipt reading, the run on the fake bot at 20 and 10 tps, and the fixtures' geometry.
// check-reads: tests/minecraft/scenarios/measure/evade/*.yaml
import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import test from "node:test";
import { loadScenario, scenarioDefinitionSchema } from "mine-labs";
import { createFakeBot, createFakeClock, listenersAddedSince } from "../../../src/test-support/fake-bot/index.ts";
import { arenaFrame, type ArenaFrame } from "../arena/frame.ts";
import { scenarioTestContext } from "../scenario-test-context.ts";
import type { ScenarioCall } from "../scenario.ts";
import { evadeOutcomeRow } from "./evade-event-row.ts";
import { evadeReceipts, measureParams, pathMetrics, run, type PathSample } from "./evade-measure.ts";

const directory = new URL("../scenarios/measure/evade/", import.meta.url);
const files = readdirSync(directory).filter((file) => file.endsWith(".yaml")).sort();
/** The four water scenes (plan 2026-12-14-armour-and-flight, B1) have their own checks; the eighteen land scenes keep theirs. */
const waterFiles = files.filter((file) => file.startsWith("measure-evade-water-"));
const landFiles = files.filter((file) => !waterFiles.includes(file));

const sample = (n: number, x: number, mobs: [number, number, number, number][] = [], y = -60, z = 0.5): PathSample =>
  ({ n, ms: n * 50, age: 24_000 + n, x, y, z, mobs, wet: false, dry: true });

test("pathMetrics: a straight flight from the evade's start to its final position, the nearest mob over the window", () => {
  // The bot walks east 0.4 a sample; one mob starts 6 behind and falls back 0.1 a sample.
  const samples = Array.from({ length: 31 }, (_, i) => sample(i * 2, 0.5 + 0.4 * i, [[7, -5.5 + 0.3 * i, -60, 0.5]]));
  const found = pathMetrics(samples, { x: 0.5, y: -60, z: 0.5 }, { x: 12.5, y: -60, z: 0.5 });
  assert.ok(found);
  assert.deepEqual([found.from, found.to], [0, 30]);
  assert.equal(found.metrics.samples, 31);
  assert.ok(Math.abs(found.metrics.pathLength - 12) < 1e-9);
  assert.ok(Math.abs(found.metrics.displacement - 12) < 1e-9);
  assert.equal(found.metrics.straightness, 1);
  assert.equal(found.metrics.rise, 0);
  assert.equal(found.metrics.spanMs, 3000);
  assert.ok(Math.abs(found.metrics.nearestMin! - 6) < 1e-9, "the mob starts 6 behind");
  assert.ok(Math.abs(found.metrics.nearestEnd! - 9) < 1e-9, "the gap grows 0.1 a sample: 6 + 0.1 x 30");
  assert.equal(found.metrics.inReach, 0);
});

test("pathMetrics: a winding, climbing path is less straight and reports the height gained; a mob in reach is counted", () => {
  const samples = [sample(0, 0.5, [[1, -1, -60, 0.5]]), sample(2, 2.5, [[1, 1.5, -60, 0.5]], -60, 2.5), sample(4, 2.5, [[1, 2.5, -60, 1.5]], -59, 2.5), sample(6, 5.5, [], -58, 0.5)];
  const found = pathMetrics(samples, { x: 0.5, y: -60, z: 0.5 }, { x: 5.5, y: -58, z: 0.5 });
  assert.ok(found);
  assert.equal(found.metrics.rise, 2);
  assert.equal(found.metrics.heightSpan, 2);
  assert.ok(found.metrics.straightness < 0.8, `straightness ${found.metrics.straightness}`);
  assert.equal(found.metrics.inReach, 2, "the mob was within 2 blocks at the first and third samples");
  assert.equal(found.metrics.nearestEnd, null, "no mob loaded at the last sample");
});

test("pathMetrics: no start in the samples, or no positions, gives null", () => {
  assert.equal(pathMetrics([sample(0, 40)], { x: 0.5, y: -60, z: 0.5 }, { x: 5, y: -60, z: 0.5 }), null);
  assert.equal(pathMetrics([sample(0, 0.5)], undefined, { x: 5, y: -60, z: 0.5 }), null);
  assert.equal(pathMetrics([], { x: 0.5, y: -60, z: 0.5 }, { x: 5, y: -60, z: 0.5 }), null);
});

const at = (n: number, age: number, x: number, wet: boolean, dry: boolean, mobs: [number, number, number, number][] = []): PathSample =>
  ({ n, ms: n * 50, age, x, y: -60, z: 0.5, mobs, wet, dry });

test("water window: ignores dry pre-roll before the mob loads and measures landing from the wet start", () => {
  const mob: [number, number, number, number][] = [[7, -3, -60, 0.5]];
  const samples = [at(0, 1000, 0.5, false, true), at(2, 1020, 1.5, true, false, mob), at(4, 1040, 3.5, false, true, mob)];
  const found = pathMetrics(samples, { x: 1.5, y: -60, z: 0.5 }, { x: 3.5, y: -60, z: 0.5 }, { elapsedTicks: 20 });
  assert.ok(found);
  assert.deepEqual([found.from, found.to, found.metrics.ageToDry], [1, 2, 20]);
});

test("water window: includes repeated end positions through the elapsed tick bound and one packet step", () => {
  const mob: [number, number, number, number][] = [[7, -3, -60, 0.5]];
  const samples = [at(0, 1000, 0.5, true, false, mob), at(2, 1020, 3.5, false, true, mob),
    at(4, 1040, 1.5, true, false, mob), at(6, 1060, 3.5, false, true, mob), at(8, 1080, 5.5, true, false, mob)];
  const found = pathMetrics(samples, { x: 0.5, y: -60, z: 0.5 }, { x: 3.5, y: -60, z: 0.5 }, { elapsedTicks: 40 });
  assert.ok(found);
  assert.deepEqual([found.from, found.to, found.metrics.samples, found.metrics.endDry], [0, 3, 4, true]);
});

test("water window: missing mob, matching start, world age or elapsed ticks is unprovable", () => {
  const mob: [number, number, number, number][] = [[7, -3, -60, 0.5]];
  const start = { x: 0.5, y: -60, z: 0.5 }, end = { x: 3.5, y: -60, z: 0.5 };
  assert.equal(pathMetrics([at(0, 1000, 0.5, true, false)], start, end, { elapsedTicks: 20 }), null);
  assert.equal(pathMetrics([at(0, 1000, 2.1, true, false, mob)], start, end, { elapsedTicks: 20 }), null);
  assert.equal(pathMetrics([{ ...at(0, 1000, 0.5, true, false, mob), age: null }], start, end, { elapsedTicks: 20 }), null);
  assert.equal(pathMetrics([at(0, 1000, 0.5, true, false, mob), { ...at(2, 1020, 1.5, false, true, mob), age: null }],
    start, end, { elapsedTicks: 20 }), null);
  assert.equal(pathMetrics([at(0, 1000, 0.5, true, false, mob)], start, end, { elapsedTicks: null }), null);
});

test("pathMetrics: a flight from water lands at the sample of age 1060 from a start at 1000: 60 ticks to dry, split reach", () => {
  // Five sampled ticks of swimming (wet, the mob 5, 4, then 2 blocks behind), then dry ground; the mob is in reach at the sample
  // of age 1040 (wet) and at the sample of age 1060 (dry: the landing).
  const samples = [at(0, 1000, 0.5, true, false, [[7, -4.5, -60, 0.5]]), at(2, 1020, 1.5, true, false, [[7, -2.5, -60, 0.5]]),
    at(4, 1040, 2.5, true, false, [[7, 0.5, -60, 0.5]]), at(6, 1060, 3.5, false, true, [[7, 1.5, -60, 0.5]]), at(8, 1080, 4.5, false, true, [])];
  const found = pathMetrics(samples, { x: 0.5, y: -60, z: 0.5 }, { x: 4.5, y: -60, z: 0.5 });
  assert.ok(found);
  assert.equal(found.metrics.ageToDry, 60, "the landing sample's age less the start's");
  assert.equal(found.metrics.clientTicksToDry, 6, "three samples of two client ticks each, from the start to the landing");
  assert.equal(found.metrics.nearestWetMin, 2, "the nearest mob while wet: 2 blocks at the sample of age 1040");
  assert.equal(found.metrics.inReachWet, 1, "only the wet sample of age 1040 has the mob within 2 blocks");
  assert.equal(found.metrics.inReachDry, 1, "the dry sample of age 1060 has the mob within 2 blocks; reach counts split at the landing");
  assert.equal(found.metrics.endDry, true);
});

test("pathMetrics: a flight that never reaches dry ground has no ticks to dry and does not end dry", () => {
  const samples = [at(0, 1000, 0.5, true, false, [[7, -4.5, -60, 0.5]]), at(2, 1020, 1.5, true, false, [[7, -3.5, -60, 0.5]]),
    at(4, 1040, 2.5, true, false, [[7, -2.5, -60, 0.5]])];
  const found = pathMetrics(samples, { x: 0.5, y: -60, z: 0.5 }, { x: 2.5, y: -60, z: 0.5 });
  assert.ok(found);
  assert.deepEqual([found.metrics.ageToDry, found.metrics.clientTicksToDry, found.metrics.endDry, found.metrics.inReachDry], [null, null, false, 0]);
  assert.equal(found.metrics.nearestWetMin, 5, "the mob stays 5 blocks behind while the body swims");
});

test("pathMetrics: a body dry at its start has 0 ticks to dry, and a sample without a world age gives no age ticks but still a client-tick count", () => {
  const dryStart = pathMetrics([at(0, 1000, 0.5, false, true), at(2, 1020, 1.5, false, true)], { x: 0.5, y: -60, z: 0.5 }, { x: 1.5, y: -60, z: 0.5 });
  assert.deepEqual([dryStart?.metrics.ageToDry, dryStart?.metrics.clientTicksToDry, dryStart?.metrics.nearestWetMin], [0, 0, null]);
  const noAge = pathMetrics([{ ...at(0, 1000, 0.5, true, false), age: null }, { ...at(2, 1020, 1.5, false, true), age: null }],
    { x: 0.5, y: -60, z: 0.5 }, { x: 1.5, y: -60, z: 0.5 });
  assert.deepEqual([noAge?.metrics.ageToDry, noAge?.metrics.clientTicksToDry], [null, 2]);
});

/** A survival_outcome row as read_recent_events returns it (the shared row of `evade-flight.test.ts`). */
const row = (source: string, outcome: Record<string, unknown>) => evadeOutcomeRow(-60, outcome, source);
const evade = (extra: Record<string, unknown> = {}) => ({ response: "evade", outcome: "capability_limit", reason: "outmatched", healthBefore: 20, healthAfter: 14,
  elapsedTicks: 300, elapsedMs: 15_000, goalRefreshes: 7, attacks: 4, knocks: 0, startPosition: { x: 0.5, y: -60, z: 0.5 }, finalPosition: { x: 12.5, y: -60, z: 0.5 },
  ends: [{ id: 7, name: "zombie", distance: 11.2, firstDistance: 6.5, gained: 4.7, advancing: true, basis: null }], ...extra });

test("evadeReceipts reads the measured fields, skips a cancelled evade followed by a footing recovery, and ignores other sources", () => {
  const events = [row("hostile_reflex", evade({ outcome: "cancelled" })), row("recover_footing", {}), row("hostile_reflex", evade()), row("other", evade()),
    { type: "chat", payload: {} }, row("hostile_reflex", { response: "fight", outcome: "safe_separation" })];
  const receipts = evadeReceipts(events);
  assert.deepEqual(receipts.map((entry) => [entry.receipt.outcome, entry.skip]), [["cancelled", true], ["capability_limit", false]]);
  const kept = receipts.find((entry) => !entry.skip)!.receipt;
  assert.deepEqual([kept.elapsedTicks, kept.goalRefreshes, kept.attacks, kept.healthBefore, kept.healthAfter, kept.reason], [300, 7, 4, 20, 14, "outmatched"]);
  assert.deepEqual(kept.ends, [{ id: 7, name: "zombie", distance: 11.2, firstDistance: 6.5, gained: 4.7, advancing: true, basis: null }]);
});

interface Fixture { readonly rate: number; readonly melee: boolean; readonly spawns: number[][]; readonly place?: string; readonly arena?: ArenaFrame; readonly mobSpeed?: number;
  /** The feet at the start; the default (0.5, 64, 0.5) when omitted. The path is sampled only near the receipt's start, so a path test puts the feet there. */
  readonly position?: { x: number; y: number; z: number } }

function runFixture({ rate, melee, spawns, place = "tunnel", arena, mobSpeed, position }: Fixture, events: unknown[]) {
  const clock = createFakeClock({ mode: "mocked" });
  const harness = createFakeBot({ clock, health: 7, server: { ticksPerSecond: rate }, ...(position === undefined ? {} : { position }) });
  const { bot } = harness;
  const order = Promise.withResolvers<ScenarioCall>();
  const chats: string[] = [];
  const calls: { action: string; input: unknown }[] = [];
  let applied: Record<string, unknown> = {};
  bot.chat = (text: string) => {
    chats.push(text);
    const effect = /^\/effect give \S+ minecraft:(\w+) 180 (\d+) true$/u.exec(text);
    if (effect) {
      const id = Object.values(bot.registry.effects).find((candidate) => candidate.name.toLowerCase() === effect[1])!.id;
      bot.entity.effects[id] = { id, amplifier: Number(effect[2]), duration: 3600 };
    }
  };
  const context = scenarioTestContext({ bot, ...(arena === undefined ? {} : { arena }), scenario: scenarioDefinitionSchema.parse({
    params: { mob: "zombie", place, melee, health: 7, ...(mobSpeed === undefined ? {} : { mobSpeed }), target: [55, -60, 0], spawns }, goal: { kind: "completion" } }),
    call: async (action, input) => {
      calls.push({ action, input });
      if (action === "view_status") return { survivalPolicy: { revision: "1", effective: { combat: { hide: "never", ...applied } } } } as ScenarioCall;
      if (action === "set_survival_policy") { applied = (input as { changes: { combat: Record<string, unknown> } }).changes.combat; return { result: { status: "succeeded" } } as ScenarioCall; }
      if (action === "navigate") { bot.entity.position.x += 0.25; return order.promise; }
      return { action, durationMs: 0, summary: "events", result: { status: "succeeded", source: { queryIds: ["events"] },
        events, readThroughEventId: events.length, remainingEventCount: 0 } } as ScenarioCall;
    } });
  const finish = () => order.resolve({ action: "navigate", durationMs: 0, summary: "order", result: { status: "succeeded" } } as ScenarioCall);
  const added = listenersAddedSince(bot);
  /** T6: after any exit the path sampler and the death observer have left the bot. */
  const assertNothingLeft = () => {
    for (const event of ["physicsTick", "death", "spawn"]) assert.equal(added(event), 0, `${event} listener left behind`);
    assert.equal(clock.pendingGlobalTimers(), 0, "a timer left behind");
  };
  return { clock, context, chats, calls, events, finish, harness, assertNothingLeft };
}

test("run in a lane: the order's target and every summon are the scene's cells moved into the lane", async () => {
  const lane = arenaFrame({ x: 0, z: 1536 });
  const f = runFixture({ rate: 20, melee: true, spawns: [[-6.5, -60, 0.5], [-8.5, -60, -0.5]], arena: lane }, []);
  using _timers = f.clock.install();
  const pending = run(f.context);
  await f.clock.advance(3_000);
  f.events.push(row("hostile_reflex", evade()));
  await f.clock.advance(5_000);
  await f.clock.settle(pending, 1_000);
  assert.deepEqual(f.chats.filter((text) => text.startsWith("/summon")),
    ["/summon minecraft:zombie -6.5 -60 1536.5 {PersistenceRequired:1b}", "/summon minecraft:zombie -8.5 -60 1535.5 {PersistenceRequired:1b}"]);
  assert.deepEqual(f.calls.find((call) => call.action === "navigate")!.input, { x: 55, y: -60, z: 1536, range: 2 });
});

for (const rate of [20, 10]) {
  test(`run at ${rate} tps: sets melee ${rate === 20 ? "off" : "on"} and bow off, gives resistance, summons the mobs, records the first kept evade`, async () => {
    const melee = rate !== 20;
    const spawns = [[-6.5, -60, 0.5], [-8.5, -60, -0.5], [-8.5, -60, 1.5]];
    const f = runFixture({ rate, melee, spawns }, []);
    using _timers = f.clock.install();
    const pending = run(f.context);
    await f.clock.advance(3_000);
    assert.equal(f.chats.filter((text) => text.startsWith("/summon minecraft:zombie ")).length, 3);
    assert.deepEqual(f.chats.filter((text) => text.startsWith("/summon")), spawns.map((spawn) => `/summon minecraft:zombie ${spawn.join(" ")} {PersistenceRequired:1b}`));
    f.events.push(row("hostile_reflex", evade()));
    await f.clock.advance(5_000);
    const result = await f.clock.settle(pending, 1_000);
    assert.equal(result.status, "succeeded", result.detail ?? "");
    const policy = f.calls.find((call) => call.action === "set_survival_policy")!.input as { changes: { combat: Record<string, unknown> } };
    assert.deepEqual(policy.changes.combat, { hide: "never", melee, bow: false });
    assert.ok(f.chats[0]!.startsWith("/effect give") && f.chats[0]!.includes("resistance 180 3"), "resistance first, before any mob");
    const detail = JSON.parse(result.detail ?? "{}") as { count: number; melee: boolean; place: string; deaths: number; evades: number; healthStart: number;
      evade: { outcome: string; attacks: number; elapsedTicks: number; ends: { gained: number }[] } };
    assert.deepEqual([detail.count, detail.melee, detail.place, detail.deaths, detail.evades, detail.healthStart], [3, melee, "tunnel", 0, 1, 7]);
    assert.deepEqual([detail.evade.outcome, detail.evade.attacks, detail.evade.elapsedTicks, detail.evade.ends[0]!.gained], ["capability_limit", 4, 300, 4.7]);
    f.assertNothingLeft();
    await f.clock.advance(60_000);
    f.assertNothingLeft();
  });

  // T4/T13: the wait for the first evade is bounded in server ticks (900), at either rate: 45 s of fake time at 20 tps, 90 s at 10 tps.
  test(`run at ${rate} tps: an order that never ends and never evades fails "not exercised" after 900 server ticks, not before`, async () => {
    const f = runFixture({ rate, melee: true, spawns: [[-2.5, -60, 0.5]], place: "open" }, []);
    using _timers = f.clock.install();
    const startTick = f.harness.server.gameTime;
    const pending = run(f.context);
    let settled = false;
    void pending.then(() => { settled = true; }, () => { settled = true; });
    const boundMs = (900 / rate) * 1000;
    await f.clock.advance(boundMs - 5_000);
    assert.ok(f.harness.server.gameTime - startTick < 900, "fewer than 900 server ticks have passed");
    assert.equal(settled, false, "still waiting 5 s of fake time before the bound");
    await f.clock.advance(15_000);
    const result = await f.clock.settle(pending, 1_000);
    assert.equal(result.status, "failed");
    assert.match(result.detail ?? "", /not exercised: no evade receipt/u);
    f.assertNothingLeft();
  });

  test(`run at ${rate} tps: a stopped server fails the wait for the evade with a stall, and nothing is left behind`, async () => {
    const f = runFixture({ rate, melee: true, spawns: [[-2.5, -60, 0.5]], place: "open" }, []);
    using _timers = f.clock.install();
    const pending = run(f.context);
    await f.clock.advance(3_000);
    f.harness.server.stop();
    const tick = f.harness.server.gameTime;
    await assert.rejects(f.clock.settle(pending, 60_000), /stalled/u);
    assert.equal(f.harness.server.gameTime, tick, "world age stood still");
    f.assertNothingLeft();
  });
}

test("measureParams bounds (T10): health 1 to 19, 1 to 6 spawns, a mob speed above 0 and at most 1, a place from the list", () => {
  const frame = arenaFrame({ x: 0, z: 0 });
  const base = { mob: "zombie", place: "open", melee: true, health: 7, target: [55, -60, 0], spawns: [[-2.5, -60, 0.5]] };
  const ok = (change: Record<string, unknown>) => measureParams(frame).safeParse({ ...base, ...change }).success;
  assert.deepEqual([ok({}), ok({ health: 0 }), ok({ health: 1 }), ok({ health: 19 }), ok({ health: 20 })], [true, false, true, true, false]);
  const spawn = [-2.5, -60, 0.5];
  assert.deepEqual([ok({ spawns: [] }), ok({ spawns: [spawn] }), ok({ spawns: Array(6).fill(spawn) }), ok({ spawns: Array(7).fill(spawn) })], [false, true, true, false]);
  assert.deepEqual([ok({ mobSpeed: 0 }), ok({ mobSpeed: 0.0001 }), ok({ mobSpeed: 1 }), ok({ mobSpeed: 1.01 })], [false, true, true, false]);
  assert.deepEqual([ok({ place: "cave" }), ok({ place: "tunnel" }), ok({ mob: "Zombie" }), ok({ extra: 1 }), ok({ place: "water" })], [false, true, false, false, true]);
});

test("pathMetrics match bound (T10): a sample 1.5 blocks from the evade's start counts as the start, 1.6 does not", () => {
  const start = { x: 0.5, y: -60, z: 0.5 };
  assert.ok(pathMetrics([sample(0, 2.0)], start, { x: 5, y: -60, z: 0.5 }) !== null, "1.5 blocks away is the start");
  assert.equal(pathMetrics([sample(0, 2.1)], start, { x: 5, y: -60, z: 0.5 }), null, "1.6 blocks away is not");
});

test("run: a scene with mobSpeed summons every mob with that movement speed, and records it", async () => {
  const f = runFixture({ rate: 20, melee: true, spawns: [[-2.5, -60, 0.5]], place: "open", mobSpeed: 0.35, position: { x: 0.5, y: -60, z: 0.5 } }, []);
  using _timers = f.clock.install();
  const pending = run(f.context);
  await f.clock.advance(3_000);
  f.events.push(row("hostile_reflex", evade()));
  await f.clock.advance(5_000);
  const result = await f.clock.settle(pending, 1_000);
  assert.equal(result.status, "succeeded", result.detail ?? "");
  assert.deepEqual(f.chats.filter((text) => text.startsWith("/summon")),
    ['/summon minecraft:zombie -2.5 -60 0.5 {PersistenceRequired:1b,attributes:[{id:"minecraft:movement_speed",base:0.35}]}']);
  assert.equal((JSON.parse(result.detail ?? "{}") as { mobSpeed: number | null }).mobSpeed, 0.35);
  const path = (JSON.parse(result.detail ?? "{}") as { path: Record<string, unknown> | null }).path;
  assert.ok(path, "the run records the path metrics");
  assert.deepEqual(["ageToDry", "clientTicksToDry", "nearestWetMin", "inReachWet", "inReachDry", "endDry"].filter((key) => key in path),
    ["ageToDry", "clientTicksToDry", "nearestWetMin", "inReachWet", "inReachDry", "endDry"], "the water fields reach the run detail");
  const window = (JSON.parse(result.detail ?? "{}") as { window: unknown[][] }).window;
  assert.ok(window.length > 0);
  assert.deepEqual(window[0]!.slice(7), [false, true], "each recorded sample includes wet and dry");
});

test("run: water without a loaded mob reports an unprovable window, not a never-landed path", async () => {
  const f = runFixture({ rate: 20, melee: false, spawns: [[-2.5, -60, 0.5]], place: "water", position: { x: 0.5, y: -60, z: 0.5 } }, []);
  using _timers = f.clock.install();
  const pending = run(f.context);
  await f.clock.advance(3_000);
  f.events.push(row("hostile_reflex", evade()));
  await f.clock.advance(5_000);
  const result = await f.clock.settle(pending, 1_000);
  const detail = JSON.parse(result.detail ?? "{}") as { path: unknown; window: unknown; evade: { elapsedTicks: number } };
  assert.equal(result.status, "succeeded");
  assert.deepEqual([detail.path, detail.window, detail.evade.elapsedTicks], [null, "unprovable", 300]);
  f.assertNothingLeft();
});

test("run: an order that ends with no evade is not exercised and says so; it never waits past the bound", async () => {
  const f = runFixture({ rate: 20, melee: true, spawns: [[-6.5, -60, 0.5]], place: "open" }, []);
  using _timers = f.clock.install();
  const pending = run(f.context);
  await f.clock.advance(3_000);
  f.finish();
  await f.clock.advance(2_000);
  const result = await f.clock.settle(pending, 1_000);
  assert.equal(result.status, "failed");
  assert.match(result.detail ?? "", /not exercised: no evade receipt/u);
});

test("run: a measured evade that ended in a death is a result, not a failure", async () => {
  const f = runFixture({ rate: 20, melee: false, spawns: [[-6.5, -60, 0.5]], place: "open" }, []);
  using _timers = f.clock.install();
  const pending = run(f.context);
  await f.clock.advance(3_000);
  f.events.push(row("hostile_reflex", evade({ outcome: "bot_died", healthAfter: 0, ends: [] })));
  await f.clock.advance(5_000);
  const result = await f.clock.settle(pending, 1_000);
  assert.equal(result.status, "succeeded");
  assert.equal((JSON.parse(result.detail ?? "{}") as { evade: { outcome: string } }).evade.outcome, "bot_died");
});

// ---- the ten scenes -------------------------------------------------------------------------------------------------

const key = (x: number, y: number, z: number) => `${x},${y},${z}`;

/** The flat world's bedrock and the scene's reset and setup `fill` commands. */
function worldOf(commands: readonly string[]) {
  const cells = new Map<string, string>();
  for (const command of commands) {
    const match = /^fill (-?\d+) (-?\d+) (-?\d+) (-?\d+) (-?\d+) (-?\d+) (\S+)$/u.exec(command);
    if (!match) continue;
    const [x1, y1, z1, x2, y2, z2] = match.slice(1, 7).map(Number) as [number, number, number, number, number, number];
    for (let x = Math.min(x1, x2); x <= Math.max(x1, x2); x++) for (let y = Math.min(y1, y2); y <= Math.max(y1, y2); y++)
      for (let z = Math.min(z1, z2); z <= Math.max(z1, z2); z++) {
        if (match[7] === "air" && y !== -64) cells.delete(key(x, y, z));
        else cells.set(key(x, y, z), match[7]!);
      }
  }
  const block = (x: number, y: number, z: number) => cells.get(key(x, y, z)) ?? (y === -64 ? "bedrock" : "air");
  return { block, solid: (x: number, y: number, z: number) => !["air", "water"].includes(block(x, y, z)),
    water: (x: number, y: number, z: number) => block(x, y, z) === "water",
    waterAbove: (y: number) => [...cells].some(([position, name]) => name === "water" && Number(position.split(",")[1]) > y) };
}

test("eighteen scenes: one per place x mob count x mob speed x melee arm, named for their params", async () => {
  assert.equal(landFiles.length, 18);
  const cells = new Set<string>();
  for (const file of landFiles) {
    const scenario = await loadScenario(new URL(file, directory).pathname);
    const [, place, count, speed, melee] = /^measure-evade-(\w+)-(\d)z(-fast|-catch)?-melee-(on|off)\.yaml$/u.exec(file)!;
    assert.equal(scenario.name, file.replace(/\.yaml$/u, ""));
    assert.equal((scenario.params as { mobSpeed?: number }).mobSpeed, { "-fast": 0.35, "-catch": 0.5 }[speed ?? ""]);
    if (speed) assert.equal(place, "open", "the fast-mob cells are on open ground");
    cells.add(`${place}-${count}${speed ?? ""}-${melee}`);
    for (const lane of [{ x: 0, z: 0 }, { x: 0, z: 1536 }]) {
      const params = measureParams(arenaFrame(lane)).parse(scenario.params);
      assert.equal(params.place, place);
      assert.equal(params.melee, melee === "on");
      assert.equal(params.spawns.length, Number(count));
      assert.equal(params.mob, "zombie");
      assert.ok(params.spawns.every((spawn) => spawn[2] - lane.z >= -1 && spawn[2] - lane.z <= 2 && spawn[0] < 0), "behind the actor, inside the lane's frame");
    }
    assert.equal(scenario.players[0]!.health, 7, "hurt: a healthy bot with melee on fights and never evades; a declared 20 would wait for a health update the server never sends");
    assert.equal((scenario.params as { health: number }).health, 7);
    assert.deepEqual(scenario.goal, { kind: "all", timeout: 180, goals: [{ kind: "completion", who: "Actor" }] });
  }
  assert.equal(cells.size, 18);
});

test("each scene's geometry: the actor, the mobs and every cell along the centre line to the target stand on a floor with head room, climbing at most one block", async () => {
  for (const file of landFiles) {
    const scenario = await loadScenario(new URL(file, directory).pathname);
    const world = worldOf([...(scenario.reset ?? []), ...(scenario.setup ?? [])]);
    const floor = (x: number, y: number, z: number) => world.solid(x, y - 1, z) || y - 1 <= -61;
    const standable = (x: number, y: number, z: number) => floor(x, y, z) && !world.solid(x, y, z) && !world.solid(x, y + 1, z);
    const params = scenario.params as { place: string; target: [number, number, number]; spawns: [number, number, number][] };
    const pos = scenario.players[0]!.pos;
    assert.ok(Array.isArray(pos), `${file}: the actor position is a coordinate triple`);
    const actor: [number, number, number] = [Number(pos[0]), Number(pos[1]), Number(pos[2])];
    assert.ok(standable(Math.floor(actor[0]), Math.floor(actor[1]), Math.floor(actor[2])), `${file}: actor start`);
    for (const [x, y, z] of params.spawns) assert.ok(standable(Math.floor(x), Math.floor(y), Math.floor(z)), `${file}: mob at ${x} ${y} ${z}`);
    let feet = Math.floor(actor[1]);
    for (let x = 0; x <= params.target[0]; x++) {
      const rise = [feet - 1, feet, feet + 1].find((candidate) => standable(x, candidate, 0));
      assert.notEqual(rise, undefined, `${file}: centre line blocked at x ${x}`);
      assert.ok(Math.abs(rise! - feet) <= 1, `${file}: step of more than one block at x ${x}`);
      if (params.place !== "open") {
        for (const z of [-1, 0, 1]) assert.ok(standable(x, rise!, z) && !world.solid(x, rise! + 2, z) && world.solid(x, rise! + 3, z), `${file}: roofed, 3 wide at x ${x} z ${z}`);
        for (const z of [-2, 2]) assert.ok(world.solid(x, rise!, z) && world.solid(x, rise! + 1, z), `${file}: walled at x ${x} z ${z}`);
      }
      feet = rise!;
    }
    assert.equal(feet, params.target[1], `${file}: the target height is where the line ends`);
    if (params.place === "stepped") assert.equal(feet - Math.floor(actor[1]), 11, `${file}: climbs 11 blocks`);
  }
});

test("the four water scene files are present", () => {
  assert.deepEqual(waterFiles, ["measure-evade-water-drowned-open.yaml", "measure-evade-water-drowned-shore-side.yaml",
    "measure-evade-water-guardian-shore-side.yaml", "measure-evade-water-guardian-shore-stand.yaml"]);
});

for (const file of waterFiles) {
  test(`${file}: starts wet or dry as intended, with submerged mob and unobstructed water and shore`, async () => {
    const scenario = await loadScenario(new URL(file, directory).pathname);
    const world = worldOf([...(scenario.reset ?? []), ...(scenario.setup ?? [])]);
    const dry = (x: number, y: number, z: number) => world.solid(x, y - 1, z) && !world.water(x, y - 1, z) &&
      world.block(x, y, z) === "air" && world.block(x, y + 1, z) === "air";
    const pos = scenario.players[0]!.pos;
    assert.ok(Array.isArray(pos), `${file}: the actor position is a coordinate triple`);
    const actor: [number, number, number] = [Number(pos[0]), Number(pos[1]), Number(pos[2])];
    const [ax, ay, az] = actor.map(Math.floor) as [number, number, number];
    const stand = file.endsWith("-shore-stand.yaml");
    if (stand) assert.ok(dry(ax, ay, az), `${file}: the actor starts dry`);
    else assert.ok(world.water(ax, ay, az) && !dry(ax, ay, az), `${file}: the actor starts in water`);
    const params = measureParams(arenaFrame({ x: 0, z: 0 })).parse(scenario.params);
    assert.equal(scenario.name, file.replace(/\.yaml$/u, ""));
    assert.equal(params.place, "water");
    assert.equal(params.mob, file.includes("-drowned-") ? "drowned" : "guardian");
    assert.equal(params.melee, false);
    assert.equal(params.health, 7);
    assert.equal(scenario.players[0]!.health, 7);
    assert.deepEqual(params.target, [75, -60, 0], "the far dry shore, past the water body");
    assert.deepEqual(scenario.goal, { kind: "all", timeout: 180, goals: [{ kind: "completion", who: "Actor" }] });
    const distance = stand ? 6 : 4;
    assert.equal(params.spawns.length, 1, `${file}: one mob`);
    for (const [x, y, z] of params.spawns) {
      assert.ok(world.water(Math.floor(x), Math.floor(y), Math.floor(z)), `${file}: the mob starts in water`);
      assert.equal(x, actor[0] - distance, `${file}: mob ${distance} blocks behind on -x`);
      assert.equal(z, actor[2], `${file}: mob aligned with actor on z`);
    }
    const [tx, ty, tz] = params.target;
    assert.ok(dry(tx, ty, tz), `${file}: the target is dry ground across the water`);
    for (let x = ax + 1; x <= ax + 60; x++) {
      for (const y of [-63, -62, -61]) assert.ok(world.water(x, y, az), `${file}: water at ${x} ${y} ${az}`);
      assert.equal(world.block(x, -64, az), "bedrock", `${file}: water on bedrock at ${x}`);
      assert.equal(world.block(x, -60, az), "air", `${file}: air above water at ${x}`);
    }
    assert.equal(world.waterAbove(-61), false, `${file}: water above the shore`);
    if (file.includes("-shore-side")) {
      for (let z = az; z < az + 8; z++) assert.ok(world.water(ax, -61, z), `${file}: water before the shore at z ${z}`);
      for (let z = az + 8; z < az + 28; z++) {
        assert.ok(dry(ax, -60, z), `${file}: dry shore with headroom at z ${z}`);
        assert.equal(world.block(ax, -61, z), "grass_block", `${file}: grass shore at z ${z}`);
      }
    }
    if (stand) {
      assert.equal(world.block(ax, -61, az), "grass_block", `${file}: grass shore edge`);
      assert.ok(world.water(ax - 1, -61, az), `${file}: water beside the shore edge`);
    }
    if (file.includes("-open")) {
      for (let x = ax - 60; x <= ax + 60; x++) for (let z = az - 60; z <= az + 60; z++) {
        if (Math.hypot(x - ax, z - az) <= 60) assert.ok(world.water(x, -61, z), `${file}: dry cell within 60 at ${x} ${z}`);
      }
    }
  });
}
