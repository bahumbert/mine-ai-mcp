// Tests of the build and improve_house skills: bills, batches, unfinished houses, refused cells and sites.
import assert from "node:assert/strict";
import test from "node:test";
import { describeStep, stepSchema, type Step } from "../actions.ts";
import { AgentMemory } from "../agent/agent-memory.ts";
import { buildStepIn } from "../carried-now-note.ts";
import { runStep, type SkillContext, type UnfinishedHouse } from "../skills.ts";
import { STRUCTURAL_ROLES } from "../building/blueprint.ts";
import { houseBox } from "../building/house-site.ts";
import { houseBillItems } from "../building/house-facts.ts";
import { shapesForMaterials } from "../building/materials.ts";
import { planTemplate } from "../building/plan.ts";
import { resumeStep, templateFor } from "../building/templates.ts";
import { memoryNote, recall } from "../memory.ts";
import { BodyDown } from "../runtime-client.ts";
import { Body, INSTANT_TYPING } from "../body.ts";
import { createFakeClock } from "../../../src/test-support/fake-bot/fake-clock.ts";
import { plotBox } from "../../../src/world/plots.ts";
import { DEFAULT_SCAFFOLD_BLOCKS } from "../../../src/survival/policy/contract.ts";
import type { KnownContainer, ProtectedArea } from "../runtime-client.ts";
import type { HomeRecord, KnownPlace } from "../mind.ts";
import type { HaulNote } from "../village/notes.ts";
import { FakeRuntime, SMALL_MEDIEVAL_HOUSE as SMALL_MEDIEVAL, testPersona } from "../testing.ts";
import { contextFor, GLASS_RECIPES, MEDIEVAL_SMALL_RECORD, SIGNED_TEMPLATES, STEVE_IN_OVERWORLD, builds, refusedBuild, repeatedStep } from "./skill-fixtures.test.ts";
import { detailOf, refill } from "./unfinished-note-fixtures.test.ts";
import { plotRow } from "../village/village-fixtures.test.ts";
import { WAREHOUSE_TEMPLATES } from "../village/build-as-fixtures.test.ts";

/** A small medieval house at door 0 64 2 facing north, temporary in wall and roof, as `build` remembers it. */
const TEMPORARY_HOUSE: KnownPlace = {
  name: "the small medieval house you built",
  detail: "door 0 64 2 facing north; stand on its roof at 0 70 0",
  own: true,
  house: { size: "small", style: "medieval", door: { x: 0, y: 64, z: 2 }, facing: "north", materials: { wall: "dirt", roof: "dirt" } },
};

const OAK_ROOF = { roof: { stairs: "oak_stairs", slab: "oak_slab" } };
const OAK_BILL = [...SMALL_MEDIEVAL.filter((stack) => !["spruce_stairs", "spruce_slab"].includes(stack.name)), { name: "oak_stairs", count: 42 }, { name: "oak_slab", count: 7 }];

test("a roof of another wood is built with its stairs and can then be improved", async () => {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, inventory: OAK_BILL };
  const places: KnownPlace[] = [];
  const context = contextFor(runtime, { style: "medieval", ownHouse: () => places.at(-1) ?? null, remember: (next) => places.push(next) });
  const result = await runStep({ skill: "build", structure: "house", size: "small", materials: { roof: "oak_planks" }, own: true }, context);
  assert.equal(result.status, "done", JSON.stringify(result));
  const blocks = builds(runtime).flatMap((call) => call.blocks);
  assert.ok(blocks.some((cell) => cell.block_name === "oak_stairs" && cell.facing !== undefined));
  assert.ok(blocks.some((cell) => cell.block_name === "oak_slab"));
  assert.ok(blocks.every((cell) => !cell.block_name.startsWith("spruce_")));
  assert.deepEqual(places.at(-1)?.house?.materials, { roof: "oak_planks" });
  assert.deepEqual(places.at(-1)?.house?.shapes, OAK_ROOF);
  runtime.submitted.length = 0;
  runtime.snapshot = { ...runtime.snapshot, inventory: SMALL_MEDIEVAL };
  const improved = await runStep({ skill: "improve_house", roles: ["roof"] }, context);
  assert.equal(improved.status, "done", JSON.stringify(improved));
  assert.ok(builds(runtime).some((call) => call.blocks.some((cell) => cell.block_name === "spruce_stairs")));
  assert.deepEqual(places.at(-1)?.house?.materials, {});
});

test("an interrupted house goes on from the first part of its stage and keeps its saved materials and shapes despite a conflicting resume choice", async () => {
  for (const row of [
    { materials: {}, inventory: SMALL_MEDIEVAL, shapes: undefined, next: undefined, block: "spruce_stairs" },
    { materials: { roof: "oak_planks" }, inventory: OAK_BILL, shapes: OAK_ROOF, next: { roof: "dirt" }, block: "oak_stairs" },
    { materials: { roof: "dirt" }, inventory: [...SMALL_MEDIEVAL, { name: "dirt", count: 300 }], shapes: undefined, next: { roof: "cobblestone" }, block: "dirt" },
  ]) {
    const runtime = new FakeRuntime();
    runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: 0.5 }, inventory: row.inventory };
    const building: { unfinished: UnfinishedHouse | null } = { unfinished: null };
    const submit = runtime.submit.bind(runtime);
    runtime.submit = async (tool, input, ...rest) => {
      if (tool === "build_structure" && builds(runtime).length === 4) runtime.failNext.build_structure = { error: "[BUILD_INCOMPLETE] 1 cell still wrong" };
      return submit(tool, input, ...rest);
    };
    const context = contextFor(runtime, { style: "medieval", building });
    const first = await runStep({ skill: "build", structure: "house", size: "small", materials: row.materials }, context);
    assert.match(first.status === "failed" ? first.detail : "", /stopped at stage 2 of 4 \(walls\)/u);
    assert.deepEqual(building.unfinished?.materials, row.materials);
    assert.deepEqual(building.unfinished?.shapes, row.shapes);
    const sentBefore = builds(runtime).map((call) => call.blocks);
    runtime.submitted.length = 0;
    runtime.submit = submit;
    const second = await runStep({ skill: "build", structure: "house", size: "small", materials: row.next }, context);
    assert.equal(second.status, "done", JSON.stringify(second));
    assert.ok(sentBefore.some((part) => JSON.stringify(part) === JSON.stringify(builds(runtime)[0]!.blocks)), "the resume goes on from the first part of its stage, a part sent before");
    const blocks = builds(runtime).flatMap((call) => call.blocks.map((cell) => cell.block_name));
    assert.ok(blocks.includes(row.block));
    if (row.next !== undefined) assert.ok(!blocks.includes("spruce_stairs"));
    assert.equal(building.unfinished, null);
  }
});

test("a pre-a3 unfinished house resumes with full blocks", async () => {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, inventory: [...SMALL_MEDIEVAL, { name: "oak_planks", count: 49 }] };
  const building = { unfinished: { kind: "small medieval house", site: { door: { x: 0, y: 64, z: 2 }, facing: "north" as const }, part: 2, prepared: true, materials: { roof: "oak_planks" } } };
  const result = await runStep({ skill: "build", structure: "house", size: "small" }, contextFor(runtime, { style: "medieval", building }));
  assert.equal(result.status, "done", JSON.stringify(result));
  const blocks = builds(runtime).flatMap((call) => call.blocks);
  assert.ok(blocks.some((cell) => cell.block_name === "oak_planks" && cell.y > 67));
  assert.ok(blocks.every((cell) => !["oak_stairs", "oak_slab", "spruce_stairs", "spruce_slab"].includes(cell.block_name)));
});

// A resumed house says what it resumed (spec D5): the saved materials, and that the step's were not used.
const RESUMED_SITE = { kind: "small medieval house", site: { door: { x: 0, y: 64, z: 2 }, facing: "north" as const }, part: 2, prepared: true };
const SAVED_CLAUSE = "; resumed your unfinished small medieval house with its saved materials (foundation dirt, wall oak_log)";
/** The small medieval house's blocks with the saved materials' too: a staged build asks each stage's blocks before it builds it. */
const WITH_SAVED_MATERIALS = [...SMALL_MEDIEVAL.map((stack) => (stack.name === "oak_log" ? { ...stack, count: 64 } : stack)), { name: "dirt", count: 64 }];

function resumingContext(runtime: FakeRuntime, materials: Record<string, string> | undefined): SkillContext {
  const building = { unfinished: { ...RESUMED_SITE, ...(materials !== undefined && { materials }) } as UnfinishedHouse };
  return contextFor(runtime, { style: "medieval", building });
}

test("a resumed house with saved materials says so, and that the step's materials were not used", async () => {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, inventory: WITH_SAVED_MATERIALS };
  const saved = { foundation: "dirt", wall: "oak_log" };
  const map = await runStep({ skill: "build", structure: "house", size: "small", materials: { foundation: "cobblestone" } }, resumingContext(runtime, saved));
  assert.equal(map.status, "done", JSON.stringify(map));
  assert.ok(map.detail?.endsWith(`${SAVED_CLAUSE}, not the step's materials`), map.detail);
  const bare = await runStep({ skill: "build", structure: "house", size: "small" }, resumingContext(runtime, saved));
  assert.equal(bare.status, "done", JSON.stringify(bare));
  assert.ok(bare.detail?.endsWith(SAVED_CLAUSE), bare.detail);
  assert.doesNotMatch(bare.detail ?? "", /not the step's materials/u);
});

test("a resumed house whose step names only its saved materials does not say they were not used", async () => {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, inventory: WITH_SAVED_MATERIALS };
  const saved = { foundation: "dirt", wall: "oak_log" };
  const same = await runStep({ skill: "build", structure: "house", size: "small", materials: { foundation: "dirt", wall: "oak_log" } }, resumingContext(runtime, saved));
  assert.equal(same.status, "done", JSON.stringify(same));
  assert.ok(same.detail?.endsWith(SAVED_CLAUSE), same.detail);
  const one = await runStep({ skill: "build", structure: "house", size: "small", materials: { wall: "oak_log" } }, resumingContext(runtime, saved));
  assert.equal(one.status, "done", JSON.stringify(one));
  assert.ok(one.detail?.endsWith(SAVED_CLAUSE), one.detail);
});

test("a resumed house with no saved materials says it resumed, without naming materials", async () => {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, inventory: SMALL_MEDIEVAL };
  const result = await runStep({ skill: "build", structure: "house", size: "small" }, resumingContext(runtime, undefined));
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.ok(result.detail?.endsWith("; resumed your unfinished small medieval house"), result.detail);
});

test("a resumed house whose part fails says it resumed in the failed detail", async () => {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, inventory: WITH_SAVED_MATERIALS };
  runtime.failNext.build_structure = { error: "[BUILD_INCOMPLETE] 1 cell still wrong" };
  const result = await runStep({ skill: "build", structure: "house", size: "small" }, resumingContext(runtime, { foundation: "dirt", wall: "oak_log" }));
  assert.equal(result.status, "failed", JSON.stringify(result));
  assert.ok(failedDetail(result).endsWith(SAVED_CLAUSE), failedDetail(result));
});

test("a resumed house given coordinates whose site walk fails says it resumed in the failed detail", async () => {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, inventory: SMALL_MEDIEVAL };
  runtime.failNext.navigate = { error: "[NAVIGATION_NO_PATH] no path to 0 64 2" };
  const step = stepSchema.parse({ skill: "build", structure: "house", size: "small", x: 0, y: 64, z: 2 });
  const result = await runStep(step, resumingContext(runtime, { foundation: "dirt", wall: "oak_log" }));
  assert.equal(result.status, "failed", JSON.stringify(result));
  assert.match(failedDetail(result), /^could not reach the site of a small medieval house at x=0 y=64 z=2: \[NAVIGATION_NO_PATH\] no path to 0 64 2; \{.*\} tries again; resumed your unfinished/u);
  assert.ok(failedDetail(result).endsWith(SAVED_CLAUSE), failedDetail(result));
});

test("a new house says nothing about resuming", async () => {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, inventory: SMALL_MEDIEVAL };
  const result = await runStep({ skill: "build", structure: "house", size: "small" }, contextFor(runtime, { style: "medieval", building: { unfinished: null } }));
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.doesNotMatch(result.detail ?? "", /resumed/u);
});

test("a build refused for its first stage's blocks carries the whole house's bill, so a full inventory keeps every block of it (plan 2026-12-22-house-climb-and-bill Task 1)", async () => {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "cobblestone", count: 64 }] };
  const result = await runStep({ skill: "build", structure: "house", size: "small" }, contextFor(runtime, { style: "medieval" }));
  assert.equal(result.status, "failed", JSON.stringify(result));
  assert.deepEqual(result.status === "failed" ? result.bill?.map(({ item }) => item) : [], ["spruce_stairs", "oak_planks", "oak_log", "cobblestone", "spruce_slab", "glass_pane", "oak_door"]);
  assert.equal(runtime.submitted.length, 0);
});

test("a build names the substitute items a stage still misses, as the fetch step, before touching its blocks", async () => {
  // The roof of another wood asks its own stairs and slabs (the shipped template's are spruce): named at the stage that holds them.
  const inventory = [...SMALL_MEDIEVAL.filter((stack) => !["spruce_stairs", "spruce_slab"].includes(stack.name)), { name: "oak_planks", count: 49 }];
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, inventory };
  const result = await runStep({ skill: "build", structure: "house", size: "small", materials: { roof: "oak_planks" } }, contextFor(runtime, { style: "medieval" }));
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.match(result.status === "done" ? result.detail : "", /the walls \(stage 2\) needs 14 oak_stairs: fetch exactly the missing items with get_items, then \{"skill":"build"/u);
  assert.ok(builds(runtime).length > 0 && builds(runtime).length < 4, "only the first stage's parts were sent");
});

test("a house is built behind the bot in batches facing the requester, the door hung with the floor", async () => {
  const places: KnownPlace[] = [];
  const runtime = new FakeRuntime();
  runtime.snapshot = {
    ...runtime.snapshot,
    position: { x: 0.5, y: 64, z: 0.5 },
    inventory: SMALL_MEDIEVAL,
    players: [{ username: "Steve", position: { x: 8, y: 64, z: 1 } }],
  };
  const result = await runStep({ skill: "build", structure: "house", size: "small" }, contextFor(runtime, { requester: "steve", style: "unknown-style", templates: SIGNED_TEMPLATES, remember: (place) => places.push(place) }));
  assert.equal(result.status, "done");
  assert.equal(result.status === "done" && result.built, true, "a built house takes ground (plan 2026-12-22-one-farm-per-order a2 Task a2-4)");
  assert.match(result.status === "done" ? result.detail : "", /^built a small medieval house, door at x=-2 y=64 z=0 facing east; no claim sign yet:/u);
  // The gable ridge runs across the door's axis, two blocks behind it; its centre is straight behind the door.
  assert.deepEqual(places, [{ name: "the small medieval house you built for steve", detail: "door -2 64 0 facing east; stand on its roof at -4 70 0", house: { size: "small", style: "medieval", door: { x: -2, y: 64, z: 0 }, facing: "east", materials: {}, owner: "steve", dimension: "minecraft:overworld" } }]);
  const calls = builds(runtime);
  assert.ok(calls.length > 2);
  assert.ok(calls.every((call) => call.remove_wrong_blocks && call.blocks.length <= 256));
  // Hung from the doorstep, facing into the house, so it swings along the doorway.
  // The door is hung after the floor's call and the side walls' (stage 1), with the cell under it; the last call is the air-only finish.
  assert.deepEqual(calls[2]!.blocks.find((cell) => cell.block_name === "oak_door"), { x: -2, y: 64, z: 0, block_name: "oak_door", facing: "west" });
  assert.deepEqual(calls[2]!.blocks.find((cell) => cell.x === -2 && cell.y === 63 && cell.z === 0), { x: -2, y: 63, z: 0, block_name: "cobblestone" }, "with the block it stands on, in the same call");
  assert.ok(calls.slice(0, -1).flatMap((call) => call.blocks).every((cell) => cell.x <= -1), "the house stands behind the bot, away from Steve");
});

test("a batch that does not finish stops the build and says where", async () => {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, inventory: SMALL_MEDIEVAL };
  runtime.failures.build_structure = "3 cells left: nothing_to_place_against";
  const result = await runStep({ skill: "build", structure: "house", size: "small" }, contextFor(runtime, { style: "medieval" }));
  assert.equal(result.status, "failed");
  assert.match(result.detail ?? "", /^a small medieval house stopped at stage 1 of 4 \(floor\): 3 cells left: nothing_to_place_against$/);
  assert.equal(builds(runtime).length, 1);
});

test("building again resumes an unfinished house at the same site and part, without asking for the whole bill", async () => {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: 0.5 }, inventory: SMALL_MEDIEVAL };
  const building = { unfinished: null };
  runtime.failNext.build_structure = { error: "[BUILD_INCOMPLETE] 1 cell still wrong" };
  const context = contextFor(runtime, { style: "medieval", building });
  const first = await runStep({ skill: "build", structure: "house", size: "small" }, context);
  assert.match(first.status === "failed" ? first.detail : "", /stopped at stage 1 of 4 \(floor\): .*; \{"skill":"build","template":"medieval-small","x":-?\d+,"y":64,"z":-?\d+,"own":true\} resumes it$/u);
  // Back near the site (get_items walks back to where it started), it resumes there.
  // The stage it stopped in is billed again (nothing of it stands in the fake world): the blocks are carried.
  runtime.snapshot = { ...runtime.snapshot, position: { x: 3.5, y: 64, z: 0.5 }, inventory: SMALL_MEDIEVAL };
  const second = await runStep({ skill: "build", structure: "house", size: "small" }, context);
  assert.equal(second.status, "done");
  const calls = builds(runtime);
  assert.deepEqual(calls[1]!.blocks, calls[0]!.blocks, "the refused part is built again where it was");
  assert.equal(building.unfinished, null);
});

test("one refused cell keeps the unfinished house and records the cell (run 13 review R1: a transient refusal forgot the house)", async () => {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: 0.5 }, inventory: SMALL_MEDIEVAL };
  const building = { unfinished: null as UnfinishedHouse | null };
  runtime.failNext.build_structure = refusedBuild([{ x: 1, y: 64, z: 1, detail: "route timed out" }]);
  const first = await runStep({ skill: "build", structure: "house", size: "small" }, contextFor(runtime, { style: "medieval", building }));
  const detail = first.status === "failed" ? first.detail : "";
  assert.match(detail, /"template":"medieval-small","x":-?\d+,"y":64,"z":-?\d+,"own":true\} resumes it$/u);
  assert.doesNotMatch(detail, /build somewhere else/u);
  assert.ok(building.unfinished !== null, "the house is kept");
  assert.deepEqual(building.unfinished.refused, [{ x: 1, y: 64, z: 1 }], "with the cell that was refused");
  // Resumed, the cell is built this time: the house is done (the stage it stopped in is billed again: its blocks are carried).
  runtime.snapshot = { ...runtime.snapshot, inventory: SMALL_MEDIEVAL };
  assert.equal((await runStep({ skill: "build", structure: "house", size: "small" }, contextFor(runtime, { style: "medieval", building }))).status, "done");
  assert.equal(building.unfinished, null);
});

test("a cell refused again on the resume gives the house up (live 2026-10-14: Oskar, four times)", async () => {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: 0.5 }, inventory: SMALL_MEDIEVAL };
  const building = { unfinished: null as UnfinishedHouse | null };
  const refusal = refusedBuild([{ x: 1, y: 64, z: 1, detail: "crafting_table there could not be cleared: movement policy prohibits breaking this block" }]);
  runtime.failNext.build_structure = refusal;
  const context = contextFor(runtime, { style: "medieval", building });
  await runStep({ skill: "build", structure: "house", size: "small" }, context);
  assert.ok(building.unfinished !== null);
  runtime.failNext.build_structure = refusal;
  const second = await runStep({ skill: "build", structure: "house", size: "small" }, context);
  const detail = second.status === "failed" ? second.detail : "";
  assert.doesNotMatch(detail, /\} resumes it$/u);
  assert.match(detail, /would be refused at the same cell: build somewhere else/u);
  assert.equal(building.unfinished, null, "the site is given up, so the next build picks another");
});

test("a different cell refused on the resume keeps the house, and remembers only the latest refusals", async () => {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: 0.5 }, inventory: SMALL_MEDIEVAL };
  const building = { unfinished: null as UnfinishedHouse | null };
  const context = contextFor(runtime, { style: "medieval", building });
  runtime.failNext.build_structure = refusedBuild([{ x: 1, y: 64, z: 1, detail: "no route" }]);
  await runStep({ skill: "build", structure: "house", size: "small" }, context);
  runtime.failNext.build_structure = refusedBuild([{ x: 2, y: 64, z: 1, detail: "no route" }]);
  await runStep({ skill: "build", structure: "house", size: "small" }, context);
  assert.deepEqual(building.unfinished?.refused, [{ x: 2, y: 64, z: 1 }]);
});

test("an entity standing in the cell does not give the house up", async () => {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: 0.5 }, inventory: SMALL_MEDIEVAL };
  const building = { unfinished: null as UnfinishedHouse | null };
  const context = contextFor(runtime, { style: "medieval", building });
  runtime.failNext.build_structure = {
    error: "[BUILD_INCOMPLETE] 1 cell still wrong: 1 were refused (1,64,1: cow stands in the cell).",
    result: refusedBuild([{ x: 1, y: 64, z: 1, detail: "cow stands in the cell", cause: "entity" }]).result,
  };
  const first = await runStep({ skill: "build", structure: "house", size: "small" }, context);
  assert.match(first.status === "failed" ? first.detail : "", /"template":"medieval-small","x":-?\d+,"y":64,"z":-?\d+,"own":true\} resumes it$/u);
  assert.ok(building.unfinished !== null);
  // The bot itself in the cell is not a refusal at all.
  runtime.failNext.build_structure = {
    error: "[BUILD_INCOMPLETE] 1 cell still wrong: 1 are where the bot stands (1,64,1).",
    result: { status: "failed", error: "x", structure: { placed: 0, dug: 0, wrong: 1, left: [{ reason: "bot_stands_in_it", count: 1, named: [{ x: 1, y: 64, z: 1 }] }], missing: [] } },
  };
  await runStep({ skill: "build", structure: "house", size: "small" }, context);
  assert.ok(building.unfinished !== null);
});

test("the same entity in the cell twice keeps the house; the same policy refusal twice gives it up (run 14 review SF1)", async () => {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: 0.5 }, inventory: SMALL_MEDIEVAL };
  const building = { unfinished: null as UnfinishedHouse | null };
  const context = contextFor(runtime, { style: "medieval", building });
  const cow = refusedBuild([{ x: 1, y: 64, z: 1, detail: "cow stands in the cell", cause: "entity" }]);
  // The first step's own house is named in its step (no record yet when it started); the resumed one reads its record.
  // The second build resumes the house, so its detail ends with the resumed clause (spec D5).
  for (const step of [/"template":"medieval-small","x":-?\d+,"y":64,"z":-?\d+,"own":true\} resumes it$/u, /"template":"medieval-small","x":-?\d+,"y":64,"z":-?\d+\} resumes it; resumed your unfinished small medieval house$/u]) {
    runtime.failNext.build_structure = cow;
    const detail = await runStep({ skill: "build", structure: "house", size: "small" }, context).then((result) => (result.status === "failed" ? result.detail : ""));
    assert.match(detail, step);
    assert.ok(building.unfinished !== null, "kept after the entity refusal");
  }
  for (const cause of ["route", "placement"]) {
    runtime.failNext.build_structure = refusedBuild([{ x: 1, y: 64, z: 1, detail: "x", cause }]);
    await runStep({ skill: "build", structure: "house", size: "small" }, context);
    runtime.failNext.build_structure = refusedBuild([{ x: 1, y: 64, z: 1, detail: "x", cause }]);
    await runStep({ skill: "build", structure: "house", size: "small" }, context);
    assert.ok(building.unfinished !== null, `${cause} twice keeps the house`);
  }
  const policy = refusedBuild([{ x: 1, y: 64, z: 1, detail: "movement policy prohibits breaking this block", cause: "policy" }]);
  runtime.failNext.build_structure = policy;
  await runStep({ skill: "build", structure: "house", size: "small" }, context);
  runtime.failNext.build_structure = policy;
  const last = await runStep({ skill: "build", structure: "house", size: "small" }, context);
  assert.match(last.status === "failed" ? last.detail : "", /build somewhere else/u);
  assert.equal(building.unfinished, null);
});

test("a stop that is not a refusal keeps the earlier refused cells: refusal A, a tool failure, refusal A again is a repeat (run 14 review SF6)", async () => {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: 0.5 }, inventory: SMALL_MEDIEVAL };
  const building = { unfinished: null as UnfinishedHouse | null };
  const context = contextFor(runtime, { style: "medieval", building });
  const policy = refusedBuild([{ x: 1, y: 64, z: 1, detail: "movement policy prohibits breaking this block", cause: "policy" }]);
  runtime.failNext.build_structure = policy;
  await runStep({ skill: "build", structure: "house", size: "small" }, context);
  runtime.failNext.build_structure = { error: "[BUILD_INCOMPLETE] 1 cell still wrong" };
  await runStep({ skill: "build", structure: "house", size: "small" }, context);
  assert.deepEqual(building.unfinished?.refused, [{ x: 1, y: 64, z: 1 }], "the tool failure did not forget the refusal");
  runtime.failNext.build_structure = policy;
  const third = await runStep({ skill: "build", structure: "house", size: "small" }, context);
  assert.match(third.status === "failed" ? third.detail : "", /build somewhere else/u);
  assert.equal(building.unfinished, null);
});

test("asked to build far from an unfinished house, she starts a new one where she stands", async () => {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: 0.5 }, inventory: SMALL_MEDIEVAL };
  const building = { unfinished: null as UnfinishedHouse | null };
  runtime.failNext.build_structure = { error: "[BUILD_INCOMPLETE] 1 cell still wrong" };
  const context = contextFor(runtime, { style: "medieval", building });
  assert.equal((await runStep({ skill: "build", structure: "house", size: "small" }, context)).status, "failed");
  runtime.snapshot = { ...runtime.snapshot, position: { x: 20.5, y: 64, z: 0.5 } };
  const second = await runStep({ skill: "build", structure: "house", size: "small" }, context);
  assert.match(second.status === "done" ? second.detail : "", /door at x=2[0-9] y=64/u);
});

test("a build the runtime stopped reports the audit it returned: what was left and why", async () => {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, inventory: SMALL_MEDIEVAL };
  runtime.failures.build_structure = "[BUILD_STOPPED] The build stopped: no progress in two passes.";
  runtime.failureResults.build_structure = {
    status: "failed",
    error: "[BUILD_STOPPED] The build stopped: no progress in two passes.",
    structure: {
      placed: 7, dug: 2, wrong: 5, missing: [{ block: "cobblestone", count: 1 }],
      left: [{ reason: "not_reached", count: 4, named: [] }, { reason: "refused", count: 1, named: [] }],
    },
  };
  const result = await runStep({ skill: "build", structure: "house", size: "small" }, contextFor(runtime, { style: "medieval" }));
  assert.equal(result.status, "failed");
  assert.match(
    result.detail ?? "",
    /stopped at stage 1 of 4 \(floor\): \[BUILD_STOPPED\] The build stopped: no progress in two passes\. \(placed 7, dug 2; left 4 not_reached, 1 refused; short of 1 cobblestone\)$/u,
  );
});

test("a house protects its box before the first block, one ring wider and one layer deeper, and only once when built again", async () => {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: 0.5 }, inventory: SMALL_MEDIEVAL };
  const areas: ProtectedArea[] = [];
  const context = contextFor(runtime, { style: "medieval", areas });
  assert.equal((await runStep({ skill: "build", structure: "house", size: "small" }, context)).status, "done");
  assert.equal(runtime.submitted[0]?.tool, "protect_region", "protected before any block is touched");
  const cellsBuilt = builds(runtime).flatMap((call) => call.blocks);
  // The home plot is stored first (it is protected before the box): the house box is the area with no plot of its own.
  const box = runtime.areas.find((area) => area.plot === undefined)!;
  assert.deepEqual(box.min, {
    x: Math.min(...cellsBuilt.map((cell) => cell.x)) - 1,
    y: Math.min(...cellsBuilt.map((cell) => cell.y)) - 1,
    z: Math.min(...cellsBuilt.map((cell) => cell.z)) - 1,
  });
  assert.deepEqual(box.max, {
    x: Math.max(...cellsBuilt.map((cell) => cell.x)) + 1,
    y: Math.max(...cellsBuilt.map((cell) => cell.y)),
    z: Math.max(...cellsBuilt.map((cell) => cell.z)) + 1,
  });
  assert.equal(box.label, "small medieval house");
  assert.deepEqual(areas.filter((area) => area.plot === undefined), [box]);

  // The same site again (a resume, or a rebuild after a restart): the same box, nothing new stored.
  await runStep({ skill: "build", structure: "house", size: "small" }, context);
  assert.equal(runtime.areas.length, 2, "the home plot and the house box");
  assert.equal(areas.length, 2);
});

test("a house reserves its 21 x 21 plot on the door and its house box in it", async () => {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: 0.5 }, inventory: SMALL_MEDIEVAL };
  const areas: ProtectedArea[] = [];
  const context = contextFor(runtime, { style: "medieval", self: "Ayla", areas });
  assert.equal((await runStep({ skill: "build", structure: "house", size: "small" }, context)).status, "done");
  const plot = runtime.areas.find((area) => area.plot?.kind === "home");
  assert.ok(plot, "a home plot is stored before the house");
  assert.deepEqual({ min: plot.min, max: plot.max }, plotBox("home", plot.plot!.centre));
  const house = runtime.areas.find((area) => area.plot === undefined);
  assert.ok(house, "the house box is stored");
  assert.equal(house.landId, plot.landId ?? plot.regionId, "the house box joins the home plot's land");
  assert.equal(runtime.plotRequests[0]?.owner, "Ayla");
});

// A home plot that overlaps a row which is not the bot's own home: named with its owner, and no advice about a home of its own.
const OVERLAP_NAMED_CASES = [
  {
    name: "another player's plot",
    land: { home: { x: 15, y: 64, z: 2 }, owner: "Tom" },
    detail: "the site of a small medieval house (door at x=0 y=64 z=2): its home plot would overlap #1 \"home\" (owned by Tom); the nearest site clear of them and 60 free blocks from another's land has its door 67 blocks west, at x=-66 y=64 z=2: build there with those coordinates, or ask whoever asked you",
  },
  {
    name: "the bot's own farm",
    land: { home: { x: -30, y: 64, z: 0 }, farms: [{ x: 14, y: 63, z: 2 }], owner: "Ayla" },
    detail: "the site of a small medieval house (door at x=0 y=64 z=2): its home plot would overlap #2 \"farm\" (yours); the nearest site clear of them has its door 4 blocks south-west, at x=-3 y=64 z=2: build there with those coordinates, or ask whoever asked you",
  },
];

for (const row of OVERLAP_NAMED_CASES) {
  test(`a home plot overlapping ${row.name} is refused with its whole text, and no advice about a home of the bot's own`, async () => {
    const runtime = new FakeRuntime();
    runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: 0.5 }, inventory: SMALL_MEDIEVAL };
    runtime.seedLand(row.land);
    const context = contextFor(runtime, { style: "medieval", self: "Ayla", areas: [] });
    const detail = failedDetail(await runStep({ skill: "build", structure: "house", size: "small", x: 0, y: 64, z: 2 }, context));
    assert.equal(detail, row.detail);
  });
}

test("a second house 15 blocks away is refused before gathering, and names the nearest clear site", async () => {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: 0.5 }, inventory: SMALL_MEDIEVAL };
  const context = contextFor(runtime, { style: "medieval", self: "Ayla", areas: [] });
  assert.equal((await runStep({ skill: "build", structure: "house", size: "small" }, context)).status, "done");
  const door = { x: 0, y: 64, z: 2 };
  assert.deepEqual(runtime.plotRequests[0]!.centre, door, "the first house's door");
  runtime.snapshot = { ...runtime.snapshot, inventory: [] };
  const before = runtime.submitted.length;
  const result = await runStep({ skill: "build", structure: "house", size: "small", x: door.x + 15, y: door.y, z: door.z }, { ...context, self: "ayla" });
  const detail = failedDetail(result);
  assert.equal(detail, "the site of a small medieval house (door at x=15 y=64 z=2): its home plot would overlap your home #1: build at least 21 blocks from that door, or improve that house; the nearest site clear of them has its door 21 blocks east, at x=21 y=64 z=2: build there with those coordinates, or ask whoever asked you");
  assert.doesNotMatch(detail, /missing /u, "the refusal comes before the shortfall of the bill");
  assert.equal(runtime.submitted.length, before, "nothing is walked to, fetched or protected");
});

test("a starter house 14 blocks from your unfinished house's 21 x 21 plot is refused: 15 blocks is the clearance, and the nearest clear site is at least 15 blocks off (spec 2026-12-24-small-homes D7)", async () => {
  const runtime = new FakeRuntime();
  runtime.seedLand({ home: { x: 0, y: 64, z: 0 }, owner: "Ayla" });
  runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: 0.5 }, inventory: [] };
  // The unfinished house stands at the home's door: its 21 x 21 plot is the home plot the starter is refused by.
  const unfinished = { ...RESUMED_SITE, site: { door: { x: 0, y: 64, z: 0 }, facing: "north" as const } } as UnfinishedHouse;
  const context = contextFor(runtime, { style: "medieval", self: "Ayla", areas: [], building: { unfinished } });
  const detail = failedDetail(await runStep({ skill: "build", structure: "house", template: "small-home-europe", x: 14, y: 64, z: 2 }, context));
  const named = /its home plot would overlap your home #1: build at least 15 blocks from that door, or improve that house; the nearest site clear of them has its door .* at x=(-?\d+) y=64 z=(-?\d+): build there/u.exec(detail);
  assert.ok(named, `the refusal names the 15-block clearance and a clear site: ${detail}`);
  assert.ok(Math.max(Math.abs(Number(named[1])), Math.abs(Number(named[2]))) >= 15, `the named site is 15 blocks or more from the home: ${detail}`);
});

test("a starter house reserves a 9 x 9 home plot, a classic house its 21 x 21 one (spec 2026-12-24-small-homes D7)", async () => {
  const starter = new FakeRuntime();
  refill(starter);
  starter.snapshot = { ...starter.snapshot, position: { x: 0.5, y: 64, z: 0.5 } };
  await runStep({ skill: "build", structure: "house", template: "small-home-europe" }, contextFor(starter, { style: "medieval", self: "Ayla", areas: [] }));
  assert.equal(starter.plotRequests[0]?.kind, "home", "the starter's first request is its home plot");
  assert.equal(starter.plotRequests[0]?.small, true, "a starter's home plot is 9 x 9");
  const classic = new FakeRuntime();
  classic.snapshot = { ...classic.snapshot, position: { x: 0.5, y: 64, z: 0.5 }, inventory: SMALL_MEDIEVAL };
  assert.equal((await runStep({ skill: "build", structure: "house", size: "small" }, contextFor(classic, { style: "medieval", self: "Ayla", areas: [] }))).status, "done");
  assert.equal(classic.plotRequests[0]?.small, undefined, "a classic house's home plot is 21 x 21");
});

test("a second house 40 blocks away gets its own home plot", async () => {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: 0.5 }, inventory: SMALL_MEDIEVAL };
  const context = contextFor(runtime, { style: "medieval", self: "Ayla", areas: [] });
  assert.equal((await runStep({ skill: "build", structure: "house", size: "small" }, context)).status, "done");
  const door = { x: 0, y: 64, z: 2 };
  assert.deepEqual(runtime.plotRequests[0]!.centre, door, "the first house's door");
  runtime.snapshot = { ...runtime.snapshot, inventory: SMALL_MEDIEVAL };
  // The walk to the far site moves the bot there (its claim sign is checked where it stands).
  runtime.walkOnNavigate = true;
  const far = { skill: "build", structure: "house", size: "small", x: door.x + 40, y: door.y, z: door.z } as const;
  assert.equal((await runStep(far, context)).status, "done");
  const plots = runtime.areas.filter((area) => area.plot?.kind === "home");
  assert.equal(plots.length, 2, "two home plots, one per house");
  assert.notEqual(plots[0]!.landId ?? plots[0]!.regionId, plots[1]!.landId ?? plots[1]!.regionId, "two lands");
  assert.deepEqual({ min: plots[1]!.min, max: plots[1]!.max }, plotBox("home", plots[1]!.plot!.centre));
});

test("a failed site preparation gives the new home plot back", async () => {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: 0.5 }, inventory: SMALL_MEDIEVAL };
  const building = { unfinished: null as UnfinishedHouse | null };
  const context = contextFor(runtime, { style: "medieval", self: "Ayla", building });
  const protect = runtime.protectRegion.bind(runtime);
  runtime.protectRegion = async (request) => {
    const outcome = await protect(request);
    if (outcome.status === "succeeded" && !request.label.startsWith("leveling")) runtime.areas.push({ ...outcome.area, regionId: 99, label: "Tom's garden", owner: "Tom" });
    return outcome;
  };
  const result = await runStep({ skill: "build", structure: "house", size: "small" }, context);
  assert.equal(result.status, "failed");
  assert.equal(runtime.plotRequests.length, 1, "the plot was reserved before the site was prepared");
  assert.deepEqual(runtime.areas.map((area) => area.label), ["Tom's garden"], "the plot and its house box are released");
});

test("a resumed house stopped before its first part leaves the areas of others alone", async () => {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: 0.5 }, inventory: SMALL_MEDIEVAL };
  runtime.areas.push({ regionId: 50, label: "temp_house", owner: "Ayla", min: { x: 3, y: 62, z: 2 }, max: { x: 8, y: 70, z: 6 } });
  const controller = new AbortController();
  const protect = runtime.protectRegion.bind(runtime);
  runtime.protectRegion = async (request) => {
    const outcome = await protect(request);
    controller.abort();
    return outcome;
  };
  const building = { unfinished: { ...RESUMED_SITE, part: 0, prepared: false } as UnfinishedHouse };
  const context = contextFor(runtime, { style: "medieval", self: "Ayla", building, signal: controller.signal });
  assert.equal((await runStep({ skill: "build", structure: "house", size: "small" }, context)).status, "stopped");
  assert.deepEqual(runtime.areas.map((area) => area.regionId), [50], "only the old temp_house is left");
});

test("a half-built house next to another player's area is still finished", async () => {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: 0.5 }, inventory: SMALL_MEDIEVAL };
  runtime.areas.push({ regionId: 50, label: "Tom's garden", owner: "Tom", min: { x: 9, y: 60, z: 2 }, max: { x: 10, y: 70, z: 3 } });
  runtime.refuseNextPlot("LAND_LIMIT_REACHED");
  const building = { unfinished: { ...RESUMED_SITE } as UnfinishedHouse };
  const context = contextFor(runtime, { style: "medieval", self: "Ayla", building });
  const finished = await runStep({ skill: "build", structure: "house", size: "small" }, context);
  assert.equal(finished.status, "done", JSON.stringify(finished));
});

test("improving the home reserves its home plot and puts the house box in it", async () => {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, inventory: [...SMALL_MEDIEVAL, { name: "oak_sign", count: 1 }] };
  const context = improveHomeContext(runtime);
  assert.equal((await runStep({ skill: "improve_house" }, context)).status, "done");
  const plot = runtime.areas.find((area) => area.plot?.kind === "home");
  assert.ok(plot, "a home plot is stored");
  assert.deepEqual(plot.plot!.centre, TEMPORARY_HOUSE.house!.door, "the plot is on the home's door");
  const house = runtime.areas.find((area) => area.plot === undefined);
  assert.equal(house?.landId, plot.landId ?? plot.regionId, "the house box joins the home plot's land");
});

test("an old home whose plot is refused is still improved, and the answer says it has no plot", async () => {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, inventory: [...SMALL_MEDIEVAL, { name: "oak_sign", count: 1 }] };
  runtime.refuseNextPlot("LAND_LIMIT_REACHED");
  const context = improveHomeContext(runtime);
  const improved = await runStep({ skill: "improve_house" }, context);
  assert.equal(improved.status, "done", JSON.stringify(improved));
  assert.match(improved.status === "done" ? improved.detail : "", /; no home plot yet: /u);
  assert.equal(runtime.areas.filter((area) => area.plot !== undefined).length, 0, "no plot is stored");
  assert.ok(runtime.areas.some((area) => area.plot === undefined), "the house box is protected alone");
});

test("after a refused second house, a build at the suggested door succeeds", async () => {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: 0.5 }, inventory: SMALL_MEDIEVAL };
  const context = contextFor(runtime, { style: "medieval", self: "Ayla", areas: [] });
  assert.equal((await runStep({ skill: "build", structure: "house", size: "small" }, context)).status, "done");
  const door = { x: 0, y: 64, z: 2 };
  assert.deepEqual(runtime.plotRequests[0]!.centre, door, "the first house's door");
  runtime.snapshot = { ...runtime.snapshot, inventory: SMALL_MEDIEVAL };
  const refused = failedDetail(await runStep({ skill: "build", structure: "house", size: "small", x: door.x + 15, y: door.y, z: door.z }, context));
  const suggested = /at x=(-?\d+) y=(-?\d+) z=(-?\d+): build there/u.exec(refused);
  assert.ok(suggested, `the refusal names a clear door: ${refused}`);
  runtime.walkOnNavigate = true;
  const next = await runStep({ skill: "build", structure: "house", size: "small", x: Number(suggested[1]), y: Number(suggested[2]), z: Number(suggested[3]) }, context);
  assert.equal(next.status, "done", JSON.stringify(next));
});

/** The home plots and the house boxes (no plot of their own) the runtime stores. */
function homePlotsAndBoxes(runtime: FakeRuntime): { plots: number; boxes: number } {
  return { plots: runtime.areas.filter((area) => area.plot?.kind === "home").length, boxes: runtime.areas.filter((area) => area.plot === undefined).length };
}

/** An improve context whose home is the bot's temporary overworld house at the door of TEMPORARY_HOUSE, learnt by memory. */
function improveHomeContext(runtime: FakeRuntime, extra: Partial<SkillContext> = {}): SkillContext {
  const memory = new AgentMemory({ runtime, log: () => undefined, persona: testPersona() }, new Body(runtime, () => undefined, INSTANT_TYPING));
  const homeA: KnownPlace = { ...TEMPORARY_HOUSE, house: { ...TEMPORARY_HOUSE.house!, dimension: "overworld" } };
  memory.setHome({ name: homeA.name, door: homeA.house!.door, facing: "north", dimension: "overworld", min: { x: -4, y: 62, z: 0 }, max: { x: 4, y: 69, z: 8 }, house: homeA.house! });
  return contextFor(runtime, { style: "medieval", self: "Ayla", ownHouse: () => memory.houseToImprove(), remember: (place) => memory.learnPlace(place), home: () => memory.home, setHome: (home) => memory.setHome(home), ...extra });
}

const MEDIEVAL_BOX = houseBox(planTemplate(templateFor("medieval-small")!, RESUMED_SITE.site).batches.flat());

// The stop table (B3): a new house and a resumed one, each stopped while preparing, at the claim sign and after part 1.
// Each leaves the plot and box it should, and the next build of the same house works from there.
for (const resumed of [false, true]) {
  const who = resumed ? "a resumed house" : "a new house";
  const start = (runtime: FakeRuntime) => {
    runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: 0.5 }, inventory: [...SMALL_MEDIEVAL, { name: "oak_sign", count: 1 }] };
    if (resumed) runtime.seedLand({ home: RESUMED_SITE.site.door, owner: "Ayla" });
  };
  const unfinished = (): { unfinished: UnfinishedHouse | null } => ({ unfinished: resumed ? { ...RESUMED_SITE, part: 0, prepared: false, owner: "Ayla", dimension: "overworld" } as UnfinishedHouse : null });

  test(`${who} stopped while preparing: the plot stays only when it was there, the box is released, the next build works`, async () => {
    const runtime = new FakeRuntime();
    start(runtime);
    const building = unfinished();
    const controller = new AbortController();
    const protect = runtime.protectRegion.bind(runtime);
    runtime.protectRegion = async (request) => {
      const outcome = await protect(request);
      if (request.label.startsWith("leveling")) controller.abort();
      return outcome;
    };
    assert.equal((await runStep({ skill: "build", structure: "house", size: "small" }, contextFor(runtime, { style: "medieval", self: "Ayla", building, signal: controller.signal }))).status, "stopped");
    if (!resumed) assert.equal(runtime.plotRequests.length, 1, "the plot was reserved before the stop");
    assert.deepEqual(homePlotsAndBoxes(runtime), { plots: resumed ? 1 : 0, boxes: 0 }, "the plot stays for a resumed house, else given back, and no box is left");
    runtime.protectRegion = protect;
    assert.equal((await runStep({ skill: "build", structure: "house", size: "small" }, contextFor(runtime, { style: "medieval", self: "Ayla", building }))).status, "done");
    assert.deepEqual(homePlotsAndBoxes(runtime), { plots: 1, boxes: 1 });
  });

  test(`${who} stopped at the claim sign: the plot stays only when it was there, the box is released, the next build works`, async () => {
    const runtime = new FakeRuntime();
    start(runtime);
    const building = unfinished();
    const controller = new AbortController();
    runtime.succeedEffects.place_sign = () => controller.abort();
    assert.equal((await runStep({ skill: "build", structure: "house", size: "small" }, contextFor(runtime, { style: "medieval", self: "Ayla", building, signal: controller.signal }))).status, "stopped");
    assert.deepEqual(homePlotsAndBoxes(runtime), { plots: resumed ? 1 : 0, boxes: 0 }, "the plot stays for a resumed house, else given back, and no box is left");
    delete runtime.succeedEffects.place_sign;
    assert.equal((await runStep({ skill: "build", structure: "house", size: "small" }, contextFor(runtime, { style: "medieval", self: "Ayla", building }))).status, "done");
    assert.deepEqual(homePlotsAndBoxes(runtime), { plots: 1, boxes: 1 });
  });

  test(`${who} stopped after part 1: its plot and box stay, and the next build works`, async () => {
    const runtime = new FakeRuntime();
    start(runtime);
    const building = unfinished();
    const controller = new AbortController();
    runtime.succeedEffects.build_structure = () => controller.abort();
    assert.equal((await runStep({ skill: "build", structure: "house", size: "small" }, contextFor(runtime, { style: "medieval", self: "Ayla", building, signal: controller.signal }))).status, "stopped");
    assert.deepEqual(homePlotsAndBoxes(runtime), { plots: 1, boxes: 1 }, "the plot and the box stay with part 1 standing");
    assert.equal(building.unfinished?.part, 1);
    delete runtime.succeedEffects.build_structure;
    assert.equal((await runStep({ skill: "build", structure: "house", size: "small" }, contextFor(runtime, { style: "medieval", self: "Ayla", building }))).status, "done");
    assert.deepEqual(homePlotsAndBoxes(runtime), { plots: 1, boxes: 1 });
  });
}

// A house box refused or thrown after its plot was made gives the plot back, and the next build of the house works (review
// 2026-12-22, item 5: the throw and the refusal of a new and of a resumed house in one table).
for (const resumed of [false, true]) {
  for (const how of ["refused", "thrown"] as const) {
    test(`a house box ${how} after its plot was made gives the plot back, for ${resumed ? "a resumed house with nothing built" : "a new house"}; the next build works`, async () => {
      const runtime = new FakeRuntime();
      runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: 0.5 }, inventory: SMALL_MEDIEVAL };
      const protect = runtime.protectRegion.bind(runtime);
      let broken = true;
      runtime.protectRegion = async (request) => {
        if (!broken || request.label !== "small medieval house") return protect(request);
        if (how === "thrown") throw new Error("runtime connection lost");
        return { status: "failed", error: "[REGION_OVERLAP] refused" };
      };
      const building = { unfinished: resumed ? ({ ...RESUMED_SITE, part: 0 } as UnfinishedHouse) : null };
      const attempt = () => runStep({ skill: "build", structure: "house", size: "small" }, contextFor(runtime, { style: "medieval", self: "Ayla", building }));
      if (how === "thrown") await assert.rejects(attempt(), /runtime connection lost/u);
      else assert.equal((await attempt()).status, "failed");
      assert.deepEqual(homePlotsAndBoxes(runtime), { plots: 0, boxes: 0 }, "nothing stands: the plot made for it is given back");
      broken = false;
      assert.equal((await attempt()).status, "done", "the next build works");
      assert.deepEqual(homePlotsAndBoxes(runtime), { plots: 1, boxes: 1 });
    });
  }
}

test("a box refused after its plot was made gives the plot back when improving the home too", async () => {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, inventory: [...SMALL_MEDIEVAL, { name: "oak_sign", count: 1 }] };
  const protect = runtime.protectRegion.bind(runtime);
  runtime.protectRegion = async (request) => (request.label === "small medieval house" ? { status: "failed", error: "[REGION_OVERLAP] refused" } : protect(request));
  const context = improveHomeContext(runtime);
  assert.equal((await runStep({ skill: "improve_house" }, context)).status, "failed");
  assert.deepEqual(homePlotsAndBoxes(runtime), { plots: 0, boxes: 0 }, "the plot made for the improved house is given back");
});

// The parts standing at a throw or a stop are kept with their plot and box (review 2026-12-22: a resumed house with parts
// standing lost both on a stop at its first check; a throw after the parts lost both too).
for (const [how, fail] of [["stopped", true], ["failed", false]] as const) {
  test(`a resumed house with parts standing that ${how} during its first check keeps its plot and box`, async () => {
    const runtime = new FakeRuntime();
    runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: 0.5 }, inventory: SMALL_MEDIEVAL };
    runtime.seedLand({ home: RESUMED_SITE.site.door, owner: "Ayla" });
    runtime.areas.push({ regionId: 50, label: "small medieval house", owner: "Ayla", min: MEDIEVAL_BOX.min, max: MEDIEVAL_BOX.max });
    const controller = new AbortController();
    runtime.failNext.build_structure = fail ? { error: "cancelled", effect: () => controller.abort() } : { error: "[NAVIGATION_TIMEOUT] no path" };
    const building = { unfinished: { ...RESUMED_SITE, owner: "Ayla", dimension: "overworld" } as UnfinishedHouse };
    const result = await runStep({ skill: "build", structure: "house", size: "small" }, contextFor(runtime, { style: "medieval", self: "Ayla", building, signal: controller.signal }));
    assert.equal(result.status, fail ? "stopped" : "failed");
    assert.deepEqual(homePlotsAndBoxes(runtime), { plots: 1, boxes: 1 }, "two parts stand: the plot and the box stay");
    assert.equal(building.unfinished?.part, 2, "the record keeps the two parts that stand");
  });
}

test("a throw after parts stand keeps the plot and box, and the next build resumes there", async () => {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: 0.5 }, inventory: SMALL_MEDIEVAL };
  const submit = runtime.submit.bind(runtime);
  let placed = 0;
  runtime.submit = async (tool, input) => {
    if (tool === "build_structure") placed += 1;
    if (tool === "build_structure" && placed === 3) throw new Error("[BODY_RESTARTED] the body restarted");
    return submit(tool, input);
  };
  const building: { unfinished: UnfinishedHouse | null } = { unfinished: null };
  await assert.rejects(runStep({ skill: "build", structure: "house", size: "small" }, contextFor(runtime, { style: "medieval", self: "Ayla", building })), /BODY_RESTARTED/u);
  assert.deepEqual(homePlotsAndBoxes(runtime), { plots: 1, boxes: 1 }, "two parts stand: the plot and the box stay");
  assert.equal(building.unfinished?.part, 2);
  runtime.submit = submit;
  assert.equal((await runStep({ skill: "build", structure: "house", size: "small" }, contextFor(runtime, { style: "medieval", self: "Ayla", building }))).status, "done");
  assert.deepEqual(homePlotsAndBoxes(runtime), { plots: 1, boxes: 1 });
});

test("a throw when the finished house is remembered keeps its plot and box", async () => {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: 0.5 }, inventory: SMALL_MEDIEVAL };
  await assert.rejects(runStep({ skill: "build", structure: "house", size: "small" }, contextFor(runtime, { style: "medieval", self: "Ayla", remember: () => { throw new Error("database is locked"); } })), /database is locked/u);
  assert.deepEqual(homePlotsAndBoxes(runtime), { plots: 1, boxes: 1 }, "every part stands: the plot and the box stay");
});

test("a stop on the last part records a part fewer than the house has, so a resume checks the last part again", async () => {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: 0.5 }, inventory: SMALL_MEDIEVAL };
  const parts = planTemplate(templateFor("medieval-small")!, RESUMED_SITE.site).batches.length;
  const controller = new AbortController();
  let placed = 0;
  runtime.succeedEffects.build_structure = () => {
    placed += 1;
    if (placed === parts) controller.abort();
  };
  const building = { unfinished: null as UnfinishedHouse | null };
  assert.equal((await runStep({ skill: "build", structure: "house", size: "small" }, contextFor(runtime, { style: "medieval", self: "Ayla", building, signal: controller.signal }))).status, "stopped");
  assert.ok(building.unfinished !== null && building.unfinished.part < parts, "the record never says the whole house stands");
  assert.deepEqual(homePlotsAndBoxes(runtime), { plots: 1, boxes: 1 });
});

test("a resumed house given up after a repeated refusal gives its box back, its parts unprotected", async () => {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: 0.5 }, inventory: SMALL_MEDIEVAL };
  runtime.seedLand({ home: RESUMED_SITE.site.door, owner: "Ayla" });
  runtime.areas.push({ regionId: 50, label: "small medieval house", owner: "Ayla", min: MEDIEVAL_BOX.min, max: MEDIEVAL_BOX.max });
  const cell = { x: 1, y: 64, z: 1 };
  const building = { unfinished: { ...RESUMED_SITE, owner: "Ayla", dimension: "overworld", part: 2, refused: [cell] } as UnfinishedHouse };
  runtime.failNext.build_structure = refusedBuild([{ ...cell, detail: "crafting_table there could not be cleared: movement policy prohibits breaking this block" }]);
  const result = await runStep({ skill: "build", structure: "house", size: "small" }, contextFor(runtime, { style: "medieval", self: "Ayla", building }));
  assert.equal(result.status, "failed");
  assert.equal(building.unfinished, null, "the site is given up");
  assert.deepEqual(runtime.areas.filter((area) => area.plot === undefined).map((area) => area.regionId), [], "the house box is not kept for a house given up");
});

test("a house built for another player reserves no home plot: its box is protected alone", async () => {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: 0.5 }, inventory: SMALL_MEDIEVAL };
  const areas: ProtectedArea[] = [];
  const context = contextFor(runtime, { style: "medieval", self: "Ayla", requester: "Tom", areas });
  assert.equal((await runStep({ skill: "build", structure: "house", size: "small" }, context)).status, "done");
  assert.deepEqual(runtime.plotRequests, [], "no home plot is asked for");
  assert.deepEqual(homePlotsAndBoxes(runtime), { plots: 0, boxes: 1 });
});

test("a stored house box with no land link gets its land when its home plot is made", async () => {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: 0.5 }, inventory: SMALL_MEDIEVAL };
  runtime.seedLand({ home: RESUMED_SITE.site.door, owner: "Ayla" });
  const plot = runtime.areas.find((area) => area.plot?.kind === "home")!;
  runtime.areas.push({ regionId: 50, label: "small medieval house", owner: "Ayla", min: MEDIEVAL_BOX.min, max: MEDIEVAL_BOX.max });
  const building = { unfinished: { ...RESUMED_SITE, part: 0, prepared: true } as UnfinishedHouse };
  assert.equal((await runStep({ skill: "build", structure: "house", size: "small" }, contextFor(runtime, { style: "medieval", self: "Ayla", building }))).status, "done");
  const box = runtime.areas.find((area) => area.plot === undefined);
  assert.ok(box, "the house box is stored");
  assert.equal(box.landId, plot.landId ?? plot.regionId, "the box joins the home plot's land");
});

test("improving the home a second time protects its house box again before the first build_structure, and keeps one plot", async () => {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, inventory: [...SMALL_MEDIEVAL, { name: "oak_sign", count: 1 }] };
  const context = improveHomeContext(runtime);
  assert.equal((await runStep({ skill: "improve_house", roles: ["wall"] }, context)).status, "done");
  runtime.submitted.length = 0;
  assert.equal((await runStep({ skill: "improve_house" }, context)).status, "done");
  // The walk to the house comes first; then the plot and the box are protected, and only then the first block.
  const tools = runtime.submitted.map((call) => call.tool).filter((tool) => tool !== "navigate");
  const firstBlock = tools.indexOf("build_structure");
  assert.ok(firstBlock > 0, "the house is built");
  assert.equal(tools.slice(0, firstBlock).filter((tool) => tool === "protect_region").length, 2, "the plot and the house box are protected before the first block");
  assert.deepEqual(homePlotsAndBoxes(runtime), { plots: 1, boxes: 1 });
});

test("houseBox spans the cells plus a ring around them and the layer below, not above", () => {
  assert.deepEqual(houseBox([{ x: 0, y: 64, z: 0 }, { x: 4, y: 70, z: 2 }]), { min: { x: -1, y: 63, z: -1 }, max: { x: 5, y: 70, z: 3 } });
});

test("a house levels its site first, keeps what earlier parts built, and checks every part again at the end", async () => {
  const runtime = new FakeRuntime();
  runtime.snapshot = {
    ...runtime.snapshot,
    position: { x: 0.5, y: 64, z: 0.5 },
    inventory: [...SMALL_MEDIEVAL, { name: "wooden_shovel", count: 1 }, { name: "dirt", count: 8 }],
    players: [{ username: "Steve", position: { x: 8, y: 64, z: 1 } }],
  };
  // A bump of grass on the site, and a hole where the house lays its own floor.
  runtime.world.set("-4,64,0", "grass_block");
  runtime.world.set("-5,63,1", "air");
  const facts: string[] = [];
  const result = await runStep({ skill: "build", structure: "house", size: "small" }, contextFor(runtime, { requester: "steve", style: "medieval", templates: SIGNED_TEMPLATES, progress: (fact) => facts.push(fact) }));
  assert.equal(result.status, "done", result.status === "failed" ? result.detail : "");
  // What it starts doing and why, at each phase change, for the character to say.
  assert.equal(facts[0], "leveling the site of a small medieval house: digging what stands above it");
  assert.match(facts[1] ?? "", /^building a small medieval house, part 1\/\d+$/u);
  assert.ok(facts.includes("checking every block of a small medieval house is right"));
  const calls = builds(runtime) as { blocks: { x: number; y: number; z: number; block_name: string }[]; keep?: { x: number; y: number; z: number }[]; keep_region?: number }[];
  // The bump is dug before any block of the house; the hole is left to the floor that goes there.
  assert.deepEqual(calls[0]!.blocks, [{ x: -4, y: 64, z: 0, block_name: "air" }]);
  assert.ok(!calls.flatMap((call) => call.blocks).some((cell) => cell.block_name === "dirt"));
  const house = calls.slice(1);
  const half = house.length / 2;
  assert.equal(house.length % 2, 0);
  const claimCells = [{ x: -1, y: 64, z: 1 }, { x: -1, y: 63, z: 1 }];
  // Every house call names the house's protected region: the runtime keeps the earlier parts by its bounds, so no call lists them.
  const houseRegion = runtime.areas.find((area) => area.owner === "self")!.regionId;
  assert.ok(house.every((call) => call.keep_region === houseRegion), "every house call names the house's region");
  assert.deepEqual(house[0]!.keep, claimCells, "the first part keeps the claim cells");
  assert.deepEqual(house[1]!.keep, claimCells, "the second part keeps the claim cells: the region keeps the first part");
  assert.ok(house.slice(half).every((call) => JSON.stringify(call.keep) === JSON.stringify(claimCells)), "the final check keeps the claim cells");
  assert.deepEqual(house.slice(half).map((call) => call.blocks), house.slice(0, half).map((call) => call.blocks));
});

test("leveling a site gets the best tool it can make for what it digs: stone when it carries cobblestone", async () => {
  const runtime = new FakeRuntime();
  runtime.recipes = { ...GLASS_RECIPES, stone_pickaxe: { makes: 1, needs: [{ item: "cobblestone", count: 3 }, { item: "stick", count: 2 }] } };
  runtime.simulateInventory = true;
  runtime.snapshot = {
    ...runtime.snapshot,
    position: { x: 0.5, y: 64, z: 0.5 },
    // Three cobblestone to spare beyond the house's own 16.
    inventory: [...SMALL_MEDIEVAL, { name: "cobblestone", count: 3 }, { name: "crafting_table", count: 1 }, { name: "oak_log", count: 4 }],
    players: [{ username: "Steve", position: { x: 8, y: 64, z: 1 } }],
  };
  runtime.world.set("-4,64,0", "stone");
  const result = await runStep({ skill: "build", structure: "house", size: "small" }, contextFor(runtime, { requester: "steve", style: "medieval" }));
  assert.equal(result.status, "done", result.status === "failed" ? result.detail : "");
  const crafted = runtime.submitted.filter((call) => call.tool === "craft_item").flatMap((call) => (call.input.items as { item_name: string }[]).map((item) => item.item_name));
  assert.ok(crafted.includes("stone_pickaxe"), crafted.join(", "));
  const firstBuild = runtime.submitted.findIndex((call) => call.tool === "build_structure");
  const pickaxe = runtime.submitted.findIndex((call) => call.tool === "craft_item" && JSON.stringify(call.input).includes("stone_pickaxe"));
  assert.ok(pickaxe >= 0 && pickaxe < firstBuild, "the tool comes before the first dig");
});

test("a site that could not be leveled is leveled again by the next build, before its first part", async () => {
  const runtime = new FakeRuntime();
  runtime.snapshot = {
    ...runtime.snapshot,
    position: { x: 0.5, y: 64, z: 0.5 },
    inventory: [...SMALL_MEDIEVAL, { name: "wooden_shovel", count: 1 }],
    players: [{ username: "Steve", position: { x: 8, y: 64, z: 1 } }],
  };
  runtime.world.set("-4,64,0", "grass_block");
  const building = { unfinished: null };
  const context = contextFor(runtime, { requester: "steve", style: "medieval", building });
  runtime.failNext.build_structure = { error: "[BUILD_STOPPED] A fight interrupted the build." };
  const first = await runStep({ skill: "build", structure: "house", size: "small" }, context);
  assert.equal(first.status, "failed");
  assert.match(first.status === "failed" ? first.detail : "", /^could not prepare the site of a small medieval house: leveling stopped at 1\/1: \[BUILD_STOPPED\]/u);
  assert.deepEqual(building.unfinished, { ...MEDIEVAL_SMALL_RECORD, site: { door: { x: -2, y: 64, z: 0 }, facing: "east" }, part: 0, prepared: false, materials: {}, ...STEVE_IN_OVERWORLD });
  const second = await runStep({ skill: "build", structure: "house", size: "small" }, context);
  assert.equal(second.status, "done");
  assert.deepEqual(builds(runtime)[1]!.blocks, [{ x: -4, y: 64, z: 0, block_name: "air" }], "the site is leveled again first");
});

test("a house at given coordinates has its door there and is built from in front of it, wherever she stood", async () => {
  const runtime = new FakeRuntime();
  runtime.walkOnNavigate = true;
  runtime.snapshot = { ...runtime.snapshot, position: { x: 30.5, y: 64, z: 30.5 }, inventory: SMALL_MEDIEVAL, players: [{ username: "Steve", position: { x: 20, y: 64, z: 10 } }] };
  const building = { unfinished: null };
  const result = await runStep(stepSchema.parse({ skill: "build", x: 20, y: 64, z: 4 }), contextFor(runtime, { requester: "steve", style: "medieval", building }));
  assert.equal(result.status, "done");
  assert.match(result.status === "done" ? result.detail : "", /^built a small medieval house, door at x=20 y=64 z=4 facing south/u);
  // In front of the door (south of it, toward Steve), clear of the house.
  const { keep_items: kept, ...walk } = runtime.submitted.find((call) => call.tool === "navigate")!.input;
  assert.deepEqual(walk, { x: 20, y: 64, z: 6, range: 1 });
  assert.deepEqual([...(kept as string[])].sort(), SMALL_MEDIEVAL.map((stack) => stack.name).sort(), "the walk keeps the house's bill");
});

// T7 (plan 2026-11-29-build-engine-stages-order-registry-a1): the step chooses its facing.
test("a house with a facing is built facing it", async () => {
  const runtime = new FakeRuntime();
  runtime.walkOnNavigate = true;
  runtime.snapshot = { ...runtime.snapshot, position: { x: 30.5, y: 64, z: 30.5 }, inventory: SMALL_MEDIEVAL, players: [{ username: "Steve", position: { x: 40, y: 64, z: 4 } }] };
  const building = { unfinished: null };
  const result = await runStep(stepSchema.parse({ skill: "build", x: 20, y: 64, z: 4, facing: "west" }), contextFor(runtime, { requester: "steve", style: "medieval", building }));
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.match(result.status === "done" ? result.detail : "", /^built a small medieval house, door at x=20 y=64 z=4 facing west/u, "Steve stands east, the step says west: the step wins");
  // The door faces the opposite way of the site (the door looks out of the house), as the house with the site facing east has it.
  const door = builds(runtime).flatMap((call) => call.blocks).find((cell) => cell.block_name === "oak_door" && cell.y === 64);
  assert.equal(door?.facing, "east", "the door cell faces east");
  const { keep_items: _kept, ...walk } = runtime.submitted.find((call) => call.tool === "navigate")!.input;
  assert.deepEqual(walk, { x: 18, y: 64, z: 4, range: 1 }, "the builder starts west of the door, in front of it");
});

test("the repeat of a house refused for blocks keeps its facing", async () => {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: 0.5 }, inventory: [] };
  const result = await runStep(stepSchema.parse({ skill: "build", facing: "west" }), contextFor(runtime, { style: "medieval", building: { unfinished: null } }));
  assert.equal(result.status, "failed");
  const step = stepSchema.parse(JSON.parse(buildStepIn(result.status === "failed" ? result.detail : "") ?? "null"));
  assert.equal(step.skill === "build" ? step.facing : undefined, "west");
});

test("sent to a remote known site that the walk cannot reach, build fails with the site's coordinates, leaves nothing behind, and the next build there is not stuck", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const runtime = new FakeRuntime();
  // The home hint's list step names a known site 250 blocks away (the survey's radius is 256).
  const step = stepSchema.parse({ skill: "build", structure: "house", size: "small", own: true, x: 258, y: 64, z: 5 });
  runtime.snapshot = { ...runtime.snapshot, position: { x: 8.5, y: 64, z: 8.5 }, inventory: SMALL_MEDIEVAL };
  const context = contextFor(runtime, { style: "medieval", building: { unfinished: null } });
  runtime.failNext.navigate = { error: "[NAVIGATION_NO_PATH] no path to 258 64 7" };
  const stranded = await clock.settle(runStep(step, context), 10_000);
  assert.equal(stranded.status, "failed");
  assert.match(stranded.status === "failed" ? stranded.detail : "", /^could not reach the site of a small medieval house at x=258 y=64 z=5: \[NAVIGATION_NO_PATH\] no path to 258 64 7; \{.*\} tries again$/u);
  assert.deepEqual(runtime.submitted.map((call) => call.tool).filter((tool) => tool === "protect_region" || tool === "build_structure"), [], "no area protected and no block placed before the walk");
  // The next build at the same coordinates starts from the same state: the walk is asked again and the house is built.
  runtime.walkOnNavigate = true;
  const again = await clock.settle(runStep(step, context), 10_000);
  assert.equal(again.status, "done", JSON.stringify(again));
  assert.equal(runtime.submitted.filter((call) => call.tool === "navigate").length, 2);
  assert.ok(builds(runtime).length > 0);
});

test("a house's blocks carry their states to build_structure: stairs facing and half, beams along their wall", async () => {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: 0.5 }, inventory: SMALL_MEDIEVAL };
  assert.equal((await runStep({ skill: "build", structure: "house", size: "small" }, contextFor(runtime, { style: "medieval" }))).status, "done");
  const blocks = builds(runtime).flatMap((call) => call.blocks) as { block_name: string; facing?: string; half?: string; axis?: string }[];
  assert.ok(blocks.some((cell) => cell.block_name === "spruce_stairs" && cell.facing !== undefined && cell.half === "bottom"));
  assert.ok(blocks.some((cell) => cell.block_name === "spruce_slab" && cell.half === "bottom"));
  assert.ok(blocks.some((cell) => cell.block_name === "oak_log" && (cell.axis === "x" || cell.axis === "z")));
  assert.ok(blocks.some((cell) => cell.block_name === "oak_log" && cell.axis === "y"));
});

test("a new house over a protected area is refused before anything is protected, naming the nearest clear site", async () => {
  // Live 2026-10-03: told only "choose another zone clear of it", she stepped one block at a time, and each refused
  // start left its site protected for good (16 house boxes, most never built).
  const first = new FakeRuntime();
  first.snapshot = { ...first.snapshot, position: { x: 0.5, y: 64, z: 0.5 }, inventory: SMALL_MEDIEVAL };
  await runStep({ skill: "build", structure: "house", size: "small" }, contextFor(first, { style: "medieval" }));
  const old = { ...first.areas[0]!, regionId: 12, owner: "Ayla" };

  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: 0.5 }, inventory: SMALL_MEDIEVAL };
  runtime.areas = [old];
  const result = await runStep({ skill: "build", structure: "house", size: "small" }, contextFor(runtime, { style: "medieval", self: "Ayla" }));
  assert.equal(result.status, "failed");
  const detail = result.status === "failed" ? result.detail : "";
  assert.match(detail, /^the site of a small medieval house \(door at x=-?\d+ y=64 z=-?\d+\) overlaps protected area #12 "small medieval house" \(yours: leveling would dig it up\); the nearest site clear of them has its door \d+ blocks [a-z-]+ of this one's door, at x=(-?\d+) y=64 z=(-?\d+): build there with those coordinates/u);
  assert.deepEqual(runtime.submitted, [], "nothing protected, nothing dug");
  assert.deepEqual(runtime.areas, [old]);

  // Built where it said: clear of the old house.
  runtime.walkOnNavigate = true;
  const [, x, z] = /at x=(-?\d+) y=64 z=(-?\d+): build there/u.exec(detail)!;
  const there = await runStep({ skill: "build", structure: "house", size: "small", x: Number(x), y: 64, z: Number(z) }, contextFor(runtime, { style: "medieval", self: "Ayla" }));
  assert.equal(there.status, "done", JSON.stringify(there));
});

test("a new house whose site cannot be prepared does not keep its site protected", async () => {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: 0.5 }, inventory: SMALL_MEDIEVAL };
  // A protected area beside the site (not over it) that the leveling's own check does not see: Tom's, added once the
  // house is protected, so preparing the site fails the way a worn-out tool would.
  const building = { unfinished: null as UnfinishedHouse | null };
  const context = contextFor(runtime, { style: "medieval", building });
  const protect = runtime.protectRegion.bind(runtime);
  runtime.protectRegion = async (request) => {
    const outcome = await protect(request);
    if (outcome.status === "succeeded" && !request.label.startsWith("leveling")) runtime.areas.push({ ...outcome.area, regionId: 99, label: "Tom's garden", owner: "Tom" });
    return outcome;
  };
  const result = await runStep({ skill: "build", structure: "house", size: "small" }, context);
  assert.equal(result.status, "failed");
  assert.match(result.status === "failed" ? result.detail : "", /^could not prepare the site of a small medieval house.*that unfinished house is given up/u);
  assert.deepEqual(runtime.areas.map((area) => area.label), ["Tom's garden"], "the house's own box released");
  // Live 2026-10-07: an unfinished house over another protected area was offered again and again.
  assert.equal(building.unfinished, null);
});

// Plan 2026-11-29-build-engine-stages-order-registry-a3 T19: the wall texts of the build step (build-house.ts :78 and :309).
const WALL_STEP = stepSchema.parse({ skill: "build", structure: "wall", template: "stone-wall", x: 10, y: 64, z: 3, facing: "east" });

test("a wall short of its blocks, with an unfinished house elsewhere, says this would be a new wall here", async () => {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, inventory: [] };
  const house: UnfinishedHouse = { kind: "small medieval house", template: "medieval-small", structure: "house", site: { door: { x: 0, y: 64, z: 2 }, facing: "north" }, part: 1, prepared: true, materials: {}, owner: "Ayla", dimension: "minecraft:overworld" };
  const building: { unfinished: UnfinishedHouse | null } = { unfinished: house };
  const result = await runStep(WALL_STEP, contextFor(runtime, { building, requester: "Steve" }));
  assert.equal(result.status, "failed", JSON.stringify(result));
  const detail = result.status === "failed" ? result.detail : "";
  assert.match(detail, /; this would be a new wall here: your unfinished small medieval house for Ayla is /u, detail);
  assert.match(detail, /a new wall here leaves it untracked/u, detail);
});

test("a new wall whose site cannot be prepared is given up in a wall's words, and its record is forgotten", async () => {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "cobblestone", count: 41 }] };
  // Tom's garden is protected over the wall's site once the wall's own area is: preparing the site then fails as an overlap.
  const protect = runtime.protectRegion.bind(runtime);
  runtime.protectRegion = async (request) => {
    const outcome = await protect(request);
    if (outcome.status === "succeeded" && !request.label.startsWith("leveling")) runtime.areas.push({ ...outcome.area, regionId: 99, label: "Tom's garden", owner: "Tom" });
    return outcome;
  };
  const building: { unfinished: UnfinishedHouse | null } = { unfinished: null };
  const result = await runStep(WALL_STEP, contextFor(runtime, { building }));
  assert.equal(result.status, "failed", JSON.stringify(result));
  assert.match(result.status === "failed" ? result.detail : "", /^could not prepare the site of a stone wall.*that unfinished wall is given up/u);
  assert.equal(building.unfinished, null);
});

test("a house built with other blocks sends them, checks the shortfall of that bill and remembers the materials", async () => {
  const places: KnownPlace[] = [];
  const runtime = new FakeRuntime();
  runtime.snapshot = {
    ...runtime.snapshot,
    position: { x: 0.5, y: 64, z: 0.5 },
    inventory: [...SMALL_MEDIEVAL.filter((stack) => !["oak_planks", "spruce_stairs", "spruce_slab"].includes(stack.name)), { name: "oak_planks", count: 36 }, { name: "dirt", count: 200 }],
  };
  const materials = { roof: "dirt", window: "air" } as const;
  const result = await runStep({ skill: "build", structure: "house", size: "small", materials }, contextFor(runtime, { style: "medieval", remember: (place) => places.push(place) }));
  assert.equal(result.status, "done", JSON.stringify(result));
  const blocks = builds(runtime).flatMap((call) => call.blocks.map((cell) => cell.block_name));
  assert.ok(blocks.includes("dirt") && !blocks.includes("spruce_stairs") && !blocks.includes("spruce_slab") && !blocks.includes("glass_pane"));
  assert.deepEqual(places[0]!.house, { size: "small", style: "medieval", door: { x: 0, y: 64, z: 2 }, facing: "north", materials, dimension: "minecraft:overworld" });
});

test("a house ordered for yourself is your own house: remembered as own, with no asker to face or name", async () => {
  const places: KnownPlace[] = [];
  const runtime = new FakeRuntime();
  runtime.snapshot = {
    ...runtime.snapshot,
    position: { x: 0.5, y: 64, z: 0.5 },
    inventory: SMALL_MEDIEVAL,
    players: [{ username: "Steve", position: { x: 8, y: 64, z: 1 } }],
  };
  const result = await runStep({ skill: "build", structure: "house", size: "small", own: true }, contextFor(runtime, { requester: "steve", style: "medieval", remember: (place) => places.push(place) }));
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.equal(places[0]!.name, "the small medieval house you built");
  assert.equal(places[0]!.own, true);
  // Nobody to face: the site is chosen as for a goal of her own (door facing north), not toward Steve (east).
  assert.equal(places[0]!.house?.facing, "north");
});

test('{"skill":"build","own":true} parses and is described as for yourself', () => {
  const step = stepSchema.parse({ skill: "build", own: true });
  assert.deepEqual(step, { skill: "build", structure: "house", own: true });
  assert.match(describeStep(step), /^build a small house for yourself$/u);
  assert.doesNotMatch(describeStep(stepSchema.parse({ skill: "build" })), /yourself/u);
});

// Its usage line: actions.test.ts "the build line lists the own family's house ids...".
test("build accepts ignore_claims, a boolean, absent by default", () => {
  assert.equal("ignore_claims" in stepSchema.parse({ skill: "build" }), false);
  assert.equal((stepSchema.parse({ skill: "build", ignore_claims: true }) as { ignore_claims?: boolean }).ignore_claims, true);
  assert.equal(stepSchema.safeParse({ skill: "build", ignore_claims: "yes" }).success, false);
});

test("materials the game refuses are named before anything is protected or sent", async () => {
  const runtime = new FakeRuntime();
  runtime.notBlocks = new Set(["stone_blok"]);
  runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "dirt", count: 300 }] };
  const result = await runStep({ skill: "build", structure: "house", size: "small", materials: { wall: "stone_blok", roof: "oak_stairs", door: "dirt" } }, contextFor(runtime, { style: "medieval" }));
  assert.equal(result.status, "failed");
  const detail = result.status === "failed" ? result.detail : "";
  assert.match(detail, /wall: stone_blok is no block id \(this house uses oak_planks\)/u);
  assert.match(detail, /roof: oak_stairs is not a full block \(this house uses spruce_planks\)/u);
  assert.match(detail, /door: dirt is not a door \(this house uses oak_door\)/u);
  assert.equal(runtime.submitted.length, 0);
});

test("improving without a temporary house, or a role that is not temporary, is refused before anything is sent", async () => {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, inventory: SMALL_MEDIEVAL };
  const none = await runStep({ skill: "improve_house" }, contextFor(runtime, { style: "medieval", ownHouse: () => null }));
  assert.deepEqual(none, { status: "failed", detail: "you have no temporary house of your own to improve" });
  const trim = await runStep({ skill: "improve_house", roles: ["pillar", "trim"] }, contextFor(runtime, { style: "medieval", ownHouse: () => TEMPORARY_HOUSE }));
  assert.deepEqual(trim, { status: "failed", detail: "your house is not temporary in pillar, trim: its temporary parts are wall, roof" });
  assert.equal(runtime.submitted.length, 0);
});

test("improving a house not carried the blocks for names only what is missing", async () => {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "oak_planks", count: 10 }] };
  const result = await runStep({ skill: "improve_house", roles: ["wall"] }, contextFor(runtime, { style: "medieval", ownHouse: () => TEMPORARY_HOUSE }));
  assert.equal(result.status, "failed");
  assert.match(result.status === "failed" ? result.detail : "", /^missing \d+ oak_planks to improve your small medieval house \(the rest is carried\): fetch exactly the missing items with get_items, then improve again$/u);
  assert.equal(runtime.submitted.length, 0);
});

test("a house whose region the runtime refuses is kept, and its next build names the region protected again (plan 2026-11-29-build-scale T3 next action)", async () => {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: 0.5 }, inventory: SMALL_MEDIEVAL };
  const building = { unfinished: null as UnfinishedHouse | null };
  runtime.failNext.build_structure = { error: "[BUILD_KEEP_REGION] There is no protected region #1 of this bot in this dimension; protect the site first or leave keep_region out." };
  const first = await runStep({ skill: "build", structure: "house", size: "small" }, contextFor(runtime, { style: "medieval", building }));
  assert.equal(first.status, "failed");
  assert.match(first.status === "failed" ? first.detail : "", /\[BUILD_KEEP_REGION\]/u);
  assert.ok(building.unfinished !== null, "the house is kept to be resumed");
  runtime.submitted.length = 0;
  const second = await runStep({ skill: "build", structure: "house", size: "small" }, contextFor(runtime, { style: "medieval", building }));
  assert.equal(second.status, "done", second.status === "failed" ? second.detail : "");
  // The house box, not the home plot that holds it (level 6 reserves the plot first).
  const region = runtime.areas.find((area) => area.owner === "self" && area.plot === undefined)!.regionId;
  const calls = builds(runtime) as { keep_region?: number }[];
  assert.ok(calls.length > 0 && calls.every((call) => call.keep_region === region), "every call of the next build names the region protected again");
  assert.equal(building.unfinished, null);
});

test("improving the walls sends the style's blocks for them, remembers the roof as still temporary, then the roof finishes it", async () => {
  const places: KnownPlace[] = [];
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: 0.5 }, inventory: SMALL_MEDIEVAL };
  let house: KnownPlace = TEMPORARY_HOUSE;
  const context = contextFor(runtime, { style: "medieval", ownHouse: () => house, remember: (place) => { places.push(place); house = place; } });
  const walls = await runStep({ skill: "improve_house", roles: ["wall"] }, context);
  assert.deepEqual(walls, { status: "done", detail: "improved your small medieval house: wall now oak_planks; still temporary: roof dirt" });
  const sent = builds(runtime).flatMap((call) => call.blocks.map((cell) => cell.block_name));
  assert.ok(sent.includes("oak_planks") && sent.includes("dirt") && !sent.includes("spruce_stairs"), "the roof is still dirt");
  const wallsRegion = runtime.areas.find((area) => area.owner === "self")!.regionId;
  assert.ok((builds(runtime) as { keep_region?: number }[]).every((call) => call.keep_region === wallsRegion), "every improve call names the region improve_house protected");
  assert.deepEqual(places.at(-1)!.house?.materials, { roof: "dirt" });
  assert.equal(places.at(-1)!.name, TEMPORARY_HOUSE.name);
  runtime.submitted.length = 0;
  const roof = await runStep({ skill: "improve_house" }, context);
  assert.equal(roof.status, "done", JSON.stringify(roof));
  const roofBlocks = builds(runtime).flatMap((call) => call.blocks.map((cell) => cell.block_name));
  assert.ok(roofBlocks.includes("spruce_stairs") && roofBlocks.includes("spruce_slab"), "the style's variants come back");
  assert.deepEqual(places.at(-1)!.house?.materials, {});
  assert.deepEqual(roof, { status: "done", detail: "improved your small medieval house: roof now spruce_planks" });
});

test("resuming a house after a restart is not refused over her own earlier box: the runtime's regions are read, not what this session learnt", async () => {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: 0.5 }, inventory: SMALL_MEDIEVAL };
  const building: { unfinished: UnfinishedHouse | null } = { unfinished: null };
  runtime.failNext.build_structure = { error: "[BUILD_INCOMPLETE] 1 cell still wrong" };
  await runStep({ skill: "build", structure: "house", size: "small" }, { ...contextFor(runtime, { style: "medieval", building }), self: "self" });
  const house = building.unfinished!;
  // After the restart: the site is still to be leveled, and an older box of hers (a slightly different one) is in the runtime.
  runtime.areas.push({ regionId: 99, owner: "Self", label: house.kind, min: { x: house.site.door.x - 4, y: 60, z: house.site.door.z - 4 }, max: { x: house.site.door.x + 4, y: 80, z: house.site.door.z + 4 } });
  const restarted = { unfinished: { ...house, part: 0, prepared: false } };
  runtime.snapshot = { ...runtime.snapshot, inventory: SMALL_MEDIEVAL };
  const result = await runStep({ skill: "build", structure: "house", size: "small" }, { ...contextFor(runtime, { style: "medieval", building: restarted }), self: "self" });
  assert.equal(result.status, "done", result.status === "failed" ? result.detail : "");
});

test("an unfinished house whose site another bot's area now overlaps is given up at leveling (plan 2026-11-25-sign-claims-a3 T14)", async () => {
  // Live 2026-11-26 (Ayla 127-139, Bruno 380-392): the runtime's leveling refusal kept the house, and it was resumed again and again.
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: 0.5 }, inventory: SMALL_MEDIEVAL };
  const building: { unfinished: UnfinishedHouse | null } = { unfinished: null };
  runtime.failNext.build_structure = { error: "[BUILD_INCOMPLETE] 1 cell still wrong" };
  await runStep({ skill: "build", structure: "house", size: "small" }, contextFor(runtime, { style: "medieval", building, self: "Bruno" }));
  const house = building.unfinished!;
  runtime.areas = [];
  runtime.peers = [{ regionId: -1, holder: "Ayla", owner: "Ayla", label: "small rustic house", min: { x: house.site.door.x - 2, y: 60, z: house.site.door.z - 2 }, max: { x: house.site.door.x + 2, y: 80, z: house.site.door.z + 2 } }];
  const restarted = { unfinished: { ...house, part: 0, prepared: false } };
  const result = await runStep({ skill: "build", structure: "house", size: "small" }, contextFor(runtime, { style: "medieval", building: restarted, self: "Bruno" }));
  const detail = result.status === "failed" ? result.detail : "";
  assert.match(detail, /overlaps protected area "small rustic house" of another bot \(held by Ayla, owner Ayla\)/u);
  assert.match(detail, /that unfinished house is given up/u);
  assert.equal(restarted.unfinished, null, "the next build picks a new site (new-site.test.ts: a site inside another bot's area names the nearest clear one)");
});

test("the house's materials are not scaffolding while it is built, and the list is put back after, also when the build stops", async () => {
  const scaffold = ["dirt", "cobblestone", "oak_planks"];
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: 0.5 }, inventory: SMALL_MEDIEVAL, policy: { revision: "r1", digStraightDown: false, scaffoldBlocks: scaffold } };
  runtime.placesBuiltBlocks();
  const done = await runStep({ skill: "build", structure: "house", size: "small" }, contextFor(runtime, { style: "medieval", building: { unfinished: null } }));
  assert.equal(done.status, "done", JSON.stringify(done));
  // The bill is off the list while the parts that place it stand: part 1 places the cobblestone and the door's floor, so after it the carried
  // cobblestone is spare and back on the list; the oak planks stay off until part 6, their last part, stands; the list is put back after.
  assert.deepEqual(runtime.scaffoldSettings[0], ["dirt"]);
  assert.deepEqual(runtime.scaffoldSettings[1], ["dirt", "cobblestone"]);
  assert.deepEqual(runtime.scaffoldSettings.at(-1), scaffold);

  const broken = new FakeRuntime();
  broken.snapshot = { ...broken.snapshot, position: { x: 0.5, y: 64, z: 0.5 }, inventory: SMALL_MEDIEVAL, policy: { revision: "r1", digStraightDown: false, scaffoldBlocks: scaffold } };
  broken.failNext.build_structure = { error: "[BUILD_INCOMPLETE] 1 cell still wrong" };
  const failed = await runStep({ skill: "build", structure: "house", size: "small" }, contextFor(broken, { style: "medieval", building: { unfinished: null } }));
  assert.equal(failed.status, "failed");
  assert.deepEqual(broken.scaffoldSettings, [["dirt"], scaffold]);
});

/**
 * What Ayla carried at her first stop (2026-12-22 06:04:06Z, the journal of joint live run 5): parts 1 to 5 stood, her
 * dirt had gone into the site's leveling, and of the blocks the list names she carried 16 cobblestone alone.
 */
const AYLA_AT_THE_STOP = Object.entries({
  wooden_pickaxe: 1, wooden_hoe: 1, furnace: 1, stick: 3, stone_pickaxe: 1, iron_ingot: 5, raw_copper: 10, spruce_planks: 2, gold_ingot: 3, iron_pickaxe: 1, cooked_chicken: 4, feather: 3,
  iron_sword: 1, oak_sign: 2, birch_planks: 1, bucket: 1, spruce_slab: 7, diorite: 10, sand: 1, gravel: 2, coal: 1, birch_sapling: 2, oak_door: 1, cobblestone: 16, spruce_stairs: 16,
  stone_axe: 1, andesite: 1, crafting_table: 1, raw_gold: 1, oak_planks: 1, diamond_pickaxe: 1,
}).map(([name, count]) => ({ name, count }));

test("Ayla's case: her small medieval house with parts 1 to 7 standing and what she carried is sent part 8 with her cobblestone on the list, and is built to the end", async () => {
  const door = { x: -532, y: 73, z: 176 };
  const site = { door, facing: "north" as const };
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, position: { x: -531.5, y: 73, z: 178.5 }, inventory: AYLA_AT_THE_STOP, policy: { revision: "r1", digStraightDown: false, scaffoldBlocks: DEFAULT_SCAFFOLD_BLOCKS } };
  const { batches } = planTemplate(templateFor("medieval-small")!, site);
  const key = (cell: { x: number; y: number; z: number }) => `${cell.x},${cell.y},${cell.z}`;
  const later = new Set(batches.slice(7).flat().map(key));
  for (const cell of batches.slice(0, 7).flat()) if (!later.has(key(cell))) runtime.world.set(key(cell), cell.block);
  // One of part 8's two oak planks stood too: she carried the other one.
  const plank = batches[7]!.find((cell) => cell.block === "oak_planks")!;
  runtime.world.set(key(plank), plank.block);
  runtime.placesBuiltBlocks();
  const place = runtime.succeedEffects.build_structure!;
  const sent: { readonly part: string; readonly scaffold: readonly string[] }[] = [];
  let part = "";
  runtime.succeedEffects.build_structure = (input) => {
    sent.push({ part, scaffold: runtime.snapshot.policy?.scaffoldBlocks ?? [] });
    place(input);
  };
  const building: { unfinished: UnfinishedHouse | null } = { unfinished: { kind: "small medieval house", site, part: 7, prepared: true } };
  const result = await runStep({ skill: "build", structure: "house", size: "small", own: true, ...door }, contextFor(runtime, { style: "medieval", building, progress: (fact) => { part = fact; } }));
  assert.equal(result.status, "done", JSON.stringify(result));
  const listedAt = (label: string) => {
    const found = sent.find((send) => send.part.endsWith(label));
    assert.ok(found !== undefined, `precondition: ${label} is sent`);
    return found.scaffold;
  };
  // A resumed house goes on at the first part of the stage that was cut (main's stages: part 7 opens the roof), so part 1,
  // whose check level 6 sent with cobblestone off the list (16 carried, 16 to place), is no longer sent.
  // The stages of the house: floor parts 1-3 (the side walls' is the second, the door's the third), walls 4-6, roof 7-9, finish 10: the resume opens the roof at part 7.
  assert.ok(sent.every((send) => !/part [1-6]\/10$/u.test(send.part)), "no part of a stage that stands is sent again");
  // The floor (parts 1 to 3, with the cobblestone and the door) stands: no later part places cobblestone, so the 16 carried are spare.
  assert.deepEqual(listedAt("part 7/10"), DEFAULT_SCAFFOLD_BLOCKS, "the first part sent is sent with the whole list: no cobblestone is still to place, the 16 carried are spare");
  assert.deepEqual(listedAt("part 8/10"), DEFAULT_SCAFFOLD_BLOCKS, "part 8 is sent with the whole list: no cobblestone is still to place");
  assert.deepEqual(runtime.snapshot.policy?.scaffoldBlocks, DEFAULT_SCAFFOLD_BLOCKS);
  assert.equal(runtime.snapshot.inventory.find((stack) => stack.name === "cobblestone")?.count, 16, "the floor's cobblestone is placed by parts 1 to 3, which stood: all 16 carried stay");
  assert.equal(building.unfinished, null);
});

test("a house stopped at part 8 with too few spare blocks to climb with names the fetch, and the build after the fetch finishes it with the list as it was", async () => {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: 0.5 }, inventory: SMALL_MEDIEVAL, policy: { revision: "r1", digStraightDown: false, scaffoldBlocks: ["dirt", "cobblestone"] } };
  runtime.placesBuiltBlocks();
  const building: { unfinished: UnfinishedHouse | null } = { unfinished: null };
  // Part 8 is stopped as long as no block of the list in force is carried: without the fetch it stops again.
  const progress = (fact: string) => {
    const listed = runtime.snapshot.policy?.scaffoldBlocks ?? [];
    if (fact.endsWith("part 8/10") && !runtime.snapshot.inventory.some((stack) => listed.includes(stack.name))) {
      runtime.failNext.build_structure = { error: "[BUILD_INCOMPLETE] 12 cells still wrong", result: { structure: { placed: 0, dug: 0, left: [{ reason: "nothing_to_place_against", count: 12, named: [] }], missing: [] } } };
    }
  };
  const context = contextFor(runtime, { style: "medieval", building, progress });
  const stopped = await runStep({ skill: "build", structure: "house", size: "small" }, context);
  assert.equal(stopped.status, "failed", JSON.stringify(stopped));
  assert.match(stopped.detail, /stopped at stage 3 of 4 \(roof\).*; you carry too few spare blocks to climb with: get_items 12 dirt; \{"skill":"build".*\} resumes it$/u);
  runtime.addItem("dirt", 12);
  const done = await runStep({ skill: "build", structure: "house", size: "small" }, context);
  assert.equal(done.status, "done", JSON.stringify(done));
  assert.deepEqual(runtime.snapshot.policy?.scaffoldBlocks, ["dirt", "cobblestone"], "the list is the one the build started with");
  assert.equal(building.unfinished, null);
});

test("improve_house holds its bill's blocks off the list while its parts place them, gives them back after, and ends with the list it started with (plan 2026-12-22-house-climb-and-bill Task 2)", async () => {
  const scaffold = ["dirt", "oak_planks"];
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, inventory: [...SMALL_MEDIEVAL, { name: "oak_sign", count: 1 }], policy: { revision: "r1", digStraightDown: false, scaffoldBlocks: scaffold } };
  // The list in force at each send: the list put back at the end equals the released one, so only a send shows the release.
  runtime.placesBuiltBlocks();
  const place = runtime.succeedEffects.build_structure!;
  const listed = new Map<string, readonly string[]>();
  let part = "";
  runtime.succeedEffects.build_structure = (input) => {
    listed.set(part, runtime.snapshot.policy?.scaffoldBlocks ?? []);
    place(input);
  };
  const improved = await runStep({ skill: "improve_house" }, improveHomeContext(runtime, { progress: (fact) => { part = fact.split(", ").at(-1)!; } }));
  assert.equal(improved.status, "done", JSON.stringify(improved));
  assert.deepEqual(listed.get("part 8/10"), ["dirt"], "part 8, the last to place oak planks, is sent with them off the list");
  assert.deepEqual(listed.get("part 9/10"), scaffold,"the oak planks are back on the list once part 8 stands");
  assert.deepEqual(runtime.snapshot.policy?.scaffoldBlocks, scaffold, "the list is the one it started with");
});

test("the nearest clear site is named at the walking level of its column, not at the refused site's height", async () => {
  // Live 2026-10-11: a door suggested at y=70 over ground at y=66; the `go to` there failed NAVIGATION_TARGET_UNSUPPORTED.
  const first = new FakeRuntime();
  first.snapshot = { ...first.snapshot, position: { x: 0.5, y: 64, z: 0.5 }, inventory: SMALL_MEDIEVAL };
  await runStep({ skill: "build", structure: "house", size: "small" }, contextFor(first, { style: "medieval" }));
  const old = { ...first.areas[0]!, regionId: 12, owner: "Ayla" };

  const ask = async (lower: { x: number; z: number } | null) => {
    const runtime = new FakeRuntime();
    runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: 0.5 }, inventory: SMALL_MEDIEVAL };
    runtime.areas = [old];
    if (lower !== null) for (let y = 61; y <= 63; y += 1) runtime.world.set(`${lower.x},${y},${lower.z}`, "air");
    const result = await runStep({ skill: "build", structure: "house", size: "small" }, contextFor(runtime, { style: "medieval", self: "Ayla" }));
    return result.status === "failed" ? result.detail : "";
  };
  const flat = /at x=(-?\d+) y=(-?\d+) z=(-?\d+): build there/u.exec(await ask(null))!;
  assert.equal(flat[2], "64");
  const lowered = /at x=(-?\d+) y=(-?\d+) z=(-?\d+): build there/u.exec(await ask({ x: Number(flat[1]), z: Number(flat[3]) }))!;
  assert.deepEqual([lowered[1], lowered[2], lowered[3]], [flat[1], "61", flat[3]], "the column's ground is 4 lower: the door stands on it");
});

/** A runtime carrying `inventory` and a sign. */
function runtimeCarrying(inventory: readonly { name: string; count: number }[]): FakeRuntime {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: 0.5 }, inventory: [...inventory, { name: "oak_sign", count: 1 }] };
  return runtime;
}

// Notes a brain saved before plan 2026-12-24-small-homes Task 7, from a `build` whose materials were a list of blocks
// (`["oak_planks"]`, stopped in the walls; `["cobblestone"]`, finished): the structural roles are plain full blocks.
const SAVED_LIST_NOTE = 'brain memory: unfinished_house {"kind":"unfinished_house","house":{"kind":"small rustic house","template":"rustic-small","family":"europe","site":{"door":{"x":0,"y":64,"z":2},"facing":"north"},"part":2,"prepared":true,"materials":{"window":"air","foundation":"oak_planks","pillar":"oak_planks","trim":"oak_planks"},"plainRoles":["foundation","floor","wall","pillar","trim","roof"],"owner":"Ayla","dimension":"minecraft:overworld","stage":1,"stages":4,"stageName":"walls"}}';
const LIST_HOUSE: KnownPlace = {
  name: "the small medieval house you built", detail: "door 0 64 2 facing north; stand on its roof at 0 70 4", own: true,
  house: { size: "small", style: "medieval", door: { x: 0, y: 64, z: 2 }, facing: "north", materials: { window: "air", roof: "cobblestone", wall: "cobblestone", pillar: "cobblestone", trim: "cobblestone", floor: "cobblestone" }, plainRoles: STRUCTURAL_ROLES, owner: "Ayla", dimension: "minecraft:overworld" },
};

/**
 * The saved list note, and in `runtime`'s world what stood when it was saved: the floor and the walls' first part, no door
 * (it was hung last then). Its `part` is moved to the walls, past the door's stage: its own number, counted in the parts of
 * that time, is still in the floor's stage of today's plan, where the resume would have no stage to go back to.
 */
function savedListHouse(runtime: FakeRuntime) {
  runtime.placesBuiltBlocks();
  const recalled = recall([SAVED_LIST_NOTE], { places: 0, lately: 0, farms: 0, times: 0 }).unfinished!;
  const plan = planTemplate(templateFor(recalled.template!)!, recalled.site, recalled.materials, recalled.shapes, recalled.plainRoles);
  const stood = [...plan.batches[0]!, ...plan.batches[plan.stages[1]!.first]!];
  for (const cell of stood) runtime.world.set(`${cell.x},${cell.y},${cell.z}`, cell.block);
  return { note: { ...recalled, part: plan.stages[1]!.first }, plan, stood };
}

test("an unfinished house a list of blocks made before is resumed from its saved note in plain full blocks, keeps them in its note when stopped again, and is finished still temporary", async () => {
  const runtime = runtimeCarrying([{ name: "oak_planks", count: 200 }, { name: "oak_door", count: 1 }]);
  const { note, plan, stood } = savedListHouse(runtime);
  const building: { unfinished: UnfinishedHouse | null } = { unfinished: note };
  const places: KnownPlace[] = [];
  const context = contextFor(runtime, { style: "rustic", self: "Ayla", building, remember: (next) => places.push(next) });
  const submit = runtime.submit.bind(runtime);
  let sends = 0;
  runtime.submit = async (tool, input, ...rest) => {
    if (tool === "build_structure" && ++sends === 2) runtime.failNext.build_structure = { error: "[BUILD_INCOMPLETE] 1 cell still wrong" };
    return submit(tool, input, ...rest);
  };
  const stopped = await runStep({ skill: "build", structure: "house", size: "small" }, context);
  assert.match(detailOf(stopped), /stopped at stage 1 of 4 \(floor\)/u);
  assert.deepEqual(building.unfinished?.plainRoles, STRUCTURAL_ROLES, "the note of the second stop");
  const result = await runStep({ skill: "build", structure: "house", size: "small" }, context);
  assert.equal(result.status, "done", JSON.stringify(result));
  // No door stands, so the resume goes back from the walls, where the note is, to the door's stage (the floor's); only
  // what does not stand is taken from the bag.
  const cellsOf = (cells: readonly { x: number; y: number; z: number }[]) => cells.map((cell) => `${cell.x},${cell.y},${cell.z}`);
  assert.deepEqual(cellsOf(builds(runtime)[0]!.blocks), cellsOf(plan.batches[0]!), "the resume goes on at the door's stage");
  const standing = new Set(cellsOf(stood));
  const toPlace = plan.cells.filter((cell) => cell.block === "oak_planks" && !standing.has(`${cell.x},${cell.y},${cell.z}`)).length;
  assert.equal(runtime.snapshot.inventory.find((stack) => stack.name === "oak_planks")?.count, 200 - toPlace, "what stood is not placed again");
  const names = new Set(builds(runtime).flatMap((call) => call.blocks.map((cell) => cell.block_name)));
  assert.deepEqual([...names].sort(), ["air", "oak_door", "oak_planks"], "no stairs, slabs or logs on the way");
  assert.equal(building.unfinished, null);
  assert.deepEqual(places.at(-1)?.house?.plainRoles, STRUCTURAL_ROLES, "the finished house is still told apart as temporary");
});

test("that old note resumed with no door carried asks for its style's door at the floor's stage before anything is sent, then finishes", async () => {
  const runtime = runtimeCarrying([{ name: "oak_planks", count: 200 }]);
  const { note } = savedListHouse(runtime);
  const building: { unfinished: UnfinishedHouse | null } = { unfinished: note };
  const context = contextFor(runtime, { style: "rustic", self: "Ayla", building });
  const step = { skill: "build", structure: "house", size: "small" } as const;
  const door = templateFor(note.template!)!.palette.door!;
  const refused = await runStep(step, context);
  assert.match(detailOf(refused), new RegExp(`^missing 1 ${door} for stage 1 of 4 \\(floor\\)`, "u"));
  assert.equal(builds(runtime).length, 0, "nothing is sent before the door is carried");
  runtime.addItem(door, 1);
  const done = await runStep(step, context);
  assert.equal(done.status, "done", JSON.stringify(done));
  assert.equal(runtime.world.get(`${note.site.door.x},${note.site.door.y},${note.site.door.z}`), door);
  assert.equal(building.unfinished, null);
});

test("improve_house swaps a house a list of blocks made before for the style's blocks, stairs and logs", async () => {
  const runtime = runtimeCarrying(SMALL_MEDIEVAL);
  const places: KnownPlace[] = [LIST_HOUSE];
  const context = contextFor(runtime, { style: "medieval", self: "Ayla", ownHouse: () => places.at(-1) ?? null, remember: (next) => places.push(next) });
  const improved = await runStep({ skill: "improve_house" }, context);
  assert.equal(improved.status, "done", JSON.stringify(improved));
  const swapped = builds(runtime).flatMap((call) => call.blocks.map((cell) => cell.block_name));
  assert.ok(swapped.includes("spruce_stairs") && swapped.includes("oak_log") && swapped.includes("glass_pane"), swapped.join(","));
  assert.deepEqual(places.at(-1)?.house?.materials, {});
  assert.deepEqual(places.at(-1)?.house?.plainRoles ?? [], []);
});

/** The starter step a refusal offers when no own home stands (spec 2026-12-24-small-homes D6): the starter of the persona's style family. */
const STARTER_LEAD = "; or now, a small home from the blocks you carry: ";
const starterStep = (id: string) => JSON.stringify({ skill: "build", template: id, own: true });
/**
 * The refusal of the first stage of an own house of `style` (the build is staged: only what stage 1, the floor, takes is asked for)
 * with `missing` lacking, the step to repeat at `where` (its door, `x y z`); the starter step comes after it when offered.
 */
const stageOneRefusal = (missing: string, style = "medieval", where = { x: 0, y: 64, z: 2 }) =>
  `missing ${missing} for stage 1 of 4 (floor) of a small ${style} house (the rest is carried): fetch exactly the missing items with get_items, then ${JSON.stringify({ skill: "build", template: `${style}-small`, ...where, own: true })} again; or build that stage from blocks you carry with "materials", or choose another house`;

const failedDetail = (result: Awaited<ReturnType<typeof runStep>>) => (result.status === "failed" ? result.detail : `not failed: ${JSON.stringify(result)}`);
const OWN_SMALL = { skill: "build", structure: "house", size: "small", own: true } as const;
const AYLA = { self: "Ayla" };

/** A runtime carrying `count` dirt and nothing else: no block of the starter's palette, so the starter's fill is what the count covers. */
function dirtRuntime(count: number): FakeRuntime {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: 0.5 }, inventory: [{ name: "dirt", count }] };
  return runtime;
}

test("a refused own house with no own home ends with the starter step of the medieval family's starter, the blocks carried covering it", async () => {
  const runtime = dirtRuntime(30);
  const refused = await runStep(OWN_SMALL, contextFor(runtime, { style: "medieval", ...AYLA }));
  // The persona's style is medieval, its family europe, so the starter offered is small-home-europe (starterFor, by family).
  assert.equal(failedDetail(refused), `${stageOneRefusal("16 cobblestone, 11 oak_planks, 1 oak_door")}${STARTER_LEAD}${starterStep("small-home-europe")}`);
  assert.equal(runtime.submitted.length, 0, "nothing is placed");
  // The refusal's bill still names the house's own first stage, the starter step is only added to it.
  assert.ok(refused.status === "failed" && refused.bill?.some(({ item }) => item === "oak_door"), `the bill lists the door: ${JSON.stringify(refused)}`);
});

test("the starter step is not added when an own home already stands (her temporary house, or a home record), or when the blocks carried leave the starter short", async () => {
  const plain = stageOneRefusal("16 cobblestone, 11 oak_planks, 1 oak_door");
  // An own home stands (her temporary house): the step to build a small home is not offered.
  const withHome = failedDetail(await runStep(OWN_SMALL, contextFor(dirtRuntime(30), { style: "medieval", ...AYLA, ownHouses: () => [TEMPORARY_HOUSE] })));
  assert.equal(withHome, plain);
  // A home record stands (no temporary house listed): the same.
  const homeRecord: HomeRecord = { name: "your home", door: { x: 40, y: 64, z: 40 }, facing: "north", dimension: "overworld", min: { x: 38, y: 63, z: 38 }, max: { x: 42, y: 68, z: 42 }, house: TEMPORARY_HOUSE.house! };
  const withRecord = failedDetail(await runStep(OWN_SMALL, contextFor(dirtRuntime(30), { style: "medieval", ...AYLA, home: () => homeRecord })));
  assert.equal(withRecord, plain);
  // 25 dirt is one block short of the starter's 26: the step would only be refused again; 26 covers it.
  const short = failedDetail(await runStep(OWN_SMALL, contextFor(dirtRuntime(25), { style: "medieval", ...AYLA })));
  assert.equal(short, plain);
  const exact = failedDetail(await runStep(OWN_SMALL, contextFor(dirtRuntime(26), { style: "medieval", ...AYLA })));
  assert.ok(exact.includes(STARTER_LEAD), `26 dirt covers the starter: ${exact}`);
});

test("a refusal of a wall never offers the starter step: a wall is no house", async () => {
  const wall = failedDetail(await runStep({ skill: "build", structure: "wall", template: "stone-wall" }, contextFor(dirtRuntime(30), { style: "medieval", ...AYLA })));
  assert.ok(wall.startsWith("missing ") && !wall.includes(STARTER_LEAD), wall);
});

test("a failed read of the block kinds or of the item families never blocks the refusal: it stands without the starter step", async () => {
  const kindless = dirtRuntime(30);
  kindless.blockKinds = async () => { throw new Error("the block kinds are unreachable"); };
  const refusal = failedDetail(await runStep(OWN_SMALL, contextFor(kindless, { style: "medieval", ...AYLA })));
  assert.equal(refusal, stageOneRefusal("16 cobblestone, 11 oak_planks, 1 oak_door"));
  const familyless = dirtRuntime(30);
  familyless.itemFamily = async () => { throw new Error("the item registry is unreachable"); };
  const noFamily = failedDetail(await runStep(OWN_SMALL, contextFor(familyless, { style: "medieval", ...AYLA })));
  assert.equal(noFamily, stageOneRefusal("16 cobblestone, 11 oak_planks, 1 oak_door"));
});

test("a body that goes down while the starter's blocks are read ends the step with BodyDown, it is not read as a missing offer", async () => {
  const down = dirtRuntime(30);
  down.blockKinds = async () => { throw new BodyDown(null, new Error("[RUNTIME_UNRESPONSIVE] gone")); };
  await assert.rejects(runStep(OWN_SMALL, contextFor(down, { style: "medieval", ...AYLA })), BodyDown);
});

test("a refusal of a house a player ordered offers no starter step: the house is theirs, not one of the bot's own", async () => {
  const ordered = failedDetail(await runStep({ skill: "build", structure: "house", size: "small" }, contextFor(dirtRuntime(30), { style: "medieval", ...AYLA, requester: "steve" })));
  assert.ok(ordered.startsWith("missing 16 cobblestone, 11 oak_planks, 1 oak_door for stage 1 of 4 (floor)") && !ordered.includes(STARTER_LEAD), ordered);
});

test("the starter step of a refusal, sent as the next build, starts the starter's house", async () => {
  const runtime = dirtRuntime(30);
  const places: KnownPlace[] = [];
  const context = contextFor(runtime, { style: "medieval", self: "Ayla", remember: (place) => places.push(place) });
  const refusal = failedDetail(await runStep(OWN_SMALL, context));
  assert.ok(refusal.includes(STARTER_LEAD), `the refusal offers the starter step: ${refusal}`);
  const json = refusal.slice(refusal.indexOf(STARTER_LEAD) + STARTER_LEAD.length);
  // The step as the model would send it: the JSON of the refusal, through the step schema.
  const next = stepSchema.parse(JSON.parse(json));
  const built = await runStep(next, context);
  assert.equal(built.status, "done", JSON.stringify(built));
  assert.equal(places.at(-1)?.house?.starter, true, "the house is the starter's, a small home");
});

/** Her own finished small medieval house (a style house, or a temporary one from `materials`): the note `build` remembers and the area it keeps protected, as another call finds them. */
async function ownHouseAndArea(materials?: Record<string, string>): Promise<{ place: KnownPlace; area: ProtectedArea }> {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: 0.5 }, inventory: materials === undefined ? SMALL_MEDIEVAL : [...SMALL_MEDIEVAL, { name: "cobblestone", count: 64 }] };
  const places: KnownPlace[] = [];
  const built = await runStep({ skill: "build", structure: "house", size: "small", own: true, ...(materials !== undefined && { materials }) }, contextFor(runtime, { style: "medieval", self: "Ayla", remember: (next) => places.push(next) }));
  assert.equal(built.status, "done", JSON.stringify(built));
  return { place: places[0]!, area: { ...runtime.areas[0]!, regionId: 12, owner: "Ayla" } };
}

/** The same site asked again where the bot stands (so the new house overlaps `areas`), with `places` as the own houses it knows. */
async function askOverArea(areas: ProtectedArea[], places: KnownPlace[], step: Extract<Parameters<typeof runStep>[0], { skill: "build" }> = { skill: "build", structure: "house", size: "small", own: true }, extra: Partial<SkillContext> = {}) {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: 0.5 }, inventory: SMALL_MEDIEVAL };
  runtime.areas = [...areas];
  const result = await runStep(step, contextFor(runtime, { style: "medieval", self: "Ayla", ownHouses: () => places, ...extra }));
  assert.deepEqual(runtime.submitted, [], "nothing protected, nothing dug");
  assert.deepEqual(runtime.areas, areas, "the areas stay as they were");
  return failedDetail(result);
}

const siteOf = (door: { x: number; y: number; z: number }) => `the site of a small medieval house (door at x=${door.x} y=${door.y} z=${door.z}) overlaps protected area #12 "small medieval house"`;

test("a new house over the area of her own finished house says it is her house, with no site to build at", async () => {
  const style = await ownHouseAndArea();
  const door = style.place.house!.door;
  assert.equal(await askOverArea([style.area], [style.place]), `${siteOf(door)} (yours: the house you built there)`);
  // Its temporary parts are named when improve_house is the step that works on this house.
  const temporary = await ownHouseAndArea({ floor: "cobblestone" });
  const answer = `${siteOf(temporary.place.house!.door)} (yours: the house you built there)`;
  assert.equal(await askOverArea([temporary.area], [temporary.place], undefined, { ownHouse: () => temporary.place }), `${answer}; improve_house swaps its temporary parts`);
  // Another temporary house of hers is the one improve_house would work on: its parts are not this house's, and no ownHouse names none.
  const elsewhere = { ...temporary.place, house: { ...temporary.place.house!, door: { ...temporary.place.house!.door, x: temporary.place.house!.door.x + 80 } } };
  assert.equal(await askOverArea([temporary.area], [temporary.place, elsewhere], undefined, { ownHouse: () => elsewhere }), answer);
  assert.equal(await askOverArea([temporary.area], [temporary.place]), answer);
  // A house with no dimension in its note (an older one) still counts.
  const undated = { ...style.place, house: { ...style.place.house!, dimension: undefined } };
  assert.equal(await askOverArea([style.area], [undated]), `${siteOf(door)} (yours: the house you built there)`);
});

test("two areas of hers over the site, each holding a house of hers, are both named, and improve_house only for its house", async () => {
  const style = await ownHouseAndArea();
  const temporary = await ownHouseAndArea({ floor: "cobblestone" });
  const door = style.place.house!.door;
  // The second area starts one block past the first door and holds the temporary house's door, two blocks from it.
  const second = { ...style.area, regionId: 13, label: "second house", min: { ...style.area.min, x: door.x + 1 } };
  const other = { ...temporary.place, house: { ...temporary.place.house!, door: { ...door, x: door.x + 2 } } };
  const named = `the site of a small medieval house (door at x=${door.x} y=${door.y} z=${door.z}) overlaps protected areas #12 "small medieval house" (yours: the house you built there), #13 "second house" (yours: the house you built there)`;
  assert.equal(await askOverArea([style.area, second], [style.place, other], undefined, { ownHouse: () => other }), `${named}; improve_house swaps its temporary parts`);
  assert.equal(await askOverArea([style.area, second], [style.place, other], undefined, { ownHouse: () => null }), named);
});

test("her house's plot and box over the site are named once, with both numbers", async () => {
  const { place, area } = await ownHouseAndArea();
  const { x, y, z } = place.house!.door;
  assert.equal(await askOverArea([area, { ...area, regionId: 13 }], [place]), `the site of a small medieval house (door at x=${x} y=${y} z=${z}) overlaps protected areas #12, #13 "small medieval house" (yours: the house you built there)`);
});

test("the door counts as held on the edge of her area's box and not one block outside", async () => {
  const { place, area } = await ownHouseAndArea();
  const door = place.house!.door;
  const held = `${siteOf(door)} (yours: the house you built there)`;
  for (const [edge, inside] of [
    [{ min: { ...area.min, x: door.x } }, true], [{ min: { ...area.min, x: door.x + 1 } }, false],
    [{ max: { ...area.max, x: door.x } }, true], [{ max: { ...area.max, x: door.x - 1 } }, false],
    [{ min: { ...area.min, y: door.y } }, true], [{ min: { ...area.min, y: door.y + 1 } }, false],
    [{ min: { ...area.min, z: door.z } }, true], [{ max: { ...area.max, z: door.z - 1 } }, false],
  ] as const) {
    const detail = await askOverArea([{ ...area, ...edge }], [place]);
    assert.equal(detail === held, inside, `${JSON.stringify(edge)}: ${detail}`);
  }
});

test("the answer on her own house is today's text for every other overlap", async () => {
  const { place, area } = await ownHouseAndArea();
  const today = (detail: string, owned: string) => detail.startsWith(`${siteOf(place.house!.door)} (${owned}); the nearest site clear of them has its door `) && !detail.includes("the house you built there");
  // An own area with no house of hers known in it.
  assert.ok(today(await askOverArea([area], []), "yours: leveling would dig it up"));
  // The house's door outside the area, or in another dimension.
  const far = { ...place, house: { ...place.house!, door: { ...place.house!.door, x: place.house!.door.x + 40 } } };
  assert.ok(today(await askOverArea([area], [far]), "yours: leveling would dig it up"));
  const nether = { ...place, house: { ...place.house!, dimension: "minecraft:the_nether" } };
  assert.ok(today(await askOverArea([area], [nether]), "yours: leveling would dig it up"));
  // Another player's home plot over the same door: the site named also keeps its distance from that land (collab-s1c D8).
  const toms = await askOverArea([{ ...area, owner: "Tom" }], [place]);
  // The site rule refuses the standing spot for Tom's land, so the refusal does not name it.
  assert.equal(toms, `${siteOf(place.house!.door).replace(/ \(door at [^)]*\)/u, "")} (owned by Tom); the nearest site clear of them and 60 free blocks from another's land has its door 81 blocks west of this one's door, at x=-81 y=64 z=2: build there with those coordinates`);
  // Her house's area and another one over the same site.
  const both = await askOverArea([area, { ...area, regionId: 13, label: "Tom's garden", owner: "Tom" }], [place]);
  assert.ok(both.includes("#12 \"small medieval house\" (yours: leveling would dig it up); protected area #13 \"Tom's garden\" (owned by Tom)") && both.includes("; the nearest site clear of them"), both);
  // A house asked by a player is not her house to keep.
  assert.ok(today(await askOverArea([area], [place], { skill: "build", structure: "house", size: "small" }, { requester: "steve" }), "yours: leveling would dig it up"));
});

test("after the answer on her own house, a build clear of its area is not refused for overlap", async () => {
  const { place, area } = await ownHouseAndArea();
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: 0.5 }, inventory: SMALL_MEDIEVAL };
  runtime.areas = [area];
  runtime.walkOnNavigate = true;
  const context = contextFor(runtime, { style: "medieval", self: "Ayla", ownHouses: () => [place] });
  const refused = await runStep({ skill: "build", structure: "house", size: "small", own: true }, context);
  assert.match(refused.status === "failed" ? refused.detail : "", /the house you built there/u);
  const door = place.house!.door;
  const there = await runStep({ skill: "build", structure: "house", size: "small", own: true, x: door.x + 30, y: 64, z: door.z }, context);
  assert.equal(there.status, "done", JSON.stringify(there));
});

// Review 2026-12-13 N1: her area of radius 31 holds her house, but a site 30 blocks away does not overlap the house itself, so
// the answer names the clear site as for any other overlap (the probe: own area -40 to 40, own door 0 64 0, build at 30 64 0).
test("a site 30 blocks from her house, inside her wide area, gets the clear site, not the answer on her house", async () => {
  const { place, area } = await ownHouseAndArea();
  const door = place.house!.door;
  const wide = { ...area, min: { ...area.min, x: door.x - 40, z: door.z - 40 }, max: { ...area.max, x: door.x + 40, z: door.z + 40 } };
  const far = await askOverArea([wide], [place], { skill: "build", structure: "house", size: "small", own: true, x: door.x + 30, y: door.y, z: door.z });
  assert.match(far, /^the site of a small medieval house \(door at x=30 y=64 z=-?\d+\) overlaps protected area #12 "small medieval house" \(yours: leveling would dig it up\); the nearest site clear of them has its door /u, far);
  assert.doesNotMatch(far, /the house you built there/u);
});

/** What a context wired like the agent's knows about the home: the record, the own houses learned, what was set. */
function homeContext(runtime: FakeRuntime, known: KnownPlace[] = [], extra: Partial<SkillContext> = {}) {
  const state: { home: HomeRecord | null; set: HomeRecord[] } = { home: null, set: [] };
  const context = contextFor(runtime, {
    style: "medieval", self: "Ayla",
    remember: (next) => known.push(next),
    ownHouses: () => known.filter((place) => place.own === true && place.house !== undefined),
    home: () => state.home,
    setHome: (home) => { state.home = home; state.set.push(home); },
    ...extra,
  });
  return { context, state };
}

/** `runtime` moved to a fresh site at `x`, carrying a full small medieval house and a sign. */
function moveToNewSite(runtime: FakeRuntime, x: number): void {
  runtime.submitted.length = 0;
  runtime.snapshot = { ...runtime.snapshot, position: { x, y: 64, z: 0.5 }, inventory: [...SMALL_MEDIEVAL, { name: "oak_sign", count: 1 }] };
}

test("a first own house becomes the home; a second does not; an ordered house never", async () => {
  const runtime = runtimeCarrying(SMALL_MEDIEVAL);
  const known: KnownPlace[] = [];
  const { context, state } = homeContext(runtime, known);
  const first = await runStep({ skill: "build", structure: "house", size: "small", own: true }, context);
  assert.equal(first.status, "done", JSON.stringify(first));
  assert.equal(state.set.length, 1);
  const home = state.set[0]!;
  const area = runtime.areas.at(-1)!;
  assert.equal(home.name, known[0]!.name);
  assert.deepEqual([home.door, home.facing, home.dimension, home.min, home.max], [known[0]!.house!.door, known[0]!.house!.facing, known[0]!.house!.dimension, area.min, area.max], "the box is the protected box the build made");
  assert.deepEqual(home.house, known[0]!.house, "the record holds the house descriptor the place holds");
  moveToNewSite(runtime, 40.5);
  const second = await runStep({ skill: "build", structure: "house", size: "small", own: true }, context);
  assert.equal(second.status, "done", JSON.stringify(second));
  assert.equal(state.set.length, 1, "the home stays the first house");
  moveToNewSite(runtime, 80.5);
  const ordered = await runStep({ skill: "build", structure: "house", size: "small" }, { ...context, requester: "Steve" });
  assert.equal(ordered.status, "done", JSON.stringify(ordered));
  assert.equal(state.set.length, 1, "a house built for an asker is never the home");
});

test("an own house learned before any home record keeps being the home: a new one does not replace it", async () => {
  const runtime = runtimeCarrying(SMALL_MEDIEVAL);
  const old: KnownPlace = { name: "the small medieval house you built", detail: "door 100 64 2 facing north", own: true, house: { size: "small", style: "medieval", door: { x: 100, y: 64, z: 2 }, facing: "north", materials: {}, dimension: "overworld" } };
  const { context, state } = homeContext(runtime, [old]);
  const result = await runStep({ skill: "build", structure: "house", size: "small", own: true }, context);
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.deepEqual(state.set, []);
});

test("a build stopped before it is done sets no home; the resume that finishes it does", async () => {
  const runtime = runtimeCarrying(SMALL_MEDIEVAL);
  const building: { unfinished: UnfinishedHouse | null } = { unfinished: null };
  const submit = runtime.submit.bind(runtime);
  runtime.submit = async (tool, input, ...rest) => {
    if (tool === "build_structure" && builds(runtime).length === 2) runtime.failNext.build_structure = { error: "[BUILD_INCOMPLETE] 1 cell still wrong" };
    return submit(tool, input, ...rest);
  };
  const { context, state } = homeContext(runtime, [], { building });
  const first = await runStep({ skill: "build", structure: "house", size: "small", own: true }, context);
  assert.equal(first.status, "failed");
  assert.deepEqual(state.set, [], "an unfinished house is no home");
  runtime.submit = submit;
  const second = await runStep({ skill: "build", structure: "house", size: "small", own: true }, context);
  assert.equal(second.status, "done", JSON.stringify(second));
  assert.equal(state.set.length, 1);
});

test("improving the home writes it back: the improved house, not a later temporary one", async () => {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, inventory: [...SMALL_MEDIEVAL, { name: "oak_sign", count: 1 }] };
  const memory = new AgentMemory({ runtime, log: () => undefined, persona: testPersona() }, new Body(runtime, () => undefined, INSTANT_TYPING));
  const homeA: KnownPlace = { ...TEMPORARY_HOUSE, house: { ...TEMPORARY_HOUSE.house!, dimension: "overworld" } };
  const later: KnownPlace = { name: "the hut you built", detail: "door 20 64 2 facing north", own: true, house: { size: "small", style: "medieval", door: { x: 20, y: 64, z: 2 }, facing: "north", materials: { wall: "dirt" }, dimension: "overworld" } };
  memory.setHome({ name: homeA.name, door: homeA.house!.door, facing: "north", dimension: "overworld", min: { x: -4, y: 62, z: 0 }, max: { x: 4, y: 69, z: 8 }, house: homeA.house! });
  memory.learnPlace(later);
  const context = contextFor(runtime, { style: "medieval", ownHouse: () => memory.houseToImprove(), remember: (place) => memory.learnPlace(place), home: () => memory.home, setHome: (home) => memory.setHome(home) });
  const improved = await runStep({ skill: "improve_house" }, context);
  assert.equal(improved.status, "done", JSON.stringify(improved));
  assert.ok(builds(runtime).flatMap((call) => call.blocks).every((cell) => cell.x <= 4), "the cells are the home's, not the hut's at x 20");
  assert.deepEqual(memory.home?.house.materials, {}, "the record is improved");
  assert.deepEqual([memory.home?.min, memory.home?.max], [{ x: -4, y: 62, z: 0 }, { x: 4, y: 69, z: 8 }], "its box is as it was");
  assert.deepEqual(memory.places, [later], "no copy of the home was learned as a place");
  assert.equal(memory.houseToImprove()?.name, later.name, "the next house to improve is the hut");
});

/** The house of {@link TEMPORARY_HOUSE} with its dimension, as a build records it. */
const OWN_HOUSE: KnownPlace = { ...TEMPORARY_HOUSE, house: { ...TEMPORARY_HOUSE.house!, dimension: "minecraft:overworld" } };

/** A chest of hers, as `knownContainers` reports it (opened: 27 slots, none used). */
function chestAt(cell: { x: number; y: number; z: number }, dimension = "minecraft:overworld"): KnownContainer & { readonly dimension: string } {
  return { x: cell.x, y: cell.y, z: cell.z, blockName: "minecraft:chest", slotCount: 27, usedSlots: 0, dimension };
}

const sameAt = (left: { x: number; y: number; z: number }, right: { x: number; y: number; z: number }) => left.x === right.x && left.y === right.y && left.z === right.z;

/** The cells improve_house sends for the house, with the given chests of hers, and the chest questions asked of the runtime. */
async function improvedCells(containers: readonly (KnownContainer & { readonly dimension: string })[]): Promise<{ cells: { x: number; y: number; z: number; block_name: string }[]; queries: readonly { owner: string; dimension: string }[] }> {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, inventory: SMALL_MEDIEVAL };
  runtime.containers = [...containers];
  const result = await runStep({ skill: "improve_house", roles: ["roof"] }, contextFor(runtime, { self: "Ayla", ownHouse: () => OWN_HOUSE, remember: () => {} }));
  assert.equal(result.status, "done", JSON.stringify(result));
  return { cells: builds(runtime).flatMap((call) => call.blocks), queries: runtime.containerQueries };
}

test("improve_house leaves an own chest inside the house where it stands, asks for the chests of its own dimension, and a chest outside the box has no effect", async () => {
  const baseline = (await improvedCells([])).cells;
  // A cell the plan wants empty is never sent (spec D3), so a chest in the room is never built into: the sent cells stay the same.
  const inside = planTemplate(templateFor("medieval-small")!, { door: { x: 0, y: 64, z: 2 }, facing: "north" }, {}, {}, []).cells.find((cell) => cell.block === "air")!;
  assert.ok(inside !== undefined, "precondition: the house has an air cell of its plan to hold a chest");
  assert.ok(!baseline.some((cell) => sameAt(cell, inside)), "the planned air cell is not sent");
  const withChest = await improvedCells([chestAt(inside)]);
  assert.deepEqual(withChest.cells, baseline);
  assert.deepEqual(withChest.queries.at(-1), { owner: "Ayla", dimension: "minecraft:overworld" });
  assert.deepEqual((await improvedCells([chestAt({ x: 50, y: 64, z: 50 })])).cells, baseline, "a chest outside the house is not spared");
});

test("a build keeps a chest of hers inside the house, a resumed build too", async () => {
  const position = { x: 0.5, y: 64, z: 0.5 };
  const baseline = new FakeRuntime();
  baseline.snapshot = { ...baseline.snapshot, position, inventory: SMALL_MEDIEVAL };
  await runStep({ skill: "build", structure: "house", size: "small" }, contextFor(baseline, { style: "medieval", self: "Ayla" }));
  const inside = builds(baseline).flatMap((call) => call.blocks).find((cell) => cell.block_name === "air")!;
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, position, inventory: SMALL_MEDIEVAL };
  runtime.containers = [chestAt(inside)];
  const building = { unfinished: null };
  runtime.failNext.build_structure = { error: "[BUILD_INCOMPLETE] 1 cell still wrong" };
  const context = contextFor(runtime, { style: "medieval", self: "Ayla", building });
  const first = await runStep({ skill: "build", structure: "house", size: "small" }, context);
  assert.match(first.status === "failed" ? first.detail : "", /stopped at stage 1 of 4 \(floor\)/u);
  // Back near the site (get_items walks back to where it started), it resumes there.
  // The stage it stopped in is billed again (nothing of it stands in the fake world): the blocks are carried.
  runtime.snapshot = { ...runtime.snapshot, position: { x: 3.5, y: 64, z: 0.5 }, inventory: SMALL_MEDIEVAL };
  const second = await runStep({ skill: "build", structure: "house", size: "small" }, context);
  assert.equal(second.status, "done", JSON.stringify(second));
  assert.ok(builds(runtime).length > 2);
  assert.deepEqual(builds(runtime).flatMap((call) => call.blocks).filter((cell) => sameAt(cell, inside)), []);
});

test("a failed read of the chests of hers builds the house as it did before", async () => {
  const position = { x: 0.5, y: 64, z: 0.5 };
  const baseline = new FakeRuntime();
  baseline.snapshot = { ...baseline.snapshot, position, inventory: SMALL_MEDIEVAL };
  assert.equal((await runStep({ skill: "build", structure: "house", size: "small" }, contextFor(baseline, { style: "medieval", self: "Ayla" }))).status, "done");
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, position, inventory: SMALL_MEDIEVAL };
  runtime.knownContainers = async () => { throw new Error("the bot database is locked"); };
  const result = await runStep({ skill: "build", structure: "house", size: "small" }, contextFor(runtime, { style: "medieval", self: "Ayla" }));
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.deepEqual(builds(runtime), builds(baseline));
});

// A build "as" warehouse or free (plan collab-s3-warehouse T4): the field stays with the house wherever the build goes on.
const AS_WAREHOUSE = { skill: "build", structure: "house", size: "small", as: "warehouse" } as const;

// A warehouse is a village's (T5) and no member builds one yet. Ayla's home plot #1 touches the door (0 64 2) these
// builds name, and Theo's touches hers.
const NO_WAREHOUSE = { known: () => null, needs: () => [], stocked: () => {}, isMember: () => true, movingTo: () => null, dropped: () => {}, takeJob: () => null, endJob: () => {}, reserved: () => {}, built: () => {}, released: () => {}, offered: () => false };

/** Ayla's village, in the store and in what she knows, and her part in its warehouse. */
function inVillage(runtime: FakeRuntime) {
  runtime.walkOnNavigate = true;
  runtime.seedLand({ home: { x: 17, y: 64, z: 2 }, owner: "Ayla" });
  runtime.areas.push(plotRow(50, "home", { x: 38, y: 64, z: 2 }, "Theo", { village: true }));
  return { areas: [...runtime.areas], templates: WAREHOUSE_TEMPLATES, villageMove: { pendingMove: () => null, moveDone: () => {}, warehouse: NO_WAREHOUSE } };
}

/** Ayla's build of a medieval house asked by Tom, with a body that can write the claim sign. */
function asBuildContext(runtime: FakeRuntime, extra: Partial<SkillContext> = {}): SkillContext {
  runtime.blockTags = { ...runtime.blockTags, oak_sign: ["standing_signs"], oak_wall_sign: ["wall_signs"] };
  return contextFor(runtime, { style: "medieval", self: "Ayla", requester: "Tom", body: new Body(runtime, () => undefined, INSTANT_TYPING), signLines: async () => ["Stores"], ...inVillage(runtime), ...extra });
}

test("an ordered build \"as\" warehouse is the builder's: its note, its sign and the house remembered name the builder, not who asked", async () => {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: 0.5 }, inventory: [...SMALL_MEDIEVAL, { name: "oak_sign", count: 1 }] };
  const building: { unfinished: UnfinishedHouse | null } = { unfinished: null };
  const places: KnownPlace[] = [];
  const noted: (UnfinishedHouse | null)[] = [];
  const result = await runStep(AS_WAREHOUSE, asBuildContext(runtime, { building, saveUnfinished: () => noted.push(building.unfinished), remember: (place) => places.push(place) }));
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.deepEqual([noted[0]?.as, noted[0]?.owner], ["warehouse", "Ayla"]);
  assert.equal((runtime.submitted.find(({ tool }) => tool === "place_sign")?.input.lines as string[] | undefined)?.[0], "Ayla");
  assert.equal(places.at(-1)?.house?.owner, "Ayla");
});

test("a build \"as\" warehouse refused for its blocks offers no small home, and its step parsed and run again keeps \"as\"", async () => {
  // 30 dirt covers the starter, and no own home stands: an own house refused here ends with the starter step (the test above).
  const runtime = dirtRuntime(30);
  const building: { unfinished: UnfinishedHouse | null } = { unfinished: null };
  const context = asBuildContext(runtime, { building });
  const refused = failedDetail(await runStep({ ...AS_WAREHOUSE, x: 0, y: 64, z: 2 }, context));
  assert.match(refused, /^missing /u);
  assert.ok(!refused.includes(STARTER_LEAD), refused);
  const again = stepSchema.parse(JSON.parse(buildStepIn(refused)!));
  assert.deepEqual(again, { skill: "build", structure: "house", template: "medieval-small", x: 0, y: 64, z: 2, as: "warehouse" });
  runtime.snapshot = { ...runtime.snapshot, inventory: [...SMALL_MEDIEVAL, { name: "oak_sign", count: 1 }] };
  runtime.failNext.build_structure = { error: "[BUILD_INCOMPLETE] 1 cell still wrong" };
  const cut = failedDetail(await runStep(again, context));
  assert.equal(building.unfinished?.as, "warehouse", cut);
  const resume = stepSchema.parse(JSON.parse(buildStepIn(cut)!));
  assert.equal(resume.skill === "build" && resume.as, "warehouse", cut);
  // A resumed house that fails again has no first step's choices left to carry, yet its step still says what it is built as.
  runtime.failNext.build_structure = { error: "[BUILD_INCOMPLETE] 1 cell still wrong" };
  assert.match(failedDetail(await runStep(resume, context)), /"as":"warehouse"\} resumes it;.*resumed your unfinished/u);
  const resumed = await runStep(resume, context);
  assert.equal(resumed.status, "done", JSON.stringify(resumed));
  assert.match(resumed.status === "done" ? resumed.detail : "", /resumed your unfinished small medieval house/u);
});

test("a build resumes an unfinished house of its template only when both are built as the same", async () => {
  const rows = [
    { noted: undefined, asked: "warehouse", resumes: false },
    { noted: "warehouse", asked: undefined, resumes: false },
    { noted: "free", asked: "warehouse", resumes: false },
    { noted: "warehouse", asked: "warehouse", resumes: true },
    { noted: "free", asked: "free", resumes: true },
  ] as const;
  for (const { noted, asked, resumes } of rows) {
    const runtime = new FakeRuntime();
    runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: 0.5 }, inventory: SMALL_MEDIEVAL };
    const building = { unfinished: { ...RESUMED_SITE, ...(noted !== undefined && { as: noted }) } as UnfinishedHouse };
    const result = await runStep({ skill: "build", structure: "house", size: "small", ...(asked !== undefined && { as: asked }) }, contextFor(runtime, { style: "medieval", self: "Ayla", building, ...(asked === "warehouse" && inVillage(runtime)) }));
    assert.equal(result.status, "done", `${noted} then ${asked}: ${JSON.stringify(result)}`);
    assert.equal(/resumed your unfinished/u.test(result.status === "done" ? result.detail : ""), resumes, `${noted} then ${asked}: ${JSON.stringify(result)}`);
  }
});

test("a build \"as\" is no house of a village move: beside without a move is taken, and its home record is not moved", async () => {
  const alone = new FakeRuntime();
  alone.snapshot = { ...alone.snapshot, position: { x: 0.5, y: 64, z: 0.5 }, inventory: SMALL_MEDIEVAL };
  const beside = stepSchema.parse({ skill: "build", size: "small", as: "warehouse", beside: "home 1", side: "south" });
  const built = await runStep(beside, contextFor(alone, { style: "medieval", self: "Ayla", ...inVillage(alone) }));
  assert.equal(built.status, "done", JSON.stringify(built));
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: 0.5 }, inventory: [...SMALL_MEDIEVAL, { name: "oak_sign", count: 1 }] };
  const places: KnownPlace[] = [];
  const homes: HomeRecord[] = [];
  const done: unknown[] = [];
  const told: unknown[] = [];
  // The partner's home door 21 blocks east: the home plot of a house here touches it, so a home built here is the move's.
  const villageMove = { pendingMove: () => ({ partner: "Bruno", door: { x: 21, y: 64, z: 2 }, partnerOnline: true, dimension: "minecraft:overworld" }), moveDone: (door: unknown) => done.push(door), warehouse: NO_WAREHOUSE };
  const step = stepSchema.parse({ skill: "build", size: "small", as: "warehouse", x: 0, y: 64, z: 2 });
  const signLines = async (input: unknown) => { told.push(input); return []; };
  const result = await runStep(step, asBuildContext(runtime, { villageMove, signLines, remember: (place) => places.push(place), home: () => null, setHome: (home) => homes.push(home) }));
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.deepEqual(told, [{ occasion: "claim", owner: "Ayla", what: `the shared warehouse of Ayla, "Theo"` }], "the sign is not told of the move");
  assert.equal(places.at(-1)?.house?.forMove, undefined);
  assert.deepEqual(homes.filter((home) => home.moved === true), []);
  assert.deepEqual(done, []);
});

test("the move's house takes the home's place and the old house's door goes to the haul note", async () => {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: 0.5 }, inventory: [...SMALL_MEDIEVAL, { name: "oak_sign", count: 1 }] };
  const oldDoor = { x: 200, y: 64, z: 0 };
  let home: HomeRecord | null = { name: "old house", door: oldDoor, facing: "south", dimension: "minecraft:overworld", min: oldDoor, max: oldDoor, house: { size: "small", style: "medieval", door: oldDoor, facing: "south", materials: {} } };
  const hauls: HaulNote[] = [];
  const villageMove = {
    pendingMove: () => ({ partner: "Bruno", door: { x: 21, y: 64, z: 2 }, partnerOnline: true, dimension: "minecraft:overworld" }),
    moveDone: () => {}, warehouse: NO_WAREHOUSE, haulNote: () => hauls.at(-1) ?? null, saveHaul: (note: HaulNote) => void hauls.push(note),
  };
  const step = stepSchema.parse({ skill: "build", size: "small", x: 0, y: 64, z: 2 });
  runtime.walkOnNavigate = true;
  runtime.blockTags = { ...runtime.blockTags, oak_sign: ["standing_signs"], oak_wall_sign: ["wall_signs"] };
  const result = await runStep(step, contextFor(runtime, { style: "medieval", self: "Ayla", body: new Body(runtime, () => undefined, INSTANT_TYPING), signLines: async () => ["Home"], villageMove, home: () => home, setHome: (next) => { home = next; } }));
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.equal(home?.moved, true);
  assert.deepEqual(hauls, [{ kind: "haul", oldDoor, carried: [], released: { doors: [], centres: [] } }]);
});

// The door of a temporary house is chosen again until it stands (D5). The fake planner crafts each wood's door from its
// planks; the small medieval house's own door is oak, the small japanese one's is spruce.
const WOODS = ["oak", "birch", "spruce"] as const;
const WOOD_DOOR_RECIPES = Object.fromEntries(WOODS.flatMap((wood) => [
  [`${wood}_planks`, { makes: 4, needs: [{ item: `${wood}_log`, count: 1 }] }],
  [`${wood}_door`, { makes: 3, needs: [{ item: `${wood}_planks`, count: 6 }] }],
]));

/** A runtime standing by the site with `inventory`, whose builds place and use up blocks and whose game knows three wooden doors. */
function doorRuntime(inventory: readonly { name: string; count: number }[]): FakeRuntime {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: 0.5 }, inventory };
  runtime.recipes = WOOD_DOOR_RECIPES;
  runtime.itemFamilies = { wooden_door: WOODS.map((wood) => `${wood}_door`) };
  runtime.blockTags = { ...runtime.blockTags, birch_door: ["doors", "mob_interactable_doors"] };
  runtime.placesBuiltBlocks();
  return runtime;
}

/** A character of `style` named Ayla, with the note it keeps of its house and the houses it remembers. */
function builder(runtime: FakeRuntime, style: string, unfinished: UnfinishedHouse | null = null) {
  const building: { unfinished: UnfinishedHouse | null } = { unfinished };
  const places: KnownPlace[] = [];
  return { building, places, context: contextFor(runtime, { style, self: "Ayla", building, remember: (place) => places.push(place) }) };
}

const doorsPlaced = (runtime: FakeRuntime): string[] => [...new Set(builds(runtime).flatMap((call) => call.blocks.map((cell) => cell.block_name)).filter((name) => name.endsWith("_door")))];
const WALLS_OF_COBBLESTONE = { floor: "cobblestone", wall: "cobblestone", pillar: "cobblestone", trim: "cobblestone", roof: "cobblestone", window: "air" };
const COBBLESTONE_OWN = { skill: "build", structure: "house", size: "small", own: true, materials: WALLS_OF_COBBLESTONE } satisfies Step;
/** Every block {@link WALLS_OF_COBBLESTONE} takes: as a role map its roof and trim are stairs and slabs. */
const ROLE_MAP_STOCK = [{ name: "cobblestone", count: 300 }, { name: "cobblestone_stairs", count: 100 }, { name: "cobblestone_slab", count: 50 }];

/** The stop's repeat, sent with `door` then carried, builds the house to its end with that door and no other. */
async function finishWith(runtime: FakeRuntime, house: ReturnType<typeof builder>, detail: string, door: string): Promise<void> {
  runtime.addItem(door, 1);
  runtime.submitted.length = 0;
  const done = await runStep(repeatedStep(detail), house.context);
  assert.equal(done.status, "done", JSON.stringify(done));
  assert.deepEqual(doorsPlaced(runtime), [door]);
  assert.equal(house.building.unfinished, null);
}

test("an own temporary house started with no wood takes the oak door it carries, and with none it stops for the door before its floor and goes on once carried", async () => {
  // The floor hangs the door (stage 1): a carried oak door is the one the house takes, so it starts at once.
  const inCall = doorRuntime([...ROLE_MAP_STOCK, { name: "oak_door", count: 1 }]);
  const first = builder(inCall, "japanese");
  const built = await runStep(COBBLESTONE_OWN, first.context);
  assert.equal(built.status, "done", JSON.stringify(built));
  assert.deepEqual(doorsPlaced(inCall), ["oak_door"], "the final check keeps the door that stands");
  assert.equal(first.places.at(-1)?.house?.materials.door, "oak_door");

  // No door carried: nothing is placed, and the floor's stop names the style's door (the stop is the next step).
  const later = doorRuntime(ROLE_MAP_STOCK);
  const second = builder(later, "japanese");
  const stopped = detailOf(await runStep(COBBLESTONE_OWN, second.context));
  assert.match(stopped, /^missing 1 spruce_door for stage 1 of 4 \(floor\) of a small japanese house/u);
  assert.equal(builds(later).length, 0, "nothing is placed before the door is carried");
  await finishWith(later, second, stopped, "oak_door");
  assert.equal(second.places.at(-1)?.house?.materials.door, "oak_door");
});

test("the walls taking the birch planks, the floor's stop names the door of the birch planks (the door is chosen at stage 1, before the walls)", async () => {
  const birch = { floor: "birch_planks", wall: "birch_planks", pillar: "birch_planks", trim: "birch_planks", roof: "birch_planks", foundation: "birch_planks", window: "air" };
  // Exactly the house's blocks but the door: the planner's door is birch, and the walls use those planks.
  const template = templateFor("medieval-small")!;
  const blocks = planTemplate(template, DOOR_SITE, birch, shapesForMaterials(template, birch)).bill.filter(({ item }) => !item.endsWith("_door"));
  const runtime = doorRuntime([...blocks.map(({ item, count }) => ({ name: item, count })), { name: "crafting_table", count: 1 }]);
  runtime.world.set("12,64,-3", "oak_log");
  const house = builder(runtime, "medieval");
  const stopped = detailOf(await runStep({ ...COBBLESTONE_OWN, materials: birch }, house.context));
  assert.match(stopped, /^missing 1 birch_door for stage 1 of 4 \(floor\) of a small medieval house/u);
  assert.equal(house.building.unfinished, null, "nothing is built yet, so no note is kept");
  await finishWith(runtime, house, stopped, "birch_door");
});

test("an own temporary house hangs no carried iron door: the floor asks for the style's door (review 2026-12-12 homes S1)", async () => {
  const runtime = doorRuntime([...ROLE_MAP_STOCK, { name: "iron_door", count: 1 }]);
  // The game tags the iron door `doors` but not `mob_interactable_doors`: nothing but redstone opens it.
  runtime.blockTags = { ...runtime.blockTags, iron_door: ["doors"] };
  const stopped = detailOf(await runStep(COBBLESTONE_OWN, builder(runtime, "medieval").context));
  // The door is hung by the floor (stage 1): it is asked for before anything is built.
  assert.match(stopped, /^missing 1 oak_door for stage 1 of 4 \(floor\) of a small medieval house/u);
  assert.deepEqual(doorsPlaced(runtime), [], "the iron door is not hung");
});

test("a stop's repeat names no door, and the resume keeps the oak door the floor hung", async () => {
  // The roof's stairs are not carried: the house stops at its roof, the oak door already hung by the floor (stage 1).
  const runtime = doorRuntime([{ name: "cobblestone", count: 300 }, { name: "oak_door", count: 1 }, { name: "crafting_table", count: 1 }]);
  runtime.world.set("12,64,-3", "birch_log");
  const house = builder(runtime, "japanese");
  const stopped = detailOf(await runStep({ ...COBBLESTONE_OWN, materials: WALLS_OF_COBBLESTONE }, house.context));
  const again = repeatedStep(stopped);
  assert.deepEqual(again.skill === "build" ? again.materials : null, WALLS_OF_COBBLESTONE, "the repeat names no door");
  runtime.addItem("oak_door", -1);
  for (const { name, count } of ROLE_MAP_STOCK.slice(1)) runtime.addItem(name, count);
  // The floor hung the oak door (stage 1, before the walls): the house it takes goes on to its finish with that door standing.
  const short = detailOf(await runStep(again, house.context));
  assert.match(short, /^built a small japanese house/u);
  assert.deepEqual(doorsPlaced(runtime), ["oak_door"], "the door the floor hung is the one kept");
});

test("a door the step named stays while the house is built, through its repeat (a stop before the first build keeps no note to reload)", async () => {
  // The style's own door (the note's materials leave it out) and another.
  for (const door of ["oak_door", "spruce_door"]) {
    const runtime = doorRuntime([...ROLE_MAP_STOCK, { name: "birch_door", count: 1 }]);
    const house = builder(runtime, "medieval");
    const named = { ...WALLS_OF_COBBLESTONE, door };
    const stopped = detailOf(await runStep({ ...COBBLESTONE_OWN, materials: named }, house.context));
    assert.match(stopped, new RegExp(`^missing 1 ${door} for stage 1 of 4 \\(floor\\)`, "u"));
    // Nothing is built before the door, so the floor's stop keeps no note: there is no reloaded note to resume.
    assert.equal(house.building.unfinished, null, door);
    const again = repeatedStep(stopped);
    assert.deepEqual(again.skill === "build" ? again.materials : null, named, door);
    await finishWith(runtime, house, stopped, door);
  }
});

// A resumed house (its walls standing, its door to hang) keeps its note; a new one cancelled before anything is placed has none.
for (const resumed of [true, false]) test(`a cancel during a ${resumed ? "resumed" : "new"} house's door choice stops the build before it claims or sends anything, and keeps ${resumed ? "its" : "no"} note`, async () => {
  const controller = new AbortController();
  const cancelled = doorRuntime(ROLE_MAP_STOCK);
  const needs = cancelled.craftingNeeds.bind(cancelled);
  // The cancel comes with the door's planner question, before any build call (the door is chosen from what is carried).
  cancelled.craftingNeeds = async (items, prefer) => { controller.abort(); return needs(items, prefer); };
  const first = resumed ? builder(cancelled, "medieval", standingButItsDoor(cancelled, { materials: WALLS_OF_COBBLESTONE }, 1)) : builder(cancelled, "japanese");
  const step = resumed ? stepSchema.parse({ skill: "build", structure: "house", size: "small" }) : COBBLESTONE_OWN;
  const result = await runStep(step, { ...first.context, signal: controller.signal });
  assert.equal(result.status, "stopped", JSON.stringify(result));
  assert.equal(first.building.unfinished !== null, resumed);
  assert.deepEqual(cancelled.submitted, [], "no land is claimed and no call is sent after the cancel");
  if (!resumed) return;
  // The next build finishes the house the cancel left.
  cancelled.craftingNeeds = needs;
  await finishWith(cancelled, first, resumeStep(first.building.unfinished!), "oak_door");
});

test("a cancel during a resumed house's reads of its stage stops the build instead of refusing the stage, keeps its note, and the next build finishes it", async () => {
  const controller = new AbortController();
  // Nothing carried and the walls not up: without the cancel the stage is refused for its blocks.
  const cancelled = doorRuntime([]);
  const walls = medievalPlan(WALLS_OF_COBBLESTONE);
  const { first: wallsPart } = walls.stages[1]!;
  const blocksIn = cancelled.blocksIn.bind(cancelled);
  // The cancel comes with the read of the stage's cells (stageCellsNow), after the door choice's own reads.
  let aborted = false;
  cancelled.blocksIn = async (min, max) => {
    if (new Error().stack?.includes("stageCellsNow") === true) { aborted = true; controller.abort(); }
    return blocksIn(min, max);
  };
  const first = builder(cancelled, "medieval", standingButItsDoor(cancelled, { materials: WALLS_OF_COBBLESTONE }, wallsPart));
  for (const cell of walls.batches.slice(wallsPart).flat()) cancelled.world.delete(`${cell.x},${cell.y},${cell.z}`);
  const result = await runStep({ skill: "build", structure: "house", size: "small" }, { ...first.context, signal: controller.signal });
  assert.equal(aborted, true, "precondition: the cancel came with the stage's read");
  assert.equal(result.status, "stopped", JSON.stringify(result));
  assert.notEqual(first.building.unfinished, null);
  cancelled.blocksIn = blocksIn;
  cancelled.addItem("cobblestone", 300);
  await finishWith(cancelled, first, resumeStep(first.building.unfinished!), "oak_door");
});

test("a cancel during the final check's inventory read stops the build, keeps its note, and the next build places the door", async () => {
  const controller = new AbortController();
  const cancelled = doorRuntime([{ name: "cobblestone", count: 300 }]);
  const status = cancelled.status.bind(cancelled);
  let aborted = false;
  cancelled.status = async () => {
    const snapshot = await status();
    if (new Error().stack?.includes("billFinalCheck") === true) { aborted = true; controller.abort(); }
    return snapshot;
  };
  // Every cell stands but a floor block: the stage it resumes at holds nothing, so the block is found by the final check's read.
  const first = builder(cancelled, "medieval", standingButItsDoor(cancelled, { materials: WALLS_OF_COBBLESTONE }));
  cancelled.world.set(DOOR_CELL, "oak_door");
  // A dug block leaves air: dirt left under a wall would be seen by nobody and count as built.
  cancelled.world.set(cellOfStage(medievalPlan(WALLS_OF_COBBLESTONE), 0, "cobblestone"), "air");
  const result = await runStep({ skill: "build", structure: "house", size: "small" }, { ...first.context, signal: controller.signal });
  assert.equal(aborted, true, "precondition: the cancel came with the final check's inventory read");
  assert.equal(result.status, "stopped", JSON.stringify(result));
  assert.notEqual(first.building.unfinished, null);
  cancelled.status = status;
  await finishWith(cancelled, first, resumeStep(first.building.unfinished!), "oak_door");
});

test("a door broken between two stages is billed at the final check: the house is named as missing it, and the next build places one", async () => {
  const runtime = doorRuntime([...ROLE_MAP_STOCK, { name: "oak_door", count: 1 }]);
  const submit = runtime.submit.bind(runtime);
  let calls = 0;
  // The floor hangs the carried door; it is broken before the final check (as the fourth build call, the walls' first, is sent).
  runtime.submit = async (tool, input, ...rest) => {
    if (tool === "build_structure" && ++calls === 4) runtime.world.set(DOOR_CELL, "air");
    return submit(tool, input, ...rest);
  };
  const house = builder(runtime, "japanese");
  const result = await runStep(COBBLESTONE_OWN, house.context);
  const stopped = detailOf(result);
  // Every stage is built: the part done is the last one, so this stop is not read as a second stop at stage 1.
  assert.deepEqual([result.status, result.status === "done" && result.goesOn], ["done", "stage 4"], stopped);
  assert.equal(stopped, `missing 1 oak_door for stage 1 of 4 (floor) of a small japanese house (the rest is carried): fetch exactly the missing items with get_items, then {"skill":"build","template":"japanese-small","x":0,"y":64,"z":2,"own":true,"materials":${JSON.stringify(WALLS_OF_COBBLESTONE)}} again; or choose another house ({"skill":"abandon_house"} gives this one up)`);
  assert.notEqual(house.building.unfinished, null, "the house is kept for its next build");
  await finishWith(runtime, house, stopped, "oak_door");
});

/** The key of the first cell of `block` in stage `index` of `plan`. */
function cellOfStage(plan: ReturnType<typeof medievalPlan>, index: number, block: string): string {
  const { first, last } = plan.stages[index]!;
  const cell = plan.batches.slice(first, last + 1).flat().find((candidate) => candidate.block === block)!;
  return `${cell.x},${cell.y},${cell.z}`;
}

test("a final check lacking blocks of two stages names the earlier stage, then the later one, and each refusal keeps every block that is not standing", async () => {
  const runtime = doorRuntime([]);
  const house = builder(runtime, "medieval", standingButItsDoor(runtime, {}));
  runtime.world.set(DOOR_CELL, "oak_door"); // with no door standing the resume would start at the floor's stage, not the final check
  runtime.world.delete(cellOfStage(medievalPlan(), 0, "oak_planks"));
  runtime.world.delete(cellOfStage(medievalPlan(), 2, "spruce_slab"));
  const step = { skill: "build", structure: "house", size: "small" } as const;
  const rows = [
    { missing: /^missing 1 oak_planks for stage 1 of 4 \(floor\)/u, stageBill: "oak_planks", bill: ["oak_planks", "spruce_slab"], fetched: "oak_planks" },
    { missing: /^missing 1 spruce_slab for stage 3 of 4 \(roof\)/u, stageBill: "spruce_slab", bill: ["oak_planks", "spruce_slab"], fetched: "spruce_slab" },
  ];
  for (const row of rows) {
    const result = await runStep(step, house.context);
    assert.equal(result.status, "failed", JSON.stringify(result));
    if (result.status !== "failed") return;
    assert.match(result.detail, row.missing);
    assert.deepEqual(result.stageBill, [{ item: row.stageBill, count: 1 }], row.stageBill);
    for (const item of row.bill) assert.ok(result.bill?.some((entry) => entry.item === item), `${row.stageBill}: the bill keeps ${item}: ${JSON.stringify(result.bill)}`);
    runtime.addItem(row.fetched, 1);
  }
  const done = await runStep(step, house.context);
  assert.equal(done.status, "done", JSON.stringify(done));
  assert.equal(house.building.unfinished, null);
});

test("a block two stages of the final check lack is asked for at the stage that the carried count no longer covers", async () => {
  const runtime = doorRuntime([{ name: "oak_planks", count: 1 }]);
  const house = builder(runtime, "medieval", standingButItsDoor(runtime, {}));
  runtime.world.set(DOOR_CELL, "oak_door");
  for (const index of [0, 1]) runtime.world.delete(cellOfStage(medievalPlan(), index, "oak_planks"));
  assert.match(detailOf(await runStep({ skill: "build", structure: "house", size: "small" }, house.context)), /^missing 1 oak_planks for stage 2 of 4 \(walls\)/u);
});

test("a house stopped after its first stage reloads its note with the named door, and the resume places no other door", async () => {
  for (const door of ["oak_door", "spruce_door"]) {
    const runtime = doorRuntime([{ name: "cobblestone", count: 300 }, { name: door, count: 1 }, { name: "birch_door", count: 1 }]);
    const house = builder(runtime, "medieval");
    // The roof's planks are not carried: the house stops at its roof, after the floor (with the door) and the walls.
    const stopped = await runStep({ ...COBBLESTONE_OWN, materials: { ...WALLS_OF_COBBLESTONE, roof: "oak_planks", door } }, house.context);
    assert.equal(stopped.status, "done", JSON.stringify(stopped));
    assert.notEqual(house.building.unfinished, null, door);
    const saved = memoryNote({ kind: "unfinished_house", house: house.building.unfinished }).context;
    house.building.unfinished = recall([saved], { places: 0, lately: 0, farms: 0, times: 0 }).unfinished;
    // The roof's planks, stairs and slabs are carried now: the reloaded note resumes and finishes the house.
    for (const [name, count] of [["oak_planks", 300], ["oak_stairs", 100], ["oak_slab", 50]] as const) runtime.addItem(name, count);
    const resumed = await runStep(stepSchema.parse(JSON.parse(resumeStep(house.building.unfinished!))), house.context);
    assert.equal(resumed.status, "done", `${door}: ${JSON.stringify(resumed)}`);
    assert.deepEqual(doorsPlaced(runtime), [door], door);
    assert.equal(house.building.unfinished, null, door);
  }
});

test("a body down during the door choice throws on and keeps the house's note", async () => {
  const down = doorRuntime([{ name: "birch_door", count: 1 }]);
  const second = builder(down, "medieval", standingButItsDoor(down, { materials: WALLS_OF_COBBLESTONE }));
  failDoorRead(down, new BodyDown(null, new Error("[RUNTIME_UNRESPONSIVE] gone")));
  await assert.rejects(runStep({ skill: "build", structure: "house", size: "small" }, second.context), BodyDown);
  assert.notEqual(second.building.unfinished, null);
});

const DOOR_SITE = { door: { x: 0, y: 64, z: 2 }, facing: "north" as const };
const DOOR_CELL = "0,64,2";
/** The small medieval house's plan, in the style's own blocks or in `materials`, the roles in `plainRoles` as plain full blocks. */
const medievalPlan = (materials?: Record<string, string>, plainRoles: typeof STRUCTURAL_ROLES = materials === undefined ? [] : STRUCTURAL_ROLES) => planTemplate(templateFor("medieval-small")!, DOOR_SITE, materials ?? {}, {}, plainRoles);

/** A small medieval house noted at part `part`, every cell of its record's plan standing in `runtime`'s world but its door. */
function standingButItsDoor(runtime: FakeRuntime, record: Pick<UnfinishedHouse, "materials" | "owner" | "plainRoles">, part?: number): UnfinishedHouse {
  const plan = medievalPlan(record.materials, record.plainRoles);
  for (const cell of plan.batches.flat()) if (cell.role !== "door") runtime.world.set(`${cell.x},${cell.y},${cell.z}`, cell.block);
  return { kind: "small medieval house", template: "medieval-small", site: DOOR_SITE, part: part ?? plan.batches.length - 1, prepared: true, owner: "Ayla", ...(record.materials !== undefined && { plainRoles: STRUCTURAL_ROLES }), ...record };
}

/** The read of the door cell alone fails with `error`, every other read answers. */
function failDoorRead(runtime: FakeRuntime, error: Error = new Error("the read timed out")): void {
  const blocksIn = runtime.blocksIn.bind(runtime);
  runtime.blocksIn = async (min, max) => {
    if (`${min.x},${min.y},${min.z}` === DOOR_CELL && `${max.x},${max.y},${max.z}` === DOOR_CELL) throw error;
    return blocksIn(min, max);
  };
}

test("a resumed house takes a carried door only while it is her own temporary one with no door standing", async () => {
  const rows: { why: string; record: Pick<UnfinishedHouse, "materials" | "owner" | "plainRoles">; arrange?: (runtime: FakeRuntime) => void; missing: string | null; placed?: string; noted?: string }[] = [
    { why: "her temporary house, no door yet", record: { materials: WALLS_OF_COBBLESTONE }, missing: null, placed: "birch_door", noted: "birch_door" },
    { why: "a door standing", record: { materials: WALLS_OF_COBBLESTONE }, arrange: (runtime) => runtime.world.set(DOOR_CELL, "oak_door"), missing: null, placed: "oak_door" },
    { why: "a permanent house", record: {}, missing: "oak_door" },
    { why: "a window alone is no temporary house", record: { materials: { window: "air" }, plainRoles: [] }, missing: "oak_door" },
    { why: "a player's house", record: { materials: { ...WALLS_OF_COBBLESTONE, door: "spruce_door" }, owner: "Steve" }, missing: "spruce_door" },
    { why: "the door cell not loaded", record: { materials: WALLS_OF_COBBLESTONE }, arrange: (runtime) => runtime.world.set(DOOR_CELL, "unloaded"), missing: "oak_door" },
    { why: "the door cell's read failing", record: { materials: WALLS_OF_COBBLESTONE }, arrange: failDoorRead, missing: "oak_door" },
  ];
  for (const row of rows) {
    const runtime = doorRuntime([{ name: "birch_door", count: 1 }]);
    const house = builder(runtime, "medieval", standingButItsDoor(runtime, row.record));
    row.arrange?.(runtime);
    const result = await runStep({ skill: "build", structure: "house", size: "small" }, house.context);
    if (row.missing === null) {
      assert.equal(result.status, "done", `${row.why}: ${JSON.stringify(result)}`);
      assert.deepEqual(doorsPlaced(runtime), [row.placed], row.why);
      assert.equal(house.places.at(-1)?.house?.materials.door, row.noted, row.why);
      continue;
    }
    assert.equal(result.status, "failed", `${row.why}: ${JSON.stringify(result)}`);
    assert.match(detailOf(result), new RegExp(`missing 1 ${row.missing} for stage`, "u"), row.why);
    // An unloaded cell stays unloaded in the fake, so nothing can be built into it.
    if (row.why !== "the door cell not loaded") await finishWith(runtime, house, detailOf(result), row.missing);
  }
});

test("a house begun before the blocks beside its door went in with it: they are billed with the door only when they do not stand", async () => {
  for (const row of [
    { why: "both stand", gone: [] as string[], missing: /^missing 1 oak_door for stage 1 of 4 \(floor\)/u },
    { why: "both are air", gone: ["-1,64,2", "1,64,2"], missing: /^missing 2 oak_planks, 1 oak_door for stage 1 of 4 \(floor\)/u },
    { why: "both are air, noted at its walls", part: medievalPlan().stages[1]!.first, gone: ["-1,64,2", "1,64,2"], missing: /^missing 2 oak_planks, 1 oak_door for stage 1 of 4 \(floor\)/u },
  ]) {
    const runtime = doorRuntime([]);
    const house = builder(runtime, "medieval", standingButItsDoor(runtime, {}, row.part ?? 0));
    for (const cell of row.gone) runtime.world.delete(cell);
    assert.match(detailOf(await runStep({ skill: "build", structure: "house", size: "small" }, house.context)), row.missing, row.why);
  }
});

test("a house cut between the floor's, the side walls' and the door's call places only what is missing when it goes on", async () => {
  for (const row of [
    { why: "only the floor stands", built: 1, standing: [] as string[], carried: [{ name: "oak_planks", count: 2 }, { name: "oak_door", count: 1 }] },
    { why: "the sides stand too", built: 2, standing: ["-1,64,2", "1,64,2"], carried: [{ name: "oak_door", count: 1 }] },
  ]) {
    const runtime = doorRuntime([{ name: "cobblestone", count: 64 }, { name: "oak_planks", count: 11 }, { name: "oak_door", count: 1 }]);
    const house = builder(runtime, "medieval");
    const place = runtime.succeedEffects.build_structure!;
    // The first `built` calls land, the next one fails.
    let landed = 0;
    runtime.succeedEffects.build_structure = (input) => {
      if ((landed += 1) === row.built) {
        runtime.succeedEffects.build_structure = place;
        runtime.failNext.build_structure = { error: "[BUILD_INCOMPLETE] 1 cell still wrong" };
      }
      return place(input);
    };
    const step = { skill: "build", structure: "house", size: "small" } as const;
    assert.equal((await runStep(step, house.context)).status, "failed", row.why);
    for (const side of ["-1,64,2", "1,64,2"]) assert.equal(runtime.world.get(side), row.standing.includes(side) ? "oak_planks" : undefined, `${row.why}: ${side}`);
    assert.equal(runtime.world.get("0,63,2"), "cobblestone", `${row.why}: the block under the door`);
    assert.equal(runtime.world.get(DOOR_CELL), undefined, row.why);
    // Only what is missing is carried: the floor's stage asks for nothing else, and the walls' stage is the next to lack blocks.
    runtime.snapshot = { ...runtime.snapshot, inventory: row.carried };
    const resumed = detailOf(await runStep(step, house.context));
    assert.match(resumed, /the walls \(stage 2\)/u, row.why);
    for (const side of ["-1,64,2", "1,64,2"]) assert.equal(runtime.world.get(side), "oak_planks", `${row.why}: ${side}`);
    assert.equal(runtime.world.get(DOOR_CELL), "oak_door", row.why);
  }
});

test("a wrong block standing in the doorway is billed at the final check: no door goes in until one is carried", async () => {
  const runtime = doorRuntime([]);
  const house = builder(runtime, "medieval", standingButItsDoor(runtime, {}));
  runtime.world.set(DOOR_CELL, "dirt");
  const stopped = detailOf(await runStep({ skill: "build", structure: "house", size: "small" }, house.context));
  assert.match(stopped, /^missing 1 oak_door for stage 1 of 4 \(floor\)/u);
  assert.equal(runtime.world.get(DOOR_CELL), "dirt");
  await finishWith(runtime, house, stopped, "oak_door");
});

test("the final check's read failing bills the house's cells it could not see: no door goes in until one is carried", async () => {
  const runtime = doorRuntime([{ name: "cobblestone", count: 300 }]);
  const house = builder(runtime, "medieval", standingButItsDoor(runtime, { materials: WALLS_OF_COBBLESTONE }));
  const blocksIn = runtime.blocksIn.bind(runtime);
  runtime.blocksIn = async () => { throw new Error("the read timed out"); };
  const stopped = detailOf(await runStep({ skill: "build", structure: "house", size: "small" }, house.context));
  assert.match(stopped, /^missing 1 oak_door for stage 1 of 4 \(floor\)/u);
  assert.equal(runtime.world.get(DOOR_CELL), undefined, "nothing is in the doorway");
  runtime.blocksIn = blocksIn;
  await finishWith(runtime, house, stopped, "oak_door");
});

test("a resumed house's later stages that already stand are not asked for again", async () => {
  const runtime = doorRuntime([]);
  const walls = medievalPlan(WALLS_OF_COBBLESTONE).stages[1]!;
  // Noted at its walls, every part standing: nothing is carried and nothing is left to fetch.
  const house = builder(runtime, "medieval", standingButItsDoor(runtime, { materials: WALLS_OF_COBBLESTONE }, walls.first));
  runtime.world.set(DOOR_CELL, "oak_door");
  const result = await runStep({ skill: "build", structure: "house", size: "small" }, house.context);
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.match(detailOf(result), /^built a small medieval house/u);
});

test("a cancel during the reads before a refusal stops the step instead of answering it", async () => {
  for (const row of [
    { why: "the status read before an unknown template", step: { skill: "build", structure: "house", template: "castle" } as const, hook: "status" as const },
    { why: "the block kinds read before refused materials", step: { ...COBBLESTONE_OWN, materials: { wall: "sand" } }, hook: "blockKinds" as const },
  ]) {
    const controller = new AbortController();
    const runtime = doorRuntime([{ name: "sand", count: 300 }]);
    if (row.hook === "status") {
      const status = runtime.status.bind(runtime);
      runtime.status = async () => { controller.abort(); return status(); };
    } else {
      const blockKinds = runtime.blockKinds.bind(runtime);
      runtime.blockKinds = async (blocks) => { controller.abort(); return blockKinds(blocks); };
    }
    const house = builder(runtime, "medieval");
    const result = await runStep(row.step, { ...house.context, signal: controller.signal });
    assert.deepEqual(result, { status: "stopped" }, row.why);
  }
});

test("a house resumed before its finish notes the new door at once, so its bill keeps that door", async () => {
  const runtime = doorRuntime([{ name: "birch_door", count: 1 }]);
  const walls = medievalPlan(WALLS_OF_COBBLESTONE);
  const { first } = walls.stages[1]!;
  const house = builder(runtime, "medieval", standingButItsDoor(runtime, { materials: WALLS_OF_COBBLESTONE }, first));
  for (const cell of walls.batches.slice(first).flat()) runtime.world.delete(`${cell.x},${cell.y},${cell.z}`);
  const short = await runStep({ skill: "build", structure: "house", size: "small" }, house.context);
  // No door stands, so the floor's stage hangs the carried one first; the walls then stop for their blocks.
  assert.match(detailOf(short), /^stages 1-1 of 4 .*: the walls \(stage 2\) needs \d+ cobblestone.*; resumed your unfinished small medieval house with its saved materials \(.*door birch_door\)$/u);
  assert.equal(house.building.unfinished?.materials?.door, "birch_door");
  assert.ok(houseBillItems(house.building.unfinished).includes("birch_door"));
  // The next build, the missing blocks fetched, finishes with that door.
  runtime.addItem("cobblestone", 200);
  await finishWith(runtime, house, detailOf(short), "birch_door");
});
