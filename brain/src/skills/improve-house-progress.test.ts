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

/** A foundation swap the runtime ends with cells of `reasons` left, one group each. */
async function improveLeft(materials: NonNullable<KnownPlace["house"]>["materials"], ...reasons: readonly string[]): Promise<string> {
  const house: KnownPlace = { ...HOUSE, house: { ...HOUSE.house!, materials } };
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, inventory: [...CARRIED, { name: "oak_door", count: 1 }] };
  const left = reasons.map((reason) => ({ reason, count: 2, named: [{ x: 0, y: 63, z: 3 }] }));
  runtime.failNext.build_structure = { error: "[BUILD_INCOMPLETE] 2 cells still wrong", result: { structure: { placed: 0, dug: 0, missing: [], left } } };
  const result = await runStep({ skill: "improve_house", roles: ["foundation"] }, { ...contextFor(runtime), ownHouse: () => house });
  assert.equal(result.status, "failed");
  return result.status === "failed" ? result.detail : "";
}

test("an improvement that left only covered cells does not ask for the same step again, and names the other temporary parts", async () => {
  const detail = await improveLeft({ wall: "oak_planks", foundation: "dirt", roof: "dirt" }, "covered_on_every_side");
  assert.match(detail, /; improving the same parts again leaves those cells as they are: go on with other work, or swap the others with \{"skill":"improve_house","roles":\["roof"\]\}$/u);
  assert.doesNotMatch(detail, /improve your house again/u);
  const last = await improveLeft({ wall: "oak_planks", foundation: "dirt" }, "covered_on_every_side");
  assert.match(last, /; improving the same parts again leaves those cells as they are: go on with other work$/u);
  // A cell left for another reason too may be swapped next time.
  assert.match(await improveLeft({ foundation: "dirt" }, "covered_on_every_side", "not_reached"), /; improve your house again$/u);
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
