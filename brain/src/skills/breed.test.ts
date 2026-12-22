// Tests of the breed step: it runs breed_animals with the step's animal and food, words what the runtime saw, and
// hands the structured receipt on (plan 2026-12-14-animal-breeding Task 10). The food held after a feed is the runtime action's
// (Task 5), FakeRuntime has no hand: the receipt's `foodHeld` is given to it. The visit's end states (the bot outside the pen, the bot
// inside with a gate open) have their next-action tests at the end (plan 2026-12-19 l6-review-b-fixes Task 12).
import assert from "node:assert/strict";
import test from "node:test";
import { breedAnimalsOutcomes, breedAnimalsResultSchema } from "#src/actions/breed-animals/contract.ts";
import { useGateOutcomes } from "#src/actions/use-gate/contract.ts";
import type { CensusAnswer } from "../agent/pen-census.ts";
import { stepSchema } from "../actions.ts";
import { planPen } from "../building/pen.ts";
import type { KnownPen } from "../memory.ts";
import type { HomeRecord } from "../mind.ts";
import type { ForegroundState, ForegroundTool } from "../runtime-client.ts";
import { runStep, type SkillContext, type SkillResult } from "../skills.ts";
import { FakeRuntime } from "../testing.ts";
import { contextFor } from "./skill-fixtures.test.ts";

const breedCows = stepSchema.parse({ skill: "breed", animal: "cow" });

/** What `breed_animals` settles with when two cows were fed wheat and a young stood by them (`BreedAnimalsReceipt`). */
const twoCowsBred = {
  animal: "cow", food: "wheat", fed: 2, foodUnconfirmed: 0, young: { entityId: 41, position: { x: 4.5, y: 64, z: -2.5 } },
  parents: [{ x: 3.5, y: 64, z: -2.5 }, { x: 5.5, y: 64, z: -2.5 }], dimension: "minecraft:overworld", adultsNear: 2, youngNear: 1,
};

function runtimeAnswering(result: Readonly<Record<string, unknown>>): FakeRuntime {
  const runtime = new FakeRuntime();
  runtime.succeedNext.breed_animals = { result };
  return runtime;
}

test("breed runs breed_animals with the animal alone and words the runtime's done line", async () => {
  const runtime = runtimeAnswering(twoCowsBred);
  const result = await runStep(breedCows, contextFor(runtime));
  assert.deepEqual(result, { status: "done", detail: "fed 2 cow wheat: a young cow at 4 64 -3", bred: twoCowsBred });
  assert.deepEqual(runtime.submitted.map((call) => [call.tool, call.input]), [["breed_animals", { animal: "cow" }]]);
});

test("a named food goes to the runtime; a food use not confirmed is said, as the runtime says it", async () => {
  const runtime = runtimeAnswering({ ...twoCowsBred, food: "carrot", foodUnconfirmed: 1 });
  const result = await runStep(stepSchema.parse({ skill: "breed", animal: "cow", food: "carrot" }), contextFor(runtime));
  assert.deepEqual(runtime.submitted.map((call) => call.input), [{ animal: "cow", food: "carrot" }]);
  assert.ok(result.status === "done" && result.detail === "fed 2 cow carrot: a young cow at 4 64 -3; food use of 1 unconfirmed", JSON.stringify(result));
});

test("a refused breed returns the runtime's text untouched and no receipt", async () => {
  const runtime = new FakeRuntime();
  runtime.failures.breed_animals = "[BREED_NO_PAIR] 1 grown and 0 young cow within 16 blocks; two grown ones within 8 blocks of each other that have not just bred or been fed are needed";
  const result = await runStep(breedCows, contextFor(runtime));
  assert.deepEqual(result, { status: "failed", detail: "[BREED_NO_PAIR] 1 grown and 0 young cow within 16 blocks; two grown ones within 8 blocks of each other that have not just bred or been fed are needed" });
});

test("an older runtime without breed_animals: the client's own error reaches the caller, text untouched; the agent's step runner makes it a failed step (step-lifetime.test.ts, a thrown skill)", async () => {
  // The MCP SDK answers an unknown tool with an error (`Tool breed_animals not found`, node_modules/@modelcontextprotocol/sdk server/mcp.js) and the client throws it as `[MCP_CALL_FAILED] <tool>: <text>` (runtime-client.ts `callOnce`).
  const runtime = new FakeRuntime();
  runtime.throwNext.breed_animals = "[MCP_CALL_FAILED] breed_animals: Tool breed_animals not found";
  await assert.rejects(runStep(breedCows, contextFor(runtime)), /\[MCP_CALL_FAILED\] breed_animals: Tool breed_animals not found/u);
});

test("a done answer that does not read as a receipt is still a done step, with no receipt", async () => {
  const result = await runStep(breedCows, contextFor(runtimeAnswering({ fed: "two" })));
  assert.deepEqual(result, { status: "done", detail: "fed cow" });
});

test("a stop while the runtime feeds is a stopped step with no receipt", async () => {
  const controller = new AbortController();
  const runtime = runtimeAnswering(twoCowsBred);
  runtime.durations.breed_animals = 5;
  const running = runStep(breedCows, contextFor(runtime, { signal: controller.signal }));
  controller.abort();
  assert.deepEqual(await running, { status: "stopped" });
});

test("a stop after the runtime answered is a done step with its receipt: the young were born whatever the agent did next", async () => {
  const runtime = runtimeAnswering(twoCowsBred);
  const controller = new AbortController();
  const armed = runtime.succeedNext.breed_animals!;
  runtime.succeedNext.breed_animals = { ...armed, effect: () => controller.abort() };
  assert.deepEqual(await runStep(breedCows, contextFor(runtime, { signal: controller.signal })), { status: "done", detail: DONE_LINE, bred: twoCowsBred });
});

test("a done breed with the food still held says so", async () => {
  const runtime = runtimeAnswering({ ...twoCowsBred, foodHeld: true });
  const result = await runStep(breedCows, contextFor(runtime));
  assert.ok(result.status === "done" && result.detail === "fed 2 cow wheat: a young cow at 4 64 -3; food still held", JSON.stringify(result));
});

test("a done breed with the food put away has no such clause", async () => {
  const runtime = runtimeAnswering({ ...twoCowsBred, foodHeld: false });
  const result = await runStep(breedCows, contextFor(runtime));
  assert.ok(result.status === "done" && result.detail === "fed 2 cow wheat: a young cow at 4 64 -3", JSON.stringify(result));
});

// A pen of 5 by 5 whose gate is at 0 64 10, entered from the south (facing north): its inside is x -2..2, z 5..9 (`planPen`).
const PEN_GATE = { x: 0, y: 64, z: 10 };
const PEN_INSIDE = { min: { x: -2, y: 64, z: 5 }, max: { x: 2, y: 64, z: 9 } };
/** The bot 16 blocks from the gate, horizontally: the edge of the range, inside it. */
const NEAR_PEN = { x: 0, y: 64, z: 26 };
const NOT_USED = '; "in":"pen" not used: ';
const breedInPen = stepSchema.parse({ skill: "breed", animal: "cow", in: "pen" });

/** A ready pen note whose last (saved) census holds these animals. */
function penHolding(animals: readonly { readonly name: string; readonly adults: number; readonly young: number }[]): KnownPen {
  const plan = planPen(PEN_GATE, "north", 5);
  return {
    state: "ready", box: plan.box, gate: PEN_GATE, facing: "north", size: 5, dimension: "overworld", madeAt: "2026-12-19T10:00:00.000Z",
    homeDoor: PEN_GATE, gates: 2, animal: "cow",
    census: { seenAt: "2026-12-19T10:05:00.000Z", changedAt: "2026-12-19T10:05:00.000Z", animals, gateOpen: false, gateMissing: 0, gone: 0 },
  };
}

/** A fresh read of the pen that names these animals: a whole census answer (`penCensus`). */
function freshRead(animals: readonly { readonly name: string; readonly adults: number; readonly young: number }[]): CensusAnswer {
  return { kind: "census", census: { seenAt: "2026-12-19T10:06:00.000Z", changedAt: "2026-12-19T10:06:00.000Z", animals, gateOpen: false, gateMissing: 0, gone: 0 } };
}

const COW_PAIR = [{ name: "cow", adults: 2, young: 0 }];

/** The runtime standing at this spot in the overworld, answering a breed with two cows bred. */
function runtimeStandingAt(position: { readonly x: number; readonly y: number; readonly z: number }, runtime: FakeRuntime = runtimeAnswering(twoCowsBred)): FakeRuntime {
  runtime.snapshot = { ...runtime.snapshot, position };
  return runtime;
}

test("the pen's read names two grown cows inside, the step says in the pen: the pen's inside box is sent", async () => {
  const runtime = runtimeStandingAt(NEAR_PEN);
  const result = await runStep(breedInPen, contextFor(runtime, { pen: () => penHolding([]), penCensus: async () => freshRead(COW_PAIR) }));
  assert.equal(result.status, "done");
  assert.deepEqual(runtime.submitted.map((call) => [call.tool, call.input]), [["breed_animals", { animal: "cow", within: PEN_INSIDE }]]);
});

test("the same pen and read with no in: the wild form (no within), and the pen is not read at all", async () => {
  const runtime = runtimeStandingAt(NEAR_PEN);
  let reads = 0;
  await runStep(breedCows, contextFor(runtime, { pen: () => penHolding(COW_PAIR), penCensus: async () => { reads += 1; return freshRead(COW_PAIR); } }));
  assert.deepEqual(runtime.submitted.map((call) => [call.tool, call.input]), [["breed_animals", { animal: "cow" }]]);
  assert.equal(reads, 0, "no in: no pen read");
});

test("a pair inside and a wild pair outside: in the pen sends the pen's box, no in sends none", async () => {
  const inside = runtimeStandingAt(NEAR_PEN);
  await runStep(breedInPen, contextFor(inside, { pen: () => penHolding([]), penCensus: async () => freshRead(COW_PAIR) }));
  assert.deepEqual(inside.submitted.map((call) => call.input), [{ animal: "cow", within: PEN_INSIDE }]);
  const wild = runtimeStandingAt(NEAR_PEN);
  await runStep(breedCows, contextFor(wild, { pen: () => penHolding(COW_PAIR), penCensus: async () => freshRead(COW_PAIR) }));
  assert.deepEqual(wild.submitted.map((call) => call.input), [{ animal: "cow" }]);
});

test("an old saved census naming two adults, a fresh read naming none: wild form, said in the detail", async () => {
  const runtime = runtimeStandingAt(NEAR_PEN);
  const result = await runStep(breedInPen, contextFor(runtime, { pen: () => penHolding(COW_PAIR), penCensus: async () => freshRead([]) }));
  assert.deepEqual(runtime.submitted.map((call) => call.input), [{ animal: "cow" }]);
  assert.ok(result.status === "done" && result.detail.endsWith(`${NOT_USED}your pen holds 0 grown cow: two are needed`), JSON.stringify(result));
});

test("a fresh read naming two adults with a saved census naming none: the pen's box is sent (the mirror of the stale case)", async () => {
  const runtime = runtimeStandingAt(NEAR_PEN);
  await runStep(breedInPen, contextFor(runtime, { pen: () => penHolding([]), penCensus: async () => freshRead(COW_PAIR) }));
  assert.deepEqual(runtime.submitted.map((call) => call.input), [{ animal: "cow", within: PEN_INSIDE }]);
});

test("census not loaded: wild form, said in the detail", async () => {
  const runtime = runtimeStandingAt(NEAR_PEN);
  const result = await runStep(breedInPen, contextFor(runtime, { pen: () => penHolding(COW_PAIR), penCensus: async () => ({ kind: "not_loaded" }) }));
  assert.deepEqual(runtime.submitted.map((call) => call.input), [{ animal: "cow" }]);
  assert.ok(result.status === "done" && result.detail.endsWith(`${NOT_USED}your pen is not in view now`), JSON.stringify(result));
});

test("the read of the pen failed: wild form, said in the detail", async () => {
  const runtime = runtimeStandingAt(NEAR_PEN);
  const result = await runStep(breedInPen, contextFor(runtime, { pen: () => penHolding(COW_PAIR), penCensus: async () => ({ kind: "failed", error: "view_animals timed out" }) }));
  assert.deepEqual(runtime.submitted.map((call) => call.input), [{ animal: "cow" }]);
  assert.ok(result.status === "done" && result.detail.endsWith(`${NOT_USED}the read of your pen failed`), JSON.stringify(result));
});

test("a lone grown cow in the pen: wild form (the pen box needs two grown), said in the detail", async () => {
  const runtime = runtimeStandingAt(NEAR_PEN);
  const result = await runStep(breedInPen, contextFor(runtime, { pen: () => penHolding([{ name: "cow", adults: 1, young: 0 }]), penCensus: async () => freshRead([{ name: "cow", adults: 1, young: 0 }]) }));
  assert.deepEqual(runtime.submitted.map((call) => call.input), [{ animal: "cow" }]);
  assert.ok(result.status === "done" && result.detail.endsWith(`${NOT_USED}your pen holds 1 grown cow: two are needed`), JSON.stringify(result));
});

test("only young cows in the pen: wild form (young do not make the pair), said in the detail", async () => {
  const runtime = runtimeStandingAt(NEAR_PEN);
  const result = await runStep(breedInPen, contextFor(runtime, { pen: () => penHolding([{ name: "cow", adults: 0, young: 2 }]), penCensus: async () => freshRead([{ name: "cow", adults: 0, young: 2 }]) }));
  assert.deepEqual(runtime.submitted.map((call) => call.input), [{ animal: "cow" }]);
  assert.ok(result.status === "done" && result.detail.endsWith(`${NOT_USED}your pen holds 0 grown cow: two are needed`), JSON.stringify(result));
});

test("in the pen with no pen: wild form, said in the detail", async () => {
  const runtime = runtimeStandingAt(NEAR_PEN);
  const result = await runStep(breedInPen, contextFor(runtime));
  assert.deepEqual(runtime.submitted.map((call) => call.input), [{ animal: "cow" }]);
  assert.ok(result.status === "done" && result.detail.endsWith(`${NOT_USED}you have no pen`), JSON.stringify(result));
});

test("in the pen with the bot in another dimension: wild form, said in the detail", async () => {
  const runtime = runtimeStandingAt(NEAR_PEN);
  runtime.snapshot = { ...runtime.snapshot, dimension: "minecraft:the_nether" };
  const result = await runStep(breedInPen, contextFor(runtime, { pen: () => penHolding(COW_PAIR), penCensus: async () => freshRead(COW_PAIR) }));
  assert.deepEqual(runtime.submitted.map((call) => call.input), [{ animal: "cow" }]);
  assert.ok(result.status === "done" && result.detail.endsWith(`${NOT_USED}your pen is in overworld`), JSON.stringify(result));
});

test("in the pen with the bot 17 blocks from the gate: wild form, said in the detail", async () => {
  const runtime = runtimeStandingAt({ x: 0, y: 64, z: 27 });
  const result = await runStep(breedInPen, contextFor(runtime, { pen: () => penHolding(COW_PAIR), penCensus: async () => freshRead(COW_PAIR) }));
  assert.deepEqual(runtime.submitted.map((call) => call.input), [{ animal: "cow" }]);
  assert.ok(result.status === "done" && result.detail.endsWith(`${NOT_USED}your pen is 17 blocks away`), JSON.stringify(result));
});

// Breeds with no `in` never read the pen, so no pen box is sent whatever the pen holds: the bot spot is the only input.
// Each row is one spot and pen with a fresh read of the pen's own census (no in: the rule is not reached, so none is sent).
test("a breed with no in never sends a pen box, whatever the pen holds", async () => {
  for (const pen of [penHolding(COW_PAIR), penHolding([]), undefined]) {
    const runtime = runtimeStandingAt(NEAR_PEN);
    await runStep(breedCows, contextFor(runtime, pen === undefined ? {} : { pen: () => pen, penCensus: async () => freshRead(COW_PAIR) }));
    assert.deepEqual(runtime.submitted.map((call) => call.input), [{ animal: "cow" }]);
  }
});

// The breed in the pen goes in through a gate and a walk opens it: the step reads the gates after the call and shuts them, once the food is put away
// (plan 2026-12-19 l6-review-b-fixes Task 12, s2 B1 third site). The pen is the two-gate pen of `penHolding`; its ring stands in the fake world.
const PEN_PLAN = planPen(PEN_GATE, "north", 5, 2);
const cellKey = ({ x, y, z }: { readonly x: number; readonly y: number; readonly z: number }): string => `${x},${y},${z}`;
/** The cell behind the first gate, outside the pen: where the walk out of the pen goes (`shutGates`). */
const BEHIND_GATE = { x: PEN_PLAN.gates[0]!.x, y: PEN_PLAN.gates[0]!.y, z: PEN_PLAN.gates[0]!.z + 1 };
const OWN_HOME: HomeRecord = {
  name: "home", door: PEN_GATE, facing: "north", dimension: "overworld",
  min: { x: -2, y: 63, z: 10 }, max: { x: 2, y: 68, z: 14 },
  house: { size: "small", style: "medieval", door: PEN_GATE, facing: "north", materials: {} },
};
const DONE_LINE = "fed 2 cow wheat: a young cow at 4 64 -3";
const GATES_SHUT = "the gates of your pen read shut";
const PEN_NOT_CHECKED = 'the pen was not checked after: stopped; pen do:"build","size":5,"animal":"cow" checks and shuts the gates';
const FOOD_NOT_SHUT = 'the gates of your pen were not shut: the food may still be in your hand, so the animals would follow you out; put it away, then pen do:"build","size":5,"animal":"cow" shuts them';
const inputsOf = (runtime: FakeRuntime, tool: string) => runtime.submitted.filter((call) => call.tool === tool).map((call) => call.input);
const shutInputs = PEN_PLAN.gates.map((gate) => ({ x: gate.x, y: gate.y, z: gate.z, open: false }));
const FOOD_PUT_AWAY = { ...twoCowsBred, foodHeld: false };
const FOOD_HELD = { ...twoCowsBred, foodHeld: true };

/**
 * What the runtime settles a failed or cancelled `breed_animals` with: the whole action result, `status` and `error` included
 * (`breed-animals.ts:322-324` returns `{ ...receipt, status, error }`); built by the action's own schema so a field it refuses fails here.
 * The receipt of a call that fed nobody is `NOTHING_FED`; `foodHeld` is absent on a refusal before the run (`breed-animals.ts:297,310`).
 */
function failedResult(receipt: Readonly<Record<string, unknown>>, error: string, status: "failed" | "cancelled" = "failed"): Readonly<Record<string, unknown>> {
  return breedAnimalsResultSchema.parse({ ...receipt, status, error });
}
const NOTHING_FED = { ...twoCowsBred, fed: 0, young: null, parents: [], adultsNear: 0, youngNear: 0 };

interface Visit {
  readonly runtime: FakeRuntime;
  readonly controller: AbortController;
  readonly context: SkillContext;
  run(step?: typeof breedInPen): Promise<SkillResult>;
}

/**
 * A bot 16 blocks from a ready two-gate pen whose ring stands and whose two gates read shut; the breed's call answers `answer` and leaves both
 * gates open (a walk in opens the gate it passes and does not close it: `opened-passages.ts`, facts `animal-pen-and-gate.md` "Walking in is the weak moment"),
 * a `use_gate` leaves the gate in the state asked, a navigate reaches its cell. The pen read answers `reads.before` the first time (the step's own
 * read before the call: two cows), `reads.after` after that. A done answer carries `status: "succeeded"` as the runtime's result does; a failed one is the
 * runtime's whole result, built by `failedResult` (`status`, `error`, the receipt). `walkedIn: false` is a call that ended before the bot went in: it opens no gate.
 */
function visiting(answer: { readonly result?: Readonly<Record<string, unknown>>; readonly error?: string; readonly walkedIn?: boolean; readonly runtime?: FakeRuntime }, reads: { readonly before?: CensusAnswer; readonly after?: CensusAnswer } = {}, pen: KnownPen = penHolding(COW_PAIR)): Visit {
  const runtime = runtimeStandingAt(NEAR_PEN, answer.runtime);
  runtime.walkOnNavigate = true;
  runtime.blockTags = { ...runtime.blockTags, oak_fence: ["fences"], oak_fence_gate: ["fence_gates"] };
  for (const cell of PEN_PLAN.ring) runtime.world.set(cellKey(cell), PEN_PLAN.gates.some((gate) => cellKey(gate) === cellKey(cell)) ? "oak_fence_gate" : "oak_fence");
  for (const gate of PEN_PLAN.gates) runtime.openCells.set(cellKey(gate), false);
  runtime.succeedEffects.use_gate = (input) => runtime.openCells.set(cellKey(input as { x: number; y: number; z: number }), input.open === true);
  const opensGates = answer.walkedIn === false ? () => undefined : () => { for (const gate of PEN_PLAN.gates) runtime.openCells.set(cellKey(gate), true); };
  if (answer.error === undefined) runtime.succeedNext.breed_animals = { result: { status: "succeeded", ...answer.result }, effect: opensGates };
  else runtime.failNext.breed_animals = { error: answer.error, ...(answer.result !== undefined && { result: answer.result }), effect: opensGates };
  const controller = new AbortController();
  let read = 0;
  const penCensus = async (): Promise<CensusAnswer> => (read++ === 0 ? reads.before ?? freshRead(COW_PAIR) : reads.after ?? freshRead(COW_PAIR));
  const context = contextFor(runtime, { self: "self", signal: controller.signal, home: () => OWN_HOME, pen: () => pen, penCensus, rememberPen: async () => true });
  return { runtime, controller, context, run: (step = breedInPen) => runStep(step, context) };
}

/** How many reads of the pen's gates (a `cellsAt`) the step made. */
const gatesRead = (runtime: FakeRuntime): number => runtime.cellsRead.length;

test("breed in the pen: a gate that reads open afterwards is shut", async () => {
  const visit = visiting({ result: FOOD_PUT_AWAY });
  const result = await visit.run();
  assert.deepEqual(result, { status: "done", detail: `${DONE_LINE}; ${GATES_SHUT}`, bred: FOOD_PUT_AWAY });
  assert.deepEqual(visit.runtime.submitted.map((call) => call.tool), ["breed_animals", "navigate", "use_gate", "use_gate"]);
  assert.deepEqual(inputsOf(visit.runtime, "navigate"), [{ x: BEHIND_GATE.x, y: BEHIND_GATE.y, z: BEHIND_GATE.z, range: 0 }], "one walk, to the cell behind the first gate");
  assert.deepEqual(inputsOf(visit.runtime, "use_gate"), shutInputs, "one use_gate per open gate");
  assert.deepEqual(PEN_PLAN.gates.map((gate) => visit.runtime.openCells.get(cellKey(gate))), [false, false]);
});

test("breed in the pen: a refused use_gate is named, the young kept", async () => {
  const visit = visiting({ result: FOOD_PUT_AWAY });
  const refusal = useGateOutcomes.outOfReach(PEN_PLAN.gates[0]!, 7);
  visit.runtime.failNext.use_gate = { error: refusal };
  const result = await visit.run();
  assert.deepEqual(result, { status: "done", detail: `${DONE_LINE}; the gates of your pen could not be shut: ${refusal}`, bred: FOOD_PUT_AWAY });
  assert.equal(visit.runtime.openCells.get(cellKey(PEN_PLAN.gates[0]!)), true, "the refused gate stays open");
});

test("breed in the pen: animals gone from the pen are named, the young born are no loss", async () => {
  const rows: { after: CensusAnswer; detail: string }[] = [
    { after: freshRead([{ name: "cow", adults: 1, young: 0 }]), detail: `${DONE_LINE}; ${GATES_SHUT}; 1 cow left your pen` },
    { after: freshRead([{ name: "cow", adults: 2, young: 1 }]), detail: `${DONE_LINE}; ${GATES_SHUT}` },
  ];
  for (const { after, detail } of rows) {
    const result = await visiting({ result: FOOD_PUT_AWAY }, { after }).run();
    assert.ok(result.status === "done" && result.detail === detail, JSON.stringify(result));
  }
});

test("breed in the pen: food still held: no navigate, no use_gate, the answer says so", async () => {
  const visit = visiting({ result: FOOD_HELD });
  const result = await visit.run();
  assert.deepEqual(result, { status: "done", detail: `${DONE_LINE}; food still held; ${FOOD_NOT_SHUT}`, bred: FOOD_HELD });
  assert.deepEqual(visit.runtime.submitted.map((call) => call.tool), ["breed_animals"]);
  assert.equal(gatesRead(visit.runtime), 0, "the gates are not read either: nothing is done about them");
});

test("breed in the pen: no receipt: the visit is skipped and said", async () => {
  const unreadable = visiting({ result: { fed: "two" } });
  assert.deepEqual(await unreadable.run(), { status: "done", detail: `fed cow; ${FOOD_NOT_SHUT}` });
  assert.deepEqual(unreadable.runtime.submitted.map((call) => call.tool), ["breed_animals"]);
  const older = visiting({ result: twoCowsBred });
  assert.ok((await older.run()).status === "done", "a receipt with no foodHeld (an older runtime) is no proof the food was put away");
  assert.deepEqual(older.runtime.submitted.map((call) => call.tool), ["breed_animals"]);
});

test("breed in the pen: a failed call with the food put away still shuts the gates it left open", async () => {
  const error = breedAnimalsOutcomes.noYoungSeen("cow");
  const visit = visiting({ error, result: failedResult({ ...NOTHING_FED, fed: 2, young: null, foodHeld: false }, error) });
  const result = await visit.run();
  assert.deepEqual(result, { status: "failed", detail: `${error}; ${GATES_SHUT}` });
  assert.deepEqual(inputsOf(visit.runtime, "use_gate"), shutInputs);
});

test("breed in the pen: a refusal before entry adds no gate clause", async () => {
  const refusals = [
    breedAnimalsOutcomes.noPair("cow", 1, 0, PEN_PLAN.inside),
    breedAnimalsOutcomes.noFoodTag("cow"),
    breedAnimalsOutcomes.noFood("cow", ["wheat"]),
  ];
  for (const error of refusals) {
    const visit = visiting({ error, result: failedResult(NOTHING_FED, error), walkedIn: false });
    assert.deepEqual(await visit.run(), { status: "failed", detail: error }, error);
    assert.deepEqual(visit.runtime.submitted.map((call) => call.tool), ["breed_animals"], error);
    assert.equal(gatesRead(visit.runtime), 0, `${error}: no gate read`);
    assert.deepEqual(PEN_PLAN.gates.map((gate) => visit.runtime.openCells.get(cellKey(gate))), [false, false], `${error}: the gates read shut as they were`);
  }
  // A refusal the body returns at once: the action never ran (`async-actions.ts` turns a request that does not parse into it).
  const refused = visiting({ walkedIn: false });
  refused.runtime.refuseNext = { state: "refused", code: "INVALID_ARGUMENTS", error: "within needs min at or below max on every axis.", activeActionId: null, unretrievedActionId: null };
  assert.deepEqual(await refused.run(), { status: "failed", detail: "INVALID_ARGUMENTS: within needs min at or below max on every axis." });
  assert.deepEqual(refused.runtime.submitted, []);
  assert.equal(gatesRead(refused.runtime), 0);
  // Its mirror: BREED_NO_FOOD is also the code of the food that left the hand after the walk in; foodHeld tells the two apart, the code alone cannot.
  const gone = breedAnimalsOutcomes.foodGone("cow", "wheat", 1);
  const afterEntry = visiting({ error: gone, result: failedResult({ ...NOTHING_FED, fed: 1, foodHeld: false }, gone) });
  assert.deepEqual(await afterEntry.run(), { status: "failed", detail: `${gone}; ${GATES_SHUT}` });
  assert.deepEqual(afterEntry.runtime.submitted.map((call) => call.tool), ["breed_animals", "navigate", "use_gate", "use_gate"]);
});

test("breed without a pen box reads no gate", async () => {
  const noIn = visiting({ result: FOOD_PUT_AWAY });
  assert.deepEqual(await noIn.run(breedCows), { status: "done", detail: DONE_LINE, bred: FOOD_PUT_AWAY });
  const oneGrown = visiting({ result: FOOD_PUT_AWAY }, { before: freshRead([{ name: "cow", adults: 1, young: 0 }]) });
  const result = await oneGrown.run();
  assert.ok(result.status === "done" && result.detail.endsWith(`${NOT_USED}your pen holds 1 grown cow: two are needed`), JSON.stringify(result));
  for (const visit of [noIn, oneGrown]) {
    assert.deepEqual(visit.runtime.submitted.map((call) => call.tool), ["breed_animals"]);
    assert.equal(gatesRead(visit.runtime), 0, "the pen is not entered, so its gates are not read");
  }
});

test("breed in a pen for any kind: a stop after the call answered says the pen was not checked, and names the bare build", async () => {
  const anyKind = { ...penHolding(COW_PAIR) };
  delete anyKind.animal;
  const visit = visiting({ result: FOOD_PUT_AWAY }, {}, anyKind);
  const opens = visit.runtime.succeedNext.breed_animals!;
  visit.runtime.succeedNext.breed_animals = { ...opens, effect: () => { opens.effect?.(); visit.controller.abort(); } };
  assert.deepEqual(await visit.run(), { status: "done", detail: `${DONE_LINE}; the pen was not checked after: stopped; pen build checks and shuts the gates`, bred: FOOD_PUT_AWAY });
});

test("breed in the pen: a stop after the call answered keeps its receipt, reads no gate and says the pen was not checked", async () => {
  const visit = visiting({ result: FOOD_PUT_AWAY });
  const opens = visit.runtime.succeedNext.breed_animals!;
  visit.runtime.succeedNext.breed_animals = { ...opens, effect: () => { opens.effect?.(); visit.controller.abort(); } };
  assert.deepEqual(await visit.run(), { status: "done", detail: `${DONE_LINE}; ${PEN_NOT_CHECKED}`, bred: FOOD_PUT_AWAY });
  assert.deepEqual(visit.runtime.submitted.map((call) => call.tool), ["breed_animals"], "no walk and no use_gate after the stop");
  // A stopped body.act submits nothing, so `submitted` alone cannot tell a missing stop check: the gates are not read either.
  assert.equal(gatesRead(visit.runtime), 0);
  assert.deepEqual(PEN_PLAN.gates.map((gate) => visit.runtime.openCells.get(cellKey(gate))), [true, true], "the gates stay as the walk in left them");
});

test("breed in the pen: a stop after the call answered with the food still held says the herd would follow, as the visit does", async () => {
  const visit = visiting({ result: FOOD_HELD });
  const opens = visit.runtime.succeedNext.breed_animals!;
  visit.runtime.succeedNext.breed_animals = { ...opens, effect: () => { opens.effect?.(); visit.controller.abort(); } };
  const result = await visit.run();
  assert.ok(result.status === "done" && result.detail === `fed 2 cow wheat: a young cow at 4 64 -3; food still held; ${FOOD_NOT_SHUT}`, JSON.stringify(result));
  assert.deepEqual(visit.runtime.submitted.map((call) => call.tool), ["breed_animals"]);
});

test("breed in the pen: a stop leaves the gates as they are and asks nothing more", async () => {
  const rows: { at: string; arm(visit: Visit): void; asked: readonly unknown[]; gates: readonly boolean[]; gateReads: number | null }[] = [
    {
      at: "between the two use_gate calls",
      arm: (visit) => {
        const shutsGate = visit.runtime.succeedEffects.use_gate!;
        visit.runtime.succeedEffects.use_gate = (input) => { shutsGate(input); visit.controller.abort(); };
      },
      asked: [shutInputs[0]], gates: [false, true], gateReads: null,
    },
  ];
  for (const { at, arm, asked, gates, gateReads } of rows) {
    const visit = visiting({ result: FOOD_PUT_AWAY });
    arm(visit);
    assert.deepEqual(await visit.run(), { status: "stopped" }, at);
    assert.deepEqual(inputsOf(visit.runtime, "use_gate"), asked, `${at}: the next gate was not asked`);
    assert.deepEqual(PEN_PLAN.gates.map((gate) => visit.runtime.openCells.get(cellKey(gate))), gates, `${at}: the gates as the stop left them`);
    if (gateReads !== null) assert.equal(gatesRead(visit.runtime), gateReads, `${at}: the gates are not read after a stop`);
  }
});

test("breed in the pen: a stop during the second census read is stopped", async () => {
  const visit = visiting({ result: FOOD_PUT_AWAY });
  let read = 0;
  // The first read is penChoice's, the second is the one after the visit: the cancel lands while it is answered.
  const penCensus = async (): Promise<CensusAnswer> => { if (++read === 2) visit.controller.abort(); return freshRead(COW_PAIR); };
  assert.deepEqual(await runStep(breedInPen, { ...visit.context, penCensus }), { status: "stopped" });
  assert.equal(read, 2);
  assert.deepEqual(visit.runtime.submitted.map((call) => call.tool), ["breed_animals", "navigate", "use_gate", "use_gate"]);
  assert.deepEqual(PEN_PLAN.gates.map((gate) => visit.runtime.openCells.get(cellKey(gate))), [false, false], "the gates were shut before the cancel");
});

/**
 * A survival reflex (or a death) takes the body while `during` runs: the action ends `cancelled` with no abort of ours. Copied from `store-items.test.ts`
 * `ReflexTakesTheBody` (the fake's cancel, `testing.ts`). With `cancelledWith` the call settles at once with that whole result, as the runtime does after
 * a walk in (`breed-animals.ts:324`); without it the call is pending one wait and then cancelled, with the fake's own `cancelled by caller`.
 */
class ReflexTakesTheBreed extends FakeRuntime {
  constructor(private readonly during: ForegroundTool, private cancelledWith: Readonly<Record<string, unknown>> | null = null) {
    super();
    if (cancelledWith === null) this.durations[during] = 1;
  }

  override async submit(tool: ForegroundTool, input: Readonly<Record<string, unknown>>): Promise<ForegroundState> {
    const state = await super.submit(tool, input);
    if (tool !== this.during) return state;
    if (this.cancelledWith !== null && state.state === "settled") return { ...state, status: "cancelled", error: String(this.cancelledWith.error), result: this.cancelledWith };
    if (state.state === "pending") await this.cancel(state.actionId);
    return state;
  }

  /** The reflex lets go: later calls of the tool run to the end. */
  letGo(): void {
    this.cancelledWith = null;
    this.durations[this.during] = 0;
  }
}

test("breed in the pen: a cancel that is not ours sends nothing after it", async () => {
  const cancelled = failedResult({ ...NOTHING_FED, fed: 1, foodHeld: false }, "cancelled by caller; fed 1", "cancelled");
  const rows: { during: ForegroundTool; detail: string; sent: readonly string[]; gates: readonly boolean[] }[] = [
    // (a) the reflex cancels the call itself, after the walk in: it carries foodHeld false, but the body is not ours: nothing is sent.
    { during: "breed_animals", detail: "cancelled by caller; fed 1; the gates of your pen were not read: your body was taken over; pen do:\"build\",\"size\":5,\"animal\":\"cow\" checks and shuts them", sent: ["breed_animals"], gates: [true, true] },
    // (b) the reflex cancels the walk out; (c) the first use_gate: Task 2's failed text, the gates as the cancel left them (a cancelled fake action runs no effect).
    { during: "navigate", detail: `${DONE_LINE}; the gates of your pen could not be shut: cancelled by caller`, sent: ["breed_animals", "navigate"], gates: [true, true] },
    { during: "use_gate", detail: `${DONE_LINE}; the gates of your pen could not be shut: cancelled by caller`, sent: ["breed_animals", "navigate", "use_gate"], gates: [true, true] },
  ];
  for (const { during, detail, sent, gates } of rows) {
    const reflex = new ReflexTakesTheBreed(during, during === "breed_animals" ? cancelled : null);
    const visit = visiting({ result: FOOD_PUT_AWAY, runtime: reflex });
    const result = await visit.run();
    assert.deepEqual(result, { status: during === "breed_animals" ? "failed" : "done", detail, ...(during === "breed_animals" ? {} : { bred: FOOD_PUT_AWAY }) }, during);
    assert.deepEqual(reflex.submitted.map((call) => call.tool), sent, `${during}: nothing is sent after the cancel`);
    if (during === "breed_animals") assert.equal(gatesRead(reflex), 0, "no gate read after the cancel");
    assert.deepEqual(PEN_PLAN.gates.map((gate) => reflex.openCells.get(cellKey(gate))), gates, `${during}: the gates as the cancel left them`);
    reflex.letGo();
    if (during === "breed_animals") {
      // The end state: the bot inside, both gates open: the next pen build shuts them.
      assert.deepEqual(await runStep(penBuild, visit.context), { status: "done", detail: `pen whole; gate shut; add "animal":"<id>" to build a new pen for one kind` });
      assert.deepEqual(PEN_PLAN.gates.map((gate) => reflex.openCells.get(cellKey(gate))), [false, false]);
    } else {
      assert.equal((await visit.run()).status, "done", `${during}: the next breed from this state finishes`);
    }
  }
});

const penBuild = stepSchema.parse({ skill: "pen", do: "build", size: 5 });
const penBring = stepSchema.parse({ skill: "pen", do: "bring", animal: "cow" });

test("next action: pen build after a breed that kept the food shuts the open gate", async () => {
  const visit = visiting({ result: { ...twoCowsBred, foodHeld: true } });
  assert.ok((await visit.run()).status === "done");
  assert.deepEqual(PEN_PLAN.gates.map((gate) => visit.runtime.openCells.get(cellKey(gate))), [true, true], "the breed left both gates open and the bot where it was");
  const next = await runStep(penBuild, { ...visit.context, signal: new AbortController().signal });
  assert.deepEqual(next, { status: "done", detail: `pen whole; gate shut; add "animal":"<id>" to build a new pen for one kind` });
  assert.deepEqual(inputsOf(visit.runtime, "use_gate"), shutInputs, "both gates shut by the next step");
  assert.deepEqual(PEN_PLAN.gates.map((gate) => visit.runtime.openCells.get(cellKey(gate))), [false, false]);
});

test("next action: pen bring after a breed that walked out runs from outside", async () => {
  const visit = visiting({ result: FOOD_PUT_AWAY });
  assert.ok((await visit.run()).status === "done");
  const outside = { x: BEHIND_GATE.x, y: NEAR_PEN.y, z: BEHIND_GATE.z };
  assert.deepEqual(visit.runtime.snapshot.position, outside, "the walk out ended behind the first gate");
  const startedAt: unknown[] = [];
  visit.runtime.succeedNext.lead_animals = {
    result: { animal: "cow", food: "wheat", followed: 2, inside: 2, lost: 0, gateOpen: false, at: BEHIND_GATE },
    effect: () => { startedAt.push(visit.runtime.snapshot.position); },
  };
  const next = await runStep(penBring, visit.context);
  assert.equal(next.status, "done", JSON.stringify(next));
  assert.deepEqual(startedAt, [outside], "the bring started outside the pen");
});
