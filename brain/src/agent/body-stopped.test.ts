// Tests of the agent meeting a stopped body (spec 2026-12-21-host-restart-window D2): it says so once, waits, and goes on when the body is back.
import assert from "node:assert/strict";
import test from "node:test";
import { createFakeClock } from "../../../src/test-support/fake-bot/fake-clock.ts";
import { MAX_ERROR_WAIT_MS } from "../model-wait.ts";
import { FakeRuntime, until } from "../testing.ts";
import { clockedAgentFor, clockedJournaledAgent } from "./agent-fixtures.test.ts";
import { newWork } from "./work.ts";

const startedListening = (logs: string[]) => until(() => logs.some((line) => line.startsWith("listening as")));
const linesStarting = (logs: string[], prefix: string) => logs.filter((line) => line.startsWith(prefix));

test("a stopped body is logged once, journaled once, waited for, and its return is said and followed by the next decision", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const runtime = new FakeRuntime();
  const logs: string[] = [];
  const { agent, events, action, stop } = clockedJournaledAgent(clock, runtime, {}, { log: (line) => logs.push(line) });
  const stateSteps = () => events.filter((event) => event.kind === "state").map((event) => event.step);
  await clock.settle(startedListening(logs), 10_000);
  action.reply({ step: { skill: "collect_block", block: "oak_log", count: 1 } });
  runtime.stopBody();
  agent["stack"].push(newWork({ text: "gather", requester: null, purpose: null }));
  await clock.settle(until(() => linesStarting(logs, "body stopped:").length === 1), 10_000);
  assert.match(linesStarting(logs, "body stopped:")[0] ?? "", /; waiting for the host to be restarted$/u);
  assert.equal(stateSteps().filter((step) => step === "body stopped").length, 1);
  await clock.advance(MAX_ERROR_WAIT_MS * 4);
  assert.equal(linesStarting(logs, "body stopped:").length, 1, "the later tries log nothing");
  assert.equal(stateSteps().filter((step) => step === "body stopped").length, 1, "and journal nothing");
  assert.equal(runtime.submitted.length, 0, "no step runs while the body is stopped");
  runtime.restoreBody();
  await clock.settle(until(() => linesStarting(logs, "body back").length === 1), 2 * MAX_ERROR_WAIT_MS);
  assert.match(linesStarting(logs, "body back")[0] ?? "", /^body back after \d+ s$/u);
  assert.equal(stateSteps().filter((step) => step === "body stopped").length, 1, "the stop is journaled once over the whole wait");
  assert.deepEqual(linesStarting(logs, "work loop error"), [], "a stopped body is no work loop error");
  // The next action from the new end state: the objective is decided and its step runs once the body answers.
  await clock.settle(until(() => runtime.submitted.some((call) => call.tool === "collect_block")), 2 * MAX_ERROR_WAIT_MS);
  await stop();
});

test("an agent with no goal never says a body back: it met no stop, only the test's own read did", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const runtime = new FakeRuntime();
  const logs: string[] = [];
  const { stop } = clockedAgentFor(clock, runtime, {}, { log: (line) => logs.push(line) });
  await clock.settle(startedListening(logs), 10_000);
  runtime.stopBody();
  // The test's own read meets the stop; the agent, idle with no goal, never reads the body.
  await runtime.status().catch(() => undefined);
  await clock.advance(MAX_ERROR_WAIT_MS * 3);
  assert.deepEqual(linesStarting(logs, "body"), [], "idle with no goal, the agent says nothing about the body");
  runtime.restoreBody();
  await runtime.status();
  assert.deepEqual(linesStarting(logs, "body"), [], "the body is back, and the agent says nothing: it never met the stop");
  await stop();
});

test("a stop met after the areas read, at the status read, is waited for and said once", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const runtime = new FakeRuntime();
  const areas = runtime.protectedRegions.bind(runtime);
  runtime.protectedRegions = async () => {
    const read = await areas();
    runtime.stopBody();
    return read;
  };
  const logs: string[] = [];
  const { stop } = clockedAgentFor(clock, runtime, {}, { log: (line) => logs.push(line) });
  await clock.advance(MAX_ERROR_WAIT_MS * 3);
  assert.deepEqual(logs.filter((line) => /body|status unreadable|listening as/u.test(line)), [`body stopped: ${runtime.bodyStopped()?.message}; waiting for the host to be restarted`]);
  runtime.restoreBody();
  await clock.settle(startedListening(logs), 2 * MAX_ERROR_WAIT_MS);
  assert.equal(linesStarting(logs, "body back").length, 1, "the return is said");
  await stop();
});

test("an agent stopped while it waits for a stopped body leaves no timer", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const runtime = new FakeRuntime();
  const logs: string[] = [];
  const { agent, stop } = clockedJournaledAgent(clock, runtime, {}, { log: (line) => logs.push(line) });
  await clock.settle(startedListening(logs), 10_000);
  runtime.stopBody();
  agent["stack"].push(newWork({ text: "gather", requester: null, purpose: null }));
  await clock.settle(until(() => linesStarting(logs, "body stopped:").length === 1), 10_000);
  await stop();
  assert.equal(clock.pendingGlobalTimers(), 0);
});

test("a step that meets a stopped body is no failed step: nothing is recorded and the objective stays on the stack", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const runtime = new FakeRuntime();
  const logs: string[] = [];
  const { agent, events, action, stop } = clockedJournaledAgent(clock, runtime, {}, { log: (line) => logs.push(line) });
  await clock.settle(startedListening(logs), 10_000);
  action.reply({ step: { skill: "collect_block", block: "oak_log", count: 1 } });
  runtime.stopBodyOn("collect_block");
  const work = newWork({ text: "collect 1 oak_log", requester: null, purpose: null });
  agent["stack"].push(work);
  await clock.settle(until(() => logs.some((line) => line.startsWith("body stopped:"))), 10_000);
  assert.deepEqual(events.filter((event) => event.kind === "step" && event.outcome === "failed"), [], "the stopped step is no failed step");
  assert.deepEqual(work.steps, [], "no step of the objective is recorded");
  assert.equal(agent["stack"].at(-1), work, "the objective stays on the stack for the body's return");
  await stop();
});

test("a step that ends on its own terms while the body is stopped (its skill swallowed the stop) is no recorded step either", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const runtime = new FakeRuntime();
  const logs: string[] = [];
  const { agent, events, action, stop } = clockedJournaledAgent(clock, runtime, {}, { log: (line) => logs.push(line) });
  await clock.settle(startedListening(logs), 10_000);
  // The action itself is accepted; the body stops right after, and no call of the step's skill throws it to the runner.
  const submit = runtime.submit.bind(runtime);
  runtime.submit = async (...call) => {
    const state = await submit(...call);
    runtime.stopBody();
    return state;
  };
  action.reply({ step: { skill: "collect_block", block: "oak_log", count: 1 } });
  const work = newWork({ text: "collect 1 oak_log", requester: null, purpose: null });
  agent["stack"].push(work);
  await clock.settle(until(() => logs.some((line) => line.startsWith("body stopped:"))), 10_000);
  assert.deepEqual(events.filter((event) => event.kind === "step"), [], "no step row while the body is stopped");
  assert.deepEqual(work.steps, [], "no step of the objective is recorded");
  assert.equal(agent["stack"].at(-1), work, "the objective stays on the stack for the body's return");
  await stop();
});

test("a decision that meets a stopped body counts no bad reply", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const runtime = new FakeRuntime();
  const logs: string[] = [];
  const { agent, mind, stop } = clockedAgentFor(clock, runtime, {}, { log: (line) => logs.push(line) });
  await clock.settle(startedListening(logs), 10_000);
  // The model's reply is cut off by the body's stop: the reply itself is no bad reply.
  mind.next = async () => {
    runtime.stopBody();
    await runtime.queryBotData("select 1").catch(() => undefined);
    throw new Error("the reply was cut");
  };
  const work = newWork({ text: "gather", requester: null, purpose: null });
  agent["stack"].push(work);
  await clock.settle(until(() => logs.some((line) => line.startsWith("body stopped:"))), 10_000);
  assert.deepEqual(linesStarting(logs, "work tier failed"), [], "a decision the stop cut short is no failed decision");
  assert.equal(work.badReplies, 0);
  assert.equal(work.sentBacks, 0);
  await stop();
});
