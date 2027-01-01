// The wall zombie driver: a zombie summoned outside a wall and hurt by the stand-in (so it chases) is judged by whether it enters the ring's interior box in the server's ticks.
import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import test from "node:test";
import { scenarioDefinitionSchema } from "mine-labs";
import { Vec3 } from "vec3";
import { createFakeBot, createFakeClock, listenersAddedSince } from "../../../src/test-support/fake-bot/index.ts";
import { arenaFrame } from "../arena/frame.ts";
import { fakeContractSubject } from "../contract/subject.ts";
import { scenarioTestContext } from "../scenario-test-context.ts";
import { insideBox, run } from "./wall-zombie.ts";

const SERVER_TICKS = 600;
const PROVOKE_EVERY = 100;
const CHASE_WITHIN = 6;
type Point = [number, number, number];
const STAND_IN: Point = [0.5, -59, 0.5];
/** The summon, 7 blocks east of the stand-in: farther than `CHASE_WITHIN`. */
const OUTSIDE: Point = [7.5, -59, 0.5];
/** At the wall, 5 blocks from the stand-in: the zombie chased, and is outside. */
const AT_WALL: Point = [5.5, -59, 0.5];
const INSIDE: Point = [2.5, -59, 0.5];
const INTERIOR_FROM = [-3, -59, -3];
const INTERIOR_TO = [4, -59, 4];
const LONG_ENOUGH_MS = 120_000;
/** A shifted lane: every case checks the driver's coordinates are moved into it (the lane census leaves this driver to this file). */
const LANE = { x: 64, z: 1536 };
/** A zombie moves into or out of place this long after the summon, on the fake clock. */
const MOVE_AFTER_MS = 5_000;
/** The server's hurt of the zombie is heard this long after the summon, when the first `/damage` is out. */
const HURT_AFTER_MS = 1_000;

type Expect = "outside" | "inside";

/** A ring's stand-in at the centre, the summon outside; the zombie's own position and hurts are the test's to script. */
function fixture(rate: number, { expect = "outside" as Expect, hurt = true, approach = AT_WALL as Point | null } = {}) {
  const clock = createFakeClock({ mode: "mocked" });
  const arena = arenaFrame(LANE);
  const harness = createFakeBot({
    clock,
    position: new Vec3(...arena.world(STAND_IN)),
    server: { ticksPerSecond: rate, startAge: 1_000 },
  });
  const controller = new AbortController();
  const logs: string[] = [];
  const added = listenersAddedSince(harness.bot);
  const context = scenarioTestContext({
    bot: harness.bot,
    arena,
    scenario: scenarioDefinitionSchema.parse({
      params: { summonAt: OUTSIDE, serverTicks: SERVER_TICKS, interiorFrom: INTERIOR_FROM, interiorTo: INTERIOR_TO,
        provokeEveryTicks: PROVOKE_EVERY, chaseWithin: CHASE_WITHIN, expect },
      goal: { kind: "completion" },
    }),
    call: async () => {
      throw new Error("the wall zombie driver takes no action");
    },
  });
  const zombie = () => {
    const found = Object.values(harness.bot.entities).find(entity => entity.name === "zombie");
    assert.ok(found, "a zombie is in the client's entity list");
    return found;
  };
  const progress: { reason: string; age: number }[] = [];
  const commands: { command: string; age: number }[] = [];
  const chat = harness.bot.chat.bind(harness.bot);
  harness.bot.chat = (command: string) => {
    commands.push({ command, age: harness.bot.time.age });
    chat(command);
  };
  /** The zombie is moved by the server: its new position, and the client's `entityMoved`. */
  const moveZombie = (to: Point) => {
    const found = zombie();
    found.position.set(...arena.world(to));
    harness.bot.emit("entityMoved", found);
  };
  /** A scene event `ms` after the zombie is on the client. */
  const afterSummon = (ms: number, event: () => void) => harness.bot.once("entitySpawn", () => void clock.after(ms, event));
  if (hurt) afterSummon(HURT_AFTER_MS, () => harness.combat.hurt(zombie().id, harness.bot.entity.id, 0.5));
  if (approach) afterSummon(HURT_AFTER_MS * 2, () => moveZombie(approach));
  return {
    ...harness,
    arena,
    subject: fakeContractSubject(harness, arena),
    clock,
    controller,
    logs,
    progress,
    commands,
    zombie,
    moveZombie,
    afterSummon,
    context: { ...context, signal: controller.signal, log: (message: string) => logs.push(message),
      progress: (reason: string) => progress.push({ reason, age: harness.bot.time.age }) },
    verdict: () => {
      const line = logs.find(entry => entry.startsWith("wall_zombie "));
      assert.ok(line, "the driver logged its verdict");
      return JSON.parse(line.slice("wall_zombie ".length)) as { came: boolean; elapsed: number; closest: number };
    },
    clean: () => {
      for (const event of ["physicsTick", "entityMoved", "entityHurt"] as const)
        assert.equal(added(event), 0, `the driver removed its ${event} listeners`);
      assert.equal(getEventListeners(controller.signal, "abort").length, 0);
      assert.equal(clock.pendingTimers(), 0);
      assert.equal(clock.pendingGlobalTimers(), 0);
    },
  };
}

for (const rate of [20, 10])
  test(`a zombie that chased to the wall and stays out is read outside after ${SERVER_TICKS} server ticks at ${rate} tps`, async () => {
    const h = fixture(rate);
    using _timers = h.clock.install();
    let summonedAt: Vec3 | undefined;
    h.bot.once("entitySpawn", entity => void (summonedAt = entity.position.clone()));
    const completion = await h.clock.settle(run(h.context, h.subject), LONG_ENOUGH_MS);
    assert.equal(completion.status, "succeeded", completion.detail ?? completion.status);
    assert.match(completion.detail ?? "", /stayed outside/);
    // The wait runs at least the server's ticks, and overshoots by at most one packet of 20.
    const { elapsed, closest } = h.verdict();
    assert.ok(elapsed >= SERVER_TICKS && elapsed <= SERVER_TICKS + 20, `waited ${elapsed} server ticks`);
    assert.equal(closest, 5);
    assert.deepEqual(summonedAt, new Vec3(...h.arena.world(OUTSIDE)));
    // The trial's still watchdog fails after 520 game ticks with no progress: the wait reports every 100 ticks (100 to 500 of 600, the last one ends the loop).
    assert.equal(h.progress.length, SERVER_TICKS / 100 - 1, `progress reports during the wait: ${h.progress.length}`);
    const ages = h.progress.map(({ age }) => age);
    for (let index = 1; index < ages.length; index++)
      assert.ok(ages[index]! - ages[index - 1]! <= 250, `no progress for ${ages[index]! - ages[index - 1]!} server ticks`);
    // The stand-in hurts the zombie at the summon and again each `PROVOKE_EVERY` server ticks.
    const command = `/damage ${h.zombie().uuid} 0.5 minecraft:player_attack by ${h.bot.username}`;
    const sent = h.commands.filter(entry => entry.command.startsWith("/damage"));
    assert.deepEqual([...new Set(sent.map(entry => entry.command))], [command]);
    assert.ok(sent.length >= 4, `provoked ${sent.length} times`);
    for (let index = 1; index < sent.length; index++) {
      const gap = sent[index]!.age - sent[index - 1]!.age;
      assert.ok(gap >= PROVOKE_EVERY && gap <= PROVOKE_EVERY + 40, `${gap} server ticks between provocations`);
    }
    h.clean();
  });

for (const [expect, approach] of [["outside", AT_WALL], ["inside", INSIDE]] as const)
  test(`a zombie never heard hurt fails the ${expect} expectation: it may not be chasing`, async () => {
    const h = fixture(20, { expect, hurt: false, approach });
    using _timers = h.clock.install();
    const completion = await h.clock.settle(run(h.context, h.subject), LONG_ENOUGH_MS);
    assert.equal(completion.status, "failed", completion.detail ?? completion.status);
    assert.match(completion.detail ?? "", /never heard hurt/);
    h.clean();
  });

test("a zombie that passed within the chase bound once and ends farther out did not chase", async () => {
  const h = fixture(20);
  using _timers = h.clock.install();
  h.afterSummon(MOVE_AFTER_MS, () => h.moveZombie(OUTSIDE));
  const completion = await h.clock.settle(run(h.context, h.subject), LONG_ENOUGH_MS);
  assert.equal(completion.status, "failed", completion.detail ?? completion.status);
  assert.match(completion.detail ?? "", /did not chase/);
  h.clean();
});

// The chase bound is inclusive at CHASE_WITHIN blocks from the stand-in at the end of the wait, measured level.
for (const [x, chased] of [[6.5, true], [6.51, false]] as const)
  test(`a zombie that ends at x ${x} ${chased ? "chased" : "did not chase"}`, async () => {
    const h = fixture(20, { approach: [x, -59, 0.5] });
    using _timers = h.clock.install();
    const completion = await h.clock.settle(run(h.context, h.subject), LONG_ENOUGH_MS);
    assert.equal(completion.status, chased ? "succeeded" : "failed", completion.detail ?? completion.status);
    assert.match(completion.detail ?? "", chased ? /stayed outside/ : /did not chase/);
    h.clean();
  });

for (const rate of [20, 10])
  test(`a zombie that comes in satisfies the inside expectation at ${rate} tps, though the client then drops it`, async () => {
    const h = fixture(rate, { expect: "inside" });
    using _timers = h.clock.install();
    // A stand-in the zombie kills respawns, and the client drops every entity (measured on the real 1.21.4 server).
    h.afterSummon(MOVE_AFTER_MS, () => {
      h.moveZombie(INSIDE);
      h.entities.remove(h.zombie().id);
    });
    const completion = await h.clock.settle(run(h.context, h.subject), LONG_ENOUGH_MS);
    assert.equal(completion.status, "succeeded", completion.detail ?? completion.status);
    assert.match(completion.detail ?? "", /came inside/);
    h.clean();
  });

for (const rate of [20, 10])
  test(`a zombie that came in and went out again between two looks ends the wait and fails the outside expectation at ${rate} tps`, async () => {
    const h = fixture(rate, { expect: "outside" });
    using _timers = h.clock.install();
    h.afterSummon(MOVE_AFTER_MS, () => {
      h.moveZombie(INSIDE);
      h.moveZombie(AT_WALL);
    });
    const completion = await h.clock.settle(run(h.context, h.subject), LONG_ENOUGH_MS);
    assert.equal(completion.status, "failed", "a zombie that entered once fails the outside expectation");
    assert.match(completion.detail ?? "", /came inside/);
    assert.ok(h.verdict().elapsed < SERVER_TICKS / 2, `the wait went on for ${h.verdict().elapsed} server ticks`);
    h.clean();
  });

// The interior box is [-3, 4) on x and z: each side of each bound, one cell in and one cell out.
for (const [x, z, inside] of [
  [3.99, 0.5, true],
  [4.0, 0.5, false],
  [-2.99, 0.5, true],
  [-3.01, 0.5, false],
  [0.5, 3.99, true],
  [0.5, 4.0, false],
  [0.5, -3.0, true],
  [0.5, -3.01, false],
  [-3.0, 0.5, true],
] as const)
  test(`a zombie at (${x}, ${z}) is ${inside ? "inside" : "outside"} the interior box`, () => {
    assert.equal(insideBox(new Vec3(x, -59, z), INTERIOR_FROM, INTERIOR_TO), inside);
  });

test("a zombie that is gone before it came in fails the run", async () => {
  const h = fixture(20);
  using _timers = h.clock.install();
  h.afterSummon(MOVE_AFTER_MS, () => h.entities.remove(h.zombie().id));
  const completion = await h.clock.settle(run(h.context, h.subject), LONG_ENOUGH_MS);
  assert.equal(completion.status, "failed");
  assert.match(completion.detail ?? "", /gone/);
  h.clean();
});

test("a stopped server ends the wait with a bounded failure", async () => {
  const h = fixture(20);
  using _timers = h.clock.install();
  h.clock.after(MOVE_AFTER_MS, () => h.server.stop());
  await assert.rejects(h.clock.settle(run(h.context, h.subject), LONG_ENOUGH_MS), /stalled/);
  h.clean();
});

test("a cancel ends the wait and leaves nothing", async () => {
  const h = fixture(20);
  using _timers = h.clock.install();
  h.clock.after(MOVE_AFTER_MS, () => h.controller.abort(new Error("cancelled by test")));
  await assert.rejects(h.clock.settle(run(h.context, h.subject), LONG_ENOUGH_MS), /cancelled by test/);
  h.clean();
});
