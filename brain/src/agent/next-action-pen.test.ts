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

test("after a pen built at a named place, the next step's bring leads animals into that pen (plan 2026-12-21-land-plots-w2 Task 10)", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const runtime = new PenReadRuntime();
  runtime.placesBuiltBlocks();
  runtime.blockTags = { ...runtime.blockTags, oak_fence: ["fences"], oak_fence_gate: ["fence_gates"] };
  const h = setup(clock, {}, runtime);
  h.agent["memory"].setHome(HOME_AT_DOOR);
  h.runtime.snapshot = { ...h.runtime.snapshot, inventory: [{ name: "oak_fence", count: 40 }, { name: "oak_fence_gate", count: 2 }, { name: "wheat", count: 4 }] };
  // The receipt of a lead into a pen, shaped as the runtime's (`LeadAnimalsReceipt`): two cows followed in, the gates read shut.
  h.runtime.succeedNext.lead_animals = { result: { animal: "cow", food: "wheat", followed: 2, inside: 2, lost: 0, gateOpen: false, at: { x: 18, y: 64, z: 0 } } };
  const work = ordinary(h);
  h.action.reply({ step: { skill: "pen" as const, do: "build" as const, size: 5, beside: "home", side: "east" as const } }, { step: { skill: "pen" as const, do: "bring" as const, animal: "cow" } }, { done: "carry on" });
  try {
    await h.start();
    await reaches(clock, () => work.steps.length > 1);
    assert.deepEqual(work.steps.map((step) => step.outcome), ["done", "done"], work.steps.map((step) => step.detail).join(" | "));
    const lead = runtime.submitted.find((call) => call.tool === "lead_animals");
    const plan = planPen({ x: 15, y: 64, z: 0 }, "east", 5);
    assert.deepEqual([lead?.input.gates, lead?.input.box], [plan.gates, plan.inside], "led through the new pen's gates into its inside");
  } finally { await h.stop(); }
});

test("a work call at home with a sheep pen and two cows in sight, carrying fences and gates, shows the bill for cow and runs the pen build for cow to its outcome within a bound (plan 2026-12-21-several-pens Task 8, review item 4)", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  // The sheep pen is east of the home; the cow pen goes west, so the two rings do not meet.
  const sheepGate = { x: 15, y: 64, z: 0 };
  const sheepPlan = planPen(sheepGate, "east", 5, 1);
  const runtime = new PenReadRuntime();
  runtime.placesBuiltBlocks();
  runtime.blockTags = { ...runtime.blockTags, oak_fence: ["fences"], oak_fence_gate: ["fence_gates"] };
  for (const cell of sheepPlan.ring) runtime.world.set(areaKey(cell.x, cell.y, cell.z), "oak_fence");
  for (const gate of sheepPlan.gates) { runtime.world.set(areaKey(gate.x, gate.y, gate.z), "oak_fence_gate"); runtime.openCells.set(areaKey(gate.x, gate.y, gate.z), false); }
  runtime.whereabouts = { cow: { mob: "cow", hostile: false, drops: [], eats: ["wheat"], loaded: 1 } };
  const h = setup(clock, {}, runtime);
  h.agent["memory"].setHome(HOME_AT_DOOR);
  await h.agent["memory"].savePen({ ...FENCED, animal: "sheep", gate: sheepGate, facing: "east", size: 5, box: sheepPlan.box, regionId: 9 });
  h.runtime.snapshot = {
    ...h.runtime.snapshot,
    inventory: [{ name: "oak_fence", count: 40 }, { name: "oak_fence_gate", count: 2 }],
    mobs: [{ name: "cow", kind: "animal", hostile: false, count: 2, distance: 3 }],
  };
  h.action.reply({ step: { skill: "pen" as const, do: "build" as const, size: 5, animal: "cow", beside: "home", side: "west" as const } }, { done: "carry on" });
  const work = ordinary(h);
  try {
    await h.start();
    await reaches(clock, () => work.steps.length > 0);
    assert.match(h.action.requests[0]?.at(-1)?.content ?? "", /- Pen: you have no pen for cow; you carry the 22 fences and 2 fence gates a size 5 pen takes/u, "the first work prompt shows the bill for the kind with no pen");
    const [first] = work.steps;
    assert.match(first!.step, /^pen build size 5/u, "the pen build step ran");
    assert.equal(first!.outcome, "done", `the pen build finished: ${first!.detail}`);
    assert.deepEqual(h.agent["memory"].pens.map((pen) => pen.animal).sort(), ["cow", "sheep"], "a cow pen now stands beside the sheep pen");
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
    assert.match(h.action.requests[0]?.at(-1)?.content ?? "", /- Breeding: 2 grown cow in your pen breed on wheat \(you carry 4; 2 feed a pair\): breed "in":"pen"\./u, "the first work prompt shows the breed line with the food carried: no fetch");
    const [first] = work.steps;
    assert.equal(first!.step, "breed cow with wheat in the pen", "the breed step ran");
    assert.equal(first!.outcome, "done", `the breed finished: ${first!.detail}`);
  } finally { await h.stop(); }
});

test("a work call beside a pen of two grown cows with no wheat fetches it (wheat given a wild source: stopgap), then the breed line without a fetch runs the breed step to its outcome within a bound (plan 2026-12-21-level6-c-review-fixes Task 7)", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const plan = planPen(PEN_GATE, "north", 5, 1);
  const runtime = new PenReadRuntime();
  runtime.blockTags = { ...runtime.blockTags, oak_fence: ["fences"], oak_fence_gate: ["fence_gates"] };
  for (const cell of plan.ring) runtime.world.set(areaKey(cell.x, cell.y, cell.z), "oak_fence");
  for (const gate of plan.gates) { runtime.world.set(areaKey(gate.x, gate.y, gate.z), "oak_fence_gate"); runtime.openCells.set(areaKey(gate.x, gate.y, gate.z), false); }
  runtime.animalsRead = cowsRead(2);
  runtime.whereabouts = { cow: { mob: "cow", hostile: false, drops: [], eats: ["wheat"], loaded: 1 } };
  // STOPGAP: wheat has a wild source here (the wild `wheat` block, as the fake's default), so the fetch text stays; live wheat is
  // crop-only (plan 2026-12-21-ranching-food-and-gates Task 3).
  runtime.dropSources = { ...runtime.dropSources, wheat: [{ block: "wheat", chance: 1, planted: false }] };
  const h = setup(clock, {}, runtime);
  h.agent["memory"].setHome(HOME_AT_DOOR);
  await h.agent["memory"].savePen({ ...FENCED, size: 5, box: plan.box, census: { seenAt: "t0", changedAt: "t0", animals: [{ name: "cow", adults: 2, young: 0 }], gateOpen: false, gateMissing: 0, gone: 0 } });
  h.runtime.snapshot = { ...h.runtime.snapshot, inventory: [{ name: "stick", count: 1 }] };
  // STOPGAP for the fetch (test-writing: a fake answers only what the game was measured to answer): the fake's `collect_block`
  // of wheat adds wheat (`testing.ts`, no drop entry), but live wheat is crop-only and `get_items wheat` is refused
  // (`gathering/how-to-get.ts`, `cropOnly`). So this case proves the prompt switch once the food is carried, not the fetch.
  // It waits for a contract check of the crop-only refusal, then the fake's refusal. The gather settles after a short wait
  // (the fake's default is past the 20 s bound); the breed then gets its receipt.
  runtime.durations.collect_block = 100;
  h.runtime.succeedNext.breed_animals = { result: BREED_RECEIPT };
  const work = ordinary(h);
  h.action.reply({ step: { skill: "get_items" as const, items: [{ item: "wheat", count: 2 }] } }, { step: { skill: "breed" as const, animal: "cow", food: "wheat", in: "pen" as const } }, { done: "carry on" });
  try {
    await h.start();
    await reaches(clock, () => h.action.requests.length > 0);
    assert.match(h.action.requests[0]?.at(-1)?.content ?? "", /- Breeding: 2 grown cow in your pen breed on wheat \(you carry 0; 2 feed a pair\): get_items wheat, then breed "in":"pen"\./u, "the first work prompt fetches the food it lacks");
    await reaches(clock, () => work.steps.length > 1);
    // After the fetch the bot carries the 2 wheat: the next work prompt reads the pen line with no fetch.
    assert.match(h.action.requests[1]?.at(-1)?.content ?? "", /- Breeding: 2 grown cow in your pen breed on wheat \(you carry 2; 2 feed a pair\): breed "in":"pen"\./u, "the next work prompt shows the breed line with the food carried");
    assert.equal(work.steps[0]!.outcome, "done", `the fetch finished: ${work.steps[0]!.detail}`);
    assert.equal(work.steps[1]!.step, "breed cow with wheat in the pen", "the breed step ran");
    assert.equal(work.steps[1]!.outcome, "done", `the breed finished: ${work.steps[1]!.detail}`);
  } finally { await h.stop(); }
});

test("a work call beside a pen of two grown cows with wheat only farmed (no wild wheat, no wheat carried) shows the farm form of the breed line and runs the farm step it names to an outcome within a bound (plan 2026-12-21-ranching-food-and-gates Task 3)", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const plan = planPen(PEN_GATE, "north", 5, 1);
  const runtime = new PenReadRuntime();
  runtime.blockTags = { ...runtime.blockTags, oak_fence: ["fences"], oak_fence_gate: ["fence_gates"] };
  for (const cell of plan.ring) runtime.world.set(areaKey(cell.x, cell.y, cell.z), "oak_fence");
  for (const gate of plan.gates) { runtime.world.set(areaKey(gate.x, gate.y, gate.z), "oak_fence_gate"); runtime.openCells.set(areaKey(gate.x, gate.y, gate.z), false); }
  runtime.animalsRead = cowsRead(2);
  runtime.whereabouts = { cow: { mob: "cow", hostile: false, drops: [], eats: ["wheat"], loaded: 1 } };
  // Wheat comes only from a planted crop (its seed, `wheat_seeds`, is fetched from short grass): the food is farmed, not fetched.
  runtime.dropSources = { ...runtime.dropSources, wheat: [{ block: "wheat", chance: 1, planted: true, seed: "wheat_seeds" }] };
  const h = setup(clock, {}, runtime);
  h.agent["memory"].setHome(HOME_AT_DOOR);
  await h.agent["memory"].savePen({ ...FENCED, size: 5, box: plan.box, census: { seenAt: "t0", changedAt: "t0", animals: [{ name: "cow", adults: 2, young: 0 }], gateOpen: false, gateMissing: 0, gone: 0 } });
  h.runtime.snapshot = { ...h.runtime.snapshot, inventory: [{ name: "stick", count: 1 }] };
  const work = ordinary(h);
  h.action.reply({ step: { skill: "farm" as const, crop: "wheat_seeds", size: 3 } }, { done: "carry on" });
  try {
    await h.start();
    await reaches(clock, () => work.steps.length > 0);
    assert.match(h.action.requests[0]?.at(-1)?.content ?? "", /- Breeding: 2 grown cow in your pen breed on wheat \(you carry 0; 2 feed a pair\): wheat is farmed, never fetched: the farm step \("crop":"wheat_seeds"\) or a farm of yours, then breed "in":"pen"\./u, "the first work prompt names the farm step, not a fetch");
    // The next action from the farm form is the farm step it names, and it ends (done or failed) within the bound: never left running.
    const [first] = work.steps;
    assert.equal(first!.step, "farm wheat_seeds (3x3)", "the step reached is the farm step the breed line names");
    assert.ok(first!.outcome === "done" || first!.outcome === "failed", `the farm step ended: ${first!.outcome} ${first!.detail}`);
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
