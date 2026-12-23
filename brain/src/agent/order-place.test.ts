// The place the code wrote after an order leaves the work turn once a step of the order has taken ground, and only the
// turn (plan 2026-12-22-one-farm-per-order a2 Task a2-4): a tend or a fetch keeps it, the stored order and journal too.
import assert from "node:assert/strict";
import test from "node:test";
import { createFakeClock } from "../../../src/test-support/fake-bot/fake-clock.ts";
import { FakeRuntime } from "../testing.ts";
import type { HomeRecord } from "../mind.ts";
import { clockUntil, clockedJournaledAgent, say } from "./agent-fixtures.test.ts";

const DOOR = { x: 0, y: 64, z: 0 };
const HOME: HomeRecord = { name: "your home", door: DOOR, facing: "north", dimension: "overworld", min: { x: -3, y: 63, z: 0 }, max: { x: 3, y: 68, z: 6 }, house: { size: "small", style: "medieval", door: DOOR, facing: "north", materials: {} } };
const CARRIED = [{ name: "stone_hoe", count: 1, families: ["hoe"] }, { name: "wooden_shovel", count: 1, families: ["shovel"] }, { name: "wheat_seeds", count: 20 }, { name: "water_bucket", count: 1 }, { name: "dirt", count: 32 }];
const FETCH = { thought: "", step: { skill: "get_items", items: [{ item: "wheat_seeds", count: 4 }] } };
const FARM = { thought: "", step: { skill: "farm", crop: "wheat_seeds" } };
const ORDER = { say: "On it!", route: "act", place: "you", request: "make a wheat farm" };

/** The bot on flat dirt at its door with a home plot and no farm. */
function yard(): FakeRuntime {
  const runtime = new FakeRuntime();
  runtime.simulateInventory = true;
  runtime.walkOnNavigate = true;
  runtime.dropSources = { wheat_seeds: [{ block: "wheat", chance: 0.5, planted: true, seed: "wheat_seeds" }], wheat: [{ block: "wheat", chance: 1, planted: true, seed: "wheat_seeds" }] };
  runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: 0.5 }, inventory: CARRIED };
  runtime.seedLand({ home: DOOR, farms: [], owner: "Ayla" });
  return runtime;
}

/** The objective line of each work call, in order. */
const orderLines = (requests: readonly (readonly { readonly content: string }[])[]) =>
  requests.map((turns) => /^Objective \(asked by Steve\): (.*)$/mu.exec(turns[1]!.content)?.[1]);

test("the order keeps its place through a fetch, loses it in the turn after its farm is made, and the journal keeps the whole order", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const { agent, events, chat, action, stop } = clockedJournaledAgent(clock, yard());
  try {
    agent["memory"].setHome(HOME);
    chat.reply(ORDER);
    action.reply(FETCH, FARM, { thought: "", done: "made it" }, { thought: "", done: "enough" });
    await clock.settle(agent.handle(say("Steve", "make a wheat farm")), 10_000);
    await clockUntil(clock, () => action.requests.length === 3);
    const placed = '"make a wheat farm (at 0 64 0, where you stand)"';
    assert.deepEqual(orderLines(action.requests), [placed, placed, '"make a wheat farm"']);
    const full = "make a wheat farm (at 0 64 0, where you stand)";
    const journaled = events.flatMap((event) => (event.kind === "step" ? [event.objective] : []));
    assert.deepEqual(journaled, [full, full]);
    // The next order starts with its place again.
    await clockUntil(clock, () => events.some((event) => event.kind === "objective" && event.event === "finished"));
    chat.reply({ say: "Again!", route: "act", place: "you", request: "make another wheat farm" });
    await clock.settle(agent.handle(say("Steve", "another one")), 10_000);
    await clockUntil(clock, () => action.requests.length === 4);
    assert.match(orderLines(action.requests)[3]!, /^"make another wheat farm \(at -?\d+ 64 -?\d+, where you stand\)"$/u);
  } finally { await stop(); }
});
