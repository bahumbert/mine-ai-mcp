// The next action from a work call that carries the pen's fences, and from one that carries food for a breed at a pen (plan 2026-12-20-ranching-sooner Task 4): the prompt shows the pen line, and the step it sends runs to its outcome within a bound.
import assert from "node:assert/strict";
import test from "node:test";
import { createFakeClock } from "../../../src/test-support/fake-bot/fake-clock.ts";
import type { HomeRecord } from "../mind.ts";
import { planPen } from "../building/pen.ts";
import { areaKey } from "../runtime-client.ts";
import { FakeRuntime } from "../testing.ts";
import { cowsRead, FENCED, PEN_GATE, PenReadRuntime } from "./pen-census-fixtures.test.ts";
import { ordinary, reaches, setup } from "./situation-fixtures.test.ts";

/** A breed's receipt as the runtime sends it (`BreedAnimalsReceipt`, `src/actions/breed-animals/contract.ts`), the shape `step-runner.test.ts` uses. */
const BREED_RECEIPT = {
  animal: "cow", food: "wheat", fed: 2, foodUnconfirmed: 0, young: { entityId: 41, position: { x: 4.5, y: 64, z: -2.5 } },
  parents: [{ x: 3.5, y: 64, z: -2.5 }, { x: 5.5, y: 64, z: -2.5 }], dimension: "minecraft:overworld", adultsNear: 2, youngNear: 1,
};

const HOME_AT_DOOR: HomeRecord = {
  name: "your home", door: { x: 0, y: 64, z: 0 }, facing: "north", dimension: "overworld",
  min: { x: -2, y: 63, z: 0 }, max: { x: 2, y: 68, z: 4 },
  house: { size: "small", style: "medieval", door: { x: 0, y: 64, z: 0 }, facing: "north", materials: {} },
};

test("a work call at home carrying fences and gates shows the pen line and runs the pen build step to its outcome within a bound (plan 2026-12-20-ranching-sooner Task 4)", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const runtime = new PenReadRuntime();
  runtime.placesBuiltBlocks();
  runtime.blockTags = { ...runtime.blockTags, oak_fence: ["fences"], oak_fence_gate: ["fence_gates"] };
  const h = setup(clock, {}, runtime);
  h.agent["memory"].setHome(HOME_AT_DOOR);
  h.runtime.snapshot = { ...h.runtime.snapshot, inventory: [{ name: "oak_fence", count: 40 }, { name: "oak_fence_gate", count: 2 }] };
  const work = ordinary(h);
  h.action.reply({ step: { skill: "pen" as const, do: "build" as const, size: 5 } }, { done: "carry on" });
  try {
    await h.start();
    await reaches(clock, () => work.steps.length > 0);
    assert.match(h.action.requests[0]?.at(-1)?.content ?? "", /- Pen: you have no pen; you carry the \d+ fences and \d+ fence gates a size 5 pen takes/u, "the first work prompt shows the pen line");
    const [first] = work.steps;
    assert.equal(first!.step, "pen build size 5", "the pen build step ran");
    assert.equal(first!.outcome, "done", `the pen build finished: ${first!.detail}`);
  } finally { await h.stop(); }
});

test("a work call at a home beside a pen of two grown cows carrying wheat shows the breed line and runs the breed step to its outcome within a bound (plan 2026-12-20-ranching-sooner Task 4)", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  // A size 5 pen: a bring leads animals into a pen of 5 or more only (`bringsInto`), so the breed line needs one.
  const plan = planPen(PEN_GATE, "north", 5, 1);
  const runtime = new PenReadRuntime();
  runtime.blockTags = { ...runtime.blockTags, oak_fence: ["fences"], oak_fence_gate: ["fence_gates"] };
  for (const cell of plan.ring) runtime.world.set(areaKey(cell.x, cell.y, cell.z), "oak_fence");
  for (const gate of plan.gates) { runtime.world.set(areaKey(gate.x, gate.y, gate.z), "oak_fence_gate"); runtime.openCells.set(areaKey(gate.x, gate.y, gate.z), false); }
  runtime.animalsRead = cowsRead(2);
  runtime.whereabouts = { cow: { mob: "cow", hostile: false, drops: [], eats: ["wheat"], loaded: 1 } };
  const h = setup(clock, {}, runtime);
  h.agent["memory"].setHome(HOME_AT_DOOR);
  // The pen's census holds two grown cows: the breed line reads them from the note (a pen with no census offers no breed).
  await h.agent["memory"].savePen({ ...FENCED, size: 5, box: plan.box, census: { seenAt: "t0", changedAt: "t0", animals: [{ name: "cow", adults: 2, young: 0 }], gateOpen: false, gateMissing: 0, gone: 0 } });
  h.runtime.snapshot = { ...h.runtime.snapshot, inventory: [{ name: "wheat", count: 4 }] };
  // The receipt of a pen breed, shaped as the runtime's (`BreedAnimalsReceipt`): the step is done by the game's answer.
  h.runtime.succeedNext.breed_animals = { result: { ...BREED_RECEIPT, dimension: "minecraft:overworld" } };
  const work = ordinary(h);
  h.action.reply({ step: { skill: "breed" as const, animal: "cow", food: "wheat", in: "pen" as const } }, { done: "carry on" });
  try {
    await h.start();
    await reaches(clock, () => work.steps.length > 0);
    assert.match(h.action.requests[0]?.at(-1)?.content ?? "", /- Breeding: 2 grown cow in your pen breed on wheat \(you carry 4; 2 feed a pair\): get_items wheat, then breed "in":"pen"\./u, "the first work prompt shows the breed line");
    const [first] = work.steps;
    assert.equal(first!.step, "breed cow with wheat in the pen", "the breed step ran");
    assert.equal(first!.outcome, "done", `the breed finished: ${first!.detail}`);
  } finally { await h.stop(); }
});

test("a work call carrying the food beside a breedable cow pair offers the breed skill and runs the breed step to its outcome within a bound (plan 2026-12-20-ranching-sooner Task 4)", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const runtime = new FakeRuntime();
  const h = setup(clock, {}, runtime);
  // The runtime's `breedable` fact on the cow group: the breed skill line is offered (`canBreed`), no pen needed.
  h.runtime.snapshot = {
    ...h.runtime.snapshot,
    inventory: [{ name: "wheat", count: 4 }],
    mobs: [{ name: "cow", kind: "animal", hostile: false, count: 2, distance: 3, breedable: { food: "wheat", carried: 4, adults: 2 } }],
  };
  h.runtime.succeedNext.breed_animals = { result: BREED_RECEIPT };
  const work = ordinary(h);
  h.action.reply({ step: { skill: "breed" as const, animal: "cow", food: "wheat" } }, { done: "carry on" });
  try {
    await h.start();
    await reaches(clock, () => work.steps.length > 0);
    // The skill lines are in the system turn; the user turn carries the situation.
    assert.match(h.action.requests[0]?.find((turn) => turn.role === "system")?.content ?? "", /\{"skill":"breed","animal":"<id>"\}/u, "the first work prompt offers the breed skill");
    const [first] = work.steps;
    assert.equal(first!.step, "breed cow with wheat", "the breed step ran");
    assert.equal(first!.outcome, "done", `the breed finished: ${first!.detail}`);
  } finally { await h.stop(); }
});
