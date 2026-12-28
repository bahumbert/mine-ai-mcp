// Tests of the door a resumed house takes from the step that resumes it (plan 2026-12-24-r64-houses-and-pens Task 4, spec D3):
// the door the step names replaces the house's own when it is carried or craftable now, and not otherwise.
import assert from "node:assert/strict";
import test from "node:test";
import { stepSchema } from "../actions.ts";
import { planTemplate } from "../building/plan.ts";
import { billOfMaterials } from "../building/blueprint.ts";
import { stageCells } from "../building/stage-progress.ts";
import { TEMPLATES } from "../building/templates.ts";
import { buildStepIn } from "../carried-now-note.ts";
import { runStep, type SkillResult, type UnfinishedHouse } from "../skills.ts";
import { FakeRuntime } from "../testing.ts";
import { builds, contextFor, HOUSE_RECIPES } from "./skill-fixtures.test.ts";
import { doorOffer } from "./house-materials.ts";
import { billFinalCheck } from "./house-shortfall.ts";

const MINKA = TEMPLATES.get("minka")!;
const SITE = { door: { x: 0, y: 64, z: 2 }, facing: "north" } as const;
const MATERIALS = { door: "oak_door", wall: "dirt" };
const WOODEN_DOORS = ["oak_door", "spruce_door", "dark_oak_door"];
const DARK_OAK_RECIPES = {
  dark_oak_planks: { makes: 4, needs: [{ item: "dark_oak_log", count: 1 }] },
  dark_oak_door: { makes: 3, needs: [{ item: "dark_oak_planks", count: 6 }] },
};

/** The first part of the stage that hangs the door: where a house with its door next is resumed. */
function doorPart(): number {
  const plan = planTemplate(MINKA, SITE, MATERIALS);
  const stage = plan.stages.find((candidate) => stageCells(plan, candidate).some((cell) => cell.role === "door"));
  assert.ok(stage, "a stage hangs the door");
  return stage.first;
}

/** A temporary minka (its wall dirt, its door oak) whose first step named the oak door, resumed at its door stage. */
const RESUMED: UnfinishedHouse = { kind: MINKA.kind, template: "minka", site: SITE, part: doorPart(), prepared: true, materials: MATERIALS, namedDoor: "oak_door" };

/**
 * A bot by the minka's door with `inventory` and a crafting table (the door is crafted with no table to place); the dark oak
 * door is craftable from the logs when `craftable`. No cobblestone is carried: the door's stage lacks it, so the house is kept.
 */
function minkaRuntime(inventory: readonly { name: string; count: number }[], craftable: boolean): FakeRuntime {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: 0.5 }, inventory: [...inventory, { name: "crafting_table", count: 1 }] };
  runtime.recipes = craftable ? { ...HOUSE_RECIPES, ...DARK_OAK_RECIPES } : HOUSE_RECIPES;
  runtime.itemFamilies = { wooden_door: WOODEN_DOORS };
  runtime.blockTags = { ...runtime.blockTags, dark_oak_door: ["doors", "mob_interactable_doors"] };
  return runtime;
}

/** The step the model sends to resume the minka with its dark oak door. */
const RESUMING_STEP = stepSchema.parse({ skill: "build", template: "minka", materials: { door: "dark_oak_door" } });

/** The step that names the house's own oak door: the door it cannot have now, when no oak log is carried. */
const OAK_STEP = stepSchema.parse({ skill: "build", template: "minka", materials: { door: "oak_door" } });

async function resume(runtime: FakeRuntime, step = RESUMING_STEP) {
  const context = contextFor(runtime, { style: "medieval", building: { unfinished: RESUMED } });
  await runStep(step, context);
  return context;
}

/** The result of a step that resumes the minka at its door stage. */
const resumeResult = (runtime: FakeRuntime, step = OAK_STEP): Promise<SkillResult> => runStep(step, contextFor(runtime, { style: "medieval", building: { unfinished: RESUMED } }));

/** The detail of a result that has one; a result without a detail fails the test, so no negative check passes on it. */
function detailOf(result: SkillResult): string {
  assert.ok("detail" in result, `no detail: ${result.status}`);
  return result.detail ?? "";
}

/** The items of the minka's first stage but its oak door: carried, the door is the only thing the first stage lacks. */
function floorWithoutDoor(): { name: string; count: number }[] {
  const plan = planTemplate(MINKA, SITE, MATERIALS);
  return billOfMaterials(stageCells(plan, plan.stages[0]!)).filter(({ item }) => item !== "oak_door").map(({ item, count }) => ({ name: item, count }));
}

const doorsPlaced = (runtime: FakeRuntime): string[] => builds(runtime).flatMap((call) => call.blocks.map((cell) => cell.block_name)).filter((name) => name.endsWith("_door"));

/** The words that name a door the bot has instead of the named one (`doorWords`). */
const WORDS = /; or (a \w+ can be crafted|hang the )/u;
const DARK_OAK_WORDS = "; or a dark_oak_door can be crafted from what you carry: craft it, ";

test("a resumed house takes the door its step names when that door is carried or craftable now, and its note keeps it", async () => {
  for (const [inventory, craftable] of [
    [[{ name: "dark_oak_log", count: 39 }], true],
    [[{ name: "dark_oak_door", count: 1 }], false],
  ] as const) {
    const context = await resume(minkaRuntime(inventory, craftable));
    assert.equal(context.building?.unfinished?.materials?.door, "dark_oak_door", JSON.stringify(inventory));
    assert.equal(context.building?.unfinished?.namedDoor, "dark_oak_door", JSON.stringify(inventory));
  }
});

test("a resumed house keeps its door when its own door is carried, when a door stands in the doorway, when the step's door cannot be had or is no door, or when what it needs cannot be read", async () => {
  const logs = (): FakeRuntime => minkaRuntime([{ name: "dark_oak_log", count: 39 }], true); // a dark oak door is craftable
  const cases: { readonly name: string; readonly runtime: () => FakeRuntime; readonly step?: typeof RESUMING_STEP }[] = [
    { name: "the house's oak door carried", runtime: () => minkaRuntime([{ name: "dark_oak_log", count: 39 }, { name: "oak_door", count: 1 }], true) },
    { name: "a door standing in the doorway", runtime: () => { const runtime = logs(); runtime.world.set("0,64,2", "oak_door"); return runtime; } },
    { name: "the step's door neither carried nor craftable", runtime: () => minkaRuntime([{ name: "dark_oak_log", count: 39 }], false) },
    { name: "a failed read of what the step's door needs", runtime: () => { const runtime = logs(); runtime.craftingNeeds = async () => { throw new Error("the planner did not answer"); }; return runtime; } },
    { name: "a block that is no door", runtime: () => minkaRuntime([{ name: "oak_planks", count: 1 }], false), step: stepSchema.parse({ skill: "build", template: "minka", materials: { door: "oak_planks" } }) },
  ];
  for (const { name, runtime, step } of cases) {
    const context = await resume(runtime(), step);
    assert.equal(context.building?.unfinished?.materials?.door, "oak_door", name);
    assert.equal(context.building?.unfinished?.namedDoor, "oak_door", name);
  }
});

test("a later step that names no door hangs the door the house took", async () => {
  const runtime = minkaRuntime([{ name: "dark_oak_door", count: 1 }], false);
  const context = await resume(runtime);
  // the floor's blocks come (stage 1 now bills the door too): the next step, naming no door, hangs the carried one in that stage
  runtime.snapshot = { ...runtime.snapshot, inventory: [...runtime.snapshot.inventory, { name: "cobblestone", count: 40 }, { name: "oak_planks", count: 80 }, { name: "dirt", count: 40 }] };
  await runStep(stepSchema.parse({ skill: "build", template: "minka" }), context);
  assert.ok(doorsPlaced(runtime).includes("dark_oak_door"), "the next step hangs the door");
});

test("a new house whose named door cannot be had, with floor blocks also lacking, ends its refusal with the words of the door it can have", async () => {
  const result = await runStep(stepSchema.parse({ skill: "build", template: "minka", x: 0, y: 64, z: 2, materials: MATERIALS }), contextFor(minkaRuntime([{ name: "dark_oak_log", count: 39 }], true), { style: "medieval" }));
  assert.equal(result.status, "failed", detailOf(result));
  assert.match(detailOf(result), /^missing \d+ .*oak_door/u, detailOf(result));
  assert.ok(detailOf(result).includes(DARK_OAK_WORDS), detailOf(result));
  // Only the small home's step, another house, comes after the words (small-homes D6).
  assert.match(detailOf(result), /\} hangs it instead of the oak_door; or now, a small home from the blocks you carry: \{[^;]*\}$/u, "the words end the house's own refusal");
  // The note shown once everything is carried quotes the first build step: this house's, with its named door.
  assert.deepEqual(JSON.parse(buildStepIn(detailOf(result))!).materials, MATERIALS);
  // the floor is lacking too: the step hangs the door only once those blocks are fetched, and the words say so
  const quoted = /craft it, fetch the other missing items too, then (\{.*\}) hangs it/u.exec(detailOf(result))?.[1];
  assert.ok(quoted !== undefined, detailOf(result));
  assert.deepEqual(JSON.parse(quoted).materials, { door: "dark_oak_door", wall: "dirt" }, "the quoted step keeps the house's wall");
});

test("a resumed house whose named door is the only thing lacking ends its refusal with the same words", async () => {
  const result = await resumeResult(minkaRuntime([...floorWithoutDoor(), { name: "dark_oak_log", count: 39 }], true));
  assert.equal(result.status, "failed", detailOf(result));
  assert.match(detailOf(result), /^missing 1 oak_door for stage 1 of /u, detailOf(result));
  assert.ok(detailOf(result).includes(`${DARK_OAK_WORDS}then {`), detailOf(result));
  assert.doesNotMatch(detailOf(result), /other missing/u, "nothing else is lacking");
});

test("a new house that carries its named door gets no words for the floor blocks it lacks", async () => {
  const result = await runStep(stepSchema.parse({ skill: "build", template: "minka", x: 0, y: 64, z: 2, materials: { door: "dark_oak_door", wall: "dirt" } }), contextFor(minkaRuntime([{ name: "dark_oak_door", count: 1 }], false), { style: "medieval" }));
  assert.equal(result.status, "failed", detailOf(result));
  assert.doesNotMatch(detailOf(result), WORDS, detailOf(result));
});

test("the words name the door a bot carries, and none come when no other door can be had", async () => {
  const cases: { readonly name: string; readonly runtime: () => FakeRuntime; readonly says: string | undefined }[] = [
    { name: "the oak door craftable now", runtime: () => minkaRuntime([{ name: "oak_log", count: 12 }, { name: "dark_oak_log", count: 39 }], true), says: undefined },
    { name: "nothing else craftable", runtime: () => minkaRuntime([{ name: "dark_oak_log", count: 39 }], false), says: undefined },
    { name: "a door of another wood standing in the doorway", runtime: () => { const runtime = minkaRuntime([{ name: "dark_oak_log", count: 39 }], true); runtime.world.set("0,64,2", "spruce_door"); return runtime; }, says: undefined },
    { name: "a failed read of what a door needs", runtime: () => { const runtime = minkaRuntime([{ name: "dark_oak_log", count: 39 }], true); runtime.craftingNeeds = async () => { throw new Error("the planner did not answer"); }; return runtime; }, says: undefined },
    { name: "a spruce door carried", runtime: () => minkaRuntime([...floorWithoutDoor(), { name: "spruce_door", count: 1 }], false), says: '; or hang the spruce_door you carry instead of the oak_door: {"skill":"build","template":"minka","x":0,"y":64,"z":2,"materials":{"door":"spruce_door"}}' },
    { name: "a spruce door carried, the floor lacking too", runtime: () => minkaRuntime([{ name: "spruce_door", count: 1 }], false), says: '; or hang the spruce_door you carry instead of the oak_door once the other missing items are fetched: {"skill":"build","template":"minka","x":0,"y":64,"z":2,"materials":{"door":"spruce_door"}}' },
  ];
  for (const { name, runtime, says } of cases) {
    const detail = detailOf(await resumeResult(runtime()));
    if (says !== undefined) assert.ok(detail.includes(says), `${name}: ${detail}`);
    else assert.doesNotMatch(detail, WORDS, `${name}: ${detail}`);
  }
});

test("no words while blocks to stand on are lacking, or when the named door is not among what is lacking", async () => {
  const plan = planTemplate(MINKA, SITE, MATERIALS);
  const runtime = minkaRuntime([{ name: "dark_oak_log", count: 39 }], true);
  const context = contextFor(runtime, { style: "medieval" });
  const lacking = { missing: [{ item: "oak_door", count: 1 }], scaffold: { count: 4, height: 5, admitted: ["dirt"] } };
  assert.equal(await doorOffer(context, { plan, namedDoor: "oak_door" }, lacking, {}, runtime.snapshot.inventory), "");
  const floorOnly = { missing: [{ item: "cobblestone", count: 1 }], scaffold: null };
  assert.equal(await doorOffer(context, { plan, namedDoor: "oak_door" }, floorOnly, {}, runtime.snapshot.inventory), "");
});

for (const floorLacking of [false, true]) test(`the final check's stop for a door broken since it was hung ends with the door words${floorLacking ? ", saying the other missing items are fetched first" : ""}`, async () => {
  const plan = planTemplate(MINKA, SITE, MATERIALS);
  const runtime = minkaRuntime([{ name: "dark_oak_log", count: 39 }], true);
  // the house stands but for its door, and one floor block when `floorLacking`
  const standing = plan.batches.flat().filter((cell) => cell.role !== "door" && cell.block !== "air");
  // A dug block leaves air: dirt left under a wall would be seen by nobody and count as built.
  for (const [index, cell] of standing.entries()) runtime.world.set(`${cell.x},${cell.y},${cell.z}`, floorLacking && index === 0 ? "air" : cell.block);
  const context = contextFor(runtime, { style: "medieval" });
  const result = await billFinalCheck(context, { plan, namedDoor: "oak_door" }, "a minka", {}, null);
  assert.ok(result !== null && result.status === "done", JSON.stringify(result));
  assert.match(detailOf(result), /^missing .*oak_door.* for stage 1 of /u);
  assert.match(detailOf(result), floorLacking ? /craft it, fetch the other missing items too, then \{.*\} hangs it instead of the oak_door$/u : /craft it, then \{.*\} hangs it instead of the oak_door$/u);
});

test("a cancel while the door words are worked out stops the step, for a new house and a resumed one", async () => {
  for (const resumed of [true, false]) {
    const runtime = minkaRuntime([...floorWithoutDoor(), { name: "dark_oak_log", count: 39 }], true);
    const abort = new AbortController();
    const needs = runtime.craftingNeeds.bind(runtime);
    runtime.craftingNeeds = async (request) => { abort.abort(); return needs(request); };
    const context = contextFor(runtime, { style: "medieval", signal: abort.signal, ...(resumed && { building: { unfinished: RESUMED } }) });
    const step = resumed ? OAK_STEP : stepSchema.parse({ skill: "build", template: "minka", x: 0, y: 64, z: 2, materials: MATERIALS });
    assert.equal((await runStep(step, context)).status, "stopped", `resumed ${resumed}`);
  }
});

test("a stage stop after the stages before the door are built ends with the words of the door it can have", async () => {
  const materials = { door: "iron_door", wall: "dirt" };
  const carried = billOfMaterials(planTemplate(MINKA, SITE, materials).batches.flat()).filter(({ item }) => item !== "iron_door").map(({ item, count }) => ({ name: item, count: count * 2 }));
  const runtime = minkaRuntime([...carried, { name: "dark_oak_log", count: 39 }], true);
  runtime.blockTags = { ...runtime.blockTags, iron_door: ["doors"] };
  const result = await runStep(stepSchema.parse({ skill: "build", template: "minka", x: 0, y: 64, z: 2, materials }), contextFor(runtime, { style: "medieval" }));
  assert.equal(result.status, "done", detailOf(result));
  assert.ok(detailOf(result).includes(DARK_OAK_WORDS), detailOf(result));
  assert.match(detailOf(result), /hangs it instead of the iron_door$/u);
});

test("the step the words quote hangs the door it names", async () => {
  const runtime = minkaRuntime([{ name: "dark_oak_log", count: 39 }], true);
  const result = await resumeResult(runtime);
  const quoted = /craft it, fetch the other missing items too, then (\{.*\}) hangs it/u.exec(detailOf(result))?.[1];
  assert.ok(quoted !== undefined, detailOf(result));
  // the door is crafted now: the bot carries it, and the floor's blocks are not carried, so the step keeps the house's door
  runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "dark_oak_door", count: 1 }, { name: "crafting_table", count: 1 }] };
  const context = contextFor(runtime, { style: "medieval", building: { unfinished: RESUMED } });
  await runStep(stepSchema.parse(JSON.parse(quoted!)), context);
  assert.equal(context.building?.unfinished?.materials?.door, "dark_oak_door");
  // the floor's blocks come: the next step, naming no door, hangs the carried door in the floor's stage
  runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "dark_oak_door", count: 1 }, { name: "crafting_table", count: 1 }, ...floorWithoutDoor()] };
  await runStep(stepSchema.parse({ skill: "build", template: "minka" }), context);
  assert.ok(doorsPlaced(runtime).includes("dark_oak_door"), "the next step hangs the door");
});
