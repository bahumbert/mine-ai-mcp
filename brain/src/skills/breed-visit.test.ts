// Where a breed call leaves the bot decides what follows it: the gates of the pen of its own that holds it are shut, with or without `in` (plan 2026-12-22-level6-d-fixes-brain Task B3b, review s6 B2).
import assert from "node:assert/strict";
import test from "node:test";
import { breedAnimalsOutcomes } from "#src/actions/breed-animals/contract.ts";
import { PenGateWatch } from "../agent/pen-gate-watch.ts";
import { FENCED, fencedRuntime } from "../agent/pen-census-fixtures.test.ts";
import { planPen } from "../building/pen.ts";
import type { KnownPen } from "../memory.ts";
import { areaKey, type ForegroundState, type ForegroundTool } from "../runtime-client.ts";
import { BodyStopped } from "../runtime-stopped.ts";
import { runStep, type SkillContext } from "../skills.ts";
import { FakeRuntime } from "../testing.ts";
import { breed } from "./breed.ts";
import {
  BEHIND_GATE, COW_PAIR, DONE_LINE, FOOD_HELD, FOOD_PUT_AWAY, GATES_SHUT, NEAR_PEN, NOTHING_FED, PEN_PLAN,
  breedCows, breedInPen, cellKey, failedResult, freshRead, gatesOf, inputsOf, penBring, penHolding, shutInputs, visiting, withPenRing, type Visit,
} from "./breed-fixtures.test.ts";
import { contextFor } from "./skill-fixtures.test.ts";

/** A spot inside the pen of {@link PEN_PLAN} (x -2..2, z 5..9), where a walk to the animals leaves the bot. */
const INSIDE = { x: 0.5, y: 64, z: 7.5 };
const FOOD_NOT_SHUT = 'the gates of your cow pen were not shut: the food may still be in your hand, so the animals would follow you out; put it away, then pen do:"build","size":5,"animal":"cow" shuts them';
const NOT_CHECKED = 'your cow pen was not checked after: stopped; pen do:"build","size":5,"animal":"cow" checks and shuts the gates';
const toolsOf = (visit: Visit): string[] => visit.runtime.submitted.map((call) => call.tool);

test("review s6 B2: a breed with no in that walks into the own pen leaves its gate shut after the step's end", async () => {
  const runtime = fencedRuntime(false);
  const key = areaKey(FENCED.gate.x, FENCED.gate.y, FENCED.gate.z);
  runtime.succeedEffects.breed_animals = () => { runtime.openCells.set(key, true); runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: -2.5 } }; };
  runtime.succeedEffects.use_gate = () => { runtime.openCells.set(key, false); };
  runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: 2.5 } };
  const context = { ...contextFor(runtime), pen: () => FENCED, pens: () => [FENCED] } satisfies SkillContext;
  await breed(context, { skill: "breed", animal: "cow" }, "test");
  await new PenGateWatch().shut(context, [FENCED], await runtime.status(), () => {});
  assert.equal(runtime.openCells.get(key), false);
});

test("a breed with no in that ends inside the own pen: both gates shut, the bot outside, and no census clause (none was read)", async () => {
  const visit = visiting({ result: FOOD_PUT_AWAY, endsAt: INSIDE });
  assert.deepEqual(await visit.run(breedCows), { status: "done", detail: `${DONE_LINE}; ${GATES_SHUT}`, bred: FOOD_PUT_AWAY });
  assert.deepEqual(toolsOf(visit), ["breed_animals", "navigate", "use_gate", "use_gate"]);
  assert.deepEqual(inputsOf(visit.runtime, "use_gate"), shutInputs);
  assert.deepEqual(visit.runtime.snapshot.position, { x: BEHIND_GATE.x, y: 64, z: BEHIND_GATE.z }, "the bot is outside");
});

test("a breed with no in that ends in the gate cell shuts the gates", async () => {
  const visit = visiting({ result: FOOD_PUT_AWAY, endsAt: { x: 0.5, y: 64, z: 10.5 } });
  assert.equal((await visit.run(breedCows)).status, "done");
  assert.deepEqual(gatesOf(visit.runtime), [false, false]);
});

const ENDS_OUTSIDE: ReadonlyArray<readonly [string, { x: number; y: number; z: number }]> = [
  ["beside the pen", { x: 0.5, y: 64, z: 12.5 }],
  ["in a mine under the pen", { x: 0.5, y: 14, z: 7.5 }],
];
for (const [name, endsAt] of ENDS_OUTSIDE) {
  test(`a breed with no in that ends ${name}: nothing more is read or called`, async () => {
    const visit = visiting({ result: FOOD_PUT_AWAY, endsAt });
    assert.deepEqual(await visit.run(breedCows), { status: "done", detail: DONE_LINE, bred: FOOD_PUT_AWAY });
    assert.deepEqual([toolsOf(visit), visit.runtime.cellsRead.length], [["breed_animals"], 0]);
  });
}


test("a breed with no in that ends inside with the food still held walks nowhere and says so", async () => {
  const visit = visiting({ result: FOOD_HELD, endsAt: INSIDE });
  assert.deepEqual(await visit.run(breedCows), { status: "done", detail: `${DONE_LINE}; food still held; ${FOOD_NOT_SHUT}`, bred: FOOD_HELD });
  assert.deepEqual([toolsOf(visit), visit.runtime.cellsRead.length], [["breed_animals"], 0]);
});

const FAILED_INSIDE = [
  breedAnimalsOutcomes.notAccepted("cow", "wheat", { x: 3.5, y: 64, z: 7.5 }, 0),
  breedAnimalsOutcomes.unreachable("cow", { x: 3.5, y: 64, z: 7.5 }, "no path", 1),
];
for (const error of FAILED_INSIDE) {
  test(`a failed breed with no in that ends inside still shuts the gates: ${error.slice(0, error.indexOf("]") + 1)}`, async () => {
    const visit = visiting({ error, result: failedResult({ ...NOTHING_FED, foodHeld: false }, error), endsAt: INSIDE });
    assert.deepEqual(await visit.run(breedCows), { status: "failed", detail: `${error}; ${GATES_SHUT}` });
    assert.deepEqual(gatesOf(visit.runtime), [false, false]);
  });
}

test("a breed refused before entry adds nothing, though the bot already stands inside", async () => {
  const error = breedAnimalsOutcomes.noPair("cow", 1, 0);
  const visit = visiting({ error, result: failedResult(NOTHING_FED, error), walkedIn: false, endsAt: INSIDE });
  assert.deepEqual(await visit.run(breedCows), { status: "failed", detail: error });
  assert.deepEqual([toolsOf(visit), visit.runtime.cellsRead.length], [["breed_animals"], 0]);
});

/** The reflex takes the body while the breed runs: the call settles `cancelled` with no abort of ours (as `breed.test.ts` `ReflexTakesTheBreed`). */
class CancelledBreed extends FakeRuntime {
  constructor(private readonly result: Readonly<Record<string, unknown>>) { super(); }

  override async submit(tool: ForegroundTool, input: Readonly<Record<string, unknown>>): Promise<ForegroundState> {
    const state = await super.submit(tool, input);
    return tool === "breed_animals" && state.state === "settled" ? { ...state, status: "cancelled", error: String(this.result.error), result: this.result } : state;
  }
}

test("a breed with no in whose body was taken sends nothing after it", async () => {
  const result = failedResult({ ...NOTHING_FED, fed: 1, foodHeld: false }, "cancelled by caller; fed 1", "cancelled");
  const visit = visiting({ result: FOOD_PUT_AWAY, runtime: new CancelledBreed(result), endsAt: INSIDE });
  assert.deepEqual(await visit.run(breedCows), { status: "failed", detail: "cancelled by caller; fed 1" });
  assert.deepEqual([toolsOf(visit), visit.runtime.cellsRead.length], [["breed_animals"], 0]);
});

test("a breed with no in that ends inside with one gate unread says which next step checks it, never that the gates read shut", async () => {
  const visit = visiting({ result: FOOD_PUT_AWAY, endsAt: INSIDE });
  const opens = visit.runtime.succeedNext.breed_animals!;
  visit.runtime.succeedNext.breed_animals = { ...opens, effect: () => { opens.effect?.(); visit.runtime.openCells.delete(cellKey(PEN_PLAN.gates[1]!)); } };
  const result = await visit.run(breedCows);
  assert.deepEqual(result, { status: "done", detail: `${DONE_LINE}; a gate of your cow pen could not be read: pen do:"build","size":5,"animal":"cow" checks and shuts it`, bred: FOOD_PUT_AWAY });
  assert.deepEqual(inputsOf(visit.runtime, "use_gate"), [shutInputs[0]]);
});

test("a stop after a breed with no in answered inside the pen says so, and the next step's end shuts the gates", async () => {
  const visit = visiting({ result: FOOD_PUT_AWAY, endsAt: INSIDE });
  const opens = visit.runtime.succeedNext.breed_animals!;
  visit.runtime.succeedNext.breed_animals = { ...opens, effect: () => { opens.effect?.(); visit.controller.abort(); } };
  assert.deepEqual(await visit.run(breedCows), { status: "done", detail: `${DONE_LINE}; ${NOT_CHECKED}`, bred: FOOD_PUT_AWAY });
  assert.deepEqual([toolsOf(visit), visit.runtime.cellsRead.length], [["breed_animals"], 0]);
  const context = { ...visit.context, signal: new AbortController().signal };
  await new PenGateWatch().shut(context, [penHolding(COW_PAIR)], await visit.runtime.status(), () => {});
  assert.deepEqual(gatesOf(visit.runtime), [false, false]);
});

/** A second two-gate pen for pigs, 10 blocks east of the first: its gate at 10 64 10, its inside x 8..12, z 5..9. */
const PIG_PLAN = planPen({ x: 10, y: 64, z: 10 }, "north", 5, 2);
const PIG_PEN: KnownPen = { ...penHolding(COW_PAIR), box: PIG_PLAN.box, gate: PIG_PLAN.gate, animal: "pig" };
const IN_PIG_PEN = { x: 10.5, y: 64, z: 7.5 };
const PIG_SHUT = "the gates of your pig pen at x=10 y=64 z=10 read shut";

/** The visit of {@link visiting} with the pig pen beside the cow pen (the step's pick), its gates open when the call ends. */
function twoPenVisit() {
  const visit = visiting({ result: FOOD_PUT_AWAY, endsAt: IN_PIG_PEN }, { after: freshRead([{ name: "cow", adults: 1, young: 0 }]) });
  const cowRing = visit.runtime.succeedNext.breed_animals!;
  withPenRing(visit.runtime, PIG_PLAN);
  visit.runtime.succeedNext.breed_animals = { ...cowRing, effect: () => { cowRing.effect?.(); for (const gate of PIG_PLAN.gates) visit.runtime.openCells.set(cellKey(gate), true); } };
  const context = { ...visit.context, pens: () => [penHolding(COW_PAIR), PIG_PEN] };
  return { ...visit, context };
}
const pigGates = (runtime: FakeRuntime) => PIG_PLAN.gates.map((gate) => runtime.openCells.get(cellKey(gate)));

test("two pens, a breed with no in that ends in the one that is not the step's pick: that pen is named and shut, with no census clause", async () => {
  const visit = twoPenVisit();
  const result = await runStep(breedCows, visit.context);
  assert.deepEqual(result, { status: "done", detail: `${DONE_LINE}; ${PIG_SHUT}`, bred: FOOD_PUT_AWAY });
  assert.deepEqual(pigGates(visit.runtime), [false, false]);
});

test("two pens, a breed in the pick that ends in the other: both are shut, the census clause is the pick's alone", async () => {
  const visit = twoPenVisit();
  const result = await runStep(breedInPen, visit.context);
  assert.deepEqual(result, { status: "done", detail: `${DONE_LINE}; ${PIG_SHUT}; ${GATES_SHUT}; 1 cow left your cow pen`, bred: FOOD_PUT_AWAY });
  assert.deepEqual([pigGates(visit.runtime), gatesOf(visit.runtime)], [[false, false], [false, false]]);
});

test("a breed that ends inside a pen the bot keeps no note of (another owner's) leaves it alone, though it keeps a pen of its own elsewhere", async () => {
  const visit = visiting({ result: FOOD_PUT_AWAY, endsAt: INSIDE });
  const result = await runStep(breedCows, { ...visit.context, pen: () => PIG_PEN, pens: () => [PIG_PEN] });
  assert.deepEqual(result, { status: "done", detail: DONE_LINE, bred: FOOD_PUT_AWAY });
  assert.deepEqual([toolsOf(visit), visit.runtime.cellsRead.length], [["breed_animals"], 0]);
});

/** The breed answers, then the next `view_status` fails with `error`. */
function placeReadFails(error: Error): Visit {
  const visit = visiting({ result: FOOD_PUT_AWAY, endsAt: INSIDE });
  const opens = visit.runtime.succeedNext.breed_animals!;
  visit.runtime.succeedNext.breed_animals = { ...opens, effect: () => { opens.effect?.(); visit.runtime.status = async () => { throw error; }; } };
  return visit;
}

test("a breed with no in stays done with its receipt when the bot's place cannot be read after it; a stopped body still throws", async () => {
  const failed = placeReadFails(new Error("view failed"));
  assert.deepEqual(await failed.run(breedCows), { status: "done", detail: DONE_LINE, bred: FOOD_PUT_AWAY });
  assert.deepEqual(toolsOf(failed), ["breed_animals"]);
  const stopped = new BodyStopped("[RUNTIME_STOPPED] gave up");
  await assert.rejects(placeReadFails(stopped).run(breedCows), (error) => error === stopped);
});

test("two pens, a stop after a breed that ended in the one that is not the step's pick: the pen not checked is named", async () => {
  const visit = twoPenVisit();
  const opens = visit.runtime.succeedNext.breed_animals!;
  visit.runtime.succeedNext.breed_animals = { ...opens, effect: () => { opens.effect?.(); visit.controller.abort(); } };
  const result = await runStep(breedCows, visit.context);
  assert.deepEqual(result, { status: "done", detail: `${DONE_LINE}; your pig pen at x=10 y=64 z=10 was not checked after: stopped; pen do:"build","size":5,"animal":"pig" checks and shuts the gates`, bred: FOOD_PUT_AWAY });
});

test("next action: a bring right after a breed that ended inside runs from outside", async () => {
  const visit = visiting({ result: FOOD_PUT_AWAY, endsAt: INSIDE });
  assert.equal((await visit.run(breedCows)).status, "done");
  const startedAt: unknown[] = [];
  visit.runtime.succeedNext.lead_animals = {
    result: { animal: "cow", food: "wheat", followed: 2, inside: 2, lost: 0, gateOpen: false, at: BEHIND_GATE },
    effect: () => { startedAt.push(visit.runtime.snapshot.position); },
  };
  const next = await runStep(penBring, visit.context);
  assert.equal(next.status, "done", JSON.stringify(next));
  assert.deepEqual(startedAt, [{ x: BEHIND_GATE.x, y: NEAR_PEN.y, z: BEHIND_GATE.z }]);
});
