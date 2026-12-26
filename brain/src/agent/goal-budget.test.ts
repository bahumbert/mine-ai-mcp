// Goal-budget waits admit orders without charging the character another goal call.
import assert from "node:assert/strict";
import test from "node:test";
import type { Activity } from "../activities.ts";
import { createFakeClock, type FakeClock } from "../../../src/test-support/fake-bot/fake-clock.ts";
import { FakeRuntime, scriptedMind, steppedClocks, testPersona, until } from "../testing.ts";
import { Body, INSTANT_TYPING } from "../body.ts";
import { snapshotWith } from "../prompt-fixtures.ts";
import { AgentMemory } from "./agent-memory.ts";
import { GameFacts } from "./game-facts.ts";
import { prepareGoalInput } from "./goal-input.ts";
import { agentFor, clockedAgentFor, others, say } from "./agent-fixtures.test.ts";

test("the persona's reserve reaches the goal hint", async () => {
  const runtime = new FakeRuntime();
  const persona = testPersona({ foodReserve: 32 });
  const log = () => {};
  const options = { runtime, persona, mind: scriptedMind().mind, otherAgents: others(), log };
  const memory = new AgentMemory(options, new Body(runtime, log, INSTANT_TYPING));
  const snapshot = { ...snapshotWith([]), foods: [{ name: "meal", count: 3, points: 8, saturation: 1 }] };
  const result = await prepareGoalInput({ memory, facts: new GameFacts(runtime, log), runtime, style: undefined, log, self: persona.username }, snapshot, persona, () => 0.5);
  assert.ok(result.caring.some((need) => need.kind === "food"));
});

test("minutes of exploring done for caring lower the draw's chance of exploring, as its own minutes would", async () => {
  const runtime = new FakeRuntime();
  const persona = testPersona({ foodReserve: 32, preferences: { loves: "exploring", likes: [], dislikes: [], hates: [] } });
  const log = () => {};
  const options = { runtime, persona, mind: scriptedMind().mind, otherAgents: others(), log };
  const snapshot = { ...snapshotWith([]), foods: [{ name: "meal", count: 3, points: 8, saturation: 1 }] };
  const exploringChance = async (minutesForCaring: number) => {
    const memory = new AgentMemory(options, new Body(runtime, log, INSTANT_TYPING));
    if (minutesForCaring > 0) memory.times.push({ activity: "exploring", purpose: "caring", ended: new Date().toISOString(), minutes: minutesForCaring });
    const result = await prepareGoalInput({ memory, facts: new GameFacts(runtime, log), runtime, style: undefined, log, self: persona.username }, snapshot, persona, () => 0.5);
    return result.chances.find((entry) => entry.activity === "exploring")!.chance;
  };
  assert.ok(await exploringChance(12) < await exploringChance(0));
});

test("the goal's own draw leaves out the work a partner covers, and its chances keep it (spec S2b D6)", async () => {
  const runtime = new FakeRuntime();
  const persona = testPersona({ preferences: { loves: [], likes: [], dislikes: [], hates: ["woodcutting"] } });
  const log = () => {};
  const memory = new AgentMemory({ runtime, persona, log }, new Body(runtime, log, INSTANT_TYPING));
  const source = { memory, facts: new GameFacts(runtime, log), runtime, style: undefined, log, self: persona.username };
  // The highest number draws the least likely activity first: woodcutting, the only hated one.
  const draw = (covered: readonly Activity[]) => prepareGoalInput(
    { ...source, village: { opportunityFacts: () => undefined, coveredWork: () => new Set(covered), agreedWork: () => null } }, snapshotWith([]), persona, () => 0.999999);
  assert.equal((await draw([])).drawn[0], "woodcutting", "nothing covered: it is drawn");
  const covered = await draw(["woodcutting"]);
  assert.ok(!covered.drawn.includes("woodcutting"), covered.drawn.join());
  assert.equal(covered.drawn.length, 2);
  assert.ok(covered.chances.some((entry) => entry.activity === "woodcutting"), "the chances still hold it");
});

/** `condition` on the installed clock, checked every 1 ms of clock; fails once `maxMs` of clock pass (the bound of the `until` it replaces). */
async function untilOnClock(clock: FakeClock, condition: () => boolean, maxMs = 2_000): Promise<void> {
  let cancel = () => {};
  try {
    await clock.settle(new Promise<void>((resolve) => { cancel = clock.every(() => { if (condition()) resolve(); }, 1); }), maxMs, 1);
  } finally {
    cancel();
  }
}

test("after a granted goal call the next one is held for 60000 / goalCallsPerMinute ms, not half of it", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const runtime = new FakeRuntime();
  const { planner, action, stop } = clockedAgentFor(clock, runtime, { goal: "live well", settings: { ...testPersona().settings, goalCallsPerMinute: 6 } });
  try {
    planner.reply({ objective: "rest a while" });
    action.reply({ done: "rested" });
    await untilOnClock(clock,() => planner.requests.length === 1);
    // The first call was granted (6 a minute: the next is due 10 s later); the objective's first step is the next goal call.
    await clock.advance(6_000);
    assert.equal(action.requests.length, 0, "6 s after a grant at 6 calls a minute the next call is still held");
    await clock.advance(4_000);
    await untilOnClock(clock,() => action.requests.length === 1);
  } finally {
    await stop();
  }
});

test("an order that arrives while the next goal call is held is served at once, not after the hold", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const runtime = new FakeRuntime();
  const { agent, chat, planner, action, stop } = clockedAgentFor(clock, runtime, { goal: "live well", settings: { ...testPersona().settings, goalCallsPerMinute: 6 } }, { pollMs: 60_000 });
  try {
    planner.reply({ objective: "rest a while" });
    await untilOnClock(clock,() => planner.requests.length === 1);
    // The goal's first step sleeps for the 10 s hold; the order wakes it and is served well inside it (2 s of clock).
    chat.reply({ say: "On it.", route: "act", request: "mine stone" }, { say: "Done." });
    action.reply({ done: "nothing to mine" }, { done: "rested" });
    await clock.settle(agent.handle(say("Steve", "mine stone")), 10_000);
    await untilOnClock(clock, () => action.requests.length === 1);
    assert.match(action.requests[0]?.[1]?.content ?? "", /Objective \(asked by Steve\): "mine stone"/u);
  } finally {
    await stop();
  }
});

test("an order that arrives as the wait for the next goal call ends does not use up a call: the goal resumes at once after it", async (t) => {
  const runtime = new FakeRuntime();
  const { agent, chat, planner, action } = agentFor(t, runtime, { goal: "live well", settings: { ...testPersona().settings, goalCallsPerMinute: 6 } }, { pollMs: 60_000 });
  planner.reply({ objective: "rest a while" });
  await until(() => planner.requests.length === 1);
  // The goal's first step now sleeps until its 10 s are over. The clock passes them, then the order wakes the sleeper:
  // time is up and an order is on top in the same reading, so the call is not granted and no new 10 s start.
  // (Not on the fake clock yet: its hold timer fires as the clock advances, so the goal would take its call first.)
  const clocks = steppedClocks(t);
  clocks.monotonic(10_000);
  chat.reply({ say: "On it.", route: "act", request: "mine stone" }, { say: "Done." });
  action.reply({ done: "nothing to mine" }, { done: "rested" });
  await agent.handle(say("Steve", "mine stone"));
  await until(() => action.requests.length === 2);
  assert.match(action.requests[1]?.[1]?.content ?? "", /Objective \(your own goal\): "rest a while"/u, "the goal's step came right after the order, not 10 s later");
});

test("an agreed move's work takes the second place of the plain draw, the pending move of the village being the agreement", async () => {
  const runtime = new FakeRuntime();
  const persona = testPersona({ preferences: { loves: ["farming"], likes: ["mining"], dislikes: [], hates: ["building"] } });
  const log = () => {};
  const memory = new AgentMemory({ runtime, persona, log }, new Body(runtime, log, INSTANT_TYPING));
  const source = { memory, facts: new GameFacts(runtime, log), runtime, style: undefined, log, self: persona.username };
  // The partner is in the game, so a pending move of this bot gives its agreed work; without the move there is none.
  const snapshot = { ...snapshotWith([]), players: [{ username: "Ayla", position: { x: 3, y: 64, z: 3 } }] };
  const draw = (agreed: boolean) => prepareGoalInput({ ...source, village: {
    opportunityFacts: () => (agreed ? { pending: { partner: "Ayla", role: "mover" as const } } : undefined),
    coveredWork: () => new Set<never>(),
    agreedWork: () => (agreed ? "building" : null),
  } }, snapshot, persona, () => 0);
  const plain = await draw(false);
  assert.ok(!plain.drawn.includes("building"), `the plain draw never has the hated building: ${plain.drawn.join()}`);
  assert.deepEqual((await draw(true)).drawn, [plain.drawn[0], "building"]);
});

