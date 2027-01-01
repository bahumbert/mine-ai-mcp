// Progress lines of an improvement say "my" (the bot's own house); the answers keep "your" (plan 2026-12-22-level6-leftovers-brain, task 12).
import assert from "node:assert/strict";
import test from "node:test";
import { improvement } from "../building/materials.ts";
import { templateOfHouse } from "../building/templates.ts";
import type { KnownPlace } from "../mind.ts";
import { runStep } from "../skills.ts";
import { FakeRuntime } from "../testing.ts";
import { contextFor } from "./skill-fixtures.test.ts";

const HOUSE: KnownPlace = { name: "hut", detail: "a temporary house", own: true, house: { size: "small", style: "medieval", door: { x: 0, y: 64, z: 2 }, facing: "north", materials: { wall: "oak_planks", roof: "dirt" } } };
const CARRIED = [{ name: "dirt", count: 200 }, { name: "oak_planks", count: 200 }, { name: "cobblestone", count: 200 }, { name: "spruce_stairs", count: 200 }, { name: "spruce_slab", count: 200 }];
const STEP = { skill: "improve_house" as const, roles: ["roof" as const] };

test("an improvement reports my house from the walk to the final check, never your", async () => {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, inventory: CARRIED };
  const facts: string[] = [];
  const result = await runStep(STEP, { ...contextFor(runtime), ownHouse: () => HOUSE, progress: (fact) => facts.push(fact) });
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.equal(facts[0], "walking to my small medieval house at 0 64 2");
  assert.ok(facts.includes("building my small medieval house, part 1/10"), facts.join(" | "));
  assert.ok(facts.some((fact) => fact.startsWith("checking every block of my small medieval house is right")), facts.join(" | "));
  assert.deepEqual(facts.filter((fact) => fact.includes("your")), []);
});

// A swap cut off after the dig under the door (cancel, death, danger) leaves the door down and the record still temporary:
// with every block already the target, the next improve still sees the missing door and sends it.
test("an improvement after a cut swap sends the door that came down, its support already swapped", async () => {
  const house: KnownPlace = { ...HOUSE, house: { ...HOUSE.house!, materials: { wall: "oak_planks", foundation: "dirt" } } };
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, inventory: [...CARRIED, { name: "oak_door", count: 1 }] };
  for (const cell of improvement(templateOfHouse(house.house!)!, house.house!, ["foundation"]).changed) {
    if (cell.role !== "door") runtime.world.set(`${cell.x},${cell.y},${cell.z}`, cell.block);
  }
  await runStep({ skill: "improve_house", roles: ["foundation"] }, { ...contextFor(runtime), ownHouse: () => house });
  const sent = runtime.submitted.filter((call) => call.tool === "build_structure").flatMap((call) => call.input.blocks as { x: number; y: number; z: number; block_name: string }[]);
  assert.ok(sent.some((block) => block.x === 0 && block.y === 64 && block.z === 2 && block.block_name.endsWith("_door")), JSON.stringify(sent.filter((block) => block.x === 0 && block.z === 2)));
});

/** A temporary house with its foundation and roof still dirt, and a runtime that carries what its swap takes. */
function dirtHouse(): { readonly house: KnownPlace; readonly runtime: FakeRuntime } {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, inventory: [...CARRIED, { name: "oak_door", count: 1 }] };
  return { house: { ...HOUSE, house: { ...HOUSE.house!, materials: { wall: "oak_planks", foundation: "dirt", roof: "dirt" } } }, runtime };
}

/** `build_structure`'s answer to a part that left two cells for each of `reasons`. */
function leftAnswer(...reasons: readonly string[]) {
  const left = reasons.map((reason) => ({ reason, count: 2, named: [{ x: 0, y: 63, z: 3 }] }));
  return { error: "[BUILD_INCOMPLETE] 2 cells still wrong", result: { structure: { placed: 0, dug: 0, missing: [], left } } };
}

const partsSent = (runtime: FakeRuntime) => runtime.submitted.filter((call) => call.tool === "build_structure");

test("covered cells do not keep the later parts from being sent; the step names them once at the end", async () => {
  const { house, runtime } = dirtHouse();
  runtime.failures.build_structure = leftAnswer("covered_on_every_side").error;
  runtime.failureResults.build_structure = leftAnswer("covered_on_every_side").result;
  const result = await runStep({ skill: "improve_house" }, { ...contextFor(runtime), ownHouse: () => house });
  const detail = result.status === "failed" ? result.detail : JSON.stringify(result);
  const parts = partsSent(runtime).length / 2;
  assert.ok(parts > 1, `${parts} parts`);
  assert.match(detail, new RegExp(`^your small medieval house: ${2 * parts} cells are left as they are, [^(]*\\(at 0 63 3[^)]*\\); go on with other work`, "u"));
  assert.doesNotMatch(detail, /again$/u);
});

test("a covered cell that a later part opened is checked again and the improvement is done", async () => {
  const { house, runtime } = dirtHouse();
  runtime.failNext.build_structure = leftAnswer("covered_on_every_side");
  assert.equal((await runStep({ skill: "improve_house" }, { ...contextFor(runtime), ownHouse: () => house })).status, "done");
});

test("a part that left a cell for another reason too stops the improvement there and asks for it again", async () => {
  const { house, runtime } = dirtHouse();
  runtime.failNext.build_structure = leftAnswer("covered_on_every_side", "not_reached");
  const result = await runStep({ skill: "improve_house" }, { ...contextFor(runtime), ownHouse: () => house });
  assert.match(result.status === "failed" ? result.detail : "", /; improve your house again$/u);
  assert.equal(partsSent(runtime).length, 1);
});

// A swap that ended with cells left keeps the record temporary: a later swap of another part must not put dirt back.
test("a swap of one part leaves the other temporary parts' swapped cells as they stand", async () => {
  const { house, runtime } = dirtHouse();
  const swapped = improvement(templateOfHouse(house.house!)!, house.house!, ["foundation"]).changed.filter((cell) => cell.role === "foundation").slice(0, 3);
  for (const cell of swapped) runtime.world.set(`${cell.x},${cell.y},${cell.z}`, cell.block);
  await runStep({ skill: "improve_house", roles: ["roof"] }, { ...contextFor(runtime), ownHouse: () => house });
  const sent = partsSent(runtime).flatMap((call) => call.input.blocks as { x: number; y: number; z: number }[]);
  assert.ok(sent.length > 0);
  assert.deepEqual(sent.filter((block) => swapped.some((cell) => cell.x === block.x && cell.y === block.y && cell.z === block.z)), []);
});

test("an improvement's failed walk answers with your house, and its progress names my house", async () => {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, inventory: CARRIED };
  runtime.failNext.navigate = { error: "[NO_PATH] no route", status: "failed" };
  const facts: string[] = [];
  const result = await runStep(STEP, { ...contextFor(runtime), ownHouse: () => HOUSE, progress: (fact) => facts.push(fact) });
  assert.deepEqual(result, { status: "failed", detail: "could not reach your small medieval house at 0 64 2: [NO_PATH] no route" });
  assert.deepEqual(facts, ["walking to my small medieval house at 0 64 2"]);
});
