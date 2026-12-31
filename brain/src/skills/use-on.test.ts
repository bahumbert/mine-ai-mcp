// Tests of the use_on step: it runs use_on_animals with the step's animal and item, words what the runtime observed,
// and tells the agent what a done use gave (plan 2026-12-14-animal-farm-shearing f4).
import assert from "node:assert/strict";
import test from "node:test";
import { useGateOutcomes } from "#src/actions/use-gate/contract.ts";
import { useOnAnimalsOutcomes, useOnAnimalsResultSchema } from "#src/actions/use-on-animals/contract.ts";
import { stepSchema } from "../actions.ts";
import type { CensusAnswer } from "../agent/pen-census.ts";
import { planPen } from "../building/pen.ts";
import type { KnownPen } from "../memory.ts";
import type { Position } from "../runtime-client.ts";
import { runStep } from "../skills.ts";
import { FakeRuntime, vanillaItemFamilies } from "../testing.ts";
import { contextFor } from "./skill-fixtures.test.ts";

const shearSheep = stepSchema.parse({ skill: "use_on", animal: "sheep", item: "shears" });

/** A ready pen whose gate is 10 blocks north-to-south of the origin, where the bot stands (`FakeRuntime` snapshot). */
const PEN_GATE = { x: 0, y: 64, z: 10 };
const INSIDE = planPen(PEN_GATE, "north", 5, 2).inside;
/** The pen as the saved note has it, with the census given (absent: none read yet). */
function penOf(census?: KnownPen["census"], extra: Partial<KnownPen> = {}): KnownPen {
  return { state: "ready", box: planPen(PEN_GATE, "north", 5, 2).box, gate: PEN_GATE, facing: "north", size: 5, dimension: "overworld", madeAt: "2026-12-19T00:00:00.000Z", homeDoor: { x: 0, y: 64, z: 14 }, gates: 2, ...(census !== undefined && { census }), ...extra };
}
const census = (animals: { name: string; adults: number; young: number }[]): KnownPen["census"] => ({ seenAt: "2026-12-19T00:00:00.000Z", changedAt: "2026-12-19T00:00:00.000Z", animals, gateOpen: false, gateMissing: 0, gone: 0 });
const TWO_SHEEP = census([{ name: "sheep", adults: 2, young: 0 }]);

/** What `use_on_animals` settles with when two sheep were sheared (`UseOnAnimalsReceipt`). */
const twoSheared = { animal: "sheep", item: "shears", used: 2, gained: [{ item: "white_wool", count: 3 }], onGround: 0, unchanged: 0, worn: 2, unknown: 0 };

function runtimeAnswering(result: Readonly<Record<string, unknown>>): FakeRuntime {
  const runtime = new FakeRuntime();
  runtime.succeedNext.use_on_animals = { result };
  return runtime;
}

test("use_on runs use_on_animals with the animal and the item and words what the runtime observed", async () => {
  const runtime = runtimeAnswering(twoSheared);
  const result = await runStep(shearSheep, contextFor(runtime));
  assert.deepEqual(result, { status: "done", detail: "used shears on 2 sheep: got 3 white_wool" });
  assert.deepEqual(runtime.submitted.map((call) => [call.tool, call.input]), [["use_on_animals", { animal: "sheep", item: "shears" }]]);
});

test("a done use says what is left to do about it: animals that gave nothing, drops on the ground, an answer not seen", async () => {
  const cases: [Record<string, unknown>, string][] = [
    [{ ...twoSheared, gained: [], unchanged: 2, worn: 0 }, "used shears on 2 sheep: nothing came of it; 2 of them gave nothing and were not tried again"],
    [{ ...twoSheared, onGround: 2, unknown: 1 }, "used shears on 2 sheep: got 3 white_wool; 2 dropped items are still on the ground: pick_up_items takes them; the answer to the last use was not seen: look at your inventory and the ground"],
  ];
  for (const [answer, detail] of cases) assert.deepEqual(await runStep(shearSheep, contextFor(runtimeAnswering(answer))), { status: "done", detail });
});

test("a refusal of the runtime passes through as the step's failure, text untouched", async () => {
  const runtime = new FakeRuntime();
  runtime.failures.use_on_animals = "[USE_NONE_NEAR] no grown sheep within 16 blocks";
  const result = await runStep(shearSheep, contextFor(runtime));
  assert.deepEqual(result, { status: "failed", detail: "[USE_NONE_NEAR] no grown sheep within 16 blocks" });
});

// Red on the old code: a failed use of a carried item of a kind no step sets down said the refusal only; the words of set-down-words.ts
// follow it (plan 2026-12-28-fix-missing-words Task 3). Shears, which no such kind is, add nothing.
test("a failed use of a carried furnace adds the words for setting it down after the refusal; a failed use of shears adds nothing", async () => {
  const refusal = "[USE_NONE_NEAR] no grown sheep within 16 blocks";
  const furnace = new FakeRuntime();
  furnace.failures.use_on_animals = refusal;
  furnace.snapshot = { ...furnace.snapshot, inventory: [{ name: "furnace", count: 1, location: "main", families: vanillaItemFamilies("furnace") }] };
  const withFurnace = await runStep(stepSchema.parse({ skill: "use_on", animal: "sheep", item: "furnace" }), contextFor(furnace));
  assert.deepEqual(withFurnace, { status: "failed", detail: `${refusal}; no step sets a furnace down: get_items of a cooked or smelted item places it and uses it` });
  const shears = new FakeRuntime();
  shears.failures.use_on_animals = refusal;
  shears.snapshot = { ...shears.snapshot, inventory: [{ name: "shears", count: 1, location: "main", families: vanillaItemFamilies("shears") }] };
  assert.deepEqual(await runStep(shearSheep, contextFor(shears)), { status: "failed", detail: refusal });
});

test("a failed use keeps its refusal when the bag cannot be read after it", async () => {
  const runtime = new FakeRuntime();
  runtime.failures.use_on_animals = "[USE_NONE_NEAR] no grown sheep within 16 blocks";
  const status = runtime.status.bind(runtime);
  runtime.status = async () => { if (runtime.submitted.length > 0) throw new Error("status timed out"); return status(); };
  assert.deepEqual(await runStep(shearSheep, contextFor(runtime)), { status: "failed", detail: "[USE_NONE_NEAR] no grown sheep within 16 blocks" });
});

test("a done use that gained items tells the agent once, with exactly the confirmed gains", async () => {
  const told: unknown[] = [];
  await runStep(shearSheep, contextFor(runtimeAnswering(twoSheared), { rememberAnimalUse: (use) => told.push(use) }));
  assert.deepEqual(told, [{ animal: "sheep", item: "shears", gained: [{ item: "white_wool", count: 3 }] }]);
});

test("a use that met its count and then lost the item reads done, the item-gone text is what came after, and its gains are told", async () => {
  const told: unknown[] = [];
  const goalMet = { ...twoSheared, gained: [{ item: "white_wool", count: 2 }], afterGoal: "[USE_ITEM_GONE] the shears broke or left your hands after 2 uses; gained 2 white_wool" };
  const result = await runStep(shearSheep, contextFor(runtimeAnswering(goalMet), { rememberAnimalUse: (use) => told.push(use) }));
  assert.equal(result.status, "done");
  assert.ok(result.status === "done" && result.detail.includes("after it: [USE_ITEM_GONE]"), JSON.stringify(result));
  assert.deepEqual(told, [{ animal: "sheep", item: "shears", gained: [{ item: "white_wool", count: 2 }] }]);
});

test("whatever else the runtime answers tells the agent nothing, so an older note stays", async () => {
  const gaveWoolThenBroke = new FakeRuntime();
  gaveWoolThenBroke.failNext.use_on_animals = { error: "[USE_ITEM_GONE] the shears broke or left your hands after 1 uses; gained 2 white_wool", result: { ...twoSheared, gained: [{ item: "white_wool", count: 2 }] } };
  const olderRuntime = new FakeRuntime();
  olderRuntime.refuseNext = { state: "refused", code: "UNKNOWN_TOOL", error: "no such tool: use_on_animals", activeActionId: null, unretrievedActionId: null };
  const cases: [string, FakeRuntime, "done" | "failed"][] = [
    ["nothing gained", runtimeAnswering({ ...twoSheared, gained: [], unchanged: 2 }), "done"],
    ["a use that gained, then the item broke", gaveWoolThenBroke, "failed"],
    ["an older runtime without the tool", olderRuntime, "failed"],
    ["an answer that does not read as a receipt", runtimeAnswering({ used: "two" }), "done"],
  ];
  for (const [name, runtime, status] of cases) {
    const told: unknown[] = [];
    const result = await runStep(shearSheep, contextFor(runtime, { rememberAnimalUse: (use) => told.push(use) }));
    assert.equal(result.status, status, name);
    assert.deepEqual(told, [], name);
    if (name.startsWith("an older runtime")) assert.ok(result.status === "failed" && result.detail.includes("no such tool: use_on_animals"), JSON.stringify(result));
  }
});

test("a stop while the use runs is a stopped step and tells nothing", async () => {
  const told: unknown[] = [];
  const controller = new AbortController();
  const runtime = runtimeAnswering(twoSheared);
  runtime.durations.use_on_animals = 5;
  const running = runStep(shearSheep, contextFor(runtime, { signal: controller.signal, rememberAnimalUse: (use) => told.push(use) }));
  controller.abort();
  assert.deepEqual(await running, { status: "stopped" });
  assert.deepEqual(told, []);
});

test("within the pen only when the bot is within 16 blocks of its gate and the kind is counted inside, the note's census without a fresh read", async () => {
  // The last column is the census reads: near the gate one fresh read before the use (two with `within`, the visit reads after it), away none.
  const cases: [string, KnownPen, Position, boolean, number][] = [
    ["16 blocks on z", penOf(TWO_SHEEP), { x: 0, y: 64, z: -6 }, true, 2],
    ["17 blocks on z", penOf(TWO_SHEEP), { x: 0, y: 64, z: -7 }, false, 0],
    ["16 blocks on x", penOf(TWO_SHEEP), { x: 16, y: 64, z: 10 }, true, 2],
    ["17 blocks on x", penOf(TWO_SHEEP), { x: 17, y: 64, z: 10 }, false, 0],
    ["the census counts young sheep only", penOf(census([{ name: "sheep", adults: 0, young: 2 }])), { x: 0, y: 64, z: 0 }, true, 2],
    ["no census yet", penOf(), { x: 0, y: 64, z: 0 }, false, 1],
    ["the census counts only cows", penOf(census([{ name: "cow", adults: 3, young: 0 }])), { x: 0, y: 64, z: 0 }, false, 1],
    ["the census counts sheep, none grown or young", penOf(census([{ name: "sheep", adults: 0, young: 0 }])), { x: 0, y: 64, z: 0 }, false, 1],
    ["a pen of the nether, the bot in the overworld", penOf(TWO_SHEEP, { dimension: "nether" }), { x: 0, y: 64, z: 0 }, false, 0],
  ];
  for (const [name, pen, position, inside, reads] of cases) {
    const runtime = runtimeAnswering(twoSheared);
    runtime.snapshot = { ...runtime.snapshot, position };
    let censusReads = 0;
    const result = await runStep(shearSheep, contextFor(runtime, { pen: () => pen, penCensus: async () => { censusReads += 1; return { kind: "not_loaded" }; } }));
    assert.deepEqual(runtime.submitted[0]?.input, inside ? { animal: "sheep", item: "shears", within: INSIDE } : { animal: "sheep", item: "shears" }, name);
    assert.equal(censusReads, reads, `${name}: census reads`);
    if (inside) continue;
    // Outside the pen's rule: no gate read, no walk, and the text is the use's own.
    assert.deepEqual(runtime.cellsRead, [], `${name}: no gate read`);
    assert.deepEqual(submittedTools(runtime), ["use_on_animals"], name);
    assert.deepEqual(result, { status: "done", detail: SHEARED }, name);
  }
});

const PEN_GATES = planPen(PEN_GATE, "north", 5, 2).gates;
const keyOf = ({ x, y, z }: Position): string => `${x},${y},${z}`;
const gateInputs = (gates: readonly Position[]) => gates.map((gate) => ({ x: gate.x, y: gate.y, z: gate.z, open: false }));
const submittedTools = (runtime: FakeRuntime) => runtime.submitted.map((call) => call.tool);
const GATES_SHUT = "the gates of your sheep pen read shut";
const SHEARED = "used shears on 2 sheep: got 3 white_wool";
/** The census the context's reader answers with: `adults` sheep inside. */
const sheepRead = (adults: number): CensusAnswer => ({ kind: "census", census: census([{ name: "sheep", adults, young: 0 }])! });

test("within the pen on a fresh read: the note counts no sheep, the pen read counts 2", async () => {
  const runtime = runtimeAnswering(twoSheared);
  // The submitted count at each census read: the read before the call is taken with no use made yet.
  const readsAt: number[] = [];
  const result = await runStep(shearSheep, contextFor(runtime, {
    pen: () => penOf(census([{ name: "cow", adults: 3, young: 0 }])),
    penCensus: async () => { readsAt.push(runtime.submitted.length); return sheepRead(2); },
  }));
  assert.deepEqual(runtime.submitted[0]?.input, { animal: "sheep", item: "shears", within: INSIDE });
  assert.equal(readsAt[0], 0, "the first census read is before the call");
  assert.equal(readsAt.length, 2, "one read before the call, one after the visit");
  assert.equal(result.status, "done");
});

test("no within when the fresh read counts no sheep, even with a note that does", async () => {
  const runtime = runtimeAnswering(twoSheared);
  const result = await runStep(shearSheep, contextFor(runtime, {
    pen: () => penOf(TWO_SHEEP),
    penCensus: async () => ({ kind: "census", census: census([{ name: "cow", adults: 3, young: 0 }])! }),
  }));
  assert.deepEqual(runtime.submitted[0]?.input, { animal: "sheep", item: "shears" });
  assert.deepEqual(runtime.cellsRead, [], "no gate read after: the use was not in the pen");
  assert.equal(result.status, "done");
});

/**
 * A `use_on` of the bot at its pen (the bot at the origin, 10 blocks from the gate, the kind counted inside) whose use leaves `open` of the pen's two gates open
 * (a route opens a gate it passes and does not walk back to close it: facts `animal-pen-and-gate.md` "Walking in is the weak moment"). A `use_gate` that
 * succeeds leaves the gate in the asked state. `reads` are the answers of the pen's census reader, in order: the one before the visit, then the one after.
 */
function usingInPen(open: readonly Position[], reads: readonly CensusAnswer[] = [sheepRead(2), sheepRead(2)], onRead: (readNumber: number) => void = () => undefined, extra: Partial<KnownPen> = { animal: "sheep" }, step = shearSheep) {
  const runtime = runtimeAnswering(twoSheared);
  for (const gate of PEN_GATES) runtime.openCells.set(keyOf(gate), false);
  runtime.succeedEffects.use_gate = (input) => runtime.openCells.set(keyOf(input as unknown as Position), input.open === true);
  const armed = runtime.succeedNext.use_on_animals!;
  runtime.succeedNext.use_on_animals = { ...armed, effect: () => { for (const gate of open) runtime.openCells.set(keyOf(gate), true); } };
  const controller = new AbortController();
  const told: unknown[] = [];
  const answers = [...reads];
  let censusReads = 0;
  const penCensus = async (): Promise<CensusAnswer> => { censusReads += 1; onRead(censusReads); return answers.shift() ?? { kind: "not_loaded" }; };
  return {
    runtime, controller, told,
    censusReads: () => censusReads,
    openNow: () => PEN_GATES.map((gate) => runtime.openCells.get(keyOf(gate))),
    run: () => runStep(step, contextFor(runtime, { signal: controller.signal, pen: () => penOf(TWO_SHEEP, extra), pens:() => [penOf(TWO_SHEEP, extra)], penCensus, rememberAnimalUse: (use) => told.push(use) })),
  };
}

test("use_on in the pen: a gate that reads open afterwards is shut", async () => {
  const both = usingInPen(PEN_GATES);
  assert.deepEqual(await both.run(), { status: "done", detail: `${SHEARED}; ${GATES_SHUT}` });
  assert.deepEqual(submittedTools(both.runtime), ["use_on_animals", "navigate", "use_gate", "use_gate"]);
  assert.deepEqual(both.runtime.submitted.filter((call) => call.tool === "navigate").map((call) => call.input), [{ x: PEN_GATES[0]!.x, y: PEN_GATES[0]!.y, z: PEN_GATES[0]!.z + 1, range: 0 }], "one walk, to the cell behind the first gate");
  assert.deepEqual(both.runtime.submitted.filter((call) => call.tool === "use_gate").map((call) => call.input), gateInputs(PEN_GATES), "one use_gate per open gate");
  assert.deepEqual(both.openNow(), [false, false]);
  // Only the second gate left open: the first gate is left alone.
  const second = usingInPen([PEN_GATES[1]!]);
  assert.deepEqual(await second.run(), { status: "done", detail: `${SHEARED}; ${GATES_SHUT}` });
  assert.deepEqual(second.runtime.submitted.filter((call) => call.tool === "use_gate").map((call) => call.input), gateInputs([PEN_GATES[1]!]));
});

test("use_on in the pen: every gate reads shut: no walk, no use_gate", async () => {
  const shut = usingInPen([]);
  assert.deepEqual(await shut.run(), { status: "done", detail: `${SHEARED}; ${GATES_SHUT}` });
  assert.deepEqual(submittedTools(shut.runtime), ["use_on_animals"]);
});

test("use_on in the pen: a refused use_gate is named, the gains kept", async () => {
  const rigged = usingInPen(PEN_GATES);
  const refusal = useGateOutcomes.outOfReach(PEN_GATES[0]!, 7);
  rigged.runtime.failNext.use_gate = { error: refusal };
  assert.deepEqual(await rigged.run(), { status: "done", detail: `${SHEARED}; the gates of your sheep pen could not be shut: ${refusal}` });
  assert.deepEqual(rigged.told, [{ animal: "sheep", item: "shears", gained: [{ item: "white_wool", count: 3 }] }], "the gains are told as before");
  assert.equal(submittedTools(rigged.runtime).filter((tool) => tool === "use_gate").length, 2, "one use per open gate: the refused one is not tried twice");
  assert.deepEqual(rigged.openNow(), [true, false], "the refused gate stays open, the other is shut");
});

test("use_on in the pen: a failed use is still failed and the gates are shut", async () => {
  const rigged = usingInPen(PEN_GATES);
  const gone = useOnAnimalsOutcomes.itemGone("shears", 2, [{ item: "white_wool", count: 3 }]);
  rigged.runtime.failNext.use_on_animals = { error: gone, result: twoSheared, effect: () => { for (const gate of PEN_GATES) rigged.runtime.openCells.set(keyOf(gate), true); } };
  assert.deepEqual(await rigged.run(), { status: "failed", detail: `${gone}; ${GATES_SHUT}` });
  assert.deepEqual(rigged.openNow(), [false, false]);
});

test("use_on in the pen: a stop during the count after the gates is stopped with the gates shut", async () => {
  const rigged = usingInPen(PEN_GATES, [sheepRead(2), sheepRead(2)], (readNumber) => { if (readNumber === 2) rigged.controller.abort(); });
  assert.deepEqual(await rigged.run(), { status: "stopped" });
  assert.deepEqual(rigged.openNow(), [false, false], "the gates were shut before the stop landed");
});

test("use_on near the pen: a stop during the census read before the call is stopped and the call is never made", async () => {
  const rigged = usingInPen([], [sheepRead(2), sheepRead(2)], (readNumber) => { if (readNumber === 1) rigged.controller.abort(); });
  assert.deepEqual(await rigged.run(), { status: "stopped" });
  assert.deepEqual(submittedTools(rigged.runtime), [], "no use_on_animals after a stop");
  assert.equal(rigged.censusReads(), 1, "the read that was stopped is the only one");
});

test("a stop after the use answered is a done step: the gains are told and kept whatever the agent did next", async () => {
  const told: unknown[] = [];
  const controller = new AbortController();
  const runtime = runtimeAnswering(twoSheared);
  const armed = runtime.succeedNext.use_on_animals!;
  runtime.succeedNext.use_on_animals = { ...armed, effect: () => controller.abort() };
  assert.deepEqual(await runStep(shearSheep, contextFor(runtime, { signal: controller.signal, rememberAnimalUse: (use) => told.push(use) })), { status: "done", detail: SHEARED });
  assert.deepEqual(told, [{ animal: "sheep", item: "shears", gained: [{ item: "white_wool", count: 3 }] }]);
});

test("use_on in a pen for any kind: a stop after the use answered says the pen was not checked, and names the bare build", async () => {
  const rigged = usingInPen(PEN_GATES, undefined, undefined, {});
  const armed = rigged.runtime.succeedNext.use_on_animals!;
  rigged.runtime.succeedNext.use_on_animals = { ...armed, effect: () => { armed.effect?.(); rigged.controller.abort(); } };
  assert.deepEqual(await rigged.run(), { status: "done", detail: `${SHEARED}; your pen was not checked after: stopped; pen build checks and shuts its gates` });
});

test("use_on in the pen: a stop after the use answered is done, reads no gate and says the pen was not checked", async () => {
  const rigged = usingInPen(PEN_GATES);
  const armed = rigged.runtime.succeedNext.use_on_animals!;
  rigged.runtime.succeedNext.use_on_animals = { ...armed, effect: () => { armed.effect?.(); rigged.controller.abort(); } };
  assert.deepEqual(await rigged.run(), { status: "done", detail: `${SHEARED}; your sheep pen was not checked after: stopped; pen do:"build","size":5,"animal":"sheep" checks and shuts its gates` });
  assert.deepEqual(submittedTools(rigged.runtime), ["use_on_animals"], "no walk and no use_gate after a stop");
  assert.deepEqual(rigged.runtime.cellsRead, [], "the gates are not read after a stop");
  assert.equal(rigged.censusReads(), 1, "only the census before the visit");
  assert.deepEqual(rigged.openNow(), [true, true], "the gates stay as the use left them");
});

/** A use whose second `use_gate` never comes: the first gate is shut and the signal aborts (the cancel lands between the two). */
async function useStoppedBetweenGates() {
  const rigged = usingInPen(PEN_GATES);
  const shutsGate = rigged.runtime.succeedEffects.use_gate!;
  rigged.runtime.succeedEffects.use_gate = (input) => { shutsGate(input); rigged.controller.abort(); };
  assert.deepEqual(await rigged.run(), { status: "stopped" });
  rigged.runtime.succeedEffects.use_gate = shutsGate;
  return rigged;
}

test("use_on in the pen: a stop between the two use_gate calls is stopped with one gate open", async () => {
  const rigged = await useStoppedBetweenGates();
  assert.deepEqual(rigged.runtime.submitted.filter((call) => call.tool === "use_gate").map((call) => call.input), gateInputs([PEN_GATES[0]!]), "the second gate was not asked");
  assert.deepEqual(rigged.openNow(), [false, true]);
  assert.equal(rigged.censusReads(), 1, "no census after a stop: only the one before the visit");
});

test("use_on in the pen: animals gone from the pen are named, a count that could not be read is said", async () => {
  const rows: [string, readonly CensusAnswer[], string][] = [
    ["2 sheep before, none after", [sheepRead(2), sheepRead(0)], "; 2 sheep left your sheep pen"],
    ["a herd that did not fall says nothing", [sheepRead(2), sheepRead(3)], ""],
    ["the count after was not loaded", [sheepRead(2), { kind: "not_loaded" }], "; your sheep pen could not be counted after the visit"],
    ["the count before failed", [{ kind: "failed", error: "view_animals failed" }, sheepRead(1)], "; your sheep pen could not be counted before the visit"],
  ];
  for (const [name, reads, clause] of rows) assert.deepEqual(await usingInPen([], reads).run(), { status: "done", detail: `${SHEARED}; ${GATES_SHUT}${clause}` }, name);
});

const feedSheep = stepSchema.parse({ skill: "use_on", animal: "sheep", item: "wheat" });
/** A whole `use_on_animals` result as the runtime settles it, built by the action's own schema. */
const fedResult = (receipt: Readonly<Record<string, unknown>>, error?: string): Readonly<Record<string, unknown>> =>
  useOnAnimalsResultSchema.parse(error === undefined ? { ...receipt, status: "succeeded" } : { ...receipt, status: "failed", error });

/** A use the pen's read does not put in the pen (no sheep counted), whose walk to the animals ends inside it with both gates open. */
function usingFromOutside(answer: Readonly<Record<string, unknown>> = fedResult(twoSheared), error?: string, step = shearSheep) {
  const rigged = usingInPen([], [{ kind: "census", census: census([{ name: "cow", adults: 3, young: 0 }])! }], undefined, undefined, step);
  const walkIn = () => {
    for (const gate of PEN_GATES) rigged.runtime.openCells.set(keyOf(gate), true);
    rigged.runtime.snapshot = { ...rigged.runtime.snapshot, position: { x: 0.5, y: 64, z: 7.5 } };
  };
  if (error === undefined) rigged.runtime.succeedNext.use_on_animals = { result: answer, effect: walkIn };
  else rigged.runtime.failNext.use_on_animals = { error, result: answer, effect: walkIn };
  rigged.runtime.walkOnNavigate = true;
  return rigged;
}

test("a use with no within that ends inside the pen shuts its gates, done or failed", async () => {
  const done = usingFromOutside();
  assert.deepEqual(await done.run(), { status: "done", detail: `${SHEARED}; ${GATES_SHUT}` });
  assert.deepEqual(done.runtime.submitted[0]?.input, { animal: "sheep", item: "shears" }, "no within was sent");
  assert.deepEqual(done.openNow(), [false, false]);
  const gone = useOnAnimalsOutcomes.itemGone("shears", 2, [{ item: "white_wool", count: 3 }]);
  const failed = usingFromOutside(fedResult(twoSheared, gone), gone);
  assert.deepEqual(await failed.run(), { status: "failed", detail: `${gone}; ${GATES_SHUT}` });
  assert.deepEqual(failed.openNow(), [false, false]);
});

const FOOD_MAY_BE_HELD = '; the gates of your sheep pen were not shut: the food may still be in your hand, so the animals would follow you out; put it away, then pen do:"build","size":5,"animal":"sheep" shuts them';

test("a use of the kind's food still held that ends inside the pen walks nowhere and says so", async () => {
  // `foodHeld` is told only for a food of the animal kind (`use-on-animals/contract.ts`): the step's item is the sheep's wheat.
  const fed = { ...twoSheared, item: "wheat", gained: [], worn: 0, foodHeld: true };
  const rigged = usingFromOutside(fedResult(fed), undefined, feedSheep);
  assert.deepEqual(await rigged.run(), { status: "done", detail: `used wheat on 2 sheep: nothing came of it${FOOD_MAY_BE_HELD}` });
  assert.deepEqual(submittedTools(rigged.runtime), ["use_on_animals"]);
});

test("a use that ends inside with the call interrupted (no `foodHeld` told) walks nowhere and says so", async () => {
  const error = "[RUNTIME_INTERRUPTED] the body stopped";
  const rigged = usingFromOutside({ kind: "runtime_failure", status: "failed", error }, error, feedSheep);
  assert.deepEqual(await rigged.run(), { status: "failed", detail: `${error}${FOOD_MAY_BE_HELD}` });
  assert.deepEqual(submittedTools(rigged.runtime), ["use_on_animals"]);
});

test("a use refused because the item is not carried adds nothing, though the bot stands inside", async () => {
  const notCarried = useOnAnimalsOutcomes.notCarried("shears");
  const rigged = usingFromOutside(fedResult({ ...twoSheared, used: 0, gained: [], worn: 0 }, notCarried), notCarried);
  assert.deepEqual(await rigged.run(), { status: "failed", detail: notCarried });
  assert.deepEqual(rigged.runtime.cellsRead, []);
});

test("a use in the pen whose body was taken sends nothing after it and says which step shuts the gates", async () => {
  const rigged = usingInPen(PEN_GATES);
  // A reflex takes the body: the call is pending one wait, then cancelled with no abort of ours.
  rigged.runtime.durations.use_on_animals = 1;
  const submit = rigged.runtime.submit.bind(rigged.runtime);
  rigged.runtime.submit = async (tool, input) => {
    const state = await submit(tool, input);
    if (tool === "use_on_animals" && state.state === "pending") await rigged.runtime.cancel(state.actionId);
    return state;
  };
  assert.deepEqual(await rigged.run(), { status: "failed", detail: 'cancelled by caller; the gates of your sheep pen were not read: your body was taken over; pen do:"build","size":5,"animal":"sheep" checks and shuts them' });
  assert.deepEqual(submittedTools(rigged.runtime), ["use_on_animals"]);
  assert.deepEqual(rigged.runtime.cellsRead, []);
});

test("another step runs to its end after a use (new end state: holding the item used)", async () => {
  const runtime = runtimeAnswering(twoSheared);
  runtime.walkOnNavigate = true;
  await runStep(shearSheep, contextFor(runtime));
  const next = await runStep(stepSchema.parse({ skill: "go_to", x: 3, z: 3 }), contextFor(runtime));
  assert.equal(next.status, "done");
});
