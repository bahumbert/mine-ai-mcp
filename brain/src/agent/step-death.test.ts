// Work-loop records, abort precedence and recovery when a step ends in death.
import assert from "node:assert/strict";
import test from "node:test";
import { createFakeClock } from "../../../src/test-support/fake-bot/fake-clock.ts";
import { FakeRuntime, steppedClocks, testPersona, until } from "../testing.ts";
import { say, agentFor, steveAt, journaledAgent, stepRunnerFor } from "./agent-fixtures.test.ts";
import { newWork } from "./work.ts";

const COLLECT = { step: { skill: "collect_block", block: "oak_log", count: 16 } };

// Plan 2026-11-07-p4-02c T2: a death during a step ends it at once, recorded as interrupted (not a failure).
/** An agent whose bot has never died (`lastDeath: null`: a runtime that reports deaths), at one `COLLECT` step that runs until something stops it. */
function collectingBot(t: Parameters<typeof agentFor>[0], options: Parameters<typeof journaledAgent>[3] = {}, persona: Parameters<typeof journaledAgent>[2] = {}) {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, lastDeath: null };
  runtime.durations.collect_block = 100_000;
  const tiers = journaledAgent(t, runtime, persona, options);
  tiers.chat.reply({ say: "Okay!", route: "act", request: "collect 16 oak_log" }, { say: "Done." });
  const collecting = () => runtime.submitted.some((call) => call.tool === "collect_block");
  const outcomes = () => tiers.events.flatMap((event) => event.kind === "step" ? [`${event.outcome}: ${event.detail}`] : []);
  return { runtime, collecting, outcomes, ...tiers };
}

const DIED_AT_ORIGIN = "you died during this step at 0 64 0";

for (const tool of ["collect_block", "navigate"] as const) test(`a death during ${tool} is recorded interrupted after a delayed status answer`, async (t) => {
  const { runtime, agent, action, collecting, outcomes } = collectingBot(t);
  runtime.durations.navigate = 100_000;
  action.reply(tool === "collect_block" ? COLLECT : { step: { skill: "go_to", x: 100, y: 64, z: 0 } }, { done: "carry on" }, { give_up: "I died" });
  await agent.handle(say("Steve", "collect logs"));
  await until(tool === "collect_block" ? collecting : () => runtime.submitted.some((call) => call.tool === "navigate"));
  const held = runtime.holdNextStatus();
  const clock = createFakeClock({ mode: "mocked" });
  using _installed = clock.install();
  try {
    runtime.die("Zombie");
    await clock.settle(held.started, 2_000, 1);
    assert.deepEqual(outcomes(), []);
    clock.after(20, held.release);
    await clock.advance(19);
    assert.deepEqual(outcomes(), []);
    await clock.advance(1);
    assert.deepEqual(outcomes(), [`interrupted: ${DIED_AT_ORIGIN} ("Zombie")`]);
    assert.match(action.requests[2]?.[1]?.content ?? "", /-> interrupted: you died during this step at 0 64 0 \("Zombie"\)/u);
  } finally {
    held.release();
  }
});

test("a death status read that never answers releases the step record at the two-second wall", async (t) => {
  const { runtime, agent, action, collecting, outcomes } = collectingBot(t);
  action.reply(COLLECT, { give_up: "the status did not answer" });
  await agent.handle(say("Steve", "collect logs"));
  await until(collecting);
  const held = runtime.holdNextStatus();
  const clock = createFakeClock({ mode: "mocked" });
  using _installed = clock.install();
  try {
    runtime.die("Zombie");
    // The real network-yield timer can finish after clock installation (task review 2026-11-09).
    await clock.settle(held.started, 2_000, 1);
    assert.deepEqual(outcomes(), [], "the record waits for the death read");
    await clock.advance(1_000);
    assert.deepEqual(outcomes(), []);
    await clock.advance(1_000);
    assert.deepEqual(outcomes(), ["failed: cancelled by caller"], "an unanswered read cannot confirm a death");
    held.release();
    await clock.advance(0);
    assert.deepEqual(outcomes(), ["failed: cancelled by caller"], "a late answer cannot rewrite a finished step");
  } finally {
    held.release();
  }
});

test("a death between two actions ends the step at the next sample", async (t) => {
  const { runtime, agent, action, collecting, outcomes } = collectingBot(t, { noGain: { minutes: 5, sampleMs: 10 } });
  action.reply(COLLECT, { done: "carry on" }, { give_up: "I died" });
  await agent.handle(say("Steve", "collect logs"));
  await until(collecting);
  runtime.die(null, { cancelRunning: false });
  await until(() => outcomes().length === 1, 5_000);
  assert.deepEqual(outcomes(), [`interrupted: ${DIED_AT_ORIGIN}`], "no cause: no parentheses");
  assert.equal(runtime.cancelled.length, 1, "the brain cancelled the action that kept running");
});

test("a revision read only by the death watch after a cancelled step is recorded under the stance in force", async (t) => {
  const { runtime, agent, action, collecting, outcomes } = collectingBot(t, {}, { settings: { ...testPersona().settings, combatStance: "balanced" } });
  const defaults = {
    engagement: "respond_to_threats", hide: "when_recovery_possible", engage_min_health: 12,
    critical_health: 8, recover_to_health: 18, prefer_ranged: false, fight_margin: 1.5,
    melee: true, bow: true, shield: true, terrain: { dig: true, place: true },
  };
  runtime.snapshot = { ...runtime.snapshot, policy: { revision: "r1", digStraightDown: true, combatDefaults: defaults, combatSet: {}, responding: false } };
  action.reply(COLLECT, { give_up: "I died" });
  await agent.handle(say("Steve", "collect logs"));
  await until(collecting);
  // The first status read after the death is the death watch's read: it carries r2, every other read carries r1.
  const real = runtime.status.bind(runtime);
  let deathRead = true;
  runtime.status = async () => {
    const current = await real();
    if (!deathRead) return current;
    deathRead = false;
    return { ...current, policy: { ...current.policy!, revision: "r2" } };
  };
  runtime.die("Zombie");
  await until(() => outcomes().length > 0);
  assert.equal(deathRead, false, "the death watch never read the status");
  assert.equal(agent["stanceKeeper"].stanceAt("r2"), "balanced");
});

test("a death is not a failure, and the same step runs again to its end from the respawn point (smallest failure limits)", async (t) => {
  const { runtime, agent, action, collecting, outcomes } = collectingBot(t, {}, { settings: { ...testPersona().settings, maxSameStepInARow: 1, maxSkillFailuresInARow: 1 } });
  action.reply(COLLECT, { done: "carry on" }, COLLECT, { done: "got the logs" });
  await agent.handle(say("Steve", "collect logs"));
  await until(collecting);
  runtime.die("Zombie");
  runtime.durations.collect_block = 0;
  runtime.snapshot = { ...runtime.snapshot, position: { x: 100, y: 70, z: 100 } };
  await until(() => outcomes().length === 2, 5_000);
  assert.equal(runtime.submitted.filter((call) => call.tool === "collect_block").length, 2, "the second try ran: it was not refused");
  assert.deepEqual(outcomes(), [`interrupted: ${DIED_AT_ORIGIN} ("Zombie")`, "done: collected 16 oak_log"]);
  // One death is shown to the model and refuses nothing (plan 2027-01-01-p5-orders Task 1).
  assert.match(action.requests[2]?.[1]?.content ?? "", /- collect 16 oak_log, 1 minute ago: you died doing this once \("Zombie"\), at 0 64 0/u);
  assert.doesNotMatch(action.requests[2]?.[1]?.content ?? "", /refused now/u);
});

const WALK = { step: { skill: "go_to", x: 100, y: 64, z: 0 } };
/** The answer to the respawn event a death raises: the objective goes on. */
const CARRY_ON = { done: "carry on" };

/** The bot dies under the step it runs, once its `sent`th action of `tool` is sent, and respawns at `respawn`. */
async function dieUnder(runtime: FakeRuntime, tool: "navigate" | "collect_block" | "pick_up_items", sent: number, respawn: { x: number; y: number; z: number }): Promise<void> {
  await until(() => runtime.submitted.filter((call) => call.tool === tool).length === sent);
  runtime.die("Zombie");
  runtime.snapshot = { ...runtime.snapshot, position: respawn };
}

test("two deaths under a walk to one place: refused, and the next step runs to its end from the respawn point", async (t) => {
  const { runtime, agent, action, outcomes } = collectingBot(t);
  runtime.durations.navigate = 100_000;
  runtime.durations.collect_block = 0;
  // Carried when each walk begins, and still after it: no new kind of item, so the refusal holds.
  runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "stone", count: 1 }] };
  action.reply(WALK, CARRY_ON, WALK, CARRY_ON, WALK, COLLECT, { done: "got the logs" });
  await agent.handle(say("Steve", "collect logs"));
  await dieUnder(runtime, "navigate", 1, { x: 100, y: 70, z: 100 });
  await dieUnder(runtime, "navigate", 2, { x: 200, y: 70, z: 200 });
  await until(() => outcomes().length === 3, 5_000);
  assert.equal(runtime.submitted.filter((call) => call.tool === "navigate").length, 2, "the third walk sent no action");
  assert.deepEqual(outcomes(), [
    `interrupted: ${DIED_AT_ORIGIN} ("Zombie")`,
    `interrupted: you died during this step at 100 70 100 ("Zombie"); you have died doing this 2 times in the last 30 min`,
    "done: collected 16 oak_log",
  ]);
  const refusal = action.requests.flatMap((request) => request.map((turn) => turn.content)).find((content) => content.includes("It is refused until")) ?? "";
  assert.match(refusal, /failed 2 times, 2 of them by your death, .*It is refused until you carry a new kind of item/u);
});

test("two deaths under a step that names no place, respawned elsewhere: it is sent again, beside both deaths", async (t) => {
  const { runtime, agent, action, outcomes } = collectingBot(t);
  action.reply(COLLECT, CARRY_ON, COLLECT, CARRY_ON, COLLECT, { done: "got the logs" });
  await agent.handle(say("Steve", "collect logs"));
  await dieUnder(runtime, "collect_block", 1, { x: 100, y: 70, z: 100 });
  await dieUnder(runtime, "collect_block", 2, { x: 200, y: 70, z: 200 });
  runtime.durations.collect_block = 0;
  await until(() => outcomes().length === 3, 5_000);
  assert.equal(outcomes()[2], "done: collected 16 oak_log", "sent again, it ran: no send-back");
  const prompt = action.requests[4]?.[1]?.content ?? "";
  assert.match(prompt, /- collect 16 oak_log, 1 minute ago: you died doing this 2 times \("Zombie" x2\), the last at 100 70 100/u);
  assert.doesNotMatch(prompt, /refused now/u);
});

test("two deaths on a pile trip refuse no step: one key covers all piles, and each pile has its own rule", async () => {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, lastDeath: null };
  runtime.die("Zombie");
  runtime.durations.pick_up_items = 100_000;
  const { runner, failedSteps } = stepRunnerFor(runtime);
  const work = newWork({ text: "get my things back", requester: null, purpose: null });
  const decision = { kind: "step", thought: "", step: { skill: "recover_items" } } as const;
  for (const sent of [1, 2]) {
    const before = await runtime.status();
    const running = runner.runChosenStep(work, decision, before);
    await dieUnder(runtime, "pick_up_items", sent, { x: 100 * sent, y: 70, z: 0 });
    const run = await running;
    assert.match(run.died ?? "", /^you died during this step/u);
    const record = await runner.recordStep(work, decision, run, before);
    assert.doesNotMatch(record?.detail ?? "", /you have died doing this/u);
  }
  assert.deepEqual(failedSteps.earlier(await runtime.status()), []);
});

test("a death before the step starts (during the model call) does not fire, even at a sample while the step runs", async (t) => {
  // A baseline taken from the decision's snapshot (no death yet) would fire at the first 5 ms sample of the 150 ms step.
  const { runtime, agent, action, outcomes } = collectingBot(t, { noGain: { minutes: 5, sampleMs: 5 } });
  runtime.durations.collect_block = 150;
  // The death happens once the model has been asked for the step: the decision's own read still shows none.
  const status = runtime.status.bind(runtime);
  let dead = false;
  runtime.status = async () => {
    if (!dead && action.requests.length >= 1) {
      dead = true;
      runtime.die("Zombie", { cancelRunning: false });
    }
    return status();
  };
  action.reply(COLLECT, { done: "carry on" }, { done: "got the logs" });
  await agent.handle(say("Steve", "collect logs"));
  await until(() => outcomes().length === 1, 5_000);
  assert.ok(dead, "the death came during the step's own start");
  assert.deepEqual(outcomes(), ["done: collected 16 oak_log"]);
});

test("the first abort wins: a no-gain stop is not relabelled by a death that comes while it unwinds", async (t) => {
  const { runtime, agent, action, outcomes } = collectingBot(t, { noGain: { minutes: 0.002, sampleMs: 10 } });
  action.reply(COLLECT, { done: "carry on" }, { give_up: "stuck" });
  await agent.handle(say("Steve", "collect logs"));
  await until(() => runtime.cancelled.length === 1, 5_000);
  runtime.die("Zombie");
  await until(() => outcomes().length === 1, 5_000);
  assert.match(outcomes()[0] ?? "", /^failed: the action gave no sign of life for 0\.002 minutes/u);
});

test("the first abort wins: a death is not relabelled nothing-gained while the cancel is slow to settle", async (t) => {
  const clocks = steppedClocks(t);
  const { runtime, agent, action, collecting, outcomes } = collectingBot(t, { noGain: { minutes: 5, sampleMs: 10 } });
  const cancel = runtime.cancel.bind(runtime);
  let release!: () => void;
  const released = new Promise<void>((resolve) => { release = resolve; });
  let cancelSent = false;
  runtime.cancel = async (actionId) => {
    cancelSent = true;
    await released;
    return cancel(actionId);
  };
  action.reply(COLLECT, { done: "carry on" }, { give_up: "I died" });
  await agent.handle(say("Steve", "collect logs"));
  await until(collecting);
  runtime.die("Zombie", { cancelRunning: false });
  // The brain's cancel goes out once the death aborted the step; the 5-minute window then passes while it unwinds.
  await until(() => cancelSent);
  clocks.monotonic(6 * 60_000);
  release();
  await until(() => outcomes().length === 1, 5_000);
  assert.deepEqual(outcomes(), [`interrupted: ${DIED_AT_ORIGIN} ("Zombie")`]);
});

test("a follow is cancelled by a death too", async (t) => {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, lastDeath: null, players: [steveAt(30)] };
  runtime.durations.navigate = 100_000;
  const { agent, events, chat, action } = journaledAgent(t, runtime);
  chat.reply({ say: "Coming.", route: "act", request: "follow me" }, { say: "Done." });
  action.reply({ step: { skill: "follow_player", player: "Steve", distance: 3 } }, { done: "carry on" }, { give_up: "I died" });
  await agent.handle(say("Steve", "Ayla, follow me"));
  await until(() => runtime.submitted.some((call) => call.tool === "navigate"));
  runtime.die("Zombie");
  await until(() => events.some((event) => event.kind === "step"), 5_000);
  const step = events.find((event) => event.kind === "step");
  assert.equal(step?.kind === "step" && `${step.outcome}: ${step.detail}`, `interrupted: ${DIED_AT_ORIGIN} ("Zombie")`);
});

test("an order cancels as today: interrupted with the old detail, the death watch relabels nothing", async (t) => {
  const { runtime, agent, chat, action, collecting } = collectingBot(t);
  runtime.snapshot = { ...runtime.snapshot, players: [steveAt(3)] };
  action.reply(COLLECT);
  await agent.handle(say("Steve", "collect logs"));
  await until(collecting);
  chat.reply({ say: "Coming!", route: "act", request: "come to Steve" }, { say: "Here I am." });
  action.reply({ step: { skill: "go_to_player", player: "Steve" } }, { done: "I am next to Steve" }, { done: "enough wood for now" });
  await agent.handle(say("Steve", "come here please"));
  await until(() => action.requests.length === 4, 5_000);
  assert.match(action.requests[3]?.[1]?.content ?? "", /1\. collect 16 oak_log -> interrupted: set aside for something more urgent, or stopped/u);
});
