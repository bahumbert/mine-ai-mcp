// The agent's work input offers the pen line from its home alone (plan 2026-12-19-animal-farm-pen-a4 f4): the far home goes through agent.ts, not a hand-built input.
import assert from "node:assert/strict";
import test from "node:test";
import { createFakeClock } from "../../../src/test-support/fake-bot/fake-clock.ts";
import type { HomeRecord } from "../mind.ts";
import { offeredLines } from "../prompt-parts.ts";
import { planHouse, styleOrDefault } from "../building/plan.ts";
import { houseBox } from "../skills/build-house.ts";
import { HOME, ordinary, reaches, setup } from "./situation-fixtures.test.ts";

/** A medieval small house facing north whose door is 795 blocks east of the fake runtime's position (0, 64, 0). */
function farHome(): HomeRecord {
  const style = styleOrDefault("medieval");
  const door = { x: 795, y: 64, z: 0 };
  const { min, max } = houseBox(planHouse(style, "small", { door, facing: "north" }).batches.flat());
  return { name: "your home", door, facing: "north", dimension: "overworld", min, max, house: { size: "small", style: style.id, door, facing: "north", materials: {} } };
}

test("a work call of a bot whose home is 795 blocks away offers the pen line: the agent's input carries hasHome, not a distance (plan 2026-12-19-animal-farm-pen-a4 f4)", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const h = setup(clock);
  h.agent["memory"].setHome(farHome());
  ordinary(h);
  h.action.reply(HOME);
  const next = h.mind.next.bind(h.mind);
  const seen: Parameters<typeof next>[0][] = [];
  h.mind.next = (input, signal) => { seen.push(input); return next(input, signal); };
  try {
    await h.start();
    await reaches(clock, () => seen.some((input) => input.situation === undefined));
    const work = seen.find((input) => input.situation === undefined)!;
    assert.equal(work.hasHome, true, "the agent passes the home it has, at any distance");
    assert.equal(offeredLines(work).pen, true, "a far home with no situation event: the pen line is offered");
  } finally { await h.stop(); }
});

test("a work call of a bot with no home does not offer the pen line (plan 2026-12-19-animal-farm-pen-a4 f4)", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const h = setup(clock);
  ordinary(h);
  h.action.reply(HOME);
  const next = h.mind.next.bind(h.mind);
  const seen: Parameters<typeof next>[0][] = [];
  h.mind.next = (input, signal) => { seen.push(input); return next(input, signal); };
  try {
    await h.start();
    await reaches(clock, () => seen.some((input) => input.situation === undefined));
    const work = seen.find((input) => input.situation === undefined)!;
    assert.equal(work.hasHome, false, "no home: the agent says so");
    assert.equal(offeredLines(work).pen, false, "no home: no pen line");
  } finally { await h.stop(); }
});
