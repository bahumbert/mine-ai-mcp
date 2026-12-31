// The dig hold of a body hanging in a climbable (run vg5: it slid 0.15 a tick and the server refused the dig).
import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { createFakeBot, createFakeClock, listenersAddedSince } from "../../test-support/fake-bot/index.js";
import { installNativeDigClock } from "../index.js";
import { MineflayerBot, mineflayerBotSurface } from "../mineflayer/bot.js";
import { liveBlockReader } from "../mineflayer/world.js";
import type { PlannedOperation } from "../movements/movement.js";
import { holdDigStance } from "./hold-climbable-dig.js";

/** A column of `name` at 0,0 from y 68 to 79 (and a wall behind a ladder), over the floor at y 63. */
function column(name: "vine" | "ladder"): Record<string, string> {
  const cells: Record<string, string> = {};
  for (let y = 68; y <= 79; y += 1) {
    cells[`0,${y},0`] = name;
    if (name === "ladder") cells[`0,${y},1`] = "stone";
  }
  return cells;
}

/** A body hanging at y 74.06 in the column, moved by the game's physics at the server's tick rate. */
function hanging(ticksPerSecond: number, name: "vine" | "ladder" = "vine", cells: Record<string, string> = {}) {
  const clock = createFakeClock({ mode: "mocked" });
  const harness = createFakeBot({ clock, simulatePhysics: true, position: new Vec3(0.5, 74.06, 0.5), groundY: 63,
    cells: { ...column(name), "1,78,0": "oak_leaves", ...cells }, server: { ticksPerSecond } });
  harness.bot.entity.onGround = false;
  return harness;
}

const hold = (bot: ReturnType<typeof hanging>["bot"], signal?: AbortSignal, set?: Parameters<typeof holdDigStance>[2]) =>
  holdDigStance(bot, signal, set, liveBlockReader(bot));

const writes = (bot: ReturnType<typeof hanging>["bot"]) => {
  const seen: [string, boolean][] = [];
  return { seen, set: (control: Parameters<typeof bot.setControlState>[0], state: boolean) => {
    seen.push([control, state]);
    bot.setControlState(control, state);
  } };
};

for (const ticksPerSecond of [20, 10]) {
  test(`a body hanging in a ladder keeps its cell while a dig holds it, and lets sneak go after, at ${ticksPerSecond} tps`, async () => {
    const { bot, clock } = hanging(ticksPerSecond, "ladder");
    using _timers = clock.install();
    const left = listenersAddedSince(bot);
    const release = hold(bot, new AbortController().signal);
    await clock.advance(3_000);
    assert.equal(Math.floor(bot.entity.position.y), 74, `slid to ${bot.entity.position.y}`);
    assert.equal(bot.getControlState("jump"), false);
    release();
    assert.equal(bot.getControlState("sneak"), false);
    assert.equal(left("physicsTick"), 0);
  });

  test(`an abort lets sneak go once, then writes nothing: a sneak pressed since stays down, at ${ticksPerSecond} tps`, async () => {
    const { bot, clock } = hanging(ticksPerSecond);
    using _timers = clock.install();
    const left = listenersAddedSince(bot);
    const control = new AbortController();
    const out = writes(bot);
    const release = hold(bot, control.signal, out.set);
    await clock.advance(200);
    out.seen.length = 0;
    control.abort("a reflex takes the body");
    assert.deepEqual(out.seen.filter(([key]) => key === "sneak"), [["sneak", false]]);
    bot.setControlState("sneak", true);
    out.seen.length = 0;
    await clock.advance(500);
    release();
    assert.deepEqual(out.seen.filter(([key]) => key === "sneak"), []);
    assert.equal(bot.getControlState("sneak"), true);
    assert.equal(left("physicsTick"), 0);
  });
}

test("a hold begun on an aborted signal presses no sneak and listens to nothing", async () => {
  const { bot, clock } = hanging(20);
  using _timers = clock.install();
  const left = listenersAddedSince(bot);
  const out = writes(bot);
  const release = hold(bot, AbortSignal.abort("gone"), out.set);
  await clock.advance(200);
  release();
  assert.deepEqual(out.seen.filter(([key]) => key === "sneak"), []);
  assert.equal(left("physicsTick"), 0);
});

test("a dig on the ground among vines gets no sneak", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  const { bot } = createFakeBot({ clock, simulatePhysics: true, position: new Vec3(0.5, 64, 0.5), groundY: 63,
    cells: { "0,64,0": "vine", "0,65,0": "vine", "0,66,0": "vine" } });
  using _timers = clock.install();
  const out = writes(bot);
  const release = hold(bot, undefined, out.set);
  await clock.advance(500);
  release();
  assert.deepEqual(out.seen.filter(([key]) => key === "sneak"), []);
});

test("the sneak goes up when the column is gone from under the body, and not again", async () => {
  const { bot, clock, world } = hanging(20);
  using _timers = clock.install();
  const out = writes(bot);
  const release = hold(bot, undefined, out.set);
  await clock.advance(200);
  for (let y = 68; y <= 79; y += 1) world.setCell(new Vec3(0, y, 0), "air");
  await clock.advance(200);
  assert.equal(bot.getControlState("sneak"), false);
  release();
  assert.deepEqual(out.seen.filter(([key]) => key === "sneak"), [["sneak", true], ["sneak", false]]);
});

/** A dig of the leaf beside the column through the navigation port, as a route or a build swings it. */
function swing(harness: ReturnType<typeof hanging>, signal: AbortSignal) {
  const actuator = new MineflayerBot(mineflayerBotSurface(harness.bot), { revision: 1 });
  const operation: Extract<PlannedOperation, { kind: "break" }> = { kind: "break", position: { x: 1, y: 74, z: 0 },
    expectedStateId: harness.bot.registry.blocksByName.oak_leaves!.defaultState!, toolType: null, brings: [] };
  const effect = actuator.startEffect(operation, { runId: "run", planId: "plan", stepId: "leaf", attempt: 1 }, signal);
  return { actuator, completion: effect.completion };
}

for (const ticksPerSecond of [20, 10]) for (const answered of [true, false])
  test(`a dig from a vine ${answered ? "is confirmed" : "fails bounded on a stopped server"} from where it began, sneak up after, at ${ticksPerSecond} tps`, async () => {
    const harness = hanging(ticksPerSecond, "vine", { "1,74,0": "oak_leaves" });
    installNativeDigClock(harness.bot);
    using _timers = harness.clock.install();
    const left = listenersAddedSince(harness.bot);
    if (!answered) harness.server.stop();
    let lowest = harness.bot.entity.position.y;
    const watch = () => { lowest = Math.min(lowest, harness.bot.entity.position.y); };
    harness.bot.on("physicsTick", watch);
    const { actuator, completion } = swing(harness, new AbortController().signal);
    const outcome = await harness.clock.settle(completion, 120_000);
    harness.bot.off("physicsTick", watch);
    assert.equal(outcome.kind, answered ? "accepted" : "failed", JSON.stringify(outcome));
    assert.ok(lowest > 73.9, `the body slid to ${lowest} during the dig`);
    assert.equal(harness.bot.getControlState("sneak"), false);
    assert.equal(actuator.ownedControlCount, 0);
    assert.equal(left("physicsTick"), 0);
  });
