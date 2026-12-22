// Tests of a work or question call that finds the body away (a lost session or a restarted body): it waits and asks again, and is no bad reply.
import assert from "node:assert/strict";
import test from "node:test";
import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";
import { createFakeClock } from "../../../src/test-support/fake-bot/fake-clock.ts";
import type { HomeRecord } from "../mind.ts";
import type { ScriptedModel } from "../testing-model.ts";
import { FakeRuntime } from "../testing.ts";
import { CARRY, ordinary, reaches, setup } from "./situation-fixtures.test.ts";

const DIRT = { step: { skill: "collect_block", block: "dirt", count: 2 } };
const RESTARTED = "[BODY_RESTARTED] the body restarted: view_status was not done";
const BAD_REPLY_404 = "[LLM_BAD_REPLY] action: bad x 404";
const LOST_SESSION = (): Error => new McpError(ErrorCode.ConnectionClosed, "Connection closed");
const RESTARTED_BODY = (): Error => new Error(RESTARTED);

/** A house at the door, so the work call's reads of the bot's own land reach the runtime (`game-facts.ts` `inReach`). */
const HOME_AT_DOOR: HomeRecord = {
  name: "your home", door: { x: 0, y: 64, z: 0 }, facing: "north", dimension: "overworld",
  min: { x: -2, y: 63, z: 0 }, max: { x: 2, y: 68, z: 4 },
  house: { size: "small", style: "medieval", door: { x: 0, y: 64, z: 0 }, facing: "north", materials: {} },
};

/** The model's next calls throw these errors, one each, before it answers as usual; every thrown call is recorded. */
function failingCalls(model: ScriptedModel, ...failures: (() => Error)[]): void {
  const complete = model.complete.bind(model);
  model.complete = async (turns) => {
    const failure = failures.shift();
    if (failure === undefined) return complete(turns);
    model.requests.push([...turns]);
    throw failure();
  };
}

/**
 * The next protected-region reads made by the work call's own land check (`inReach` in `game-facts.ts`, read by
 * `penBillFor` and `breedFood` inside `decideStep`) throw these errors, one each, before it answers as usual. Other
 * readers of the regions (the startup recall, the room survey) keep their answers: they are not the work call.
 */
function failingRegions(runtime: FakeRuntime, ...failures: (() => Error)[]): { left: () => number } {
  const regions = runtime.protectedRegions.bind(runtime);
  runtime.protectedRegions = async () => {
    const failure = new Error().stack?.includes("inReach") === true ? failures.shift() : undefined;
    if (failure === undefined) return regions();
    throw failure();
  };
  return { left: () => failures.length };
}

/** The runtime's next status reads: `true` throws a lost session, `false` answers as usual. */
function failingStatus(runtime: FakeRuntime, pattern: boolean[]): { left: () => number } {
  const status = runtime.status.bind(runtime);
  runtime.status = async () => {
    if (pattern.shift() === true) throw LOST_SESSION();
    return status();
  };
  return { left: () => pattern.length };
}

test("an order whose work call finds the body away twice (a lost session, then a restarted body) waits and runs its step: no bad reply, no order ended", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const runtime = new FakeRuntime();
  runtime.placesBuiltBlocks();
  const h = setup(clock, {}, runtime);
  h.agent["memory"].setHome(HOME_AT_DOOR);
  h.runtime.durations.collect_block = 100;
  const work = ordinary(h);
  h.action.reply(DIRT, { done: "collected 2 dirt" });
  const regions = failingRegions(runtime, LOST_SESSION, RESTARTED_BODY);
  try {
    await h.start();
    await reaches(clock, () => work.steps.length > 0);
    assert.equal(regions.left(), 0, "both body-away reads were thrown inside the work call");
    assert.equal(work.steps[0]?.outcome, "done", `the step ran: ${work.steps[0]?.detail}`);
    assert.equal(h.runtime.submitted.filter((call) => call.tool === "collect_block").length, 1);
    assert.deepEqual(h.logs.filter((line) => line.startsWith("work tier failed")), [], "a body away is no bad reply");
    assert.equal(h.events.some((event) => JSON.stringify(event).includes("could not work out")), false);
  } finally { await h.stop(); }
});

test("two bad replies that quote a 404 still end the order: a model's 404 is no body away", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const h = setup(clock);
  const work = ordinary(h);
  failingCalls(h.action, () => new Error(BAD_REPLY_404), () => new Error(BAD_REPLY_404));
  try {
    await h.start();
    await reaches(clock, () => !h.stack.includes(work));
    assert.equal(h.action.requests.length, 2, "two calls, both bad, no third");
    assert.equal(h.logs.filter((line) => line.startsWith("work tier failed")).length, 2);
    assert.equal(h.events.some((event) => JSON.stringify(event).includes("could not work out what to do next")), true);
  } finally { await h.stop(); }
});

test("a bedtime question whose status reads find the body away (lost sessions) waits and is answered once the body reads again", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const h = setup(clock);
  h.runtime.snapshot = { ...h.runtime.snapshot, inventory: [...h.runtime.snapshot.inventory, { name: "arbitrary", count: 1, families: ["bed"] }] };
  h.action.reply(CARRY, CARRY);
  try {
    // The agent's own observer raises bedtime at a sample, so the snapshot stays day until the test's raise; the
    // status reads of the bedtime question are then the first status reads after the override, and it is raised at once.
    await h.start();
    const status = failingStatus(h.runtime, [true, true, false, true]);
    h.runtime.snapshot = { ...h.runtime.snapshot, clock: { phase: "night", timeOfDay: 13_000, minutesUntilChange: null, sleeping: false } };
    h.agent["situations"].raise({ kind: "bedtime", cause: "bedtime", raisedAt: clock.now() }, h.runtime.snapshot);
    await reaches(clock, () => h.situations().some((event) => event.answer === "carried on"));
    assert.equal(status.left(), 0, "every planned status read was thrown");
    assert.equal(h.situations().some((event) => event.answer === "no longer eligible"), false);
    assert.ok(h.logs.filter((line) => line.startsWith("situation waits")).length >= 1, "the question waited on a body away");
  } finally { await h.stop(); }
});
