// Tests of a heard line while the body is away: the chat tier waits for a restarting body as it waits for a model server, and drops a line that is old or was overtaken.
import assert from "node:assert/strict";
import test from "node:test";
import { StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createFakeClock } from "../../../src/test-support/fake-bot/fake-clock.ts";
import { ModelUnavailable } from "../chat-model.ts";
import { CHAT_RETRY_MS } from "../model-wait.ts";
import { monotonicNow } from "../monotonic-clock.ts";
import * as runtimeErrors from "../runtime-errors.ts";
import { BodyStopped } from "../runtime-stopped.ts";
import { FakeRuntime, until } from "../testing.ts";
import { clockedAgentFor, say } from "./agent-fixtures.test.ts";

const LOST_SESSION = "MCP error -32603: [RUNTIME_UNRESPONSIVE] Runtime event-loop heartbeat absent for 5194 ms.";
const RESTARTED = "[BODY_RESTARTED] the body restarted: view_status was not done";

test("bodyAway: a stopped body, a lost session and a restarted body are away; a model or tool error is not", () => {
  assert.equal(runtimeErrors.bodyAway(new BodyStopped("[RUNTIME_STOPPED] x")), true);
  assert.equal(runtimeErrors.bodyAway(new Error(LOST_SESSION)), true);
  assert.equal(runtimeErrors.bodyAway(new Error(RESTARTED)), true);
  assert.equal(runtimeErrors.bodyAway(new StreamableHTTPError(503, "Minecraft runtime is starting or saving its failure.")), true);
  assert.equal(runtimeErrors.bodyAway(new StreamableHTTPError(500, "internal failure")), false);
  assert.equal(runtimeErrors.bodyAway(new Error("[MCP_CALL_FAILED] view_status: bad")), false);
  assert.equal(runtimeErrors.bodyAway(new ModelUnavailable("[LLM_UNAVAILABLE] qwen: fetch failed")), false);
  assert.equal(runtimeErrors.bodyAway(new ModelUnavailable("[LLM_HTTP_404] m: 404 page not found")), false);
  assert.equal(runtimeErrors.bodyAway(new Error("[LLM_BAD_REPLY] test: bad x 404")), false);
});

const UNREADABLE: ReadonlyArray<readonly [string, () => Error]> = [
  ["a lost session", () => new Error(LOST_SESSION)],
  ["a starting host's 503", () => new StreamableHTTPError(503, "Minecraft runtime is starting or saving its failure.")],
];

for (const [label, failure] of UNREADABLE) {
  test(`an order heard while the body is away (${label}) is answered once its status reads again`, async () => {
    const clock = createFakeClock({ mode: "mocked" });
    using _timers = clock.install();
    const runtime = new FakeRuntime();
    const logs: string[] = [];
    const { agent, chat, stop } = clockedAgentFor(clock, runtime, {}, { log: (line) => logs.push(line) });
    await clock.advance(1_000);
    const status = runtime.status.bind(runtime);
    let unreadable = 2;
    runtime.status = async () => {
      if (unreadable > 0) {
        unreadable -= 1;
        throw failure();
      }
      return status();
    };
    chat.reply({ say: "Making it.", route: "act", request: "make a wheat farm" });
    const handling = agent.handle(say("Steve", "Ayla, make a wheat farm"));
    await clock.settle(until(() => runtime.said.length === 1), 30_000);
    await clock.settle(handling, 1_000);
    assert.deepEqual(runtime.said, ["Making it."]);
    const waits = logs.filter((line) => line.startsWith("chat line \""));
    assert.equal(waits.length, 1, "one wait line for the line, however many tries");
    assert.match(waits[0] ?? "", /waits for the body/u);
    assert.deepEqual(logs.filter((line) => line.startsWith("chat tier failed")), [], "neither is a failed chat tier");
    assert.deepEqual(logs.filter((line) => line.startsWith("model unavailable")), [], "the body wait leaves the model-failure counter alone");
    await stop();
    assert.equal(clock.pendingGlobalTimers(), 0, "the answered wait's timer is released");
  });
}

test("a line whose speaker spoke again while the body was away is dropped, the newer one answered", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const runtime = new FakeRuntime();
  const logs: string[] = [];
  const { chat, stop } = clockedAgentFor(clock, runtime, {}, { log: (line) => logs.push(line) });
  await clock.advance(1_000);
  const status = runtime.status.bind(runtime);
  // The body is away until the first line is dropped: the chat loop hears one line at a time, so the newer line is read
  // only after that drop, and its own read finds the body back.
  runtime.status = async () => {
    if (!logs.some((line) => line.includes("dropped (its speaker said something since)"))) throw new Error(RESTARTED);
    return status();
  };
  chat.reply({ say: "Second.", route: "talk", request: "" });
  runtime.inbox.push(say("Steve", "Ayla, first"));
  await clock.settle(until(() => logs.some((line) => line.includes("waits for the body"))), 10_000);
  const waitingAt = monotonicNow();
  // The newer line is read 2 s in, before the first line's retry at 5 s, which finds the body away and drops the first line.
  await clock.advance(waitingAt + 2_000 - monotonicNow());
  runtime.inbox.push(say("Steve", "Ayla, second"));
  await clock.settle(until(() => runtime.said.length === 1), 10_000);
  assert.deepEqual(runtime.said, ["Second."]);
  assert.equal(logs.filter((line) => line.includes("dropped (its speaker said something since)")).length, 1);
  assert.equal(chat.requests.length, 1, "only the newer line reached the chat model");
  await stop();
  assert.equal(clock.pendingGlobalTimers(), 0, "the superseded wait's timer is released");
});

test("a line still unanswered at CHAT_RETRY_MS is dropped", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const runtime = new FakeRuntime();
  const logs: string[] = [];
  const { agent, chat, stop } = clockedAgentFor(clock, runtime, {}, { log: (line) => logs.push(line) });
  await clock.advance(1_000);
  runtime.status = async () => {
    throw new BodyStopped("[RUNTIME_STOPPED] the body is gone");
  };
  const heardAt = monotonicNow();
  const handling = agent.handle(say("Steve", "Ayla, hello"));
  await clock.settle(until(() => logs.some((line) => line.includes("waits for the body"))), 10_000);
  // The line is heard at heardAt; the last try before the bound is at 115 s, the one at the bound finds it old.
  await clock.advance(CHAT_RETRY_MS - 1 - (monotonicNow() - heardAt));
  assert.deepEqual(logs.filter((line) => line.includes("dropped")), [], "no drop one millisecond before the bound");
  await clock.advance(1);
  await clock.settle(handling, 1_000);
  assert.deepEqual(runtime.said, [], "no reply to a line dropped unanswered");
  assert.equal(logs.filter((line) => line.includes("dropped (no answer in time)")).length, 1);
  assert.equal(chat.requests.length, 0, "the chat model was never asked");
  await stop();
  assert.equal(clock.pendingGlobalTimers(), 0, "the expired wait's timer is released");
});

test("a stop of the agent ends the wait at once", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const runtime = new FakeRuntime();
  const logs: string[] = [];
  const { agent, stop } = clockedAgentFor(clock, runtime, {}, { log: (line) => logs.push(line) });
  await clock.advance(1_000);
  let reads = 0;
  runtime.status = async () => {
    reads += 1;
    throw new BodyStopped("[RUNTIME_STOPPED] the body is gone");
  };
  const handling = agent.handle(say("Steve", "Ayla, hello"));
  await clock.settle(until(() => logs.some((line) => line.includes("waits for the body"))), 10_000);
  const before = monotonicNow();
  const readsBeforeStop = reads;
  await stop();
  await clock.settle(handling, 1_000);
  assert.ok(monotonicNow() - before < 10, "the wait ended within one tick of the stop");
  assert.equal(reads, readsBeforeStop, "no status read after the stop");
  assert.deepEqual(logs.filter((line) => line.includes("could not handle")), []);
  assert.equal(clock.pendingGlobalTimers(), 0, "the wait's timer is released");
});

test("a model outage whose text holds fetch failed is still the model wait", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const runtime = new FakeRuntime();
  const logs: string[] = [];
  const { chat, stop } = clockedAgentFor(clock, runtime, {}, { log: (line) => logs.push(line) });
  const complete = chat.complete.bind(chat);
  let outages = 1;
  chat.complete = async (turns) => {
    if (outages > 0) {
      outages -= 1;
      throw new ModelUnavailable("[LLM_UNAVAILABLE] qwen: fetch failed");
    }
    return complete(turns);
  };
  chat.reply({ say: "Hello!", route: "talk", request: "" });
  runtime.inbox.push(say("Steve", "Ayla, hello"));
  await clock.settle(until(() => runtime.said.length === 1), 30_000);
  assert.deepEqual(runtime.said, ["Hello!"]);
  assert.equal(logs.filter((line) => line.startsWith("model unavailable")).length, 1, "the model wait logs once");
  assert.deepEqual(logs.filter((line) => line.includes("waits for the body")), [], "a model outage is not a body wait");
  await stop();
});

test("a mind error that quotes a 404 is a failure, not a body wait: one model call, the line dropped", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const runtime = new FakeRuntime();
  const logs: string[] = [];
  const { agent, mind, stop } = clockedAgentFor(clock, runtime, {}, { log: (line) => logs.push(line) });
  await clock.advance(1_000);
  let asks = 0;
  mind.chat = async () => {
    asks += 1;
    throw new Error("[LLM_BAD_REPLY] test: bad x 404");
  };
  const handling = agent.handle(say("Steve", "Ayla, hello"));
  await clock.settle(handling, 1_000);
  assert.equal(asks, 1, "one model call: the failure is not asked again as a body wait");
  assert.deepEqual(runtime.said, []);
  assert.equal(logs.filter((line) => line.startsWith("chat tier failed on \"Ayla, hello\"")).length, 1);
  assert.deepEqual(logs.filter((line) => line.includes("waits for the body")), []);
  await stop();
});
