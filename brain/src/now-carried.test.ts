// A refused build is called ready only when its whole bill is carried, not only the items it was missing.
import assert from "node:assert/strict";
import test from "node:test";
import { stepSchema } from "./actions.ts";
import { recordOf } from "./agent/step-runner.ts";
import { Body } from "./body.ts";
import { planTemplate } from "./building/plan.ts";
import { TEMPLATES } from "./building/templates.ts";
import type { StepRecord, WorkInput } from "./mind.ts";
import { workParts } from "./prompt-parts.ts";
import { runStep, type SkillContext, type UnfinishedHouse } from "./skills.ts";
import { FakeRuntime, SMALL_MEDIEVAL_HOUSE as SMALL_MEDIEVAL, testPersona } from "./testing.ts";
import { contextFor } from "./skills/skill-fixtures.test.ts";

const BILL = [{ item: "oak_planks", count: 40 }, { item: "oak_door", count: 1 }];
const REFUSED: StepRecord = {
  step: "build a small house",
  outcome: "failed",
  detail: "missing 10 oak_planks for a small house (the rest is carried): fetch exactly the missing items with get_items, then build again",
};
const READY = "Everything a small house was missing (10 oak_planks) is carried now: build it again.";

/** The work prompt's "carried" sentence after a refusal with {@link BILL}, with `inventory` carried. */
function carriedSentence(inventory: { name: string; count: number }[]): string {
  const input: WorkInput = {
    persona: testPersona(),
    objective: { text: "build a house", requester: "Steve", purpose: null },
    snapshot: { ...new FakeRuntime().snapshot, inventory },
    places: [],
    areas: [],
    steps: [{ ...REFUSED, bill: BILL }],
    paused: [],
  };
  const part = workParts(input).find((candidate) => candidate.key === "carried");
  assert.ok(part, "the carried part");
  return part.render(0);
}

const planks = (count: number) => ({ name: "oak_planks", count });
const DOOR = { name: "oak_door", count: 1 };

// A record with no bill keeps the missing-items rule: `llm-mind.test.ts` "a build refused for missing materials ..." holds it.
for (const { carried, inventory, sentence } of [
  { carried: "the missing items alone", inventory: [planks(10), DOOR], sentence: "" },
  { carried: "the whole bill", inventory: [planks(40), DOOR], sentence: READY },
  { carried: "the whole bill over two stacks", inventory: [planks(39), planks(1), DOOR], sentence: READY },
  { carried: "one plank under the bill", inventory: [planks(39), DOOR], sentence: "" },
  { carried: "no billed door", inventory: [planks(40)], sentence: "" },
]) {
  test(`${carried} carried: ${sentence === "" ? "no sentence" : "the sentence"}`, () => {
    assert.equal(carriedSentence(inventory), sentence);
  });
}

// A house built stage after stage is refused for its first stage only and starts once that stage's blocks are carried
// (merge review 2026-12-23 S1: the whole-house bill in front of it kept the sentence unsaid until all four stages were carried).
const STAGE_BILL = [{ item: "cobblestone", count: 15 }, { item: "oak_planks", count: 9 }];
const HOUSE_BILL = [{ item: "cobblestone", count: 15 }, { item: "oak_planks", count: 36 }, { item: "oak_log", count: 24 }, { item: "oak_door", count: 1 }];
const STAGE_REFUSED: StepRecord = {
  step: "build a small medieval house",
  outcome: "failed",
  detail: "missing 9 oak_planks for stage 1 of 4 (floor) of a small medieval house (the rest is carried): fetch exactly the missing items with get_items, then build again",
  bill: HOUSE_BILL,
  stageBill: STAGE_BILL,
};
const STAGE_READY = "Everything stage 1 of 4 (floor) of a small medieval house was missing (9 oak_planks) is carried now: build it again.";
const cobble = (count: number) => ({ name: "cobblestone", count });

for (const { carried, inventory, sentence } of [
  { carried: "the refused stage's bill, the later stages' blocks not", inventory: [cobble(15), planks(9)], sentence: STAGE_READY },
  { carried: "the whole house's bill", inventory: [cobble(15), planks(36), { name: "oak_log", count: 24 }, DOOR], sentence: STAGE_READY },
  { carried: "the missing planks, one cobblestone of the stage used up since", inventory: [cobble(14), planks(9)], sentence: "" },
  { carried: "one plank under the stage's bill", inventory: [cobble(15), planks(8)], sentence: "" },
]) {
  test(`a staged house, ${carried} carried: ${sentence === "" ? "no sentence" : "the sentence"}`, () => {
    const input: WorkInput = { persona: testPersona(), objective: { text: "build a house", requester: "Steve", purpose: null }, snapshot: { ...new FakeRuntime().snapshot, inventory }, places: [], areas: [], steps: [STAGE_REFUSED], paused: [] };
    assert.equal(workParts(input).find((candidate) => candidate.key === "carried")!.render(0), sentence);
  });
}

test("a new house's first refusal gives the stage's bill beside the whole house's, and its step record keeps both", async () => {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: 0.5 }, inventory: [cobble(15)] };
  const context: SkillContext = { runtime, body: new Body(runtime, () => undefined), signal: new AbortController().signal, style: "medieval", self: "Ayla" };
  const result = await runStep(stepSchema.parse({ skill: "build", template: "medieval-small", own: true }), context);
  assert.equal(result.status, "failed");
  if (result.status !== "failed") return;
  assert.match(result.detail, /^missing .+ for stage 1 of 4 \(floor\) of a small medieval house/u);
  const plan = planTemplate(TEMPLATES.get("medieval-small")!, { door: { x: 0, y: 64, z: 2 }, facing: "north" });
  const stage = plan.stageBill(plan.stages[0]!);
  const withoutSign = (bill: readonly { item: string; count: number }[] | undefined) => bill?.filter(({ item }) => !item.endsWith("_sign"));
  assert.deepEqual(withoutSign(result.stageBill), stage, "the first stage's bill");
  assert.deepEqual(withoutSign(result.bill), plan.bill, "the whole house's bill, for the keep-set");
  const record = recordOf("build a small medieval house", { after: null, label: "build a small medieval house", result, started: 0, actions: [], phases: [], stalled: null, died: null });
  assert.deepEqual([record.bill, record.stageBill], [result.bill, result.stageBill]);
});

// A resumed house's refusal keeps its bill as a new house's does (plan 2026-12-24-r64-houses-and-pens Task 1): the walls
// (stage 2 of 4) are next, the roof after them, and the planks the walls lack are the only ones carried.
const WALLS_NEXT: UnfinishedHouse = { kind: "small medieval house", site: { door: { x: 0, y: 64, z: 2 }, facing: "north" }, part: 3, prepared: true, materials: { roof: "oak_planks" } };
const NO_PLANKS = SMALL_MEDIEVAL.filter((stack) => !["spruce_stairs", "spruce_slab", "oak_planks"].includes(stack.name));

async function resumedWallsRefusal(inventory: { name: string; count: number }[]) {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, inventory };
  runtime.world.set("0,64,2", "oak_door"); // stage 1 hung it
  return runStep({ skill: "build", structure: "house", size: "small" }, contextFor(runtime, { style: "medieval", building: { unfinished: WALLS_NEXT } }));
}

test("a resumed house's refusal keeps the walls' bill and the whole bill, as a new house's refusal does", async () => {
  const result = await resumedWallsRefusal(NO_PLANKS);
  assert.equal(result.status, "failed", JSON.stringify(result));
  if (result.status !== "failed") return;
  assert.equal(result.detail, 'missing 31 oak_planks for stage 2 of 4 (walls) of a small medieval house (the rest is carried): fetch exactly the missing items with get_items, then {"skill":"build","template":"medieval-small","x":0,"y":64,"z":2} again; or choose another house ({"skill":"abandon_house"} gives this one up); resumed your unfinished small medieval house with its saved materials (roof oak_planks)');
  const withoutSign = (bill: readonly { item: string; count: number }[] | undefined) => bill?.filter(({ item }) => !item.endsWith("_sign"));
  // The walls' whole bill, not only the 31 planks the step lacks: the logs and the glass are billed beside them.
  assert.deepEqual(withoutSign(result.stageBill), [{ item: "oak_planks", count: 31 }, { item: "oak_log", count: 24 }, { item: "glass_pane", count: 3 }], "the walls' bill");
  // The floor (stage 1, with its cobblestone, the door and the two wall blocks beside it) is built already: the whole bill is what the walls, roof and finish still take.
  assert.deepEqual(withoutSign(result.bill), [{ item: "oak_planks", count: 74 },{ item: "oak_log", count: 24 }, { item: "glass_pane", count: 3 }], "the whole house's bill");
  const record = recordOf("build a small medieval house", { after: null, label: "build a small medieval house", result, started: 0, actions: [], phases: [], stalled: null, died: null });
  assert.deepEqual([record.bill, record.stageBill], [result.bill, result.stageBill]);
});

test("a resumed house's refused walls: the sentence waits for the walls' whole bill, not the missing planks alone", async () => {
  const result = await resumedWallsRefusal(NO_PLANKS);
  assert.equal(result.status, "failed", JSON.stringify(result));
  if (result.status !== "failed") return;
  const wallsBill = (result.stageBill ?? []).filter(({ item }) => !item.endsWith("_sign")).map(({ item, count }) => ({ name: item, count }));
  const carriedWith = (inventory: { name: string; count: number }[]): string => {
    const input: WorkInput = { persona: testPersona(), objective: { text: "build a house", requester: "Steve", purpose: null }, snapshot: { ...new FakeRuntime().snapshot, inventory }, places: [], areas: [], steps: [recordOf("build a small medieval house", { after: null, label: "build a small medieval house", result, started: 0, actions: [], phases: [], stalled: null, died: null })], paused: [] };
    return workParts(input).find((candidate) => candidate.key === "carried")!.render(0);
  };
  assert.match(carriedWith(wallsBill), /^Everything stage 2 of 4 \(walls\) of a small medieval house was missing \(31 oak_planks\) is carried now: \{"skill":"build"/u);
  const short = wallsBill.map((stack, index) => (index === 0 ? { ...stack, count: stack.count - 1 } : stack));
  assert.equal(carriedWith(short), "");
  // Only the lacking planks carried, the logs and glass not: no sentence (the old code renders one here).
  assert.equal(carriedWith([{ name: "oak_planks", count: 31 }]), "");
});

// The roof (stage 3 of 4, part 7) is the case that went wrong in the live runs. Its stairs and count come from the plan's own
// bill of the default template, not from a typed number.
const ROOF_NEXT: UnfinishedHouse = { kind: "small medieval house", site: { door: { x: 0, y: 64, z: 2 }, facing: "north" }, part: 6, prepared: true };

async function roofRefusal(stairs: number) {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, inventory: [...SMALL_MEDIEVAL.filter((stack) => stack.name !== "spruce_stairs"), { name: "spruce_stairs", count: stairs }] };
  runtime.world.set("0,64,2", "oak_door"); // stage 1 hung it
  return runStep({ skill: "build", structure: "house", size: "small" }, contextFor(runtime, { style: "medieval", building: { unfinished: ROOF_NEXT } }));
}

test("a resumed house's roof refusal keeps the roof's bill: half its stairs carried gives no sentence, all of them the sentence", async () => {
  const plan = planTemplate(TEMPLATES.get("medieval-small")!, { door: { x: 0, y: 64, z: 2 }, facing: "north" });
  const roofBill = plan.stageBill(plan.stages[2]!);
  const stairs = roofBill.find(({ item }) => item === "spruce_stairs")!.count;
  const half = stairs / 2;
  const result = await roofRefusal(half);
  assert.equal(result.status, "failed", JSON.stringify(result));
  if (result.status !== "failed") return;
  assert.match(result.detail, new RegExp(`^missing ${half} spruce_stairs for stage 3 of 4 \\(roof\\) of a small medieval house`, "u"));
  assert.deepEqual(result.stageBill?.filter(({ item }) => !item.endsWith("_sign")), roofBill, "the roof's bill");
  const record = recordOf("build a small medieval house", { after: null, label: "build a small medieval house", result, started: 0, actions: [], phases: [], stalled: null, died: null });
  const carriedWith = (inventory: readonly { name: string; count: number }[]): string => {
    const input: WorkInput = { persona: testPersona(), objective: { text: "build a house", requester: "Steve", purpose: null }, snapshot: { ...new FakeRuntime().snapshot, inventory: [...inventory] }, places: [], areas: [], steps: [record], paused: [] };
    return workParts(input).find((candidate) => candidate.key === "carried")!.render(0);
  };
  // Half the stairs carried: the roof is not carried, so no sentence.
  assert.equal(carriedWith([...SMALL_MEDIEVAL.filter((stack) => stack.name !== "spruce_stairs"), { name: "spruce_stairs", count: half }]), "");
  // All the stairs carried: the sentence.
  assert.match(carriedWith(SMALL_MEDIEVAL), new RegExp(`^Everything stage 3 of 4 \\(roof\\) of a small medieval house was missing \\(${half} spruce_stairs\\) is carried now: \\{"skill":"build"`, "u"));
});
