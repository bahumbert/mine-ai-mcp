// The agent's work input offers the pen line from its home alone (plan 2026-12-19-animal-farm-pen-a4 f4): the far home goes through agent.ts, not a hand-built input.
import assert from "node:assert/strict";
import test from "node:test";
import { createFakeClock } from "../../../src/test-support/fake-bot/fake-clock.ts";
import type { HomeRecord } from "../mind.ts";
import { offeredLines } from "../prompt-parts.ts";
import { planTemplate, styleOrDefault } from "../building/plan.ts";
import { classicTemplate } from "../building/templates.ts";
import { houseBox } from "../skills/build-house.ts";
import { HOME, ordinary, reaches, setup } from "./situation-fixtures.test.ts";

/** A medieval small house facing north whose door is 795 blocks east of the fake runtime's position (0, 64, 0). */
function farHome(): HomeRecord {
  const style = styleOrDefault("medieval");
  const door = { x: 795, y: 64, z: 0 };
  const { min, max } = houseBox(planTemplate(classicTemplate(style.id, "small")!, { door, facing: "north" }).batches.flat());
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

test("a work call's input carries the farm notes, the pens and the home, which a farm or pen step is checked against (plan 2026-12-22-one-farm-per-order a2 Tasks a2-3 and a2-5)", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const h = setup(clock);
  const farm = { crop: "wheat_seeds", size: 3, centre: { x: 17, y: 63, z: 0 }, madeAt: "t0", tendedAt: "t0", state: { planted: 8, ripe: 0, empty: 0 } };
  const pen = { state: "ready" as const, box: { min: { x: -3, y: 63, z: 14 }, max: { x: 3, y: 65, z: 20 } }, gate: { x: 0, y: 64, z: 14 }, gates: 2 as const, facing: "north" as const, size: 5, dimension: "overworld", madeAt: "t0", homeDoor: { x: 0, y: 64, z: 0 } };
  h.agent["memory"].farms.push(farm);
  h.agent["memory"].setHome(farHome());
  // Saved as a note: the agent's start reads its pens back from its notes.
  assert.equal(await h.agent["memory"].savePen(pen), true);
  ordinary(h);
  h.action.reply(HOME);
  const next = h.mind.next.bind(h.mind);
  const seen: Parameters<typeof next>[0][] = [];
  h.mind.next = (input, signal) => { seen.push(input); return next(input, signal); };
  try {
    await h.start();
    await reaches(clock, () => seen.some((input) => input.situation === undefined));
    const work = seen.find((input) => input.situation === undefined)!;
    assert.deepEqual([work.farms, work.pens, work.home], [[farm], [pen], farHome()]);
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
